package db

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// Covers the CAP# prefix under a project (PK = PROJECT#<id>, SK = CAP#<key>).
func TestCapability_PutGetList(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)

	require.NoError(t, c.PutCapability(ctx, Capability{
		ProjectID: projectID, CapabilityKey: "auth-login", Name: "Login", Surface: "web", Priority: "must",
	}))
	require.NoError(t, c.PutCapability(ctx, Capability{
		ProjectID: projectID, CapabilityKey: "auth-signup", Name: "Signup", Surface: "web", Priority: "must",
	}))

	got, err := c.GetCapability(ctx, projectID, "auth-login")
	require.NoError(t, err)
	require.Equal(t, "Login", got.Name)
	require.Equal(t, projectPK(projectID), got.PK)
	require.Equal(t, capabilitySK("auth-login"), got.SK)
	// Left unset by the caller, provenance defaults to auto/system rather
	// than staying blank (FR-1.6.1).
	require.Equal(t, "auto", got.Provenance)
	require.Equal(t, "system", got.ProvenanceActor)
	require.NotEmpty(t, got.ProvenanceAt)

	list, err := c.ListCapabilitiesByProject(ctx, projectID)
	require.NoError(t, err)
	require.Len(t, list, 2)
}

func TestCapability_GetMissingReturnsNotFound(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	_, err := c.GetCapability(ctx, fmtID("project", t), "nope")
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

// TestCapability_RemoveIsSoftAndStaysListed covers AC2: soft-removing a
// capability retains the item, sets removed and excluded_from_scoring,
// stores the reason and actor, and the item is still returned by the list
// query.
func TestCapability_RemoveIsSoftAndStaysListed(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	require.NoError(t, c.PutCapability(ctx, Capability{
		ProjectID: projectID, CapabilityKey: "checkout", Name: "Checkout", Surface: "web",
	}))

	removed, err := c.RemoveCapability(ctx, projectID, "checkout", "user_42", "duplicate of auth-login")
	require.NoError(t, err)
	require.True(t, removed.Removed)
	require.True(t, removed.ExcludedFromScoring)
	require.Equal(t, "duplicate of auth-login", removed.ExclusionReason)
	require.Equal(t, "user_42", removed.ProvenanceActor)
	require.Equal(t, "user_removed", removed.Provenance)

	// GetCapability still resolves the item — it was never deleted.
	got, err := c.GetCapability(ctx, projectID, "checkout")
	require.NoError(t, err)
	require.True(t, got.Removed)
	require.True(t, got.ExcludedFromScoring)
	require.Equal(t, "duplicate of auth-login", got.ExclusionReason)

	// ListCapabilitiesByProject still returns it.
	list, err := c.ListCapabilitiesByProject(ctx, projectID)
	require.NoError(t, err)
	require.Len(t, list, 1)
	require.True(t, list[0].Removed)
}

func TestCapability_RemoveRequiresActorAndReason(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	require.NoError(t, c.PutCapability(ctx, Capability{ProjectID: projectID, CapabilityKey: "cap"}))

	_, err := c.RemoveCapability(ctx, projectID, "cap", "", "reason")
	require.ErrorIs(t, err, apperr.ErrInvalidInput)

	_, err = c.RemoveCapability(ctx, projectID, "cap", "actor", "")
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

func TestCapability_RemoveMissingReturnsNotFound(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	_, err := c.RemoveCapability(ctx, fmtID("project", t), "nope", "actor", "reason")
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

// TestCapability_RestoreReversesSoftRemoval covers the restore endpoint's
// db-layer support: removed/excluded_from_scoring/exclusion_reason clear,
// provenance moves to user_edited, and the item stays listed throughout.
func TestCapability_RestoreReversesSoftRemoval(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	require.NoError(t, c.PutCapability(ctx, Capability{
		ProjectID: projectID, CapabilityKey: "checkout", Name: "Checkout", Surface: "web",
	}))
	_, err := c.RemoveCapability(ctx, projectID, "checkout", "user_42", "duplicate")
	require.NoError(t, err)

	restored, err := c.RestoreCapability(ctx, projectID, "checkout", "user_43")
	require.NoError(t, err)
	require.False(t, restored.Removed)
	require.False(t, restored.ExcludedFromScoring)
	require.Empty(t, restored.ExclusionReason)
	require.Equal(t, "user_edited", restored.Provenance)
	require.Equal(t, "user_43", restored.ProvenanceActor)

	got, err := c.GetCapability(ctx, projectID, "checkout")
	require.NoError(t, err)
	require.False(t, got.Removed)

	list, err := c.ListCapabilitiesByProject(ctx, projectID)
	require.NoError(t, err)
	require.Len(t, list, 1)
	require.False(t, list[0].Removed)
}

func TestCapability_RestoreRequiresActor(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	require.NoError(t, c.PutCapability(ctx, Capability{ProjectID: projectID, CapabilityKey: "cap"}))
	_, err := c.RemoveCapability(ctx, projectID, "cap", "actor", "reason")
	require.NoError(t, err)

	_, err = c.RestoreCapability(ctx, projectID, "cap", "")
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

func TestCapability_RestoreMissingReturnsNotFound(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	_, err := c.RestoreCapability(ctx, fmtID("project", t), "nope", "actor")
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

func TestCapability_RestoreNotRemovedIsConflict(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	require.NoError(t, c.PutCapability(ctx, Capability{ProjectID: projectID, CapabilityKey: "cap"}))

	_, err := c.RestoreCapability(ctx, projectID, "cap", "actor")
	require.ErrorIs(t, err, apperr.ErrConflict)
}

// TestCapability_VersionHistory_NewestFirst covers AC3: every capability
// mutation (create/edit/remove) appends a new GSI1 version, and a history
// query returns those versions newest-first with actor and timestamp.
func TestCapability_VersionHistory_NewestFirst(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	capKey := "cap-" + uniqueSuffix(t)

	require.NoError(t, c.PutCapability(ctx, Capability{
		ProjectID: projectID, CapabilityKey: capKey, Name: "Search", Surface: "web",
		Provenance: "auto", ProvenanceActor: "system", ProvenanceAt: "2026-08-01T00:00:00Z",
	}))
	require.NoError(t, c.PutCapability(ctx, Capability{
		ProjectID: projectID, CapabilityKey: capKey, Name: "Search (renamed)", Surface: "web",
		Provenance: "user_edited", ProvenanceActor: "user_1", ProvenanceAt: "2026-08-02T00:00:00Z",
	}))
	_, err := c.RemoveCapability(ctx, projectID, capKey, "user_2", "not user-facing")
	require.NoError(t, err)

	history, err := c.QueryCapabilityVersions(ctx, projectID, capKey)
	require.NoError(t, err)
	require.Len(t, history, 3)

	// Newest first.
	require.Equal(t, "user_removed", history[0].Provenance)
	require.Equal(t, "user_2", history[0].Actor)
	require.Equal(t, "not user-facing", history[0].Reason)
	require.NotEmpty(t, history[0].Timestamp)

	require.Equal(t, "user_edited", history[1].Provenance)
	require.Equal(t, "user_1", history[1].Actor)
	require.Equal(t, "2026-08-02T00:00:00Z", history[1].Timestamp)

	require.Equal(t, "auto", history[2].Provenance)
	require.Equal(t, "system", history[2].Actor)
	require.Equal(t, "2026-08-01T00:00:00Z", history[2].Timestamp)

	// A different capability's versions never leak into this history.
	require.NoError(t, c.PutCapability(ctx, Capability{
		ProjectID: projectID, CapabilityKey: "cap-unrelated-" + uniqueSuffix(t),
	}))
	history, err = c.QueryCapabilityVersions(ctx, projectID, capKey)
	require.NoError(t, err)
	require.Len(t, history, 3)
}
