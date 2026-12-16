package db

import (
	"context"
	"errors"
	"sync"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// Covers the RUN# prefix under a project (PK = PROJECT#<id>,
// SK = RUN#<ts>#<run_id>).
func TestRun_PutGetList(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)

	want := Run{
		ProjectID: projectID, RunID: runID, EnqueuedAt: "2026-08-01T00:00:00Z",
		Status: "queued", SkillBundleVer: "2026.07.1",
	}
	require.NoError(t, c.PutRun(ctx, want))

	got, err := c.GetRun(ctx, projectID, "2026-08-01T00:00:00Z", runID)
	require.NoError(t, err)
	require.Equal(t, "queued", got.Status)
	require.Equal(t, projectPK(projectID), got.PK)
	require.Equal(t, runSK("2026-08-01T00:00:00Z", runID), got.SK)

	list, err := c.ListRunsByProject(ctx, projectID)
	require.NoError(t, err)
	require.Len(t, list, 1)
}

func TestRun_GetMissingReturnsNotFound(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	_, err := c.GetRun(ctx, fmtID("project", t), "2026-08-01T00:00:00Z", fmtID("run-missing", t))
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

// TestRun_QueryRunQueueFIFO covers acceptance criterion 4: a GSI2 query
// returns queued runs ordered by enqueue timestamp (FIFO) — oldest
// enqueued first, regardless of the order they were written in.
func TestRun_QueryRunQueueFIFO(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	// One shared "queued" status queue this test owns exclusively, via a
	// unique status value — GSI2 partitions by status, so an
	// unrelated test's queued runs never leak into this query.
	status := "queued-" + uniqueSuffix(t)
	projectID := fmtID("project", t)

	third := Run{ProjectID: projectID, RunID: fmtID("run-third", t), EnqueuedAt: "2026-08-03T00:00:00Z", Status: status}
	first := Run{ProjectID: projectID, RunID: fmtID("run-first", t), EnqueuedAt: "2026-08-01T00:00:00Z", Status: status}
	second := Run{ProjectID: projectID, RunID: fmtID("run-second", t), EnqueuedAt: "2026-08-02T00:00:00Z", Status: status}

	// Written out of order deliberately — FIFO order must come from the
	// query, not from insertion order.
	require.NoError(t, c.PutRun(ctx, third))
	require.NoError(t, c.PutRun(ctx, first))
	require.NoError(t, c.PutRun(ctx, second))

	queue, err := c.QueryRunQueue(ctx, status)
	require.NoError(t, err)
	require.Len(t, queue, 3)
	require.Equal(t, []string{first.RunID, second.RunID, third.RunID}, []string{queue[0].RunID, queue[1].RunID, queue[2].RunID})
	require.Equal(t, []string{"2026-08-01T00:00:00Z", "2026-08-02T00:00:00Z", "2026-08-03T00:00:00Z"},
		[]string{queue[0].EnqueuedAt, queue[1].EnqueuedAt, queue[2].EnqueuedAt})
}

func TestRun_UpdateRunStatusMovesBetweenGSI2Queues(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	fromStatus := "queued-" + uniqueSuffix(t)
	toStatus := "running-" + uniqueSuffix(t)
	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, c.PutRun(ctx, Run{
		ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt, Status: fromStatus,
	}))

	before, err := c.QueryRunQueue(ctx, fromStatus)
	require.NoError(t, err)
	require.Len(t, before, 1)

	require.NoError(t, c.UpdateRunStatus(ctx, projectID, enqueuedAt, runID, toStatus))

	afterFrom, err := c.QueryRunQueue(ctx, fromStatus)
	require.NoError(t, err)
	require.Empty(t, afterFrom)

	afterTo, err := c.QueryRunQueue(ctx, toStatus)
	require.NoError(t, err)
	require.Len(t, afterTo, 1)
	require.Equal(t, runID, afterTo[0].RunID)
	// FIFO position (GSI2SK) is preserved across a status transition.
	require.Equal(t, enqueuedAt, afterTo[0].EnqueuedAt)
}

// TestRun_ClaimRunSucceedsFromQueued covers the happy path of AC4: claiming
// a queued run atomically transitions it to running and moves it between
// GSI2's per-status queues.
func TestRun_ClaimRunSucceedsFromQueued(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))

	claimed, err := c.ClaimRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, RunStatusRunning, claimed.Status)

	got, err := c.GetRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, RunStatusRunning, got.Status)
}

