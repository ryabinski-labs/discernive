package integrations

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/github"
	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
)

// githubPATPrefix is the only token form this platform accepts. Classic
// tokens (ghp_, gho_, ...) are deliberately refused: a classic token carries
// every permission its owner has on every repository they can see, and this
// control plane clones repositories with it. A fine-grained token can be
// restricted to the repositories a tenant actually wants assessed, which is
// the difference between "read these three repos" and "read the whole org".
const githubPATPrefix = "github_pat_" //nolint:gosec // token prefix, not a token

// ValidGitHubPAT reports whether token has the shape of a fine-grained
// GitHub personal access token.
//
// It lives here rather than in internal/projects because a tenant's
// account-wide token and a project's own override must accept exactly the
// same tokens. Two copies of this rule would drift, and the way they would
// drift is the worst one available: a token the settings screen accepts and
// the project form refuses, or the reverse, with no way for the operator to
// tell which of the two was wrong.
func ValidGitHubPAT(token string) bool {
	if !strings.HasPrefix(token, githubPATPrefix) || len(token) <= len(githubPATPrefix) || len(token) > 512 {
		return false
	}
	return !strings.ContainsFunc(token, unicode.IsSpace)
}

// GitHubPATRepository is the storage this service needs.
// *repository.GitHubPATIntegrationRepository satisfies it; taking an
// interface rather than the concrete type is what lets the semantics below
// be covered by tests that always run rather than ones that skip when
// DynamoDB Local is not up.
type GitHubPATRepository interface {
	Put(ctx context.Context, integration db.GitHubPATIntegration) error
	Get(ctx context.Context, tenantID string) (db.GitHubPATIntegration, error)
	Delete(ctx context.Context, tenantID string) error
}

// PATVerifier proves a token is live and reports who it acts as.
// *github.PATClient implements it, and is what cmd/api passes — the same
// instance the run path already snapshots repositories with, so there is one
// GitHub client, configured from one base URL, in the process.
//
// This is the one place internal/integrations reaches for internal/github
// rather than declaring its own transport the way HTTPMailboxVerifier does.
// The reason is that a GitHub client already exists here and is already
// wired; a second one would be a second place to get the API origin wrong.
type PATVerifier interface {
	VerifyPAT(ctx context.Context, token string) (github.PATIdentity, error)
}

// GitHubPATService owns a tenant's account-wide GitHub token.
type GitHubPATService struct {
	repo     GitHubPATRepository
	secrets  *secrets.Manager
	verifier PATVerifier
	now      Clock
}

// NewGitHubPATService builds the service. verifier may be nil, in which case
// a saved token is stored without being proven live — useful only in tests,
// and never how cmd/api wires it.
func NewGitHubPATService(repo GitHubPATRepository, mgr *secrets.Manager, verifier PATVerifier, opts ...GitHubPATOption) *GitHubPATService {
	s := &GitHubPATService{repo: repo, secrets: mgr, verifier: verifier, now: time.Now}
	for _, opt := range opts {
		opt(s)
	}
	return s
}

// GitHubPATOption configures a GitHubPATService.
type GitHubPATOption func(*GitHubPATService)

// WithGitHubPATClock overrides the service's clock.
func WithGitHubPATClock(c Clock) GitHubPATOption {
	return func(s *GitHubPATService) {
		if c != nil {
			s.now = c
		}
	}
}

// Put stores or rotates the tenant's account-wide GitHub token.
//
// Unlike AgentDraftService.Put, the token is not optional on a re-save.
// There is no neighbouring field to edit here — the token is the whole
// integration — so an empty token could only ever mean the operator
// submitted an empty form, and treating that as "keep what you had" would
// report success for a save that changed nothing.
//
// The token is proven live against GitHub before anything is written, so a
// mistyped or already-revoked token fails here, where the operator can fix
// it, rather than at the next run of every project in the tenant.
func (s *GitHubPATService) Put(ctx context.Context, tenantID, token string) (db.GitHubPATIntegration, error) {
	if strings.TrimSpace(tenantID) == "" {
		return db.GitHubPATIntegration{}, invalidInput("A tenant is required.")
	}
	token = strings.TrimSpace(token)
	if token == "" {
		return db.GitHubPATIntegration{}, invalidInput("Enter a fine-grained GitHub personal access token (github_pat_...).")
	}
	if !ValidGitHubPAT(token) {
		return db.GitHubPATIntegration{}, invalidInput("That does not look like a fine-grained GitHub token. It must begin with github_pat_ — classic tokens (ghp_...) are not accepted, because they carry every permission you hold on every repository you can see.")
	}

	existing, existingErr := s.repo.Get(ctx, tenantID)
	hasExisting := existingErr == nil
	if existingErr != nil && !errors.Is(existingErr, apperr.ErrNotFound) {
		return db.GitHubPATIntegration{}, fmt.Errorf("integrations: GitHubPATService.Put: reading existing: %w", existingErr)
	}

	now := s.now().UTC().Format(time.RFC3339)
	integration := db.GitHubPATIntegration{
		TenantID:  tenantID,
		CreatedAt: now,
		UpdatedAt: now,
	}
	if hasExisting {
		integration.CreatedAt = existing.CreatedAt
	}

	if s.verifier != nil {
		identity, verifyErr := s.verifier.VerifyPAT(ctx, token)
		if verifyErr != nil {
			return db.GitHubPATIntegration{}, verifyErr
		}
		integration.VerifiedLogin = identity.Login
		integration.VerifiedAt = now
		integration.ExpiresAt = identity.ExpiresAt
	}

	sealed, sealErr := s.sealToken(ctx, token)
	if sealErr != nil {
		return db.GitHubPATIntegration{}, fmt.Errorf("integrations: GitHubPATService.Put: %w", sealErr)
	}
	integration.Token = sealed

	if err := s.repo.Put(ctx, integration); err != nil {
		return db.GitHubPATIntegration{}, fmt.Errorf("integrations: GitHubPATService.Put: %w", err)
	}
	return integration, nil
}

