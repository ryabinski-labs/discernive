package projects_test

import (
	"context"
	"errors"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/projects"
)

// stubTenantPAT stands in for *integrations.GitHubPATService. It records
// every question asked of it, which is how the tests below assert that the
// lookup is skipped when it could not change the answer.
type stubTenantPAT struct {
	has   bool
	err   error
	calls []string
}

func (s *stubTenantPAT) HasGitHubPAT(_ context.Context, tenantID string) (bool, error) {
	s.calls = append(s.calls, tenantID)
	return s.has, s.err
}

const tenantFallbackTestPAT = "github_pat_" + "TENANTFALLBACK0aBcDeFg_" + "HiJkLmNoPqRsTuVwXyZ01234"

func patRepo(token *string) projects.RepoSource {
	return projects.RepoSource{
		Kind:           projects.RepoKindGitHubPAT,
		Value:          "acme/private-repo",
		GitHubRef:      "main",
		GitHubPATToken: token,
	}
}

// The complaint this feature answers: a tenant that configured one GitHub
// token in Settings should not be asked for it again by every project.
func TestCreateProject_TenantTokenSatisfiesAProjectWithNoTokenOfItsOwn(t *testing.T) {
	tenantPAT := &stubTenantPAT{has: true}
	svc, tenantID := newTestServiceWithOptions(t, false, nil, true, projects.WithTenantGitHubPATSource(tenantPAT))

	in := validInput()
	in.Repo = patRepo(nil)

	created, err := svc.CreateProject(context.Background(), tenantID, in)
	require.NoError(t, err)
	require.Equal(t, projects.RepoKindGitHubPAT, created.RepoKind)
	require.Empty(t, created.GitHubPAT, "the project stores no token; it inherits the tenant's at dispatch")
	require.Equal(t, []string{tenantID}, tenantPAT.calls)
}

// And the other half: without a tenant token, the demand stands. A project
// that stored neither its own token nor an inheritable one could never be
// snapshotted, so accepting it would only move the failure to run time.
func TestCreateProject_StillDemandsATokenWhenTheTenantHasNone(t *testing.T) {
	tenantPAT := &stubTenantPAT{has: false}
	svc, tenantID := newTestServiceWithOptions(t, false, nil, true, projects.WithTenantGitHubPATSource(tenantPAT))

	in := validInput()
	in.Repo = patRepo(nil)

	_, err := svc.CreateProject(context.Background(), tenantID, in)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	require.Equal(t, []string{tenantID}, tenantPAT.calls)
}

// A deployment wired without the fallback behaves exactly as it did before
// the tenant-wide token existed, and asks nothing of a source that is not
// there.
func TestCreateProject_WithoutTheFallbackWiredATokenIsStillRequired(t *testing.T) {
	svc, tenantID := newTestService(t)

	in := validInput()
	in.Repo = patRepo(nil)

	_, err := svc.CreateProject(context.Background(), tenantID, in)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

// The override. A project that was given its own token keeps it — that is
// someone having deliberately typed a token into this project's form knowing
// the tenant already had one — and the tenant is not even consulted.
func TestCreateProject_AProjectsOwnTokenWinsAndSkipsTheTenantLookup(t *testing.T) {
	tenantPAT := &stubTenantPAT{has: true}
	svc, tenantID := newTestServiceWithOptions(t, false, nil, true, projects.WithTenantGitHubPATSource(tenantPAT))

	token := tenantFallbackTestPAT
	in := validInput()
	in.Repo = patRepo(&token)

	created, err := svc.CreateProject(context.Background(), tenantID, in)
	require.NoError(t, err)
	require.NotEmpty(t, created.GitHubPAT, "the project's own token is sealed onto the project")
	require.NotContains(t, string(created.GitHubPAT), token)
	require.Empty(t, tenantPAT.calls, "a project that brought its own token has nothing to inherit")
}

// The lookup is a storage read. Putting one in front of every project write
// for the kinds that can never use it — url, local_path, github_app — would
// be a cost paid by the majority of projects for a decision none of them
// make.
func TestCreateProject_TheTenantLookupIsSkippedForKindsThatCannotUseIt(t *testing.T) {
	tenantPAT := &stubTenantPAT{has: true}
	svc, tenantID := newTestServiceWithOptions(t, false, nil, true, projects.WithTenantGitHubPATSource(tenantPAT))

	created, err := svc.CreateProject(context.Background(), tenantID, validInput())
	require.NoError(t, err)
	require.NotEmpty(t, created.ProjectID)
	require.Empty(t, tenantPAT.calls)
}

// A storage failure must not read as "the tenant has no token": that would
// refuse a project the tenant is entitled to create, and blame the operator
// for a setting they had already made.
func TestCreateProject_ATenantLookupFailureIsSurfacedNotTreatedAsAbsence(t *testing.T) {
	tenantPAT := &stubTenantPAT{err: errors.New("dynamodb: unavailable")}
	svc, tenantID := newTestServiceWithOptions(t, false, nil, true, projects.WithTenantGitHubPATSource(tenantPAT))

	in := validInput()
	in.Repo = patRepo(nil)

	_, err := svc.CreateProject(context.Background(), tenantID, in)
	require.Error(t, err)
	require.NotErrorIs(t, err, apperr.ErrInvalidInput)
	require.ErrorContains(t, err, "the tenant's GitHub token")
}

// Switching an existing project onto a github_pat repo is the same decision
// as creating one, and must inherit the same way — otherwise the fallback
// would exist on the New project form and quietly not on the edit form.
func TestUpdateProject_TenantTokenSatisfiesASwitchToGitHubPAT(t *testing.T) {
	tenantPAT := &stubTenantPAT{has: true}
	svc, tenantID := newTestServiceWithOptions(t, false, nil, true, projects.WithTenantGitHubPATSource(tenantPAT))

	created, err := svc.CreateProject(context.Background(), tenantID, validInput())
	require.NoError(t, err)

	repo := patRepo(nil)
	updated, err := svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{Repo: &repo})
	require.NoError(t, err)
	require.Equal(t, projects.RepoKindGitHubPAT, updated.RepoKind)
	require.Empty(t, updated.GitHubPAT)
}

