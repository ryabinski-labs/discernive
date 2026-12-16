package runs

import (
	"context"
	"errors"
	"io"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
)

const (
	tenantWideTestPAT  = "github_pat_" + "TENANTWIDE0aBcDeFgHiJk_" + "LmNoPqRsTuVwXyZ0123456789"
	projectOwnTestPAT  = "github_pat_" + "PROJECTOWN0aBcDeFgHiJk_" + "LmNoPqRsTuVwXyZ0123456789"
	rotatedTenantTestP = "github_pat_" + "ROTATED0aBcDeFgHiJkLmN_" + "OpQrStUvWxYz0123456789ab"
)

// stubTenantPAT stands in for *integrations.GitHubPATService, holding one
// sealed token for the test tenant.
type stubTenantPAT struct {
	integration db.GitHubPATIntegration
	err         error
	calls       int
}

func (s *stubTenantPAT) Get(_ context.Context, _ string) (db.GitHubPATIntegration, error) {
	s.calls++
	if s.err != nil {
		return db.GitHubPATIntegration{}, s.err
	}
	return s.integration, nil
}

func newPATTestManager(t *testing.T) *secrets.Manager {
	t.Helper()
	provider, err := secrets.NewLocalKeyProvider([]byte("tenant-github-pat-test-key-32byt"))
	require.NoError(t, err)
	manager, err := secrets.NewManager(provider)
	require.NoError(t, err)
	return manager
}

// The fallback, end to end: a project that stores no token of its own clones
// with the tenant's account-wide one.
func TestEnqueueRun_AProjectWithNoTokenInheritsTheTenants(t *testing.T) {
	manager := newPATTestManager(t)
	tenantPAT := &stubTenantPAT{integration: db.GitHubPATIntegration{
		TenantID: testTenantID, Token: sealedTestPAT(t, manager, tenantWideTestPAT),
	}}
	snapshotter := &fakePATSnapshotter{commit: "cccccccccccccccccccccccccccccccccccccccc", archive: []byte("tenant-archive")}
	svc, c, _ := newTestService(t,
		WithPATSnapshotter(snapshotter, manager),
		WithTenantGitHubPATSource(tenantPAT),
	)
	ctx := testCtx(t)
	projectID := uniqueID(t, "inherits-tenant-pat")
	require.NoError(t, c.PutProject(ctx, db.Project{
		TenantID: testTenantID, ProjectID: projectID, RepoKind: "github_pat",
		Repo: "acme/inherited-repo", GitHubRef: "main",
	}))

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)
	require.Equal(t, "github_pat", run.SourceKind)
	require.Equal(t, 1, tenantPAT.calls)
	require.Equal(t, []string{"acme/inherited-repo/main/" + tenantWideTestPAT}, snapshotter.resolved)
	require.NotContains(t, string(run.SourceGitHubPAT), tenantWideTestPAT)
}

// The override the tenant-wide token has to leave intact: a project that was
// given its own token keeps using it, and the tenant's is never even read.
func TestEnqueueRun_AProjectsOwnTokenOverridesTheTenants(t *testing.T) {
	manager := newPATTestManager(t)
	tenantPAT := &stubTenantPAT{integration: db.GitHubPATIntegration{
		TenantID: testTenantID, Token: sealedTestPAT(t, manager, tenantWideTestPAT),
	}}
	snapshotter := &fakePATSnapshotter{commit: "dddddddddddddddddddddddddddddddddddddddd", archive: []byte("project-archive")}
	svc, c, _ := newTestService(t,
		WithPATSnapshotter(snapshotter, manager),
		WithTenantGitHubPATSource(tenantPAT),
	)
	ctx := testCtx(t)
	projectID := uniqueID(t, "overrides-tenant-pat")
	require.NoError(t, c.PutProject(ctx, db.Project{
		TenantID: testTenantID, ProjectID: projectID, RepoKind: "github_pat",
		Repo: "acme/own-repo", GitHubRef: "main",
		GitHubPAT: sealedTestPAT(t, manager, projectOwnTestPAT),
	}))

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)
	require.Equal(t, []string{"acme/own-repo/main/" + projectOwnTestPAT}, snapshotter.resolved)
	require.Zero(t, tenantPAT.calls, "a project with its own token has nothing to inherit")
	require.NotEmpty(t, run.SourceGitHubPAT)
}

