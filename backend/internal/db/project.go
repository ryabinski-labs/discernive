package db

import (
	"context"
	"fmt"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/attributevalue"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// Project is the Project item (§8.5): PK = TENANT#<id>, SK = PROJECT#<id>.
//
// Repo source, Mode B config, and scope preset are the fields
// backend/internal/projects.Service (POST/PATCH /projects) is responsible
// for populating and validating — this struct only carries their storage
// shape. See that package's doc.go for the validation this struct's zero
// values deliberately do not enforce on their own (e.g. an empty
// Credentials is a legitimate "no credential configured" project, not a
// malformed one).
type Project struct {
	TenantID  string `dynamodbav:"tenant_id" json:"tenant_id"`
	ProjectID string `dynamodbav:"project_id" json:"project_id"`
	Name      string `dynamodbav:"name" json:"name"`

	// Repo is the project's repo source value — a git URL or a local
	// filesystem path, per RepoKind ("url" or "local_path"). The repo is
	// always cloned for comprehension/static analysis (PRD §7.2) even when
	// RunKind (below) is Mode B, so this is unconditional, unlike BaseURL.
	Repo     string `dynamodbav:"repo" json:"repo"`
	RepoKind string `dynamodbav:"repo_kind,omitempty" json:"repo_kind,omitempty"`
	// GitHub App repository identity is immutable and must be used instead of
	// a mutable owner/name string when RepoKind is "github_app".
	GitHubInstallationID string `dynamodbav:"github_installation_id,omitempty" json:"github_installation_id,omitempty"`
	GitHubRepositoryID   int64  `dynamodbav:"github_repository_id,omitempty" json:"github_repository_id,omitempty"`
	GitHubRef            string `dynamodbav:"github_ref,omitempty" json:"github_ref,omitempty"`
	// GitHubPAT is the envelope-encrypted fine-grained PAT for RepoKind
	// "github_pat". It is intentionally excluded from normal JSON just like
	// project credentials.
	GitHubPAT []byte `dynamodbav:"github_pat,omitempty" json:"-"`

	WeightingProfile string `dynamodbav:"weighting_profile,omitempty" json:"weighting_profile,omitempty"`

	// Mode B config (PRD §7.2): a deployed URL, an optional sealed
	// credential bundle, and a mandatory non-production attestation. Mode A
	// (spin up from repo) is M2 and not implemented by this milestone —
	// every project in this run is Mode B.
	BaseURL string `dynamodbav:"base_url" json:"base_url"`

	// APIBaseURL is where the product's HTTP API is actually served, when
	// that is a different origin from BaseURL. Optional and empty by
	// default: a product whose API lives under its own base URL needs
	// nothing here.
	//
	// It exists because a single-page app's CDN answers *any* unknown path
	// with the SPA shell, 200 and text/html. So an API request aimed at the
	// wrong origin does not fail — it succeeds, with the wrong body — and
	// the runner cannot tell "this endpoint does not exist" from "this
	// endpoint is somewhere else". Run dd0d91df (2026-08-13) lost every one
	// of its 44 api:* capabilities that way, and the run reported them as 44
	// separately-worded blocks rather than one missing setting (issue #150).
	//
	// Same-origin remains the default and the common case; this is a second
	// permitted origin, not a replacement for BaseURL, and it is subject to
	// the identical target-environment attestation rules.
	APIBaseURL string `dynamodbav:"api_base_url,omitempty" json:"api_base_url,omitempty"`

	// AllowedOrigins is every origin this project's capabilities may be
	// probed at, beyond BaseURL and APIBaseURL. It is the authorization
	// boundary for Capability.Origin: a capability may name an origin, but
	// only the operator may authorize one, and every entry here passes the
	// same safety.Checker.CheckHostname gate BaseURL does.
	//
	// Two origins was enough for a product whose API lives on its own host.
	// It is not enough for a product that is several services: Example runs
	// a web app, a mailbox, a discovery service, a relay and a blog on five
	// origins, so run e315b7bb probed three of them at the wrong host and
	// reported the results as findings about the product. Issue #150 fixed
	// this once by adding APIBaseURL; the same bug returns at three.
	//
	// Empty is the common case and changes nothing: a single-origin product
	// keeps probing BaseURL for everything. See
	// docs/adr/0051-a-capability-is-served-somewhere-in-particular.md.
	AllowedOrigins []string `dynamodbav:"allowed_origins,omitempty" json:"allowed_origins,omitempty"`

	// Credentials holds the storage bytes of a secrets.Sealed value (see
	// secrets.Sealed.MarshalBinary / secrets.UnmarshalSealed) — never
	// plaintext, never a live secrets.Sealed. json:"-" is defence in depth
	// per internal/secrets/readmodel.go's doc comment: the read path
	// (GET/PATCH response) must build its response from secrets.Describe,
	// never from this field directly, but a field that can't marshal to
	// JSON at all is a second independent guarantee against that mistake.
	Credentials []byte `dynamodbav:"credentials,omitempty" json:"-"`

	NonProductionAttestation bool   `dynamodbav:"non_production_attestation" json:"non_production_attestation"`
	TargetEnvironment        string `dynamodbav:"target_environment,omitempty" json:"target_environment,omitempty"`
	ProductionAuthorization  bool   `dynamodbav:"production_authorization,omitempty" json:"production_authorization,omitempty"`
	AttestedAt               string `dynamodbav:"attested_at,omitempty" json:"attested_at,omitempty"`

	// Scope preset (PRD FR-8.1): ScopePreset names the preset the caller
	// selected ("quick" or "standard"); the three fields after it are the
	// values that preset materialized onto this project at the time it was
	// applied — see internal/projects.scopeLimits. Storing the resolved
	// numbers (not just the preset name) means a later change to the
	// preset's provisional defaults never silently reinterprets an
	// already-created project's budget.
	ScopePreset    string  `dynamodbav:"scope_preset" json:"scope_preset"`
	MaxBudgetUsd   float64 `dynamodbav:"max_budget_usd" json:"max_budget_usd"`
	MaxTurns       int     `dynamodbav:"max_turns" json:"max_turns"`
	TimeboxMinutes int     `dynamodbav:"timebox_minutes" json:"timebox_minutes"`

	CreatedAt string `dynamodbav:"created_at" json:"created_at"`
	UpdatedAt string `dynamodbav:"updated_at,omitempty" json:"updated_at,omitempty"`

	PK string `dynamodbav:"PK" json:"-"`
	SK string `dynamodbav:"SK" json:"-"`
}

// PutProject creates or replaces a project under its owning tenant.
func (c *Client) PutProject(ctx context.Context, p Project) error {
	if p.TenantID == "" || p.ProjectID == "" {
		return fmt.Errorf("db: PutProject: %w: tenant_id and project_id are required", apperr.ErrInvalidInput)
	}
	p.PK = tenantPK(p.TenantID)
	p.SK = projectSK(p.ProjectID)

	item, err := attributevalue.MarshalMap(p)
	if err != nil {
		return fmt.Errorf("db: PutProject: marshaling %s: %w", p.ProjectID, err)
	}

	if _, err := c.ddb.PutItem(ctx, &dynamodb.PutItemInput{
		TableName: aws.String(c.tableName),
		Item:      item,
	}); err != nil {
		return fmt.Errorf("db: PutProject %s: %w", p.ProjectID, err)
	}
	return nil
}

// GetProject fetches a project by tenant and project id. Returns
// apperr.ErrNotFound if no such project exists.
func (c *Client) GetProject(ctx context.Context, tenantID, projectID string) (Project, error) {
	out, err := c.ddb.GetItem(ctx, &dynamodb.GetItemInput{
		TableName: aws.String(c.tableName),
		Key:       keyMap(tenantPK(tenantID), projectSK(projectID)),
	})
	if err != nil {
		return Project{}, fmt.Errorf("db: GetProject %s: %w", projectID, err)
	}
	if out.Item == nil {
		return Project{}, fmt.Errorf("db: GetProject %s: %w", projectID, apperr.ErrNotFound)
	}

	var p Project
	if err := attributevalue.UnmarshalMap(out.Item, &p); err != nil {
		return Project{}, fmt.Errorf("db: GetProject %s: unmarshaling: %w", projectID, err)
	}
	return p, nil
}

// ListProjectsByTenant returns every project belonging to a tenant.
func (c *Client) ListProjectsByTenant(ctx context.Context, tenantID string) ([]Project, error) {
	items, err := c.queryByPrefix(ctx, tenantPK(tenantID), prefixProject)
	if err != nil {
		return nil, fmt.Errorf("db: ListProjectsByTenant %s: %w", tenantID, err)
	}

	projects := make([]Project, 0, len(items))
	for _, item := range items {
		var p Project
		if err := attributevalue.UnmarshalMap(item, &p); err != nil {
			return nil, fmt.Errorf("db: ListProjectsByTenant %s: unmarshaling: %w", tenantID, err)
		}
		projects = append(projects, p)
	}
	return projects, nil
}