// patRepoClearing is the one request shape that gives up an override: the
// token is absent *and* the giving-up is stated, because absence alone
// already means "leave the stored one alone".
func patRepoClearing() projects.RepoSource {
	repo := patRepo(nil)
	repo.ClearGitHubPATToken = true
	return repo
}

// The way back. A project that was given its own token has to be able to
// stop carrying one, or the override is a door that only opens inward: the
// stored token can be replaced but never surrendered, and rotating the
// account token would silently skip every project that ever overrode it.
func TestUpdateProject_ClearingTheOverrideFallsBackToTheTenantToken(t *testing.T) {
	tenantPAT := &stubTenantPAT{has: true}
	svc, tenantID := newTestServiceWithOptions(t, false, nil, true, projects.WithTenantGitHubPATSource(tenantPAT))

	token := tenantFallbackTestPAT
	in := validInput()
	in.Repo = patRepo(&token)
	created, err := svc.CreateProject(context.Background(), tenantID, in)
	require.NoError(t, err)
	require.NotEmpty(t, created.GitHubPAT)

	repo := patRepoClearing()
	updated, err := svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{Repo: &repo})
	require.NoError(t, err)
	require.Empty(t, updated.GitHubPAT, "the project no longer carries a token of its own")
	require.Equal(t, projects.RepoKindGitHubPAT, updated.RepoKind)
}

// An empty token field is how someone edits a project's ref without
// re-typing a token they cannot read back, so it has to keep meaning "leave
// it alone". This is the test that stops the two from being conflated.
func TestUpdateProject_AnAbsentTokenKeepsTheOverrideRatherThanDroppingIt(t *testing.T) {
	tenantPAT := &stubTenantPAT{has: true}
	svc, tenantID := newTestServiceWithOptions(t, false, nil, true, projects.WithTenantGitHubPATSource(tenantPAT))

	token := tenantFallbackTestPAT
	in := validInput()
	in.Repo = patRepo(&token)
	created, err := svc.CreateProject(context.Background(), tenantID, in)
	require.NoError(t, err)

	repo := patRepo(nil)
	repo.GitHubRef = "release"
	updated, err := svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{Repo: &repo})
	require.NoError(t, err)
	require.Equal(t, "release", updated.GitHubRef)
	require.Equal(t, created.GitHubPAT, updated.GitHubPAT, "the sealed override survives an edit that did not mention it")
}

// Giving up the override when there is nothing to fall back to would leave
// the project unable to snapshot its own repository. The demand for a token
// is reinstated exactly as it is on create, and the stored token stays put
// rather than being dropped by a request that was refused.
func TestUpdateProject_ClearingTheOverrideIsRefusedWithNoTenantTokenToInherit(t *testing.T) {
	tenantPAT := &stubTenantPAT{has: false}
	svc, tenantID := newTestServiceWithOptions(t, false, nil, true, projects.WithTenantGitHubPATSource(tenantPAT))

	token := tenantFallbackTestPAT
	in := validInput()
	in.Repo = patRepo(&token)
	created, err := svc.CreateProject(context.Background(), tenantID, in)
	require.NoError(t, err)

	repo := patRepoClearing()
	_, err = svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{Repo: &repo})
	require.ErrorIs(t, err, apperr.ErrInvalidInput)

	stored, err := svc.GetProject(context.Background(), tenantID, created.ProjectID)
	require.NoError(t, err)
	require.Equal(t, created.GitHubPAT, stored.GitHubPAT, "a refused update leaves the override where it was")
}

// Setting and clearing in one request is not a precedence question to
// resolve quietly — it is a caller that does not know what it wants, and
// guessing either way stores a token nobody asked for or drops one somebody
// just typed.
func TestUpdateProject_SettingAndClearingInOneRequestIsRefused(t *testing.T) {
	tenantPAT := &stubTenantPAT{has: true}
	svc, tenantID := newTestServiceWithOptions(t, false, nil, true, projects.WithTenantGitHubPATSource(tenantPAT))

	created, err := svc.CreateProject(context.Background(), tenantID, validInput())
	require.NoError(t, err)

	token := tenantFallbackTestPAT
	repo := patRepo(&token)
	repo.ClearGitHubPATToken = true
	_, err = svc.UpdateProject(context.Background(), tenantID, created.ProjectID, projects.UpdateInput{Repo: &repo})
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	require.ErrorContains(t, err, "set and clear")
}
