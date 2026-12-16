package dispatch

import (
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
)

// TestLeaseDecision_PureFunctionOfRunAndNow is the direct unit test of
// Sweeper's decision function: no DynamoDB, no clock, no I/O — just
// (run, now) in, leaseAction out. It pins down every branch leaseDecision
// has, including the two AC1/AC3-adjacent edges (no lease recorded; lease
// exactly at the boundary) that the DynamoDB-backed tests below don't
// exercise directly.
func TestLeaseDecision_PureFunctionOfRunAndNow(t *testing.T) {
	base := time.Date(2026, 8, 1, 0, 0, 0, 0, time.UTC)

	cases := []struct {
		name string
		run  db.Run
		now  time.Time
		want leaseAction
	}{
		{
			name: "no lease recorded is never touched",
			run:  db.Run{LeaseExpiresAt: ""},
			now:  base,
			want: leaseActionNone,
		},
		{
			name: "unparseable lease is never touched",
			run:  db.Run{LeaseExpiresAt: "not-a-timestamp"},
			now:  base,
			want: leaseActionNone,
		},
		{
			name: "within lease is never touched",
			run:  db.Run{LeaseExpiresAt: formatLeaseDeadline(base.Add(time.Minute))},
			now:  base,
			want: leaseActionNone,
		},
		{
			name: "exactly at the deadline counts as expired",
			run:  db.Run{LeaseExpiresAt: formatLeaseDeadline(base)},
			now:  base,
			want: leaseActionRequeue,
		},
		{
			name: "expired for the first time is requeued",
			run:  db.Run{LeaseExpiresAt: formatLeaseDeadline(base.Add(-time.Second)), RequeueCount: 0},
			now:  base,
			want: leaseActionRequeue,
		},
		{
			name: "expired after already being requeued once is failed",
			run:  db.Run{LeaseExpiresAt: formatLeaseDeadline(base.Add(-time.Second)), RequeueCount: 1},
			now:  base,
			want: leaseActionFail,
		},
		{
			name: "expired after being requeued more than once is still failed",
			run:  db.Run{LeaseExpiresAt: formatLeaseDeadline(base.Add(-time.Second)), RequeueCount: 3},
			now:  base,
			want: leaseActionFail,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			require.Equal(t, tc.want, leaseDecision(tc.run, tc.now))
		})
	}
}

// claimAndLease claims runID (must already be queued) and records its
// initial lease via a Dispatcher built over clock, mirroring exactly what
// Tick does in production — every sweeper test starts from a run in this
// state.
func claimAndLease(t *testing.T, runs *repository.RunRepository, projects *repository.ProjectRepository, clock *fakeClock, projectID, enqueuedAt, runID string) db.Run {
	t.Helper()
	ctx := testCtx(t)

	claimed, err := runs.Claim(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)

	d := New(runs, projects, &recordingExecutor{}, WithClock(clock), WithLeaseDuration(90*time.Second))
	leased, err := d.Heartbeat(ctx, claimed)
	require.NoError(t, err)
	return leased
}

// TestSweeper_LeavesRunWithinLeaseUntouched is AC3: a run whose lease has
// not yet expired must never be moved, requeued or failed by Sweep.
func TestSweeper_LeavesRunWithinLeaseUntouched(t *testing.T) {
	client := newTestClient(t)
	ctx := testCtx(t)

	runs := repository.NewRunRepository(client)
	projects := repository.NewProjectRepository(client)
	projectID, runID, enqueuedAt := seedClaimableRun(t, runs, projects)

	clock := newFakeClockAtRandomBase(t)
	before := claimAndLease(t, runs, projects, clock, projectID, enqueuedAt, runID)
	require.Equal(t, db.RunStatusRunning, before.Status)

	// Advance the clock, but stay well inside the 90s lease.
	clock.Advance(10 * time.Second)

	// Sweep scans every "running" run table-wide (mirroring Dispatcher.Tick's
	// own queue scan), and internal/dispatch's tests share one DynamoDB
	// Local table for the lifetime of this test binary (ADR
	// 0009-test-table-isolation.md's isolation boundary is per *process*,
	// not per test function) — so the returned count can include runs
	// other tests left behind and isn't asserted here. What matters for
	// AC3 is this specific run, addressed by its own primary key below.
	sweeper := NewSweeper(runs, WithSweeperClock(clock))
	_, err := sweeper.Sweep(ctx)
	require.NoError(t, err)

	after, err := runs.Get(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusRunning, after.Status, "status must be untouched")
	require.Equal(t, before.LeaseExpiresAt, after.LeaseExpiresAt, "lease deadline must be untouched")
	require.Equal(t, 0, after.RequeueCount, "requeue count must be untouched")
}