// TestRun_ClaimRunFailsWhenNotQueued covers the sequential half of AC4: a
// second claim of an already-claimed run gets apperr.ErrConflict, not a raw
// AWS error.
func TestRun_ClaimRunFailsWhenNotQueued(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))

	_, err := c.ClaimRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)

	_, err = c.ClaimRun(ctx, projectID, enqueuedAt, runID)
	require.ErrorIs(t, err, apperr.ErrConflict)
}

// TestRun_ClaimRunConcurrent covers AC4 directly: two concurrent claims of
// the same queued run against DynamoDB Local yield exactly one success and
// one apperr.ErrConflict.
func TestRun_ClaimRunConcurrent(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))

	const attempts = 2
	errs := make([]error, attempts)

	var start sync.WaitGroup
	start.Add(1)
	var done sync.WaitGroup
	done.Add(attempts)

	for i := 0; i < attempts; i++ {
		go func(i int) {
			defer done.Done()
			start.Wait() // line every goroutine up so both fire as close together as possible
			_, err := c.ClaimRun(ctx, projectID, enqueuedAt, runID)
			errs[i] = err
		}(i)
	}
	start.Done()
	done.Wait()

	successes, conflicts := 0, 0
	for _, err := range errs {
		switch {
		case err == nil:
			successes++
		case errors.Is(err, apperr.ErrConflict):
			conflicts++
		default:
			t.Fatalf("unexpected error from concurrent ClaimRun: %v", err)
		}
	}
	require.Equal(t, 1, successes, "exactly one concurrent claim must succeed")
	require.Equal(t, 1, conflicts, "exactly one concurrent claim must fail with ErrConflict")

	got, err := c.GetRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, RunStatusRunning, got.Status)
}

// TestRun_ClaimRunHighConcurrency is a QA-added stress test for AC4: the
// literal acceptance criterion only requires two concurrent claimers, but
// "atomic" should hold for any number of racing callers, not just exactly
// two — a conditional-write implementation that happens to serialize two
// callers correctly (e.g. by luck of request timing) could still let a
// third or fourth racer slip through if the condition check and the write
// aren't genuinely atomic. Ten callers race for the same queued run against
// DynamoDB Local; exactly one must win and the other nine must all get
// apperr.ErrConflict, never a raw AWS error and never a second win.
func TestRun_ClaimRunHighConcurrency(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))

	const attempts = 10
	errs := make([]error, attempts)

	var start sync.WaitGroup
	start.Add(1)
	var done sync.WaitGroup
	done.Add(attempts)

	for i := 0; i < attempts; i++ {
		go func(i int) {
			defer done.Done()
			start.Wait()
			_, err := c.ClaimRun(ctx, projectID, enqueuedAt, runID)
			errs[i] = err
		}(i)
	}
	start.Done()
	done.Wait()

	successes, conflicts := 0, 0
	for _, err := range errs {
		switch {
		case err == nil:
			successes++
		case errors.Is(err, apperr.ErrConflict):
			conflicts++
		default:
			t.Fatalf("unexpected error from concurrent ClaimRun: %v", err)
		}
	}
	require.Equal(t, 1, successes, "exactly one of %d concurrent claims must succeed", attempts)
	require.Equal(t, attempts-1, conflicts, "every other concurrent claim must fail with ErrConflict")

	got, err := c.GetRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, RunStatusRunning, got.Status)
}

// TestRun_CompleteRunFromRunning covers Run enqueue/claim/complete
// operating on GSI2 end-to-end, and that CompleteRun is itself conditional
// (ErrConflict if the run was never claimed).
func TestRun_CompleteRunFromRunning(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt, SourceAccessToken: "one-run-token", SourceGitHubPAT: []byte("sealed-source-pat")}))

	_, err := c.CompleteRun(ctx, projectID, enqueuedAt, runID, 92.5, 0.87)
	require.ErrorIs(t, err, apperr.ErrConflict, "completing a run that was never claimed must conflict")

	_, err = c.ClaimRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	_, err = c.HeartbeatRun(ctx, projectID, enqueuedAt, runID, "2026-08-01T00:01:30Z", 0)
	require.NoError(t, err)

	completed, err := c.CompleteRun(ctx, projectID, enqueuedAt, runID, 92.5, 0.87)
	require.NoError(t, err)
	require.Equal(t, RunStatusCompleted, completed.Status)
	require.InDelta(t, 92.5, completed.Score, 0.0001)
	require.InDelta(t, 0.87, completed.Coverage, 0.0001)
	require.Empty(t, completed.SourceAccessToken, "terminal runs must not retain a source bearer token")
	require.Empty(t, completed.SourceGitHubPAT, "terminal runs must not retain a sealed PAT")
	require.Empty(t, completed.LeaseExpiresAt, "terminal runs must not retain a stale lease")

	got, err := c.GetRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, RunStatusCompleted, got.Status)
}

