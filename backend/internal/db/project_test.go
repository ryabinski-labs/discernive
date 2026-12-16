package db

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

func TestProjectJSONOmitsGitHubPAT(t *testing.T) {
	const token = "github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789"
	encoded, err := json.Marshal(Project{RepoKind: "github_pat", Repo: "acme/private-repo", GitHubPAT: []byte(token)})
	require.NoError(t, err)
	require.NotContains(t, string(encoded), token)
	require.NotContains(t, string(encoded), `"github_pat":`)
}

// Covers the PROJECT# prefix as a sort key under a tenant
// (PK = TENANT#<id>, SK = PROJECT#<id>).
func TestProject_PutGetList(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	tenantID := fmtID("tenant", t)
	projectAID := fmtID("project-a", t)
	projectBID := fmtID("project-b", t)

	require.NoError(t, c.PutProject(ctx, Project{
		TenantID: tenantID, ProjectID: projectAID, Repo: "https://github.com/example/a",
	}))
	require.NoError(t, c.PutProject(ctx, Project{
		TenantID: tenantID, ProjectID: projectBID, Repo: "https://github.com/example/b",
	}))

	got, err := c.GetProject(ctx, tenantID, projectAID)
	require.NoError(t, err)
	require.Equal(t, "https://github.com/example/a", got.Repo)
	require.Equal(t, tenantPK(tenantID), got.PK)
	require.Equal(t, projectSK(projectAID), got.SK)

	list, err := c.ListProjectsByTenant(ctx, tenantID)
	require.NoError(t, err)
	require.Len(t, list, 2)
	ids := []string{list[0].ProjectID, list[1].ProjectID}
	require.ElementsMatch(t, []string{projectAID, projectBID}, ids)
}

func TestProject_GetMissingReturnsNotFound(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	_, err := c.GetProject(ctx, fmtID("tenant", t), fmtID("project-missing", t))
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

func TestProject_ListEmptyReturnsEmptySlice(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	list, err := c.ListProjectsByTenant(ctx, fmtID("tenant-empty", t))
	require.NoError(t, err)
	require.Empty(t, list)
}
