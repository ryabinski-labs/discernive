// Package projects is the project lifecycle service backing
// backend/internal/routes/projects.go: POST/GET/PATCH /projects and
// GET /projects/{id}.
//
// A project always carries a repo source (for comprehension/static
// analysis, PRD §7.1) and Mode B environment config (PRD §7.2 — a deployed
// base URL, an optional credential bundle, and a mandatory non-production
// attestation). Mode A (spin up from repo) is M2 and not implemented here.
//
// This package is the only caller in the control plane that seals a
// project's credentials (via secrets.Manager.Seal) and the only one that
// runs a project's base_url through safety.Checker.CheckHostname — routes
// handlers never touch either package directly, matching the same
// thin-handler/service-owns-the-rules shape as internal/auth and
// internal/runs.
package projects

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/integrations"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
	"github.com/ryabinski-labs/discernive/backend/internal/safety"
	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
)

// Repo source kinds — a project's repo is either a git URL or a path on
// local disk, never both, never neither.
const (
	RepoKindURL       = "url"
	RepoKindLocalPath = "local_path"
	RepoKindGitHubApp = "github_app"
	RepoKindGitHubPAT = "github_pat"

	TargetEnvironmentNonProduction = "non_production"
	TargetEnvironmentProduction    = "production"
)

// Clock abstracts time.Now so tests can exercise timestamps deterministically.
type Clock func() time.Time

// RepoSource names where a project's repo comes from: Kind is RepoKindURL
// or RepoKindLocalPath, Value is the URL or path itself.
type RepoSource struct {
	Kind                 string
	Value                string
	GitHubInstallationID string
	GitHubRepositoryID   int64
	GitHubRef            string
	// GitHubPATToken is request-only plaintext. Services seal it before
	// storage, and it must never be placed on db.Project directly.
	GitHubPATToken *string
	// ClearGitHubPATToken drops the project's own token so its runs fall
	// back to the tenant's account-wide one.
	//
	// It cannot be folded into GitHubPATToken. A nil token already means
	// "leave whatever is stored alone", which is what lets an update edit a
	// project's ref without re-typing a sealed token nobody can read back;
	// an empty-string token would mean the same thing as a blank field, and
	// a blank field is the shape of a mistake, not of an intent. So the one
	// way out of an override has to be said separately from not saying
	// anything.
	ClearGitHubPATToken bool
}

// CreateInput is the validated-on-entry shape CreateProject accepts.
type CreateInput struct {
	Name             string
	Repo             RepoSource
	WeightingProfile string

	// Mode B config (PRD §7.2). BaseURL is mandatory — this milestone is
	// Mode B only. Credentials is optional: a nil or empty map means "no
	// credential configured" (a public deployed target needs none), not a
	// validation error.
	BaseURL string
	// APIBaseURL is optional; empty means the API shares BaseURL's origin.
	// Validated through the same target gate as BaseURL — see updateAPIBaseURL.
	APIBaseURL string
	// AllowedOrigins is optional; empty means capabilities may only be probed
	// at BaseURL and APIBaseURL, which is every single-origin product. Every
	// entry clears the identical gate BaseURL clears — see
	// validateAllowedOrigins.
	AllowedOrigins           []string
	Credentials              map[string]string
	NonProductionAttestation bool
	TargetEnvironment        string
	ProductionAuthorization  bool

	// ScopePreset is optional; empty resolves to defaultScopePreset.
	ScopePreset string
}

// UpdateInput is a partial patch: a nil field means "leave unchanged".
// Credentials is a pointer-to-map so "omit credentials" (nil) is
// distinguishable from "clear the stored credential" (pointer to an empty
// map) and from "replace it" (pointer to a non-empty map). A replacement
// without a password keeps the stored one when the login method is unchanged;
// see mergeCredentials.
type UpdateInput struct {
	Name             *string
	Repo             *RepoSource
	WeightingProfile *string
	BaseURL          *string
	// APIBaseURL patches the API origin; a pointer to "" clears it back to
	// same-origin.
	APIBaseURL *string
	// AllowedOrigins patches the extra probing origins; a pointer to an empty
	// slice clears them back to "BaseURL and APIBaseURL only".
	AllowedOrigins           *[]string
	Credentials              *map[string]string
	NonProductionAttestation *bool
	TargetEnvironment        *string
	ProductionAuthorization  *bool
	ScopePreset              *string
}

// ProductionTargetPolicy is the server-side allowlist for the explicitly
// selected production workflow. Exact hosts are used deliberately: a trusted
// entry for app.example.com must never also authorize api.example.com.
type ProductionTargetPolicy struct {
	enabled          bool
	allowPublicHosts bool
	allowedHosts     map[string]struct{}
}

