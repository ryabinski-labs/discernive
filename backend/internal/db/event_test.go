package db

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// Covers the EVENT# prefix under a run (PK = RUN#<run_id>, SK = EVENT#<seq>).
func TestRunEvent_PutListInOrder(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	runID := fmtID("run", t)

	require.NoError(t, c.PutRunEvent(ctx, RunEvent{RunID: runID, Seq: 1, Phase: "intake", Message: "started"}))
	require.NoError(t, c.PutRunEvent(ctx, RunEvent{RunID: runID, Seq: 2, Phase: "comprehension", Message: "mapping"}))
	require.NoError(t, c.PutRunEvent(ctx, RunEvent{RunID: runID, Seq: 3, Phase: "environment", Message: "bringing up"}))

	events, err := c.ListRunEvents(ctx, runID)
	require.NoError(t, err)
	require.Len(t, events, 3)
	// Oldest first — the live timeline order.
	require.Equal(t, []int64{1, 2, 3}, []int64{events[0].Seq, events[1].Seq, events[2].Seq})
	require.Equal(t, runPK(runID), events[0].PK)
	require.Equal(t, eventSK(1), events[0].SK)
}

func TestRunEvent_DuplicateSeqIsRejected(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	runID := fmtID("run", t)
	require.NoError(t, c.PutRunEvent(ctx, RunEvent{RunID: runID, Seq: 1, Message: "first"}))

	err := c.PutRunEvent(ctx, RunEvent{RunID: runID, Seq: 1, Message: "duplicate"})
	require.ErrorIs(t, err, apperr.ErrConflict, "a raw AWS conditional-check error must never leak past this package (AC1)")

	events, listErr := c.ListRunEvents(ctx, runID)
	require.NoError(t, listErr)
	require.Len(t, events, 1)
	require.Equal(t, "first", events[0].Message)
}
