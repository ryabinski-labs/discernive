package projects_test

import (
	"context"
	"errors"
	"net"
	"net/url"
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/dbtest"
	"github.com/ryabinski-labs/discernive/backend/internal/projects"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
	"github.com/ryabinski-labs/discernive/backend/internal/safety"
	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
)

const defaultProjectsTestEndpoint = "http://localhost:21584"

// newTestService skips (not fails) when DynamoDB Local isn't reachable, per
// docs/CONVENTIONS.md, and otherwise returns a projects.Service wired
// exactly as cmd/api's wireProjects does, plus a fresh tenant id.
func newTestService(t *testing.T) (*projects.Service, string) {
	return newTestServiceWithPolicy(t, false, nil)
}

func newTestServiceWithPolicy(t *testing.T, productionEnabled bool, allowedHosts []string) (*projects.Service, string) {
	return newTestServiceWithURLRepoSources(t, productionEnabled, allowedHosts, true)
}

func newTestServiceWithURLRepoSources(t *testing.T, productionEnabled bool, allowedHosts []string, allowURLRepoSources bool) (*projects.Service, string) {
	return newTestServiceWithOptions(t, productionEnabled, allowedHosts, allowURLRepoSources)
}

func newTestServiceWithOptions(t *testing.T, productionEnabled bool, allowedHosts []string, allowURLRepoSources bool, opts ...projects.Option) (*projects.Service, string) {
	t.Helper()

	endpoint := os.Getenv("DYNAMODB_ENDPOINT")
	if endpoint == "" {
		endpoint = defaultProjectsTestEndpoint
	}
	if u, err := url.Parse(endpoint); err == nil && u.Host != "" {
		conn, dialErr := net.DialTimeout("tcp", u.Host, 750*time.Millisecond)
		if dialErr != nil {
			t.Skipf("SKIP: DynamoDB Local not available at %s (start it with `make up`, or set DYNAMODB_ENDPOINT): %v", endpoint, dialErr)
		}
		_ = conn.Close()
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	dbClient, err := db.NewClient(ctx, db.Config{
		TableName: dbtest.TableName(), Region: "us-east-1", Endpoint: endpoint,
		AccessKeyID: "local", SecretAccessKey: "local",
	})
	require.NoError(t, err)
	if err := dbClient.EnsureTable(ctx); err != nil {
		t.Skipf("SKIP: DynamoDB Local not available at %s: %v", endpoint, err)
	}

	rules, err := safety.DefaultRules()
	require.NoError(t, err)
	checker, err := safety.NewChecker(rules)
	require.NoError(t, err)

	keyProvider, err := secrets.NewLocalKeyProvider([]byte("projects-svc-test-master-key-32b"))
	require.NoError(t, err)
	mgr, err := secrets.NewManager(keyProvider)
	require.NoError(t, err)

	policy, err := projects.NewProductionTargetPolicy(productionEnabled, allowedHosts, false)
	require.NoError(t, err)
	options := []projects.Option{
		projects.WithProductionTargetPolicy(policy),
		projects.WithURLRepoSourcesAllowed(allowURLRepoSources),
	}
	options = append(options, opts...)
	svc := projects.NewService(
		repository.NewProjectRepository(dbClient),
		checker,
		mgr,
		options...,
	)
	return svc, "projects-svc-test-tenant"
}

func validInput() projects.CreateInput {
	return projects.CreateInput{
		Name:                     "Sample Target API",
		Repo:                     projects.RepoSource{Kind: projects.RepoKindURL, Value: "https://example.test/acme/sample-target-api"},
		BaseURL:                  "http://target-api:7102",
		NonProductionAttestation: true,
		ScopePreset:              projects.ScopePresetQuick,
	}
}

type githubAuthorizer struct {
	err   error
	calls []string
}

func (a *githubAuthorizer) AuthorizeRepository(_ context.Context, tenantID, installationID string, repositoryID int64, fullName string) error {
	a.calls = append(a.calls, tenantID+"/"+installationID+"/"+strconv.FormatInt(repositoryID, 10)+"/"+fullName)
	return a.err
}

func TestGitHubAppRepoSourceRequiresIdentityAndAuthorizedRepository(t *testing.T) {
	githubInput := validInput()
	githubInput.Repo = projects.RepoSource{Kind: projects.RepoKindGitHubApp, Value: "acme/private", GitHubInstallationID: "12", GitHubRepositoryID: 99, GitHubRef: "main"}

	withoutAuthorizer, tenantID := newTestServiceWithOptions(t, false, nil, true)
	_, err := withoutAuthorizer.CreateProject(context.Background(), tenantID, githubInput)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)

	for _, invalid := range []projects.RepoSource{
		{Kind: projects.RepoKindGitHubApp, Value: "acme/private", GitHubRepositoryID: 99, GitHubRef: "main"},
		{Kind: projects.RepoKindGitHubApp, Value: "acme/private", GitHubInstallationID: "12", GitHubRef: "main"},
		{Kind: projects.RepoKindGitHubApp, Value: "acme/private", GitHubInstallationID: "12", GitHubRepositoryID: 99},
	} {
		input := githubInput
		input.Repo = invalid
		_, err := withoutAuthorizer.CreateProject(context.Background(), tenantID, input)
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	}

	denied := &githubAuthorizer{err: errors.New("repository not installed")}
	withDeniedAuthorizer, tenantID := newTestServiceWithOptions(t, false, nil, true, projects.WithGitHubRepositoryAuthorizer(denied))
	_, err = withDeniedAuthorizer.CreateProject(context.Background(), tenantID, githubInput)
	require.ErrorContains(t, err, "authorizing GitHub repository")
	require.Equal(t, []string{tenantID + "/12/99/acme/private"}, denied.calls)

	allowed := &githubAuthorizer{}
	withAuthorizer, tenantID := newTestServiceWithOptions(t, false, nil, true, projects.WithGitHubRepositoryAuthorizer(allowed))
	created, err := withAuthorizer.CreateProject(context.Background(), tenantID, githubInput)
	require.NoError(t, err)
	require.Equal(t, "12", created.GitHubInstallationID)
	require.Equal(t, int64(99), created.GitHubRepositoryID)
	require.Equal(t, "main", created.GitHubRef)
}