// The choice is made once, at enqueue, and sealed onto the run. Rotating the
// tenant's token afterwards must not strand a run that still has an archive
// to fetch — the source it was pinned to is the source it keeps.
func TestOpenSource_UsesTheTokenResolvedAtEnqueueNotTheCurrentTenantToken(t *testing.T) {
	manager := newPATTestManager(t)
	tenantPAT := &stubTenantPAT{integration: db.GitHubPATIntegration{
		TenantID: testTenantID, Token: sealedTestPAT(t, manager, tenantWideTestPAT),
	}}
	snapshotter := &fakePATSnapshotter{commit: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", archive: []byte("pinned-archive")}
	svc, c, _ := newTestService(t,
		WithPATSnapshotter(snapshotter, manager),
		WithTenantGitHubPATSource(tenantPAT),
	)
	ctx := testCtx(t)
	projectID := uniqueID(t, "pinned-tenant-pat")
	require.NoError(t, c.PutProject(ctx, db.Project{
		TenantID: testTenantID, ProjectID: projectID, RepoKind: "github_pat",
		Repo: "acme/pinned-repo", GitHubRef: "main",
	}))

	run, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.NoError(t, err)

	// The tenant rotates its token while the run is in flight.
	tenantPAT.integration.Token = sealedTestPAT(t, manager, rotatedTenantTestP)

	running, err := c.ClaimRun(ctx, run.ProjectID, run.EnqueuedAt, run.RunID)
	require.NoError(t, err)
	archive, err := svc.OpenSource(ctx, running.RunID, run.SourceAccessToken)
	require.NoError(t, err)
	body, err := io.ReadAll(archive)
	require.NoError(t, err)
	require.NoError(t, archive.Close())
	require.Equal(t, []byte("pinned-archive"), body)
	require.Equal(t, []string{"acme/pinned-repo/" + snapshotter.commit + "/" + tenantWideTestPAT}, snapshotter.opened,
		"the run keeps the token it was pinned to, not the tenant's newest")
}

// Neither token: the operator gets a sentence that names both ways out,
// rather than a 500 or a message about sealed bytes.
func TestEnqueueRun_NoProjectAndNoTenantTokenIsAClientSafeRefusal(t *testing.T) {
	manager := newPATTestManager(t)
	tenantPAT := &stubTenantPAT{err: apperr.ErrNotFound}
	svc, c, _ := newTestService(t,
		WithPATSnapshotter(&fakePATSnapshotter{commit: "ffffffffffffffffffffffffffffffffffffffff"}, manager),
		WithTenantGitHubPATSource(tenantPAT),
	)
	ctx := testCtx(t)
	projectID := uniqueID(t, "no-pat-anywhere")
	require.NoError(t, c.PutProject(ctx, db.Project{
		TenantID: testTenantID, ProjectID: projectID, RepoKind: "github_pat",
		Repo: "acme/orphan-repo", GitHubRef: "main",
	}))

	_, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	message, ok := apperr.Message(err)
	require.True(t, ok)
	require.Contains(t, message, "Settings")
}

// A tenant row that exists but carries no sealed token is the same situation
// as no row at all, and must read the same way rather than failing to
// decrypt zero bytes.
func TestEnqueueRun_AnEmptyTenantTokenIsTreatedAsNoTenantToken(t *testing.T) {
	manager := newPATTestManager(t)
	tenantPAT := &stubTenantPAT{integration: db.GitHubPATIntegration{TenantID: testTenantID}}
	svc, c, _ := newTestService(t,
		WithPATSnapshotter(&fakePATSnapshotter{commit: "1111111111111111111111111111111111111111"}, manager),
		WithTenantGitHubPATSource(tenantPAT),
	)
	ctx := testCtx(t)
	projectID := uniqueID(t, "empty-tenant-pat")
	require.NoError(t, c.PutProject(ctx, db.Project{
		TenantID: testTenantID, ProjectID: projectID, RepoKind: "github_pat",
		Repo: "acme/empty-token-repo", GitHubRef: "main",
	}))

	_, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

// A deployment wired without the fallback refuses a project that has no
// token, rather than panicking on a nil source.
func TestEnqueueRun_WithoutTheFallbackWiredAProjectWithNoTokenIsRefused(t *testing.T) {
	manager := newPATTestManager(t)
	svc, c, _ := newTestService(t, WithPATSnapshotter(&fakePATSnapshotter{}, manager))
	ctx := testCtx(t)
	projectID := uniqueID(t, "no-fallback-wired")
	require.NoError(t, c.PutProject(ctx, db.Project{
		TenantID: testTenantID, ProjectID: projectID, RepoKind: "github_pat",
		Repo: "acme/no-fallback-repo", GitHubRef: "main",
	}))

	_, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

// A storage failure reading the tenant's token is not "you have no token".
// Telling the operator to add one they already added would send them to fix
// the wrong thing.
func TestEnqueueRun_ATenantTokenReadFailureIsNotReportedAsAMissingToken(t *testing.T) {
	manager := newPATTestManager(t)
	tenantPAT := &stubTenantPAT{err: errors.New("dynamodb: unavailable")}
	svc, c, _ := newTestService(t,
		WithPATSnapshotter(&fakePATSnapshotter{}, manager),
		WithTenantGitHubPATSource(tenantPAT),
	)
	ctx := testCtx(t)
	projectID := uniqueID(t, "tenant-pat-read-fails")
	require.NoError(t, c.PutProject(ctx, db.Project{
		TenantID: testTenantID, ProjectID: projectID, RepoKind: "github_pat",
		Repo: "acme/unavailable-repo", GitHubRef: "main",
	}))

	_, err := svc.EnqueueRun(ctx, testTenantID, projectID)
	require.Error(t, err)
	require.NotErrorIs(t, err, apperr.ErrInvalidInput)
	require.ErrorContains(t, err, "account-wide GitHub token")
}
