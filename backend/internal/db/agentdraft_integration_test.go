package db

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

func TestAgentDraftIntegrationPutGetDeleteIsTenantScoped(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)
	tenantID := fmtID("agentdraft-tenant", t)
	otherTenantID := fmtID("agentdraft-other", t)

	integration := AgentDraftIntegration{
		TenantID:         tenantID,
		InboxAddress:     "agt_example@inbox.agentdraft.io",
		BaseURL:          "https://api.agentdraft.io",
		APIKey:           []byte{0xde, 0xad, 0xbe, 0xef},
		VerifiedIdentity: "agt_example@inbox.agentdraft.io",
		VerifiedAt:       "2026-01-02T03:04:05Z",
		CreatedAt:        "2026-01-02T03:04:05Z",
		UpdatedAt:        "2026-01-02T03:04:05Z",
	}
	require.NoError(t, c.PutAgentDraftIntegration(ctx, integration))

	got, err := c.GetAgentDraftIntegration(ctx, tenantID)
	require.NoError(t, err)
	require.Equal(t, tenantPK(tenantID), got.PK)
	require.Equal(t, agentDraftIntegrationSK(), got.SK)
	require.Equal(t, integration.InboxAddress, got.InboxAddress)
	require.Equal(t, integration.APIKey, got.APIKey)
	require.Equal(t, integration.VerifiedIdentity, got.VerifiedIdentity)

	// The security property: one tenant's AgentDraft key is not addressable
	// from another tenant's partition.
	_, err = c.GetAgentDraftIntegration(ctx, otherTenantID)
	require.ErrorIs(t, err, apperr.ErrNotFound)

	require.NoError(t, c.DeleteAgentDraftIntegration(ctx, tenantID))
	_, err = c.GetAgentDraftIntegration(ctx, tenantID)
	require.ErrorIs(t, err, apperr.ErrNotFound)

	// Deleting an integration that is already gone leaves the tenant in the
	// state the caller asked for, so it is not an error.
	require.NoError(t, c.DeleteAgentDraftIntegration(ctx, tenantID))
}

// A tenant has exactly one AgentDraft account, so a second Put replaces the
// first rather than accumulating rows.
func TestAgentDraftIntegrationPutReplaces(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)
	tenantID := fmtID("agentdraft-replace", t)

	require.NoError(t, c.PutAgentDraftIntegration(ctx, AgentDraftIntegration{
		TenantID: tenantID, InboxAddress: "first@inbox.agentdraft.io", APIKey: []byte{0x01},
	}))
	require.NoError(t, c.PutAgentDraftIntegration(ctx, AgentDraftIntegration{
		TenantID: tenantID, InboxAddress: "second@inbox.agentdraft.io", APIKey: []byte{0x02},
	}))

	got, err := c.GetAgentDraftIntegration(ctx, tenantID)
	require.NoError(t, err)
	require.Equal(t, "second@inbox.agentdraft.io", got.InboxAddress)
	require.Equal(t, []byte{0x02}, got.APIKey)
}

func TestAgentDraftIntegrationRequiresATenant(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	require.ErrorIs(t, c.PutAgentDraftIntegration(ctx, AgentDraftIntegration{}), apperr.ErrInvalidInput)
	_, err := c.GetAgentDraftIntegration(ctx, "")
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	require.ErrorIs(t, c.DeleteAgentDraftIntegration(ctx, ""), apperr.ErrInvalidInput)
}

// json:"-" on APIKey is defence in depth, exactly as it is on
// db.Project.Credentials: a field that cannot marshal to JSON at all is a
// second, independent guarantee that no read path ever serializes the key.
func TestAgentDraftIntegrationAPIKeyIsNotJSONSerializable(t *testing.T) {
	raw, err := json.Marshal(AgentDraftIntegration{
		TenantID: "t", InboxAddress: "a@inbox.agentdraft.io", APIKey: []byte("avs_live_secret"),
	})
	require.NoError(t, err)
	require.NotContains(t, string(raw), "avs_live_secret")
	require.NotContains(t, string(raw), "api_key")
}
