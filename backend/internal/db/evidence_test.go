package db

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// Covers the EVID# prefix under a run (PK = RUN#<run_id>, SK = EVID#<id>).
func TestEvidence_PutGetList(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	runID := fmtID("run", t)

	require.NoError(t, c.PutEvidence(ctx, Evidence{
		RunID: runID, EvidenceID: "evid_001", Kind: "screenshot",
		S3Key: "demo/run/evid_001.png", ContentType: "image/png", CapturedAt: "2026-08-01T00:00:00Z",
	}))
	require.NoError(t, c.PutEvidence(ctx, Evidence{
		RunID: runID, EvidenceID: "evid_002", Kind: "har",
		S3Key: "demo/run/evid_002.har", ContentType: "application/json", CapturedAt: "2026-08-01T00:01:00Z",
	}))

	got, err := c.GetEvidence(ctx, runID, "evid_001")
	require.NoError(t, err)
	require.Equal(t, "screenshot", got.Kind)
	require.Equal(t, runPK(runID), got.PK)
	require.Equal(t, evidenceSK("evid_001"), got.SK)

	list, err := c.ListEvidenceByRun(ctx, runID)
	require.NoError(t, err)
	require.Len(t, list, 2)
}

func TestEvidence_GetMissingReturnsNotFound(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	_, err := c.GetEvidence(ctx, fmtID("run", t), "nope")
	require.ErrorIs(t, err, apperr.ErrNotFound)
}
