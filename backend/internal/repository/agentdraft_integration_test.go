package repository

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// The repository is a thin wrapper, so what is worth pinning is the part that
// is not thin: that a tenant's AgentDraft account is reachable only under its
// own tenant id, and that "no integration yet" is a not-found rather than a
// zero value the caller could mistake for a configured one.

func newAgentDraftFixture(tenantID string) db.AgentDraftIntegration {
	return db.AgentDraftIntegration{
		TenantID:         tenantID,
		InboxAddress:     "agt_01FIXTURE@inbox.agentdraft.io",
		BaseURL:          "https://api.agentdraft.io",
		APIKey:           []byte("sealed-ciphertext-not-a-real-key"),
		VerifiedIdentity: "agt_01FIXTURE",
		VerifiedAt:       "2026-09-06T12:00:00Z",
		InboundEnabled:   true,
	}
}

func TestAgentDraftIntegrationRepository_PutGetDelete(t *testing.T) {
	repo := NewAgentDraftIntegrationRepository(newTestClient(t))
	ctx := testCtx(t)
	tenantID := uniqueID(t, "agentdraft-tenant")

	_, err := repo.Get(ctx, tenantID)
	require.ErrorIs(t, err, apperr.ErrNotFound, "an unconfigured tenant must be not-found, not a zero value")

	fixture := newAgentDraftFixture(tenantID)
	require.NoError(t, repo.Put(ctx, fixture))

	got, err := repo.Get(ctx, tenantID)
	require.NoError(t, err)
	require.Equal(t, fixture.InboxAddress, got.InboxAddress)
	require.Equal(t, fixture.BaseURL, got.BaseURL)
	require.Equal(t, fixture.VerifiedIdentity, got.VerifiedIdentity)
	require.True(t, got.InboundEnabled)
	require.Equal(t, fixture.APIKey, got.APIKey, "the sealed key must round-trip byte-for-byte")

	require.NoError(t, repo.Delete(ctx, tenantID))

	_, err = repo.Get(ctx, tenantID)
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

// Put replaces rather than merges: re-saving with a rotated key must not
// leave the previous one readable.
func TestAgentDraftIntegrationRepository_PutReplacesTheStoredKey(t *testing.T) {
	repo := NewAgentDraftIntegrationRepository(newTestClient(t))
	ctx := testCtx(t)
	tenantID := uniqueID(t, "agentdraft-tenant")

	first := newAgentDraftFixture(tenantID)
	require.NoError(t, repo.Put(ctx, first))

	rotated := newAgentDraftFixture(tenantID)
	rotated.APIKey = []byte("a-different-sealed-ciphertext")
	rotated.VerifiedIdentity = "agt_02ROTATED"
	require.NoError(t, repo.Put(ctx, rotated))

	got, err := repo.Get(ctx, tenantID)
	require.NoError(t, err)
	require.Equal(t, rotated.APIKey, got.APIKey)
	require.NotEqual(t, first.APIKey, got.APIKey)
	require.Equal(t, "agt_02ROTATED", got.VerifiedIdentity)
}

// The whole point of a per-tenant integration: one tenant's mailbox must be
// invisible to another, which the tenant-scoped key makes structural.
func TestAgentDraftIntegrationRepository_IsTenantScoped(t *testing.T) {
	repo := NewAgentDraftIntegrationRepository(newTestClient(t))
	ctx := testCtx(t)

	mine := uniqueID(t, "agentdraft-tenant")
	theirs := uniqueID(t, "agentdraft-tenant")

	require.NoError(t, repo.Put(ctx, newAgentDraftFixture(mine)))

	_, err := repo.Get(ctx, theirs)
	require.ErrorIs(t, err, apperr.ErrNotFound)

	// And deleting the neighbour's must not touch mine.
	require.NoError(t, repo.Delete(ctx, theirs))
	got, err := repo.Get(ctx, mine)
	require.NoError(t, err)
	require.Equal(t, mine, got.TenantID)
}

// Deleting something that was never configured is how the settings screen's
// "Disconnect" behaves after a concurrent disconnect elsewhere; it must be a
// no-op rather than an error the user has to make sense of.
func TestAgentDraftIntegrationRepository_DeleteIsIdempotent(t *testing.T) {
	repo := NewAgentDraftIntegrationRepository(newTestClient(t))
	ctx := testCtx(t)
	tenantID := uniqueID(t, "agentdraft-tenant")

	require.NoError(t, repo.Delete(ctx, tenantID))
	require.NoError(t, repo.Put(ctx, newAgentDraftFixture(tenantID)))
	require.NoError(t, repo.Delete(ctx, tenantID))
	require.NoError(t, repo.Delete(ctx, tenantID))
}