func TestRun_SetRunResultMetadataPersistsDiagnosticsOnlyWhileRunning(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)
	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))
	require.ErrorIs(t, c.SetRunResultMetadata(ctx, projectID, enqueuedAt, runID, RunResultMetadata{}), apperr.ErrInvalidInput)
	_, err := c.ClaimRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)

	metadata := RunResultMetadata{
		RunMode:             "replay",
		ResultsDigest:       "sha256:digest",
		ComprehensionMisses: []string{"GET /undocumented"},
		BudgetMaxUsd:        8,
		BudgetSpentUsd:      2.5,
		TerminationReason:   "completed",
		TargetEnvStatus:     "ready",
		DegradedPhases:      []RunDegradedPhase{{Phase: "recall", Reason: "partial schema"}},
		TestingNotes:        []string{"Used fixture evidence."},
	}
	require.NoError(t, c.SetRunResultMetadata(ctx, projectID, enqueuedAt, runID, metadata))

	got, err := c.GetRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, metadata.RunMode, got.RunMode)
	require.Equal(t, metadata.ResultsDigest, got.ResultsDigest)
	require.Equal(t, metadata.ComprehensionMisses, got.ComprehensionMisses)
	require.Equal(t, metadata.BudgetMaxUsd, got.BudgetMaxUsd)
	require.Equal(t, metadata.BudgetSpentUsd, got.BudgetSpentUsd)
	require.Equal(t, metadata.TerminationReason, got.TerminationReason)
	require.Equal(t, metadata.TargetEnvStatus, got.TargetEnvStatus)
	require.Equal(t, metadata.DegradedPhases, got.DegradedPhases)
	require.Equal(t, metadata.TestingNotes, got.TestingNotes)

	_, err = c.CancelRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.ErrorIs(t, c.SetRunResultMetadata(ctx, projectID, enqueuedAt, runID, metadata), apperr.ErrConflict)
}

// TestRun_SetRunBudgetRecordsSpendWithoutAHandOff covers the case
// SetRunResultMetadata structurally cannot: a run that spent real money and
// then failed before it had a run_mode or a results_digest to report. The
// two assertions that matter are that the write lands with neither of those
// fields supplied, and that it is still gated on the run being live.
func TestRun_SetRunBudgetRecordsSpendWithoutAHandOff(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)
	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))
	// Validation precedes the write, so a queued run is enough to reach it.
	require.ErrorIs(t, c.SetRunBudget(ctx, projectID, enqueuedAt, runID, -1, 0), apperr.ErrInvalidInput)
	require.ErrorIs(t, c.SetRunBudget(ctx, projectID, enqueuedAt, runID, 8, -0.5), apperr.ErrInvalidInput)
	// A queued run is not a running one; the condition must reject it.
	require.ErrorIs(t, c.SetRunBudget(ctx, projectID, enqueuedAt, runID, 8, 3), apperr.ErrConflict)

	_, err := c.ClaimRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)

	require.NoError(t, c.SetRunBudget(ctx, projectID, enqueuedAt, runID, 8, 3.0000001))

	got, err := c.GetRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.InDelta(t, 8, got.BudgetMaxUsd, 0.0001)
	require.InDelta(t, 3.0000001, got.BudgetSpentUsd, 0.0000001)
	require.Empty(t, got.RunMode, "a failed run has no hand-off; SetRunBudget must not invent one")
	require.Empty(t, got.ResultsDigest, "a failed run has no hand-off; SetRunBudget must not invent one")
	require.Equal(t, RunStatusRunning, got.Status, "recording spend is not a state transition")

	// Zero is a real answer — a run that failed before spending anything must
	// be able to say so, not be indistinguishable from one that never reported.
	require.NoError(t, c.SetRunBudget(ctx, projectID, enqueuedAt, runID, 8, 0))
	got, err = c.GetRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Zero(t, got.BudgetSpentUsd)

	_, err = c.CancelRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.ErrorIs(t, c.SetRunBudget(ctx, projectID, enqueuedAt, runID, 8, 4), apperr.ErrConflict)
}