func TestGitHubPATRepoSourceSealsTokenAndPreservesItOnlyWhenOmittedOnPatch(t *testing.T) {
	svc, tenantID := newTestService(t)
	token := "github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789"
	in := validInput()
	in.Repo = projects.RepoSource{Kind: projects.RepoKindGitHubPAT, Value: "acme/private-repo", GitHubRef: "main", GitHubPATToken: &token}

	created, err := svc.CreateProject(context.Background(), tenantID, in)
	require.NoError(t, err)
	require.NotEmpty(t, created.GitHubPAT)
	require.NotContains(t, string(created.GitHubPAT), token)
	require.Empty(t, created.GitHubInstallationID)
	require.Zero(t, created.GitHubRepositoryID)

	refOnly := projects.RepoSource{Kind: projects.RepoKindGitHubPAT, Value: "acme/private-repo", GitHubRef: "release"}
	updated, err := svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{Repo: &refOnly})
	require.NoError(t, err)
	require.Equal(t, created.GitHubPAT, updated.GitHubPAT, "an omitted PAT must preserve the sealed value")

	empty := ""
	refOnly.GitHubPATToken = &empty
	_, err = svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{Repo: &refOnly})
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	require.NotContains(t, err.Error(), token)

	for _, invalid := range []projects.RepoSource{
		{Kind: projects.RepoKindGitHubPAT, Value: "acme", GitHubRef: "main", GitHubPATToken: &token},
		{Kind: projects.RepoKindGitHubPAT, Value: "acme/repo", GitHubRef: "", GitHubPATToken: &token},
		{Kind: projects.RepoKindGitHubPAT, Value: "acme/repo", GitHubRef: "main"},
		{Kind: projects.RepoKindGitHubPAT, Value: "acme/repo", GitHubRef: "main", GitHubPATToken: strPtr("")},
		{Kind: projects.RepoKindGitHubPAT, Value: "acme/repo", GitHubRef: "main", GitHubPATToken: strPtr("github_pat_has whitespace")},
		{Kind: projects.RepoKindGitHubPAT, Value: "acme/repo", GitHubRef: "main", GitHubPATToken: strPtr("ghp_not_a_fine_grained_pat")},
	} {
		bad := validInput()
		bad.Repo = invalid
		_, err := svc.CreateProject(context.Background(), tenantID, bad)
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	}
}

