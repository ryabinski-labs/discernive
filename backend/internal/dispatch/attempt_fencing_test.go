package dispatch

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
)

// A superseded dispatcher must not be able to renew the lease of the run it
// lost (issue #191).
//
// "status = running" alone was not enough. After the sweeper requeues a run
// and a live dispatcher claims it, the run is running again — so the *old*
// dispatcher's heartbeat matched the condition and succeeded, with two
// consequences at once:
//
//   - heartbeatLoop treats apperr.ErrConflict as "you lost this run" and calls
//     stopExecution. Succeeding meant that signal never fired, so the
//     superseded process kept executing, kept spending, and kept holding the
//     run's source token.
//   - the deadline it kept pushing forward belonged to the *live* attempt. If
//     that attempt then died, Sweeper would see a fresh lease and never
//     requeue it — the run stranded for as long as the stale process lived.
func TestHeartbeat_SupersededDispatcherCannotRenewTheLeaseItLost(t *testing.T) {
	c := newTestClient(t)
	runs := repository.NewRunRepository(c)
	projects := repository.NewProjectRepository(c)
	ctx := testCtx(t)

	projectID, runID, enqueuedAt := seedClaimableRun(t, runs, projects)

	superseded, err := runs.ClaimForDispatch(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	_, err = runs.Heartbeat(ctx, projectID, enqueuedAt, runID, "2026-08-01T00:01:30Z", superseded.Attempt)
	require.NoError(t, err, "the attempt that holds the run heartbeats normally")

	// Lease expires; the sweeper requeues; a live dispatcher claims it.
	_, err = runs.Requeue(ctx, projectID, enqueuedAt, runID, "2026-08-01T00:01:30Z")
	require.NoError(t, err)
	live, err := runs.ClaimForDispatch(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Greater(t, live.Attempt, superseded.Attempt)

	liveLease := "2026-08-01T00:05:00Z"
	_, err = runs.Heartbeat(ctx, projectID, enqueuedAt, runID, liveLease, live.Attempt)
	require.NoError(t, err)

	// The superseded dispatcher's heartbeat loop ticks. The run is "running"
	// — it is simply running for somebody else.
	_, staleErr := runs.Heartbeat(ctx, projectID, enqueuedAt, runID, "2099-01-01T00:00:00Z", superseded.Attempt)
	require.ErrorIs(t, staleErr, apperr.ErrConflict,
		"the conflict is the only way the superseded dispatcher learns to stop executing")

	after, err := c.GetRunByID(ctx, runID)
	require.NoError(t, err)
	require.Equal(t, liveLease, after.LeaseExpiresAt,
		"the live attempt's deadline must be exactly where it left it; a stale renewal hides a dead runner from the sweeper")
	require.Equal(t, db.RunStatusRunning, after.Status)
}

// The unfenced path is unchanged: a run claimed outside the dispatcher (the
// event-ingest transition, cmd/seedrun, every pre-fencing test) has no
// attempt to compare and heartbeats exactly as it always did.
func TestHeartbeat_AnUnfencedRunStillHeartbeats(t *testing.T) {
	c := newTestClient(t)
	runs := repository.NewRunRepository(c)
	projects := repository.NewProjectRepository(c)
	ctx := testCtx(t)

	projectID, runID, enqueuedAt := seedClaimableRun(t, runs, projects)
	claimed, err := runs.Claim(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Zero(t, claimed.Attempt)

	updated, err := runs.Heartbeat(ctx, projectID, enqueuedAt, runID, "2026-08-01T00:01:30Z", claimed.Attempt)
	require.NoError(t, err)
	require.Equal(t, "2026-08-01T00:01:30Z", updated.LeaseExpiresAt)
}