// TestRun_GetByIDResolvesViaIndex covers the RunIndex lookup item
// EnqueueRun writes alongside the primary Run item: GetRunByID resolves a
// bare run id (all it has, per every /runs/{id} route) with no project id
// or enqueued_at in hand.
func TestRun_GetByIDResolvesViaIndex(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, c.EnqueueRun(ctx, Run{TenantID: "tenant-a", ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))

	got, err := c.GetRunByID(ctx, runID)
	require.NoError(t, err)
	require.Equal(t, runID, got.RunID)
	require.Equal(t, projectID, got.ProjectID)
	require.Equal(t, enqueuedAt, got.EnqueuedAt)
	require.Equal(t, "tenant-a", got.TenantID)
	require.Equal(t, RunStatusQueued, got.Status)
}

func TestRun_GetByIDMissingReturnsNotFound(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	_, err := c.GetRunByID(ctx, fmtID("run-missing", t))
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

// TestRun_FailRunFromRunning covers the running->failed transition AC5
// requires alongside completed.
func TestRun_FailRunFromRunning(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt, SourceGitHubPAT: []byte("sealed-source-pat")}))

	_, err := c.FailRun(ctx, projectID, enqueuedAt, runID, "dispatch: resolving project: boom")
	require.ErrorIs(t, err, apperr.ErrConflict, "failing a run that was never claimed must conflict")

	_, err = c.ClaimRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	_, err = c.HeartbeatRun(ctx, projectID, enqueuedAt, runID, "2026-08-01T00:01:30Z", 0)
	require.NoError(t, err)

	failed, err := c.FailRun(ctx, projectID, enqueuedAt, runID, "dispatch: resolving project: boom")
	require.NoError(t, err)
	require.Equal(t, RunStatusFailed, failed.Status)
	require.Equal(t, "dispatch: resolving project: boom", failed.FailureReason, "FailRun must persist the failure reason")
	require.Empty(t, failed.SourceGitHubPAT, "terminal runs must not retain a sealed PAT")
	require.Empty(t, failed.LeaseExpiresAt, "terminal runs must not retain a stale lease")
}

func TestRun_FailExpiredLeaseRunPurgesSourcePAT(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"
	leaseExpiresAt := "2026-08-01T00:05:00Z"
	require.NoError(t, c.EnqueueRun(ctx, Run{
		ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt,
		SourceAccessToken: "source-token", SourceGitHubPAT: []byte("sealed-source-pat"),
	}))
	_, err := c.ClaimRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	_, err = c.HeartbeatRun(ctx, projectID, enqueuedAt, runID, leaseExpiresAt, 0)
	require.NoError(t, err)

	failed, err := c.FailExpiredLeaseRun(ctx, projectID, enqueuedAt, runID, "lease expired", leaseExpiresAt)
	require.NoError(t, err)
	require.Equal(t, RunStatusFailed, failed.Status)
	require.Empty(t, failed.SourceAccessToken)
	require.Empty(t, failed.SourceGitHubPAT)
}

// TestRun_CancelRunFromQueued and TestRun_CancelRunFromRunning cover AC5's
// two valid "from" states for cancellation.
func TestRun_CancelRunFromQueued(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt, SourceAccessToken: "one-run-token", SourceGitHubPAT: []byte("sealed-source-pat")}))

	cancelled, err := c.CancelRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, RunStatusCancelled, cancelled.Status)
	require.Empty(t, cancelled.SourceAccessToken)
	require.Empty(t, cancelled.SourceGitHubPAT)
}

func TestRun_CancelRunFromRunning(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))
	_, err := c.ClaimRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)

	cancelled, err := c.CancelRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, RunStatusCancelled, cancelled.Status)
}