// URLRepoSourcePolicy prevents production callers from selecting arbitrary
// clone destinations. Non-production permits all URL sources for local work.
type URLRepoSourcePolicy struct {
	allowAny    bool
	allowedURLs map[string]struct{}
}

// NewURLRepoSourcePolicy builds an exact URL allowlist. URLs are validated by
// deployment configuration before they reach this package.
func NewURLRepoSourcePolicy(allowAny bool, allowedURLs []string) URLRepoSourcePolicy {
	policy := URLRepoSourcePolicy{allowAny: allowAny, allowedURLs: make(map[string]struct{}, len(allowedURLs))}
	for _, rawURL := range allowedURLs {
		policy.allowedURLs[strings.TrimSpace(rawURL)] = struct{}{}
	}
	return policy
}

func (p URLRepoSourcePolicy) allows(rawURL string) bool {
	if p.allowAny {
		return true
	}
	_, ok := p.allowedURLs[strings.TrimSpace(rawURL)]
	return ok
}

// NewProductionTargetPolicy normalizes each configured host with the same URL
// parsing used by hostname safety checks. Invalid deployment configuration
// fails startup rather than leaving a surprising partial allowlist.
func NewProductionTargetPolicy(enabled bool, allowedHosts []string, allowPublicHosts bool) (ProductionTargetPolicy, error) {
	policy := ProductionTargetPolicy{enabled: enabled, allowPublicHosts: allowPublicHosts, allowedHosts: make(map[string]struct{}, len(allowedHosts))}
	for _, raw := range allowedHosts {
		host, err := safety.Hostname(raw)
		if err != nil {
			return ProductionTargetPolicy{}, fmt.Errorf("invalid allowed production host %q: %w", raw, err)
		}
		policy.allowedHosts[host] = struct{}{}
	}
	return policy, nil
}

func (p ProductionTargetPolicy) allows(ctx context.Context, rawURL string) bool {
	if !p.enabled {
		return false
	}
	host, err := safety.Hostname(rawURL)
	if err != nil {
		return false
	}
	if p.allowPublicHosts {
		return safety.IsPublicTargetURL(ctx, rawURL)
	}
	_, ok := p.allowedHosts[host]
	return ok
}

// Service is the project lifecycle service.
type Service struct {
	repo                 *repository.ProjectRepository
	checker              *safety.Checker
	secrets              *secrets.Manager
	clock                Clock
	policy               ProductionTargetPolicy
	urlRepoPolicy        URLRepoSourcePolicy
	githubRepoAuthorizer GitHubRepositoryAuthorizer
	tenantGitHubPAT      TenantGitHubPATSource
}

// GitHubRepositoryAuthorizer resolves installation ownership through a
// tenant-scoped integration record before a project may select a repository.
type GitHubRepositoryAuthorizer interface {
	AuthorizeRepository(ctx context.Context, tenantID, installationID string, repositoryID int64, fullName string) error
}

// TenantGitHubPATSource reports whether the tenant has an account-wide
// GitHub token this project could inherit.
// *integrations.GitHubPATService satisfies it.
//
// It exists so this package can stop demanding a per-project token that the
// tenant has already supplied once, without this package learning anything
// about the token itself — the answer it needs is a boolean, and a boolean
// is all it gets. Resolving which token a run actually uses is
// internal/runs' job, not this one's.
type TenantGitHubPATSource interface {
	HasGitHubPAT(ctx context.Context, tenantID string) (bool, error)
}

// Option configures a Service beyond its required dependencies.
type Option func(*Service)

// WithClock overrides the notion of "now" used for timestamps.
func WithClock(c Clock) Option {
	return func(s *Service) { s.clock = c }
}

// WithProductionTargetPolicy installs the deployment-controlled exception for
// production testing. The default is disabled, so callers that do not opt in
// keep the original hard block.
func WithProductionTargetPolicy(policy ProductionTargetPolicy) Option {
	return func(s *Service) { s.policy = policy }
}

// WithURLRepoSourcesAllowed controls whether projects may use a remote Git
// URL. Production keeps this disabled until repository cloning is isolated
// behind egress controls that prevent tenant-directed internal requests.
func WithURLRepoSourcesAllowed(allowed bool) Option {
	return func(s *Service) { s.urlRepoPolicy.allowAny = allowed }
}

// WithURLRepoSourcePolicy installs the deployment-controlled repository URL
// policy. Production must use exact URLs rather than allowing arbitrary clones.
func WithURLRepoSourcePolicy(policy URLRepoSourcePolicy) Option {
	return func(s *Service) { s.urlRepoPolicy = policy }
}