// TestSweeper_RequeuesOnceThenFailsOnSecondExpiry is AC2, exercising ADR
// 0010's chosen policy end to end: the first time a run's lease expires,
// Sweep requeues it (giving a transient dispatcher crash a chance to
// succeed on retry); if it's claimed again and its lease expires a second
// time, Sweep fails it terminally with a reason naming the expired lease.
func TestSweeper_RequeuesOnceThenFailsOnSecondExpiry(t *testing.T) {
	client := newTestClient(t)
	ctx := testCtx(t)

	runs := repository.NewRunRepository(client)
	projects := repository.NewProjectRepository(client)
	projectID, runID, enqueuedAt := seedClaimableRun(t, runs, projects)

	clock := newFakeClockAtRandomBase(t)
	sweeper := NewSweeper(runs, WithSweeperClock(clock))

	// --- First claim, first expiry: requeue, not fail. ---
	claimAndLease(t, runs, projects, clock, projectID, enqueuedAt, runID)
	clock.Advance(91 * time.Second) // past the 90s lease claimAndLease used

	// Sweep's returned count is table-wide (see TestSweeper_LeavesRunWithin
	// LeaseUntouched's comment) and isn't asserted; this run's own fields,
	// read back by primary key below, are what AC2 actually needs.
	_, err := sweeper.Sweep(ctx)
	require.NoError(t, err)

	afterFirstExpiry, err := runs.Get(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusQueued, afterFirstExpiry.Status, "a run whose lease expires for the first time must be requeued, not failed")
	require.Equal(t, 1, afterFirstExpiry.RequeueCount)
	require.Empty(t, afterFirstExpiry.LeaseExpiresAt, "the lease is cleared on requeue")
	require.Empty(t, afterFirstExpiry.FailureReason, "a requeue must not set a failure reason")

	// Sweeping again immediately (still no new claim) must leave this run
	// alone: its status is "queued" now, so it's outside Sweep's GSI2
	// query entirely (it only lists status=running).
	_, err = sweeper.Sweep(ctx)
	require.NoError(t, err)
	stillQueued, err := runs.Get(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusQueued, stillQueued.Status)
	require.Equal(t, 1, stillQueued.RequeueCount)

	// --- Second claim (a live dispatcher retrying it), second expiry: fail. ---
	claimAndLease(t, runs, projects, clock, projectID, enqueuedAt, runID)
	clock.Advance(91 * time.Second)

	_, err = sweeper.Sweep(ctx)
	require.NoError(t, err)

	afterSecondExpiry, err := runs.Get(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusFailed, afterSecondExpiry.Status,
		"a run already requeued once whose lease expires again must be terminally failed")
	require.Equal(t, 1, afterSecondExpiry.RequeueCount, "FailExpiredLease must not itself bump RequeueCount")
	require.NotEmpty(t, afterSecondExpiry.FailureReason)
	require.True(t,
		strings.Contains(afterSecondExpiry.FailureReason, "lease") && strings.Contains(afterSecondExpiry.FailureReason, "expired"),
		"failure reason must name the expired lease, got %q", afterSecondExpiry.FailureReason)
}

// TestRunRepository_RequeueAndFailExpiredLeaseAreConditionedOnStaleLeaseValue
// proves the optimistic-concurrency guard Sweeper relies on: Requeue and
// FailExpiredLease both require the caller's expectedLeaseExpiresAt to
// still match what's stored. This is what stops Sweep from clobbering a
// run whose dispatcher heartbeated (lease refreshed to a new, non-expired
// value) in the window between Sweep listing the run and Sweep's write —
// a real race Sweeper.Sweep can't be made to hit deterministically in a
// test, but the guard it depends on is fully exercised here.
func TestRunRepository_RequeueAndFailExpiredLeaseAreConditionedOnStaleLeaseValue(t *testing.T) {
	client := newTestClient(t)
	ctx := testCtx(t)

	runs := repository.NewRunRepository(client)
	projects := repository.NewProjectRepository(client)
	projectID, runID, enqueuedAt := seedClaimableRun(t, runs, projects)

	clock := newFakeClockAtRandomBase(t)
	leased := claimAndLease(t, runs, projects, clock, projectID, enqueuedAt, runID)
	staleLease := leased.LeaseExpiresAt

	// The run's dispatcher heartbeats — a live dispatcher, not a dead one
	// — advancing the lease to a fresh value the sweeper hasn't seen.
	clock.Advance(1 * time.Second)
	d := New(runs, projects, &recordingExecutor{}, WithClock(clock), WithLeaseDuration(90*time.Second))
	refreshed, err := d.Heartbeat(ctx, leased)
	require.NoError(t, err)
	require.NotEqual(t, staleLease, refreshed.LeaseExpiresAt)

	// A sweep that had listed the run before the heartbeat landed would
	// try to act using the now-stale lease value — both write paths must
	// refuse, leaving the freshly-heartbeated run alone.
	_, err = runs.Requeue(ctx, projectID, enqueuedAt, runID, staleLease)
	require.ErrorIs(t, err, apperr.ErrConflict, "Requeue must refuse a stale expected lease value")

	_, err = runs.FailExpiredLease(ctx, projectID, enqueuedAt, runID, "should not apply", staleLease)
	require.ErrorIs(t, err, apperr.ErrConflict, "FailExpiredLease must refuse a stale expected lease value")

	stillRunning, err := runs.Get(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusRunning, stillRunning.Status, "neither stale write may have taken effect")
	require.Equal(t, refreshed.LeaseExpiresAt, stillRunning.LeaseExpiresAt)

	// The current (correct) lease value is honored normally.
	_, err = runs.Requeue(ctx, projectID, enqueuedAt, runID, refreshed.LeaseExpiresAt)
	require.NoError(t, err, "Requeue must succeed once the expected lease value matches what's stored")
}