// TestRun_CancelRunFromTerminalConflicts covers AC5's "any other transition
// returns 409" at the db layer: cancelling an already-terminal run
// conflicts, for every terminal state.
func TestRun_CancelRunFromTerminalConflicts(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	cases := []struct {
		name    string
		prepare func(ctx context.Context, projectID, enqueuedAt, runID string) error
	}{
		{"completed", func(ctx context.Context, projectID, enqueuedAt, runID string) error {
			if _, err := c.ClaimRun(ctx, projectID, enqueuedAt, runID); err != nil {
				return err
			}
			_, err := c.CompleteRun(ctx, projectID, enqueuedAt, runID, 90, 0.9)
			return err
		}},
		{"failed", func(ctx context.Context, projectID, enqueuedAt, runID string) error {
			if _, err := c.ClaimRun(ctx, projectID, enqueuedAt, runID); err != nil {
				return err
			}
			_, err := c.FailRun(ctx, projectID, enqueuedAt, runID, "test failure")
			return err
		}},
		{"cancelled", func(ctx context.Context, projectID, enqueuedAt, runID string) error {
			_, err := c.CancelRun(ctx, projectID, enqueuedAt, runID)
			return err
		}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			projectID := fmtID("project", t)
			runID := fmtID("run", t)
			enqueuedAt := "2026-08-01T00:00:00Z"
			require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))
			require.NoError(t, tc.prepare(ctx, projectID, enqueuedAt, runID))

			_, err := c.CancelRun(ctx, projectID, enqueuedAt, runID)
			require.ErrorIs(t, err, apperr.ErrConflict)
		})
	}
}

// TestRun_NextEventSeqIsMonotonicAndAtomic covers the seq allocation AC4's
// no-duplicates/no-gaps replay guarantee depends on: concurrent callers
// never observe the same seq twice.
func TestRun_NextEventSeqIsMonotonicAndAtomic(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"
	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))

	first, err := c.NextEventSeq(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, int64(1), first)

	second, err := c.NextEventSeq(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, int64(2), second)

	const attempts = 10
	seqs := make([]int64, attempts)
	var start, done sync.WaitGroup
	start.Add(1)
	done.Add(attempts)
	for i := 0; i < attempts; i++ {
		go func(i int) {
			defer done.Done()
			start.Wait()
			seq, err := c.NextEventSeq(ctx, projectID, enqueuedAt, runID)
			require.NoError(t, err)
			seqs[i] = seq
		}(i)
	}
	start.Done()
	done.Wait()

	seen := make(map[int64]bool, attempts)
	for _, s := range seqs {
		require.False(t, seen[s], "seq %d allocated twice", s)
		seen[s] = true
	}
}

// TestRun_EnqueueRunWritesIndexAtomically covers EnqueueRun's transactional
// write: a duplicate run id (both the primary item and its RunIndex already
// exist) is rejected as a conflict rather than silently overwritten.
func TestRun_EnqueueRunDuplicateRunIDConflicts(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)

	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: "2026-08-01T00:00:00Z"}))

	err := c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: "2026-08-02T00:00:00Z"})
	require.ErrorIs(t, err, apperr.ErrConflict)
}

// TestRun_QueryRunQueueSinceBoundsToTheWindow is internal/monitor's read
// path: a watcher that re-reads a whole terminal-status partition every
// tick becomes the largest read in the system on a table whose whole point
// is that runs accumulate, so QueryRunQueueSince must exclude anything
// enqueued before the window rather than returning everything and letting
// the caller filter.
func TestRun_QueryRunQueueSinceBoundsToTheWindow(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	status := "failed-" + uniqueSuffix(t)
	projectID := fmtID("project", t)

	before := Run{ProjectID: projectID, RunID: fmtID("run-before", t), EnqueuedAt: "2026-08-01T00:00:00Z", Status: status}
	atBoundary := Run{ProjectID: projectID, RunID: fmtID("run-at-boundary", t), EnqueuedAt: "2026-08-02T00:00:00Z", Status: status}
	after := Run{ProjectID: projectID, RunID: fmtID("run-after", t), EnqueuedAt: "2026-08-03T00:00:00Z", Status: status}

	require.NoError(t, c.PutRun(ctx, before))
	require.NoError(t, c.PutRun(ctx, atBoundary))
	require.NoError(t, c.PutRun(ctx, after))

	windowed, err := c.QueryRunQueueSince(ctx, status, "2026-08-02T00:00:00Z")
	require.NoError(t, err)
	require.Len(t, windowed, 2, "must exclude the run enqueued before the window and include the boundary")
	require.Equal(t, []string{atBoundary.RunID, after.RunID}, []string{windowed[0].RunID, windowed[1].RunID})

	full, err := c.QueryRunQueue(ctx, status)
	require.NoError(t, err)
	require.Len(t, full, 3, "sanity: the unbounded query still sees all three")
}