func TestSwitchingRepoKindClearsGitHubSourceIdentityAndPAT(t *testing.T) {
	svc, tenantID := newTestService(t)
	token := "github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789"
	in := validInput()
	in.Repo = projects.RepoSource{Kind: projects.RepoKindGitHubPAT, Value: "acme/private-repo", GitHubRef: "main", GitHubPATToken: &token}
	created, err := svc.CreateProject(context.Background(), tenantID, in)
	require.NoError(t, err)

	local := projects.RepoSource{Kind: projects.RepoKindLocalPath, Value: "/repos/private-repo"}
	updated, err := svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{Repo: &local})
	require.NoError(t, err)
	require.Empty(t, updated.GitHubPAT)
	require.Empty(t, updated.GitHubInstallationID)
	require.Zero(t, updated.GitHubRepositoryID)
	require.Empty(t, updated.GitHubRef)
}

func TestCreateProject_MissingRepoSourceIsInvalidInput(t *testing.T) {
	svc, tenantID := newTestService(t)
	in := validInput()
	in.Repo = projects.RepoSource{}

	_, err := svc.CreateProject(context.Background(), tenantID, in)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

func TestCreateProject_LocalPathRepoSourceAccepted(t *testing.T) {
	svc, tenantID := newTestService(t)
	in := validInput()
	in.Repo = projects.RepoSource{Kind: projects.RepoKindLocalPath, Value: "/repos/sample-target-api"}

	p, err := svc.CreateProject(context.Background(), tenantID, in)
	require.NoError(t, err)
	require.Equal(t, projects.RepoKindLocalPath, p.RepoKind)
	require.Equal(t, "/repos/sample-target-api", p.Repo)
}

func TestCreateProject_URLRepoSourceIsRefusedWhenDisabled(t *testing.T) {
	svc, tenantID := newTestServiceWithURLRepoSources(t, false, nil, false)

	_, err := svc.CreateProject(context.Background(), tenantID, validInput())

	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	require.ErrorContains(t, err, "repo.url is not available")
}

func TestUpdateProject_URLRepoSourceIsRefusedWhenDisabled(t *testing.T) {
	svc, tenantID := newTestServiceWithURLRepoSources(t, false, nil, false)
	in := validInput()
	in.Repo = projects.RepoSource{Kind: projects.RepoKindLocalPath, Value: "/repos/sample-target-api"}
	created, err := svc.CreateProject(context.Background(), tenantID, in)
	require.NoError(t, err)

	urlSource := projects.RepoSource{Kind: projects.RepoKindURL, Value: "https://example.test/acme/sample-target-api"}
	_, err = svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{Repo: &urlSource})

	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	require.ErrorContains(t, err, "repo.url is not available")
}

func TestURLRepoSourcePolicyPermitsOnlyAnExactProductionURL(t *testing.T) {
	policy := projects.NewURLRepoSourcePolicy(false, []string{"https://github.com/example-org/example-math"})
	svc, tenantID := newTestServiceWithOptions(t, false, nil, false, projects.WithURLRepoSourcePolicy(policy))

	in := validInput()
	in.Repo = projects.RepoSource{Kind: projects.RepoKindURL, Value: "https://github.com/example-org/example-math"}
	p, err := svc.CreateProject(context.Background(), tenantID, in)
	require.NoError(t, err)
	require.Equal(t, in.Repo.Value, p.Repo)

	in.Repo.Value = "https://github.com/ryabinski-labs/other"
	_, err = svc.CreateProject(context.Background(), tenantID, in)
	require.ErrorContains(t, err, "repo.url is not available")
}

func TestProductionTargetPolicyAllowsPublicHostsButRefusesPrivateDestinations(t *testing.T) {
	policy, err := projects.NewProductionTargetPolicy(true, []string{"127.0.0.1"}, true)
	require.NoError(t, err)
	svc, tenantID := newTestServiceWithOptions(t, false, nil, true, projects.WithProductionTargetPolicy(policy))

	in := validInput()
	in.BaseURL = "https://8.8.8.8"
	in.TargetEnvironment = projects.TargetEnvironmentProduction
	in.ProductionAuthorization = true
	in.NonProductionAttestation = false
	_, err = svc.CreateProject(context.Background(), tenantID, in)
	require.NoError(t, err)

	in.BaseURL = "http://127.0.0.1:8080"
	_, err = svc.CreateProject(context.Background(), tenantID, in)
	require.ErrorIs(t, err, apperr.ErrProductionTargetNotAuthorized)
}

