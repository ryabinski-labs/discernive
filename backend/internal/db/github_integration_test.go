package db

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

func TestGitHubIntegrationPutGetListIsTenantScoped(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)
	tenantID := fmtID("github-tenant", t)
	otherTenantID := fmtID("github-other", t)
	integration := GitHubIntegration{
		TenantID: tenantID, InstallationID: "123", AccountLogin: "acme", AccountType: "Organization",
		Repositories: []GitHubRepository{{RepositoryID: 99, FullName: "acme/private", DefaultBranch: "main", Private: true}},
		CreatedAt:    "2026-01-02T03:04:05Z", UpdatedAt: "2026-01-02T03:04:05Z",
	}
	require.NoError(t, c.PutGitHubIntegration(ctx, integration))

	got, err := c.GetGitHubIntegration(ctx, tenantID, "123")
	require.NoError(t, err)
	require.Equal(t, tenantPK(tenantID), got.PK)
	require.Equal(t, githubInstallationSK("123"), got.SK)
	require.Equal(t, integration.Repositories, got.Repositories)

	_, err = c.GetGitHubIntegration(ctx, otherTenantID, "123")
	require.ErrorIs(t, err, apperr.ErrNotFound)
	list, err := c.ListGitHubIntegrationsByTenant(ctx, tenantID)
	require.NoError(t, err)
	require.Len(t, list, 1)

	integration.TenantID = otherTenantID
	require.ErrorIs(t, c.PutGitHubIntegration(ctx, integration), apperr.ErrNotFound)
}