// --- Voiding: withdrawing the claim that a result measures the product ---

// A void is only meaningful once there is a result to disown. Voiding a run
// the dispatcher is still writing to would race that write, and the condition
// has to refuse it here rather than in a handler, because the handler is not
// the only caller.
func TestRun_VoidRunOnlyFromTerminal(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	terminal := []struct {
		name    string
		prepare func(ctx context.Context, projectID, enqueuedAt, runID string) error
	}{
		{"completed", func(ctx context.Context, projectID, enqueuedAt, runID string) error {
			if _, err := c.ClaimRun(ctx, projectID, enqueuedAt, runID); err != nil {
				return err
			}
			_, err := c.CompleteRun(ctx, projectID, enqueuedAt, runID, 41, 0.6)
			return err
		}},
		{"failed", func(ctx context.Context, projectID, enqueuedAt, runID string) error {
			if _, err := c.ClaimRun(ctx, projectID, enqueuedAt, runID); err != nil {
				return err
			}
			_, err := c.FailRun(ctx, projectID, enqueuedAt, runID, "test failure")
			return err
		}},
		{"cancelled", func(ctx context.Context, projectID, enqueuedAt, runID string) error {
			_, err := c.CancelRun(ctx, projectID, enqueuedAt, runID)
			return err
		}},
	}

	for _, tc := range terminal {
		t.Run(tc.name, func(t *testing.T) {
			projectID := fmtID("project", t)
			runID := fmtID("run", t)
			enqueuedAt := "2026-08-01T00:00:00Z"
			require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))
			require.NoError(t, tc.prepare(ctx, projectID, enqueuedAt, runID))

			voided, err := c.VoidRun(ctx, projectID, enqueuedAt, runID, "the identity never decrypted", "2026-08-27T00:00:00Z")
			require.NoError(t, err)
			require.Equal(t, "2026-08-27T00:00:00Z", voided.VoidedAt)
			require.Equal(t, "the identity never decrypted", voided.VoidedReason)
		})
	}

	t.Run("queued", func(t *testing.T) {
		projectID := fmtID("project", t)
		runID := fmtID("run", t)
		enqueuedAt := "2026-08-01T00:00:00Z"
		require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))

		_, err := c.VoidRun(ctx, projectID, enqueuedAt, runID, "too early", "2026-08-27T00:00:00Z")
		require.ErrorIs(t, err, apperr.ErrConflict)
	})

	t.Run("running", func(t *testing.T) {
		projectID := fmtID("project", t)
		runID := fmtID("run", t)
		enqueuedAt := "2026-08-01T00:00:00Z"
		require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))
		_, err := c.ClaimRun(ctx, projectID, enqueuedAt, runID)
		require.NoError(t, err)

		_, err = c.VoidRun(ctx, projectID, enqueuedAt, runID, "still running", "2026-08-27T00:00:00Z")
		require.ErrorIs(t, err, apperr.ErrConflict)
	})
}

// The reason is the whole point of the mechanism: a reader has to be able to
// see why a number was disowned and disagree with it. An empty one is refused
// at the storage boundary, not only by the service that usually calls it.
func TestRun_VoidRunRequiresAReason(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"
	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))
	_, err := c.CancelRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)

	_, err = c.VoidRun(ctx, projectID, enqueuedAt, runID, "", "2026-08-27T00:00:00Z")
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