func WithGitHubRepositoryAuthorizer(authorizer GitHubRepositoryAuthorizer) Option {
	return func(s *Service) { s.githubRepoAuthorizer = authorizer }
}

// WithTenantGitHubPATSource lets a project inherit the tenant's account-wide
// GitHub token instead of carrying one of its own. Without it, every
// github_pat project must supply its own token — which is the behaviour
// every deployment had before the tenant-wide token existed, and still the
// behaviour of one wired without this option.
func WithTenantGitHubPATSource(source TenantGitHubPATSource) Option {
	return func(s *Service) { s.tenantGitHubPAT = source }
}

// NewService builds a Service. checker enforces the production-hostname
// refusal (AC2); mgr seals credential material before it is ever handed to
// repo for storage (AC4).
func NewService(repo *repository.ProjectRepository, checker *safety.Checker, mgr *secrets.Manager, opts ...Option) *Service {
	s := &Service{repo: repo, checker: checker, secrets: mgr, clock: time.Now, urlRepoPolicy: NewURLRepoSourcePolicy(true, nil)}
	for _, opt := range opts {
		opt(s)
	}
	return s
}

// invalidInput wraps apperr.ErrInvalidInput with a client-safe reason.
//
// The reason is attached with apperr.WithMessage rather than only formatted
// into the chain, which is what makes "client-safe" true rather than merely
// intended: the New project form used to print "projects: name is required:
// invalid input" under its Name field, because the whole wrapped string was
// the HTTP body's message. The chain's own text is unchanged — the outer
// "projects: " prefix and the trailing sentinel are still there for the logs
// — but internal/routes/errors.go now sends the bare reason to the client.
func invalidInput(format string, args ...any) error {
	return fmt.Errorf("projects: %w", apperr.WithMessage(apperr.ErrInvalidInput, fmt.Sprintf(format, args...)))
}

// validateRepoSource rejects an empty or ambiguous repo source.
func validateRepoSource(r RepoSource, requirePAT bool) error {
	switch r.Kind {
	case RepoKindURL, RepoKindLocalPath, RepoKindGitHubApp, RepoKindGitHubPAT:
	default:
		return invalidInput("repo.kind must be %q, %q, %q, or %q, got %q", RepoKindURL, RepoKindLocalPath, RepoKindGitHubApp, RepoKindGitHubPAT, r.Kind)
	}
	if strings.TrimSpace(r.Value) == "" {
		return invalidInput("repo.value is required")
	}
	if r.Kind == RepoKindGitHubApp {
		if strings.TrimSpace(r.GitHubInstallationID) == "" || r.GitHubRepositoryID <= 0 || strings.TrimSpace(r.GitHubRef) == "" {
			return invalidInput("github_app repo requires installation_id, repository_id, and ref")
		}
	}
	if r.Kind == RepoKindGitHubPAT {
		if !validGitHubFullName(r.Value) || strings.TrimSpace(r.GitHubRef) == "" {
			return invalidInput("github_pat repo requires a valid full_name and ref")
		}
		if r.ClearGitHubPATToken && r.GitHubPATToken != nil {
			return invalidInput("github_pat cannot set and clear this project's token in one request")
		}
		if requirePAT && r.GitHubPATToken == nil {
			return invalidInput("github_pat repo requires a token")
		}
		if r.GitHubPATToken != nil && !validGitHubPAT(*r.GitHubPATToken) {
			return invalidInput("github_pat token is invalid")
		}
	}
	return nil
}

func validGitHubFullName(fullName string) bool {
	owner, repository, ok := strings.Cut(fullName, "/")
	return ok && validGitHubNamePart(owner, 39) && validGitHubNamePart(repository, 100)
}

func validGitHubNamePart(value string, maxLen int) bool {
	if len(value) == 0 || len(value) > maxLen {
		return false
	}
	if !isASCIIAlphaNumeric(rune(value[0])) {
		return false
	}
	for _, r := range value {
		if !isASCIIAlphaNumeric(r) && r != '-' && r != '_' && r != '.' {
			return false
		}
	}
	return true
}

