package db

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// oneEvidenceItem is the minimal non-empty evidence list every PutFinding
// call in this file needs to satisfy the AC5 "evidence required" rule.
func oneEvidenceItem() []FindingEvidenceRef {
	return []FindingEvidenceRef{{Kind: "screenshot", Ref: "s3://demo/evid_001.png"}}
}

// oneRecommendation is the minimal recommendation.location every PutFinding
// call in this file needs to satisfy PutFinding's "recommendation.location
// required" rule (api-report-findings AC3).
func oneRecommendation() FindingRecommendation {
	return FindingRecommendation{Summary: "fix it", Location: "internal/somewhere.go:1"}
}

// Covers the FINDING# prefix under a project (PK = PROJECT#<id>,
// SK = FINDING#<fingerprint>).
func TestFinding_PutGetList(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)

	require.NoError(t, c.PutFinding(ctx, Finding{
		ProjectID: projectID, Fingerprint: "fp_001", State: "open", Severity: "major",
		FirstSeenAt: "2026-08-01T00:00:00Z", LastSeenAt: "2026-08-01T00:00:00Z",
		Evidence:       oneEvidenceItem(),
		Recommendation: oneRecommendation(),
	}))
	require.NoError(t, c.PutFinding(ctx, Finding{
		ProjectID: projectID, Fingerprint: "fp_002", State: "open", Severity: "minor",
		FirstSeenAt: "2026-08-01T00:00:00Z", LastSeenAt: "2026-08-01T00:00:00Z",
		Evidence:       oneEvidenceItem(),
		Recommendation: oneRecommendation(),
	}))

	got, err := c.GetFinding(ctx, projectID, "fp_001")
	require.NoError(t, err)
	require.Equal(t, "major", got.Severity)
	require.Equal(t, projectPK(projectID), got.PK)
	require.Equal(t, findingSK("fp_001"), got.SK)

	list, err := c.ListFindingsByProject(ctx, projectID)
	require.NoError(t, err)
	require.Len(t, list, 2)
}

func TestFinding_LifecycleUpdateIsIdempotentOnFingerprint(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	require.NoError(t, c.PutFinding(ctx, Finding{
		ProjectID: projectID, Fingerprint: "fp_recurring", State: "open",
		FirstSeenAt: "2026-08-01T00:00:00Z", LastSeenAt: "2026-08-01T00:00:00Z",
		Evidence:       oneEvidenceItem(),
		Recommendation: oneRecommendation(),
	}))
	// Same fingerprint seen again in a later run: updates the one item's
	// lifecycle rather than creating a duplicate (see Finding's doc comment).
	require.NoError(t, c.PutFinding(ctx, Finding{
		ProjectID: projectID, Fingerprint: "fp_recurring", State: "open",
		FirstSeenAt: "2026-08-01T00:00:00Z", LastSeenAt: "2026-08-05T00:00:00Z",
		Evidence:       oneEvidenceItem(),
		Recommendation: oneRecommendation(),
	}))

	list, err := c.ListFindingsByProject(ctx, projectID)
	require.NoError(t, err)
	require.Len(t, list, 1)
	require.Equal(t, "2026-08-05T00:00:00Z", list[0].LastSeenAt)
}

func TestFinding_GetMissingReturnsNotFound(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	_, err := c.GetFinding(ctx, fmtID("project", t), "nope")
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

// TestFinding_EvidenceRoundTrips covers AC5's first half: findings store
// their evidence references, and get them back intact.
func TestFinding_EvidenceRoundTrips(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	evidence := []FindingEvidenceRef{
		{Kind: "screenshot", Ref: "s3://demo/evid_001.png", Caption: "checkout error banner"},
		{Kind: "har", Ref: "s3://demo/evid_002.har"},
	}

	require.NoError(t, c.PutFinding(ctx, Finding{
		ProjectID: projectID, Fingerprint: "fp_evidence", State: "open",
		FirstSeenAt: "2026-08-01T00:00:00Z", LastSeenAt: "2026-08-01T00:00:00Z",
		Evidence:       evidence,
		Recommendation: oneRecommendation(),
	}))

	got, err := c.GetFinding(ctx, projectID, "fp_evidence")
	require.NoError(t, err)
	require.Len(t, got.Evidence, 2)
	require.Equal(t, evidence, got.Evidence)
}

// TestPutFinding_RequiresNonEmptyEvidence covers AC5's second half: a
// finding cannot be persisted with an empty evidence list. Needs no live
// DynamoDB Local — the check runs before any network call.
func TestPutFinding_RequiresNonEmptyEvidence(t *testing.T) {
	c := newValidationClient(t)

	err := c.PutFinding(testCtx(t), Finding{
		ProjectID: "p1", Fingerprint: "fp_no_evidence", State: "open",
		FirstSeenAt: "2026-08-01T00:00:00Z", LastSeenAt: "2026-08-01T00:00:00Z",
		Evidence: nil,
	})
	require.ErrorIs(t, err, apperr.ErrInvalidInput)

	err = c.PutFinding(testCtx(t), Finding{
		ProjectID: "p1", Fingerprint: "fp_empty_evidence", State: "open",
		FirstSeenAt: "2026-08-01T00:00:00Z", LastSeenAt: "2026-08-01T00:00:00Z",
		Evidence: []FindingEvidenceRef{},
	})
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

// TestPutFinding_RequiresRecommendationLocation covers api-report-findings
// AC3: a finding cannot be persisted with an empty
// recommendation.location. Needs no live DynamoDB Local — the check runs
// before any network call.
func TestPutFinding_RequiresRecommendationLocation(t *testing.T) {
	c := newValidationClient(t)

	err := c.PutFinding(testCtx(t), Finding{
		ProjectID: "p1", Fingerprint: "fp_no_location", State: "open",
		FirstSeenAt: "2026-08-01T00:00:00Z", LastSeenAt: "2026-08-01T00:00:00Z",
		Evidence:       oneEvidenceItem(),
		Recommendation: FindingRecommendation{Summary: "fix it"},
	})
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}
