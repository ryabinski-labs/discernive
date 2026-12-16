package db

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// Covers the CAP# prefix under a run (PK = RUN#<run_id>, SK = CAP#<key>).
func TestRunCapabilityResult_PutGetList(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	runID := fmtID("run", t)
	projectID := fmtID("project", t)

	want := RunCapabilityResult{
		RunID: runID, ProjectID: projectID, CapabilityKey: "auth-login",
		RunTimestamp: "2026-08-01T00:00:00Z", Confidence: 0.9,
		DimensionScores: map[string]float64{"d1": 80, "d2": 85},
	}
	require.NoError(t, c.PutRunCapabilityResult(ctx, want))

	got, err := c.GetRunCapabilityResult(ctx, runID, "auth-login")
	require.NoError(t, err)
	require.Equal(t, 0.9, got.Confidence)
	require.Equal(t, runPK(runID), got.PK)
	require.Equal(t, capabilitySK("auth-login"), got.SK)

	require.NoError(t, c.PutRunCapabilityResult(ctx, RunCapabilityResult{
		RunID: runID, ProjectID: projectID, CapabilityKey: "auth-signup",
		RunTimestamp: "2026-08-01T00:00:00Z", Confidence: 0.7,
	}))

	list, err := c.ListRunCapabilityResults(ctx, runID)
	require.NoError(t, err)
	require.Len(t, list, 2)
}

func TestRunCapabilityResult_GetMissingReturnsNotFound(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	_, err := c.GetRunCapabilityResult(ctx, fmtID("run", t), "nope")
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

// TestQueryCapabilityHistory_NewestFirst covers acceptance criterion 3: a
// GSI1 query returns one capability's results across every run of its
// project, newest run first.
func TestQueryCapabilityHistory_NewestFirst(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	capKey := "cap-" + uniqueSuffix(t)

	oldest := RunCapabilityResult{
		RunID: fmtID("run-oldest", t), ProjectID: projectID, CapabilityKey: capKey,
		RunTimestamp: "2026-08-01T00:00:00Z", Confidence: 0.5,
	}
	middle := RunCapabilityResult{
		RunID: fmtID("run-middle", t), ProjectID: projectID, CapabilityKey: capKey,
		RunTimestamp: "2026-08-02T00:00:00Z", Confidence: 0.7,
	}
	newest := RunCapabilityResult{
		RunID: fmtID("run-newest", t), ProjectID: projectID, CapabilityKey: capKey,
		RunTimestamp: "2026-08-03T00:00:00Z", Confidence: 0.9,
	}

	// Written out of order deliberately — newest-first order must come from
	// the query, not from insertion order.
	require.NoError(t, c.PutRunCapabilityResult(ctx, middle))
	require.NoError(t, c.PutRunCapabilityResult(ctx, newest))
	require.NoError(t, c.PutRunCapabilityResult(ctx, oldest))

	// A result for a different capability in the same project must never
	// appear in this capability's history.
	require.NoError(t, c.PutRunCapabilityResult(ctx, RunCapabilityResult{
		RunID: fmtID("run-other-cap", t), ProjectID: projectID, CapabilityKey: "cap-unrelated-" + uniqueSuffix(t),
		RunTimestamp: "2026-08-04T00:00:00Z",
	}))

	history, err := c.QueryCapabilityHistory(ctx, projectID, capKey)
	require.NoError(t, err)
	require.Len(t, history, 3)
	require.Equal(t, []string{newest.RunID, middle.RunID, oldest.RunID},
		[]string{history[0].RunID, history[1].RunID, history[2].RunID})
	require.Equal(t, []float64{0.9, 0.7, 0.5},
		[]float64{history[0].Confidence, history[1].Confidence, history[2].Confidence})
}