func TestCreateProject_UnknownScopePresetIsInvalidInput(t *testing.T) {
	svc, tenantID := newTestService(t)
	in := validInput()
	in.ScopePreset = "deep" // named in the PRD, not implemented this milestone

	_, err := svc.CreateProject(context.Background(), tenantID, in)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

func TestCreateProject_EmptyScopePresetDefaultsToStandard(t *testing.T) {
	svc, tenantID := newTestService(t)
	in := validInput()
	in.ScopePreset = ""

	p, err := svc.CreateProject(context.Background(), tenantID, in)
	require.NoError(t, err)
	require.Equal(t, projects.ScopePresetStandard, p.ScopePreset)
	require.InDelta(t, 8.00, p.MaxBudgetUsd, 0.0001)
	require.Equal(t, 400, p.MaxTurns)
	require.Equal(t, 90, p.TimeboxMinutes)
}

func TestUpdateProject_ClearAndReplaceCredentials(t *testing.T) {
	svc, tenantID := newTestService(t)
	in := validInput()
	in.Credentials = map[string]string{"API_TOKEN": "sk_test_first_value"}

	created, err := svc.CreateProject(context.Background(), tenantID, in)
	require.NoError(t, err)
	require.True(t, projects.HasCredentials(created))

	// Replace with a different credential set.
	replacement := map[string]string{"API_TOKEN": "sk_test_second_value"}
	updated, err := svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{
		Credentials: &replacement,
	})
	require.NoError(t, err)
	require.True(t, projects.HasCredentials(updated))

	// Clear it entirely with an explicit empty map.
	empty := map[string]string{}
	cleared, err := svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{
		Credentials: &empty,
	})
	require.NoError(t, err)
	require.False(t, projects.HasCredentials(cleared))
}

func TestUpdateProject_OmittedCredentialsFieldLeavesExistingUntouched(t *testing.T) {
	svc, tenantID := newTestService(t)
	in := validInput()
	in.Credentials = map[string]string{"API_TOKEN": "sk_test_value"}

	created, err := svc.CreateProject(context.Background(), tenantID, in)
	require.NoError(t, err)

	updated, err := svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{
		Name: strPtr("renamed"),
	})
	require.NoError(t, err)
	require.True(t, projects.HasCredentials(updated), "a patch that doesn't mention credentials must not clear them")
}

