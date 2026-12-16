package db

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

func TestGitHubPATIntegrationPutGetDeleteIsTenantScoped(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)
	tenantID := fmtID("githubpat-tenant", t)
	otherTenantID := fmtID("githubpat-other", t)

	integration := GitHubPATIntegration{
		TenantID:      tenantID,
		Token:         []byte{0xde, 0xad, 0xbe, 0xef},
		VerifiedLogin: "octocat",
		VerifiedAt:    "2026-01-02T03:04:05Z",
		ExpiresAt:     "2026-04-02T03:04:05Z",
		CreatedAt:     "2026-01-02T03:04:05Z",
		UpdatedAt:     "2026-01-02T03:04:05Z",
	}
	require.NoError(t, c.PutGitHubPATIntegration(ctx, integration))

	got, err := c.GetGitHubPATIntegration(ctx, tenantID)
	require.NoError(t, err)
	require.Equal(t, tenantPK(tenantID), got.PK)
	require.Equal(t, githubPATIntegrationSK(), got.SK)
	require.Equal(t, integration.Token, got.Token)
	require.Equal(t, "octocat", got.VerifiedLogin)
	require.Equal(t, integration.ExpiresAt, got.ExpiresAt)

	// The security property: one tenant's GitHub token is not addressable
	// from another tenant's partition.
	_, err = c.GetGitHubPATIntegration(ctx, otherTenantID)
	require.ErrorIs(t, err, apperr.ErrNotFound)

	require.NoError(t, c.DeleteGitHubPATIntegration(ctx, tenantID))
	_, err = c.GetGitHubPATIntegration(ctx, tenantID)
	require.ErrorIs(t, err, apperr.ErrNotFound)

	// Deleting a token that is already gone leaves the tenant in the state
	// the caller asked for, so it is not an error.
	require.NoError(t, c.DeleteGitHubPATIntegration(ctx, tenantID))
}

// The tenant's GitHub token and its AgentDraft account share a partition and
// a sort-key prefix. Writing one must not disturb the other — a rotated
// GitHub token that silently cleared the mailbox key would break every
// magic-link run in the tenant with nothing pointing at the cause.
func TestGitHubPATIntegrationDoesNotCollideWithAgentDraft(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)
	tenantID := fmtID("githubpat-neighbour", t)

	require.NoError(t, c.PutAgentDraftIntegration(ctx, AgentDraftIntegration{
		TenantID: tenantID, InboxAddress: "agt_example@inbox.agentdraft.io", APIKey: []byte{0x01},
	}))
	require.NoError(t, c.PutGitHubPATIntegration(ctx, GitHubPATIntegration{
		TenantID: tenantID, Token: []byte{0x02},
	}))

	mailbox, err := c.GetAgentDraftIntegration(ctx, tenantID)
	require.NoError(t, err)
	require.Equal(t, []byte{0x01}, mailbox.APIKey)

	pat, err := c.GetGitHubPATIntegration(ctx, tenantID)
	require.NoError(t, err)
	require.Equal(t, []byte{0x02}, pat.Token)

	// And deleting one leaves the other.
	require.NoError(t, c.DeleteGitHubPATIntegration(ctx, tenantID))
	_, err = c.GetAgentDraftIntegration(ctx, tenantID)
	require.NoError(t, err)
}

// A tenant has exactly one account-wide token, so a second Put rotates it
// rather than accumulating rows.
func TestGitHubPATIntegrationPutReplaces(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)
	tenantID := fmtID("githubpat-replace", t)

	require.NoError(t, c.PutGitHubPATIntegration(ctx, GitHubPATIntegration{
		TenantID: tenantID, Token: []byte{0x01}, VerifiedLogin: "first",
	}))
	require.NoError(t, c.PutGitHubPATIntegration(ctx, GitHubPATIntegration{
		TenantID: tenantID, Token: []byte{0x02}, VerifiedLogin: "second",
	}))

	got, err := c.GetGitHubPATIntegration(ctx, tenantID)
	require.NoError(t, err)
	require.Equal(t, []byte{0x02}, got.Token)
	require.Equal(t, "second", got.VerifiedLogin)
}

func TestGitHubPATIntegrationRequiresATenant(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	require.ErrorIs(t, c.PutGitHubPATIntegration(ctx, GitHubPATIntegration{}), apperr.ErrInvalidInput)
	_, err := c.GetGitHubPATIntegration(ctx, "")
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	require.ErrorIs(t, c.DeleteGitHubPATIntegration(ctx, ""), apperr.ErrInvalidInput)
}

// json:"-" on Token is defence in depth, exactly as it is on
// db.Project.GitHubPAT: a field that cannot marshal to JSON at all is a
// second, independent guarantee that no read path ever serializes the token.
func TestGitHubPATIntegrationTokenIsNotJSONSerializable(t *testing.T) {
	raw, err := json.Marshal(GitHubPATIntegration{
		TenantID: "t", Token: []byte("github_pat_secretvalue"),
	})
	require.NoError(t, err)
	require.NotContains(t, string(raw), "github_pat_secretvalue")
	require.NotContains(t, string(raw), "token")
}