func (s *GitHubPATService) sealToken(ctx context.Context, token string) ([]byte, error) {
	sealed, err := s.secrets.Seal(ctx, []byte(token))
	if err != nil {
		return nil, fmt.Errorf("sealing github token: %w", err)
	}
	stored, err := sealed.MarshalBinary()
	if err != nil {
		return nil, fmt.Errorf("serializing sealed github token for storage: %w", err)
	}
	return stored, nil
}

// Get returns the tenant's account-wide GitHub token, or apperr.ErrNotFound
// when none is configured. The returned value carries the sealed bytes; a
// caller building an API response must use HasGitHubToken, never the field.
func (s *GitHubPATService) Get(ctx context.Context, tenantID string) (db.GitHubPATIntegration, error) {
	if strings.TrimSpace(tenantID) == "" {
		return db.GitHubPATIntegration{}, invalidInput("A tenant is required.")
	}
	integration, err := s.repo.Get(ctx, tenantID)
	if err != nil {
		return db.GitHubPATIntegration{}, fmt.Errorf("integrations: GitHubPATService.Get: %w", err)
	}
	return integration, nil
}

// Delete removes the tenant's account-wide GitHub token. Projects that were
// relying on it — those with no token of their own — stop being able to
// snapshot their repository from the next run onward.
func (s *GitHubPATService) Delete(ctx context.Context, tenantID string) error {
	if strings.TrimSpace(tenantID) == "" {
		return invalidInput("A tenant is required.")
	}
	if err := s.repo.Delete(ctx, tenantID); err != nil {
		return fmt.Errorf("integrations: GitHubPATService.Delete: %w", err)
	}
	return nil
}

// HasGitHubPAT reports whether the tenant has an account-wide token a
// project could inherit. "No token configured" is a normal state, not a
// failure, so it is reported as (false, nil) — the caller asking this
// question is deciding whether to *demand* a project token, and a tenant
// with none simply means the demand stands.
//
// This is what internal/projects calls (as its TenantGitHubPATSource) so
// that creating a project stops requiring a token the tenant already
// supplied once.
func (s *GitHubPATService) HasGitHubPAT(ctx context.Context, tenantID string) (bool, error) {
	if strings.TrimSpace(tenantID) == "" {
		return false, nil
	}
	integration, err := s.repo.Get(ctx, tenantID)
	if err != nil {
		if errors.Is(err, apperr.ErrNotFound) {
			return false, nil
		}
		return false, fmt.Errorf("integrations: GitHubPATService.HasGitHubPAT: %w", err)
	}
	return HasGitHubToken(integration), nil
}

// HasGitHubToken reports whether the integration carries a sealed token —
// the only thing a read model may derive from
// db.GitHubPATIntegration.Token. See secrets.Describe and HasAPIKey.
func HasGitHubToken(integration db.GitHubPATIntegration) bool {
	return len(integration.Token) > 0
}

// OpenGitHubPATForRunDispatch recovers the tenant's GitHub token as
// plaintext, for the repository snapshot a run is about to take.
//
// Like OpenAPIKeyForRunDispatch and projects.OpenCredentialsForRunDispatch,
// it is deliberately a package-level function taking a *secrets.Manager
// rather than a method on the service: the API process never builds a
// Manager, so nothing reachable from a route handler can reach plaintext.
// See internal/secrets/doc.go.
//
// An integration with no sealed token returns ("", nil), not an error.
func OpenGitHubPATForRunDispatch(ctx context.Context, mgr *secrets.Manager, integration db.GitHubPATIntegration) (string, error) {
	if len(integration.Token) == 0 {
		return "", nil
	}
	sealed, err := secrets.UnmarshalSealed(integration.Token)
	if err != nil {
		return "", fmt.Errorf("integrations: OpenGitHubPATForRunDispatch: reading sealed token: %w", err)
	}
	plaintext, err := mgr.DecryptForRunDispatch(ctx, sealed)
	if err != nil {
		return "", fmt.Errorf("integrations: OpenGitHubPATForRunDispatch: %w", err)
	}
	return string(plaintext), nil
}