func TestGetProject_CrossTenantIsNotFound(t *testing.T) {
	svc, tenantID := newTestService(t)
	created, err := svc.CreateProject(context.Background(), tenantID, validInput())
	require.NoError(t, err)

	_, err = svc.GetProject(context.Background(), "a-different-tenant", created.ProjectID)
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

func TestGetProject_HappyPath(t *testing.T) {
	svc, tenantID := newTestService(t)
	created, err := svc.CreateProject(context.Background(), tenantID, validInput())
	require.NoError(t, err)

	got, err := svc.GetProject(context.Background(), tenantID, created.ProjectID)
	require.NoError(t, err)
	require.Equal(t, created.ProjectID, got.ProjectID)
	require.Equal(t, created.Name, got.Name)
}

func TestGetProject_UnknownIDIsNotFound(t *testing.T) {
	svc, tenantID := newTestService(t)
	_, err := svc.GetProject(context.Background(), tenantID, "project-does-not-exist-"+tenantID)
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

func TestListProjects_ReturnsOnlyThisTenantsProjects(t *testing.T) {
	svc, tenantID := newTestService(t)
	otherTenant := tenantID + "-other"

	created, err := svc.CreateProject(context.Background(), tenantID, validInput())
	require.NoError(t, err)
	_, err = svc.CreateProject(context.Background(), otherTenant, validInput())
	require.NoError(t, err)

	list, err := svc.ListProjects(context.Background(), tenantID)
	require.NoError(t, err)
	require.NotEmpty(t, list)
	for _, p := range list {
		require.Equal(t, tenantID, p.TenantID)
	}
	found := false
	for _, p := range list {
		if p.ProjectID == created.ProjectID {
			found = true
		}
	}
	require.True(t, found, "the just-created project must appear in this tenant's list")
}

func TestListProjects_UnknownTenantReturnsEmptyNotError(t *testing.T) {
	svc, _ := newTestService(t)
	list, err := svc.ListProjects(context.Background(), "tenant-with-no-projects-at-all")
	require.NoError(t, err)
	require.Empty(t, list)
}

func TestCreateProject_MissingTenantIsInvalidInput(t *testing.T) {
	svc, _ := newTestService(t)
	_, err := svc.CreateProject(context.Background(), "", validInput())
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

func TestCreateProject_MissingNameIsInvalidInput(t *testing.T) {
	svc, tenantID := newTestService(t)
	in := validInput()
	in.Name = "   "
	_, err := svc.CreateProject(context.Background(), tenantID, in)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

func TestCreateProject_MissingBaseURLIsInvalidInput(t *testing.T) {
	svc, tenantID := newTestService(t)
	in := validInput()
	in.BaseURL = ""
	_, err := svc.CreateProject(context.Background(), tenantID, in)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

func TestCreateProject_AttestationFalseIsRefused(t *testing.T) {
	svc, tenantID := newTestService(t)
	in := validInput()
	in.NonProductionAttestation = false
	_, err := svc.CreateProject(context.Background(), tenantID, in)
	require.ErrorIs(t, err, apperr.ErrAttestationRequired)
}

func TestCreateProject_ProductionHostnameIsRefused(t *testing.T) {
	svc, tenantID := newTestService(t)
	in := validInput()
	in.BaseURL = "https://acme.com"
	_, err := svc.CreateProject(context.Background(), tenantID, in)
	require.Error(t, err)
	require.NotErrorIs(t, err, apperr.ErrAttestationRequired)
}

func TestCreateProject_ExplicitlyAuthorizedProductionHostIsAccepted(t *testing.T) {
	svc, tenantID := newTestServiceWithPolicy(t, true, []string{"app.acme.test"})
	in := validInput()
	in.BaseURL = "https://app.acme.test"
	in.TargetEnvironment = projects.TargetEnvironmentProduction
	in.NonProductionAttestation = false
	in.ProductionAuthorization = true

	p, err := svc.CreateProject(context.Background(), tenantID, in)
	require.NoError(t, err)
	require.Equal(t, projects.TargetEnvironmentProduction, p.TargetEnvironment)
	require.True(t, p.ProductionAuthorization)
}

func TestCreateProject_ProductionHostMustMatchExactAllowlist(t *testing.T) {
	svc, tenantID := newTestServiceWithPolicy(t, true, []string{"app.acme.test"})
	in := validInput()
	in.BaseURL = "https://api.acme.test"
	in.TargetEnvironment = projects.TargetEnvironmentProduction
	in.NonProductionAttestation = false
	in.ProductionAuthorization = true

	_, err := svc.CreateProject(context.Background(), tenantID, in)
	require.ErrorIs(t, err, apperr.ErrProductionTargetNotAuthorized)
}

func TestNewProductionTargetPolicyRejectsMalformedHost(t *testing.T) {
	_, err := projects.NewProductionTargetPolicy(true, []string{"https://"}, false)

	require.ErrorContains(t, err, "invalid allowed production host")
}

func TestCreateProject_MissingRepoValueIsInvalidInput(t *testing.T) {
	svc, tenantID := newTestService(t)
	in := validInput()
	in.Repo = projects.RepoSource{Kind: projects.RepoKindURL, Value: "   "}
	_, err := svc.CreateProject(context.Background(), tenantID, in)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

func TestUpdateProject_UnknownProjectIsNotFound(t *testing.T) {
	svc, tenantID := newTestService(t)
	_, err := svc.UpdateProject(context.Background(), tenantID, "project-does-not-exist", projects.UpdateInput{Name: strPtr("x")})
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

func TestUpdateProject_EmptyNameIsInvalidInput(t *testing.T) {
	svc, tenantID := newTestService(t)
	created, err := svc.CreateProject(context.Background(), tenantID, validInput())
	require.NoError(t, err)

	_, err = svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{Name: strPtr("   ")})
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

func TestUpdateProject_EmptyBaseURLIsInvalidInput(t *testing.T) {
	svc, tenantID := newTestService(t)
	created, err := svc.CreateProject(context.Background(), tenantID, validInput())
	require.NoError(t, err)

	_, err = svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{BaseURL: strPtr("   ")})
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

func TestUpdateProject_CannotUnattest(t *testing.T) {
	svc, tenantID := newTestService(t)
	created, err := svc.CreateProject(context.Background(), tenantID, validInput())
	require.NoError(t, err)

	unattest := false
	_, err = svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{NonProductionAttestation: &unattest})
	require.ErrorIs(t, err, apperr.ErrAttestationRequired)
}

func TestUpdateProject_CannotPatchToProductionHostname(t *testing.T) {
	svc, tenantID := newTestService(t)
	created, err := svc.CreateProject(context.Background(), tenantID, validInput())
	require.NoError(t, err)

	_, err = svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{BaseURL: strPtr("https://acme.com")})
	require.Error(t, err)
}

func TestUpdateProject_ChangesRepoAndScopePreset(t *testing.T) {
	svc, tenantID := newTestService(t)
	created, err := svc.CreateProject(context.Background(), tenantID, validInput())
	require.NoError(t, err)

	newRepo := projects.RepoSource{Kind: projects.RepoKindLocalPath, Value: "/repos/other"}
	newPreset := projects.ScopePresetStandard
	updated, err := svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{
		Repo:        &newRepo,
		ScopePreset: &newPreset,
	})
	require.NoError(t, err)
	require.Equal(t, projects.RepoKindLocalPath, updated.RepoKind)
	require.Equal(t, "/repos/other", updated.Repo)
	require.Equal(t, projects.ScopePresetStandard, updated.ScopePreset)
	require.InDelta(t, 8.00, updated.MaxBudgetUsd, 0.0001)
}

func TestUpdateProject_InvalidRepoPatchIsInvalidInput(t *testing.T) {
	svc, tenantID := newTestService(t)
	created, err := svc.CreateProject(context.Background(), tenantID, validInput())
	require.NoError(t, err)

	badRepo := projects.RepoSource{Kind: "carrier-pigeon", Value: "x"}
	_, err = svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{Repo: &badRepo})
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

func TestUpdateProject_InvalidScopePresetIsInvalidInput(t *testing.T) {
	svc, tenantID := newTestService(t)
	created, err := svc.CreateProject(context.Background(), tenantID, validInput())
	require.NoError(t, err)

	bad := "deep"
	_, err = svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{ScopePreset: &bad})
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

func strPtr(s string) *string { return &s }

// --- api_base_url (issue #150) ---------------------------------------------
//
// A product whose HTTP API is served from its own origin was untestable: an
// SPA's CDN answers any unknown path with 200 and the HTML shell, so a request
// aimed at the wrong origin succeeds with the wrong *body* rather than failing,
// and the runner cannot tell "no such endpoint" from "wrong origin". Run
// dd0d91df (2026-08-13) lost 44 api:* capabilities to this.
//
// The setting is a second permitted egress origin, so the invariant these
// tests defend is parity: whatever base_url is allowed to be, api_base_url is
// allowed to be, and whatever base_url is refused, api_base_url is refused.
// Parity rather than a hardcoded list of bad hosts, because the actual policy
// is deployment-configured (safety rules plus the production allowlist) — a
// test naming specific hosts would pass or fail for reasons unrelated to this
// field the moment those rules change.

func TestCreateProject_APIBaseURLIsOptionalAndDefaultsToSameOrigin(t *testing.T) {
	svc, tenantID := newTestService(t)

	p, err := svc.CreateProject(context.Background(), tenantID, validInput())
	require.NoError(t, err)
	require.Empty(t, p.APIBaseURL, "same-origin must stay the default; an unset API origin is not an error")
}

func TestCreateProject_APIBaseURLIsStoredWhenValid(t *testing.T) {
	svc, tenantID := newTestService(t)
	in := validInput()
	in.APIBaseURL = "http://target-api:7102/api"

	p, err := svc.CreateProject(context.Background(), tenantID, in)
	require.NoError(t, err)
	require.Equal(t, "http://target-api:7102/api", p.APIBaseURL)
}

// The one that matters: the second origin must clear the same gate as the
// first. If it ever stops doing so, this field becomes a way to aim a run at a
// host the operator's policy exists to refuse, reachable by anyone who can set
// only api_base_url.
func TestCreateProject_APIBaseURLClearsTheSameGateAsBaseURL(t *testing.T) {
	for _, target := range []string{
		"http://169.254.169.254/latest/meta-data/",
		"http://localhost:8080",
		"http://127.0.0.1:9200",
		"http://[::1]:8080",
		"https://example.test/api",
		"not a url",
		"ftp://files.example.test",
	} {
		t.Run(target, func(t *testing.T) {
			svcBase, tenantBase := newTestService(t)
			inBase := validInput()
			inBase.BaseURL = target
			_, errBase := svcBase.CreateProject(context.Background(), tenantBase, inBase)

			svcAPI, tenantAPI := newTestService(t)
			inAPI := validInput()
			inAPI.APIBaseURL = target
			_, errAPI := svcAPI.CreateProject(context.Background(), tenantAPI, inAPI)

			require.Equal(t, errBase != nil, errAPI != nil,
				"api_base_url %q must be accepted or refused exactly as base_url is (base_url err: %v, api_base_url err: %v)",
				target, errBase, errAPI)
		})
	}
}

// The production allowlist is the sharpest edge of that gate, so it gets its
// own test rather than relying on the parity table above to happen to cover it.
func TestCreateProject_APIBaseURLIsSubjectToTheProductionAllowlist(t *testing.T) {
	policy, err := projects.NewProductionTargetPolicy(true, []string{"allowed.example.test"}, false)
	require.NoError(t, err)
	svc, tenantID := newTestServiceWithOptions(t, false, nil, true, projects.WithProductionTargetPolicy(policy))

	in := validInput()
	in.BaseURL = "https://allowed.example.test"
	in.TargetEnvironment = projects.TargetEnvironmentProduction
	in.ProductionAuthorization = true
	in.NonProductionAttestation = false
	in.APIBaseURL = "https://not-allowed.example.test"

	_, err = svc.CreateProject(context.Background(), tenantID, in)
	require.ErrorIs(t, err, apperr.ErrProductionTargetNotAuthorized,
		"an allowlisted web origin must not smuggle in a non-allowlisted API origin")
}

func TestUpdateProject_APIBaseURLCanBeSetAndCleared(t *testing.T) {
	svc, tenantID := newTestService(t)
	created, err := svc.CreateProject(context.Background(), tenantID, validInput())
	require.NoError(t, err)

	set := "http://target-api:7102/api"
	updated, err := svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{APIBaseURL: &set})
	require.NoError(t, err)
	require.Equal(t, set, updated.APIBaseURL)

	cleared := ""
	back, err := svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{APIBaseURL: &cleared})
	require.NoError(t, err)
	require.Empty(t, back.APIBaseURL, "clearing must return the project to same-origin, not leave the old value stored")
}

// A patch that never mentions api_base_url can still invalidate it, by moving
// the project to production. The stored origin has to be re-checked against the
// new settings rather than grandfathered in under the old ones.
func TestUpdateProject_StoredAPIBaseURLIsRevalidatedWhenTheTargetBecomesProduction(t *testing.T) {
	policy, err := projects.NewProductionTargetPolicy(true, []string{"allowed.example.test"}, false)
	require.NoError(t, err)
	svc, tenantID := newTestServiceWithOptions(t, false, nil, true, projects.WithProductionTargetPolicy(policy))

	in := validInput()
	in.BaseURL = "https://allowed.example.test"
	in.APIBaseURL = "https://not-allowed.example.test"
	created, err := svc.CreateProject(context.Background(), tenantID, in)
	require.NoError(t, err)

	production := projects.TargetEnvironmentProduction
	authorized := true
	attestation := false
	_, err = svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{
		TargetEnvironment:        &production,
		ProductionAuthorization:  &authorized,
		NonProductionAttestation: &attestation,
	})
	require.ErrorIs(t, err, apperr.ErrProductionTargetNotAuthorized,
		"an API origin permissible for a non-production target must not survive the move to production unchecked")
}