func isASCIIAlphaNumeric(r rune) bool {
	return (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9')
}

// validGitHubPAT delegates rather than reimplementing, so a project's own
// token and the tenant's account-wide one accept exactly the same strings.
// See integrations.ValidGitHubPAT for why a second copy of this rule would
// be worse than the indirection.
func validGitHubPAT(token string) bool {
	return integrations.ValidGitHubPAT(token)
}

// requirePATAfterTenantFallback answers "must this project supply its own
// GitHub token?" once the tenant's account-wide token is taken into account.
//
// A project's own token always wins when it has one — that is the override.
// What this relaxes is the *demand* for one: a tenant that configured a
// token in Settings should not be asked for it again by every project it
// creates, which was the whole complaint that produced this fallback.
//
// The lookup is deliberately skipped unless it could change the answer.
// Asking on every repo validation would put a storage read in front of every
// project write for the majority of projects — url, local_path, github_app —
// that can never be affected by it.
func (s *Service) requirePATAfterTenantFallback(ctx context.Context, tenantID string, r RepoSource, requirePAT bool) (bool, error) {
	if !requirePAT || r.Kind != RepoKindGitHubPAT || r.GitHubPATToken != nil || s.tenantGitHubPAT == nil {
		return requirePAT, nil
	}
	hasTenantPAT, err := s.tenantGitHubPAT.HasGitHubPAT(ctx, tenantID)
	if err != nil {
		return requirePAT, fmt.Errorf("projects: checking the tenant's GitHub token: %w", err)
	}
	return !hasTenantPAT, nil
}

func (s *Service) validateRepoSource(ctx context.Context, tenantID string, r RepoSource, requirePAT bool) error {
	requirePAT, err := s.requirePATAfterTenantFallback(ctx, tenantID, r, requirePAT)
	if err != nil {
		return err
	}
	if err := validateRepoSource(r, requirePAT); err != nil {
		return err
	}
	if r.Kind == RepoKindURL && !s.urlRepoPolicy.allows(r.Value) {
		return invalidInput("repo.url is not available in this environment")
	}
	if r.Kind == RepoKindGitHubApp {
		if s.githubRepoAuthorizer == nil {
			return invalidInput("GitHub App repositories are unavailable in this environment")
		}
		if err := s.githubRepoAuthorizer.AuthorizeRepository(ctx, tenantID, r.GitHubInstallationID, r.GitHubRepositoryID, r.Value); err != nil {
			return fmt.Errorf("projects: authorizing GitHub repository: %w", err)
		}
	}
	return nil
}

// CreateProject implements POST /projects (AC1, AC2, AC3, AC4).
func (s *Service) CreateProject(ctx context.Context, tenantID string, in CreateInput) (db.Project, error) {
	if tenantID == "" {
		return db.Project{}, invalidInput("tenant is required")
	}
	if strings.TrimSpace(in.Name) == "" {
		return db.Project{}, invalidInput("name is required")
	}
	if err := s.validateRepoSource(ctx, tenantID, in.Repo, true); err != nil {
		return db.Project{}, err
	}
	if strings.TrimSpace(in.BaseURL) == "" {
		return db.Project{}, invalidInput("base_url is required")
	}
	targetEnvironment, err := s.validateTarget(ctx, in.BaseURL, in.TargetEnvironment, in.NonProductionAttestation, in.ProductionAuthorization)
	if err != nil {
		return db.Project{}, fmt.Errorf("projects: CreateProject: %w", err)
	}
	apiBaseURL, err := s.validateAPIBaseURL(ctx, in.APIBaseURL, in.TargetEnvironment, in.NonProductionAttestation, in.ProductionAuthorization)
	if err != nil {
		return db.Project{}, fmt.Errorf("projects: CreateProject: %w", err)
	}
	allowedOrigins, err := s.validateAllowedOrigins(ctx, in.AllowedOrigins, in.TargetEnvironment, in.NonProductionAttestation, in.ProductionAuthorization)
	if err != nil {
		return db.Project{}, fmt.Errorf("projects: CreateProject: %w", err)
	}

	resolvedPreset, limits, err := resolveScopePreset(in.ScopePreset)
	if err != nil {
		return db.Project{}, invalidInput("%s", err.Error())
	}

	if err := validateCredentialNames(in.Credentials); err != nil {
		return db.Project{}, fmt.Errorf("projects: CreateProject: %w", err)
	}
	sealedCredentials, err := s.sealCredentials(ctx, in.Credentials)
	if err != nil {
		return db.Project{}, fmt.Errorf("projects: CreateProject: %w", err)
	}
	sealedPAT, err := s.sealGitHubPAT(ctx, in.Repo.GitHubPATToken)
	if err != nil {
		return db.Project{}, fmt.Errorf("projects: CreateProject: %w", err)
	}

	projectID, err := generateProjectID()
	if err != nil {
		return db.Project{}, fmt.Errorf("projects: CreateProject: %w", err)
	}

	now := s.clock().UTC().Format(time.RFC3339Nano)
	p := db.Project{
		TenantID:                 tenantID,
		ProjectID:                projectID,
		Name:                     in.Name,
		Repo:                     in.Repo.Value,
		RepoKind:                 in.Repo.Kind,
		GitHubInstallationID:     in.Repo.GitHubInstallationID,
		GitHubRepositoryID:       in.Repo.GitHubRepositoryID,
		GitHubRef:                in.Repo.GitHubRef,
		GitHubPAT:                sealedPAT,
		WeightingProfile:         in.WeightingProfile,
		BaseURL:                  in.BaseURL,
		APIBaseURL:               apiBaseURL,
		AllowedOrigins:           allowedOrigins,
		Credentials:              sealedCredentials,
		NonProductionAttestation: in.NonProductionAttestation,
		TargetEnvironment:        targetEnvironment,
		ProductionAuthorization:  in.ProductionAuthorization,
		AttestedAt:               now,
		ScopePreset:              resolvedPreset,
		MaxBudgetUsd:             limits.MaxBudgetUsd,
		MaxTurns:                 limits.MaxTurns,
		TimeboxMinutes:           limits.TimeboxMinutes,
		CreatedAt:                now,
		UpdatedAt:                now,
	}

	if err := s.repo.Create(ctx, p); err != nil {
		return db.Project{}, fmt.Errorf("projects: CreateProject: %w", err)
	}
	return p, nil
}

// GetProject implements GET /projects/{id} (AC5). Tenant scoping is
// structural: internal/db.GetProject keys on TENANT#<tenantID>, so a
// project belonging to a different tenant is indistinguishable from one
// that doesn't exist — apperr.ErrNotFound either way.
func (s *Service) GetProject(ctx context.Context, tenantID, projectID string) (db.Project, error) {
	p, err := s.repo.Get(ctx, tenantID, projectID)
	if err != nil {
		return db.Project{}, fmt.Errorf("projects: GetProject: %w", err)
	}
	return p, nil
}

// ListProjects implements GET /projects (AC5): every project belonging to
// tenantID.
func (s *Service) ListProjects(ctx context.Context, tenantID string) ([]db.Project, error) {
	list, err := s.repo.List(ctx, tenantID)
	if err != nil {
		return nil, fmt.Errorf("projects: ListProjects: %w", err)
	}
	return list, nil
}

// UpdateProject implements PATCH /projects/{id}. Every field is optional —
// only fields present in in are changed. The full create-time invariants
// (AC1, AC2, AC3) are re-checked against the patched result, not just the
// changed fields, so a patch can never leave a project in a state
// CreateProject itself would have refused.
func (s *Service) UpdateProject(ctx context.Context, tenantID, projectID string, in UpdateInput) (db.Project, error) {
	p, err := s.repo.Get(ctx, tenantID, projectID)
	if err != nil {
		return db.Project{}, fmt.Errorf("projects: UpdateProject: %w", err)
	}

	if in.Name != nil {
		if strings.TrimSpace(*in.Name) == "" {
			return db.Project{}, invalidInput("name must not be empty")
		}
		p.Name = *in.Name
	}
	if in.Repo != nil {
		// ClearGitHubPATToken counts as "this project will have no token of
		// its own", so the demand for one is reinstated and then relaxed by
		// the tenant fallback exactly as it is on create. Without this, an
		// update that dropped the override while the account had no token
		// would be accepted and leave the project unable to run.
		requirePAT := in.Repo.Kind == RepoKindGitHubPAT &&
			(p.RepoKind != RepoKindGitHubPAT || len(p.GitHubPAT) == 0 || in.Repo.ClearGitHubPATToken)
		if err := s.validateRepoSource(ctx, tenantID, *in.Repo, requirePAT); err != nil {
			return db.Project{}, err
		}
		p.Repo = in.Repo.Value
		p.RepoKind = in.Repo.Kind
		p.GitHubRef = in.Repo.GitHubRef
		if in.Repo.Kind == RepoKindGitHubApp {
			p.GitHubInstallationID = in.Repo.GitHubInstallationID
			p.GitHubRepositoryID = in.Repo.GitHubRepositoryID
			p.GitHubPAT = nil
		} else {
			p.GitHubInstallationID = ""
			p.GitHubRepositoryID = 0
			if in.Repo.Kind != RepoKindGitHubPAT {
				p.GitHubPAT = nil
			}
		}
		if in.Repo.Kind == RepoKindGitHubPAT {
			switch {
			case in.Repo.GitHubPATToken != nil:
				sealed, err := s.sealGitHubPAT(ctx, in.Repo.GitHubPATToken)
				if err != nil {
					return db.Project{}, fmt.Errorf("projects: UpdateProject: %w", err)
				}
				p.GitHubPAT = sealed
			case in.Repo.ClearGitHubPATToken:
				p.GitHubPAT = nil
			}
		}
	}
	if in.WeightingProfile != nil {
		p.WeightingProfile = *in.WeightingProfile
	}
	if in.BaseURL != nil {
		if strings.TrimSpace(*in.BaseURL) == "" {
			return db.Project{}, invalidInput("base_url must not be empty")
		}
		p.BaseURL = *in.BaseURL
	}
	if in.NonProductionAttestation != nil {
		p.NonProductionAttestation = *in.NonProductionAttestation
	}
	if in.TargetEnvironment != nil {
		p.TargetEnvironment = *in.TargetEnvironment
	}
	if in.ProductionAuthorization != nil {
		p.ProductionAuthorization = *in.ProductionAuthorization
	}

	if in.APIBaseURL != nil {
		p.APIBaseURL = strings.TrimSpace(*in.APIBaseURL)
	}

	if in.AllowedOrigins != nil {
		p.AllowedOrigins = *in.AllowedOrigins
	}

	targetEnvironment, err := s.validateTarget(ctx, p.BaseURL, p.TargetEnvironment, p.NonProductionAttestation, p.ProductionAuthorization)
	if err != nil {
		return db.Project{}, fmt.Errorf("projects: UpdateProject: %w", err)
	}
	p.TargetEnvironment = targetEnvironment

	// Revalidated from the stored value on every patch, not only when the
	// patch touches it: a project can flip target_environment or withdraw an
	// attestation without mentioning api_base_url, and an origin that was
	// permissible under the old settings must not survive that unchecked.
	apiBaseURL, err := s.validateAPIBaseURL(ctx, p.APIBaseURL, p.TargetEnvironment, p.NonProductionAttestation, p.ProductionAuthorization)
	if err != nil {
		return db.Project{}, fmt.Errorf("projects: UpdateProject: %w", err)
	}
	p.APIBaseURL = apiBaseURL

	// Revalidated from the stored value on every patch for the same reason
	// api_base_url is: a project that flips target_environment or withdraws an
	// attestation without mentioning allowed_origins must not keep an origin
	// that was only permissible under the old settings.
	allowedOrigins, err := s.validateAllowedOrigins(ctx, p.AllowedOrigins, p.TargetEnvironment, p.NonProductionAttestation, p.ProductionAuthorization)
	if err != nil {
		return db.Project{}, fmt.Errorf("projects: UpdateProject: %w", err)
	}
	p.AllowedOrigins = allowedOrigins

	if in.ScopePreset != nil {
		resolvedPreset, limits, err := resolveScopePreset(*in.ScopePreset)
		if err != nil {
			return db.Project{}, invalidInput("%s", err.Error())
		}
		p.ScopePreset = resolvedPreset
		p.MaxBudgetUsd = limits.MaxBudgetUsd
		p.MaxTurns = limits.MaxTurns
		p.TimeboxMinutes = limits.TimeboxMinutes
	}

	if in.Credentials != nil {
		if err := validateCredentialNames(*in.Credentials); err != nil {
			return db.Project{}, fmt.Errorf("projects: UpdateProject: %w", err)
		}
		sealed, err := s.sealCredentials(ctx, s.mergeCredentials(ctx, p, *in.Credentials))
		if err != nil {
			return db.Project{}, fmt.Errorf("projects: UpdateProject: %w", err)
		}
		p.Credentials = sealed
	}

	p.UpdatedAt = s.clock().UTC().Format(time.RFC3339Nano)

	if err := s.repo.Update(ctx, p); err != nil {
		return db.Project{}, fmt.Errorf("projects: UpdateProject: %w", err)
	}
	return p, nil
}

func (s *Service) validateTarget(ctx context.Context, baseURL, requestedEnvironment string, nonProductionAttestation, productionAuthorization bool) (string, error) {
	environment := requestedEnvironment
	if environment == "" {
		environment = TargetEnvironmentNonProduction
	}

	switch environment {
	case TargetEnvironmentNonProduction:
		if !nonProductionAttestation {
			return "", fmt.Errorf("non_production_attestation must be true: %w",
				apperr.WithMessage(apperr.ErrAttestationRequired, "Confirm that this target is not a production system before saving it."))
		}
		if err := s.checker.CheckHostname(baseURL); err != nil {
			return "", err
		}
	case TargetEnvironmentProduction:
		if !productionAuthorization || !s.policy.allows(ctx, baseURL) {
			return "", fmt.Errorf("production target requires an explicit authorization and the configured operator destination policy: %w",
				apperr.WithMessage(apperr.ErrProductionTargetNotAuthorized, "This instance is not configured to allow production targets."))
		}
		// Parse every production URL even when it is on the allowlist. The
		// allowlist may name a raw host, but submitted project URLs must still
		// have a usable host.
		if _, err := safety.Hostname(baseURL); err != nil {
			return "", fmt.Errorf("invalid production target URL: %w",
				apperr.WithMessage(apperr.ErrInvalidInput, "That target URL does not have a usable host."))
		}
	default:
		return "", invalidInput("target_environment must be %q or %q, got %q", TargetEnvironmentNonProduction, TargetEnvironmentProduction, requestedEnvironment)
	}

	return environment, nil
}

// validateAPIBaseURL gates the optional second origin a project's HTTP API is
// served from, returning the trimmed value to store ("" meaning same-origin).
//
// It runs the *same* validateTarget gate as BaseURL, deliberately and without
// a shortcut. That gate is where the SSRF hostname check and the operator's
// production destination policy live, so a second origin that skipped it would
// be a hole straight through both: an attacker who may set only api_base_url
// could aim a run at link-local metadata, a loopback service, or any
// production host the policy exists to refuse. A second permitted origin must
// be exactly as hard to point somewhere dangerous as the first.
//
// The environment and attestations are the project's, not per-origin. Letting
// the API origin carry its own attestation would let a project attest
// "non-production" for a marketing site and then aim the API half at
// production, which is the precise confusion the attestation exists to
// prevent.
func (s *Service) validateAPIBaseURL(ctx context.Context, apiBaseURL, requestedEnvironment string, nonProductionAttestation, productionAuthorization bool) (string, error) {
	trimmed := strings.TrimSpace(apiBaseURL)
	if trimmed == "" {
		return "", nil
	}
	if _, err := s.validateTarget(ctx, trimmed, requestedEnvironment, nonProductionAttestation, productionAuthorization); err != nil {
		return "", err
	}
	return trimmed, nil
}

// validateAllowedOrigins gates the extra origins a project's capabilities may
// be probed at (ADR 0051), returning the trimmed list to store — nil meaning
// "BaseURL and APIBaseURL only", which is every single-origin product.
//
// Two origins was enough for a product whose API lives on its own host. It is
// not enough for a product that is several services, and the failure of
// probing the wrong one is silent: a request aimed at the wrong origin comes
// back as someone else's 404, someone else's 401, or a single-page app shell
// with 200 and text/html, all of which read as findings about the product.
// Run e315b7bb filed four High-severity findings that way against services it
// never reached.
//
// Every entry runs the *same* validateTarget gate as BaseURL, deliberately and
// without a shortcut, for the reason validateAPIBaseURL states at length: that
// gate is where the SSRF hostname check and the operator's production
// destination policy live, and an origin that skipped it would be a hole
// straight through both. This field widens what one project may dial further
// than api_base_url ever did, so it is the *more* important of the two to
// gate, not the less.
//
// One bad entry refuses the whole list. A list's characteristic failure is
// that only the first element gets checked, and a safe first entry carrying an
// unsafe second one past the gate is precisely the bug this loop exists to not
// have. Empty strings are dropped rather than refused so a form that submits a
// blank row does not fail the write.
func (s *Service) validateAllowedOrigins(ctx context.Context, allowedOrigins []string, requestedEnvironment string, nonProductionAttestation, productionAuthorization bool) ([]string, error) {
	if len(allowedOrigins) == 0 {
		return nil, nil
	}
	validated := make([]string, 0, len(allowedOrigins))
	for _, origin := range allowedOrigins {
		trimmed := strings.TrimSpace(origin)
		if trimmed == "" {
			continue
		}
		if _, err := s.validateTarget(ctx, trimmed, requestedEnvironment, nonProductionAttestation, productionAuthorization); err != nil {
			return nil, err
		}
		validated = append(validated, trimmed)
	}
	if len(validated) == 0 {
		return nil, nil
	}
	return validated, nil
}

// sealCredentials JSON-encodes a non-empty credential map and seals it via
// secrets.Manager, returning the storage bytes (secrets.Sealed.MarshalBinary)
// db.Project.Credentials holds. A nil or empty map returns (nil, nil) — "no
// credential configured" — rather than sealing an empty value.
// validateCredentialNames refuses the credential names the tenant's
// AgentDraft integration owns.
//
// These three describe the AgentDraft *account* (its key, its API root, its
// inbox address), and a tenant has exactly one — so they are configured once
// at PUT /integrations/agentdraft and merged into every run by the
// dispatcher. Accepting them here as well would recreate the duplication the
// tenant integration exists to remove, and would leave two places to edit
// when the key rotates.
//
// The paths a magic link is requested and verified at are deliberately NOT
// in this set: they describe the target product, and two products under one
// tenant share an inbox but not a login route. See
// internal/integrations/doc.go.
//
// Projects sealed before the tenant integration existed may still carry
// these names. They are not rewritten here — a stored bundle cannot be read
// by this process — but the dispatcher overrides them with the tenant's
// values whenever a tenant integration exists, so the stale copy can never
// win. What this refusal prevents is *new* ones being written.
func validateCredentialNames(creds map[string]string) error {
	offenders := make([]string, 0, len(integrations.TenantOwnedCredentialNames()))
	for _, name := range integrations.TenantOwnedCredentialNames() {
		if _, ok := creds[name]; ok {
			offenders = append(offenders, name)
		}
	}
	if len(offenders) == 0 {
		return nil
	}
	return invalidInput(
		"%s %s configured once for the whole tenant, not per project. Remove %s from this project's credentials and set your AgentDraft integration in Settings → Integrations.",
		strings.Join(offenders, ", "),
		map[bool]string{true: "is", false: "are"}[len(offenders) == 1],
		map[bool]string{true: "it", false: "them"}[len(offenders) == 1],
	)
}

func (s *Service) sealCredentials(ctx context.Context, creds map[string]string) ([]byte, error) {
	if len(creds) == 0 {
		return nil, nil
	}
	plaintext, err := json.Marshal(creds)
	if err != nil {
		return nil, fmt.Errorf("encoding credentials: %w", err)
	}
	sealed, err := s.secrets.Seal(ctx, plaintext)
	if err != nil {
		return nil, fmt.Errorf("sealing credentials: %w", err)
	}
	stored, err := sealed.MarshalBinary()
	if err != nil {
		return nil, fmt.Errorf("serializing sealed credentials for storage: %w", err)
	}
	return stored, nil
}

func (s *Service) sealGitHubPAT(ctx context.Context, token *string) ([]byte, error) {
	if token == nil {
		return nil, nil
	}
	sealed, err := s.secrets.Seal(ctx, []byte(*token))
	if err != nil {
		return nil, fmt.Errorf("sealing github_pat token: %w", err)
	}
	stored, err := sealed.MarshalBinary()
	if err != nil {
		return nil, fmt.Errorf("serializing sealed github_pat token for storage: %w", err)
	}
	return stored, nil
}

// HasCredentials reports whether p carries a sealed credential — the only
// thing a read model (a route handler building an API response) is allowed
// to derive from db.Project.Credentials. See secrets.Describe.
func HasCredentials(p db.Project) bool {
	return len(p.Credentials) > 0
}

// HasGitHubPAT reports whether p carries its own sealed GitHub token, as
// opposed to inheriting the tenant's. It is the only thing a read model may
// derive from db.Project.GitHubPAT, and it reads only the length.
//
// The distinction is not cosmetic: a project with its own token keeps using
// it when the tenant rotates theirs, and the edit form has to say which of
// the two the operator is looking at.
func HasGitHubPAT(p db.Project) bool {
	return len(p.GitHubPAT) > 0
}

// OpenCredentialsForRunDispatch recovers a project's configured credentials
// as plaintext, for injection into a runner process that is about to start
// (PRD FR-2.1). It is the read half of sealCredentials above, and the two
// live together deliberately: the encoding is a private detail shared by
// exactly these two functions.
//
// This is the *only* caller of secrets.Manager.DecryptForRunDispatch
// outside that package's own tests, and it must stay that way — see
// internal/secrets/doc.go's "run-dispatch-only decryption" invariant and
// the boundary test that enforces it. It is deliberately not a method on
// Service: Service is the API's write path, and nothing reachable from a
// route handler should be able to reach plaintext.
//
// A project with no configured credential returns (nil, nil), not an
// error — "no credential" is a normal project, not a failure.
func OpenCredentialsForRunDispatch(ctx context.Context, mgr *secrets.Manager, p db.Project) (map[string]string, error) {
	if len(p.Credentials) == 0 {
		return nil, nil
	}
	sealed, err := secrets.UnmarshalSealed(p.Credentials)
	if err != nil {
		return nil, fmt.Errorf("projects: OpenCredentialsForRunDispatch: reading sealed credentials: %w", err)
	}
	plaintext, err := mgr.DecryptForRunDispatch(ctx, sealed)
	if err != nil {
		return nil, fmt.Errorf("projects: OpenCredentialsForRunDispatch: %w", err)
	}
	var creds map[string]string
	if err := json.Unmarshal(plaintext, &creds); err != nil {
		return nil, fmt.Errorf("projects: OpenCredentialsForRunDispatch: decoding credentials: %w", err)
	}
	return creds, nil
}
