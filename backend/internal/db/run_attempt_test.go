package db

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// The fence for issue #191 is three conditional writes against one atomic
// counter, and DynamoDB is the only place their interaction is real. The
// fakes in internal/dispatch and internal/runs can show that a mismatched
// attempt is rejected; only these tests show that `ADD attempt 1` is what
// produces the mismatch, that it happens on both the claim and the requeue,
// and that the heartbeat's added condition is evaluated by the same
// UpdateItem that would otherwise have succeeded.

// TestRun_ClaimRunForDispatchMintsAnAttempt covers the mint itself: the
// claim returns ALL_NEW, so the dispatcher learns the number it must pass
// to the runner as --attempt without a second read.
func TestRun_ClaimRunForDispatchMintsAnAttempt(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))

	claimed, err := c.ClaimRunForDispatch(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, RunStatusRunning, claimed.Status)
	require.Equal(t, int64(1), claimed.Attempt, "the first dispatch of a run is attempt 1")

	got, err := c.GetRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, int64(1), got.Attempt, "the attempt is durable, not just in the response")
}

// TestRun_ClaimRunForDispatchStillConflictsWhenNotQueued: minting must not
// weaken the claim. The counter moves only when the transition wins.
func TestRun_ClaimRunForDispatchStillConflictsWhenNotQueued(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))
	_, err := c.ClaimRunForDispatch(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)

	_, err = c.ClaimRunForDispatch(ctx, projectID, enqueuedAt, runID)
	require.ErrorIs(t, err, apperr.ErrConflict)

	got, err := c.GetRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, int64(1), got.Attempt, "a losing claim must not spend an attempt number")
}

// TestRun_ClaimRunLeavesTheRunUnfenced pins the deliberate asymmetry
// documented on ClaimRunForDispatch: the ingest-path claim in internal/runs
// mints nothing, because the sender that just claimed was launched without
// an --attempt and minting one would fence it out immediately.
func TestRun_ClaimRunLeavesTheRunUnfenced(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))

	claimed, err := c.ClaimRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Zero(t, claimed.Attempt, "a run with no dispatcher has no competing writer to fence")
}

// TestRun_RequeueRunSpendsTheAttemptOnTheWayOut is the window ADR 0010's
// requeue opens and this fence closes: between the requeue and the next
// claim the run is "queued" with no lease, and the superseded attempt's own
// number would still be current. Incrementing on the way out means the
// number is spent the moment the run is taken away.
func TestRun_RequeueRunSpendsTheAttemptOnTheWayOut(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"
	leaseExpiresAt := "2026-08-01T00:05:00Z"

	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))
	claimed, err := c.ClaimRunForDispatch(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, int64(1), claimed.Attempt)

	_, err = c.HeartbeatRun(ctx, projectID, enqueuedAt, runID, leaseExpiresAt, claimed.Attempt)
	require.NoError(t, err)

	requeued, err := c.RequeueRun(ctx, projectID, enqueuedAt, runID, leaseExpiresAt)
	require.NoError(t, err)
	require.Equal(t, RunStatusQueued, requeued.Status)
	require.Equal(t, 1, requeued.RequeueCount)
	require.Equal(t, int64(2), requeued.Attempt, "the requeue itself spends attempt 1, before anyone reclaims")

	reclaimed, err := c.ClaimRunForDispatch(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, int64(3), reclaimed.Attempt, "the counter is monotonic across the whole lifecycle")
}

// TestRun_HeartbeatRunRejectsASupersededAttempt is the defect QA found
// underneath issue #191: "status = running" alone lets the dispatcher that
// already lost the run keep renewing the lease belonging to the attempt
// that took it — so the loser never sees apperr.ErrConflict and never stops
// executing, and the winner's death is masked from the sweeper by a
// deadline the loser keeps pushing forward.
func TestRun_HeartbeatRunRejectsASupersededAttempt(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"
	firstLease := "2026-08-01T00:05:00Z"

	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))
	first, err := c.ClaimRunForDispatch(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	_, err = c.HeartbeatRun(ctx, projectID, enqueuedAt, runID, firstLease, first.Attempt)
	require.NoError(t, err, "the attempt that holds the run renews its own lease")

	_, err = c.RequeueRun(ctx, projectID, enqueuedAt, runID, firstLease)
	require.NoError(t, err)
	second, err := c.ClaimRunForDispatch(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.NotEqual(t, first.Attempt, second.Attempt)

	// The run is "running" again, so the old condition would pass here.
	_, err = c.HeartbeatRun(ctx, projectID, enqueuedAt, runID, "2026-08-01T09:00:00Z", first.Attempt)
	require.ErrorIs(t, err, apperr.ErrConflict, "the attempt that lost the run cannot renew the winner's lease")

	got, err := c.GetRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.NotEqual(t, "2026-08-01T09:00:00Z", got.LeaseExpiresAt, "the rejected heartbeat must not have moved the deadline")

	_, err = c.HeartbeatRun(ctx, projectID, enqueuedAt, runID, "2026-08-01T00:20:00Z", second.Attempt)
	require.NoError(t, err, "the live attempt still renews normally")
}

// TestRun_HeartbeatRunUnfencedRunStillRenews covers the expectedAttempt == 0
// branch: runs claimed outside the dispatcher, or claimed before this fence
// existed, have no attempt attribute to compare and keep the original
// condition rather than failing closed on a missing attribute.
func TestRun_HeartbeatRunUnfencedRunStillRenews(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))
	_, err := c.ClaimRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)

	renewed, err := c.HeartbeatRun(ctx, projectID, enqueuedAt, runID, "2026-08-01T00:05:00Z", 0)
	require.NoError(t, err)
	require.Equal(t, "2026-08-01T00:05:00Z", renewed.LeaseExpiresAt)
}