// Voiding does not change the run's status: the queue views, monitors and
// GSIs keyed on status keep describing the run correctly, because the run
// really did complete. Only the claim that its number measures the product is
// withdrawn.
func TestRun_VoidRunLeavesTheStatusAndTheResultAlone(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"
	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))
	_, err := c.ClaimRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	_, err = c.CompleteRun(ctx, projectID, enqueuedAt, runID, 41, 0.6)
	require.NoError(t, err)

	voided, err := c.VoidRun(ctx, projectID, enqueuedAt, runID, "the browser could not decrypt the identity", "2026-08-27T00:00:00Z")
	require.NoError(t, err)
	require.Equal(t, RunStatusCompleted, voided.Status, "a voided run still completed")
	require.InDelta(t, 41, voided.Score, 1e-9, "the number survives; only the claim about it is withdrawn")

	stored, err := c.GetRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, "2026-08-27T00:00:00Z", stored.VoidedAt)
	require.Equal(t, "the browser could not decrypt the identity", stored.VoidedReason)
}

// Someone who voids in haste and then writes the sentence properly must not
// have to unvoid first — re-voiding rewrites the reason rather than erroring.
func TestRun_VoidRunRewritesTheReasonRatherThanConflicting(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"
	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))
	_, err := c.CancelRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)

	_, err = c.VoidRun(ctx, projectID, enqueuedAt, runID, "bad run", "2026-08-27T00:00:00Z")
	require.NoError(t, err)

	corrected, err := c.VoidRun(ctx, projectID, enqueuedAt, runID,
		"the identity hand-off dropped the wrapping key, so every capability recorded the target crashing",
		"2026-08-27T01:00:00Z")
	require.NoError(t, err)
	require.Equal(t, "2026-08-27T01:00:00Z", corrected.VoidedAt)
	require.Contains(t, corrected.VoidedReason, "wrapping key")
}

// A judgement that cannot be withdrawn is one nobody will make carefully.
// Unvoiding removes both attributes rather than blanking them, leaving the
// item in exactly the shape it had before.
func TestRun_UnvoidRunRestoresTheRunAndConflictsWhenNotVoided(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)

	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"
	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))
	_, err := c.CancelRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)

	_, err = c.UnvoidRun(ctx, projectID, enqueuedAt, runID)
	require.ErrorIs(t, err, apperr.ErrConflict, "a run that was never voided has nothing to restore")

	_, err = c.VoidRun(ctx, projectID, enqueuedAt, runID, "voided by mistake", "2026-08-27T00:00:00Z")
	require.NoError(t, err)

	restored, err := c.UnvoidRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Empty(t, restored.VoidedAt)
	require.Empty(t, restored.VoidedReason)

	stored, err := c.GetRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Empty(t, stored.VoidedAt)
	require.Empty(t, stored.VoidedReason)
}

// The bring-up cost has to survive the write, not just the struct. The runner
// measures what putting an app on a device costs and nothing on this side read
// it until #275, so this is the first test that the number reaches storage at
// all.
func TestRun_SetRunResultMetadataStoresWhatTheBringUpCost(t *testing.T) {
	c := newTestClient(t)
	ctx := testCtx(t)
	projectID := fmtID("project", t)
	runID := fmtID("run", t)
	enqueuedAt := "2026-08-01T00:00:00Z"

	require.NoError(t, c.EnqueueRun(ctx, Run{ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))
	_, err := c.ClaimRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)

	// ADR 0042 measurement 9's numbers.
	metadata := RunResultMetadata{
		RunMode:       "live",
		ResultsDigest: "sha256:digest",
		MobileBringUp: &RunMobileBringUp{
			CeilingMs:   900_000,
			BringUps:    1,
			ElapsedMs:   673_866,
			Enforcement: "continue",
			Stages:      map[string]int64{"device.acquire": 102_604, "app.install": 40_223},
		},
	}
	require.NoError(t, c.SetRunResultMetadata(ctx, projectID, enqueuedAt, runID, metadata))

	got, err := c.GetRun(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.NotNil(t, got.MobileBringUp)
	require.Equal(t, 1, got.MobileBringUp.BringUps)
	require.Equal(t, int64(673_866), got.MobileBringUp.ElapsedMs)
	require.Equal(t, "continue", got.MobileBringUp.Enforcement)
	// The per-stage split is the part a budget is planned against, and a map is
	// the one field here that a marshalling change could quietly flatten.
	require.Equal(t, int64(102_604), got.MobileBringUp.Stages["device.acquire"])
	require.Equal(t, int64(40_223), got.MobileBringUp.Stages["app.install"])
	// A stage no bring-up ran is absent, not zero: this run supplied its
	// binary, so it never built one.
	_, built := got.MobileBringUp.Stages["build"]
	require.False(t, built)
}
