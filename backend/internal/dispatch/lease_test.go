package dispatch

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
)

// seedClaimableRun is the shared setup every lease/sweeper test in this
// package starts from: a project and one run enqueued for it, ready to be
// claimed.
func seedClaimableRun(t *testing.T, runs *repository.RunRepository, projects *repository.ProjectRepository) (projectID, runID, enqueuedAt string) {
	t.Helper()
	ctx := testCtx(t)

	tenantID := uniqueID(t, "tenant")
	projectID = uniqueID(t, "project")
	runID = uniqueID(t, "run")
	enqueuedAt = "2026-08-01T00:00:00Z"

	require.NoError(t, projects.Create(ctx, db.Project{
		TenantID: tenantID, ProjectID: projectID, Name: "p", Repo: "/tmp/x",
		NonProductionAttestation: true, ScopePreset: "quick", MaxBudgetUsd: 2, CreatedAt: enqueuedAt,
	}))
	require.NoError(t, runs.Enqueue(ctx, db.Run{TenantID: tenantID, ProjectID: projectID, RunID: runID, EnqueuedAt: enqueuedAt}))
	return projectID, runID, enqueuedAt
}

// TestDispatcher_HeartbeatAdvancesLeaseDeadline is AC1: a claimed run
// records a lease deadline, and successive heartbeats against an injected
// Clock advance it — asserted without sleeping, by advancing a fakeClock
// and calling Dispatcher.Heartbeat directly.
func TestDispatcher_HeartbeatAdvancesLeaseDeadline(t *testing.T) {
	client := newTestClient(t)
	ctx := testCtx(t)

	runs := repository.NewRunRepository(client)
	projects := repository.NewProjectRepository(client)
	projectID, runID, enqueuedAt := seedClaimableRun(t, runs, projects)

	claimed, err := runs.Claim(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Empty(t, claimed.LeaseExpiresAt, "a freshly claimed run has no lease until Heartbeat records one")

	clock := newFakeClockAtRandomBase(t)
	d := New(runs, projects, &recordingExecutor{}, WithClock(clock), WithLeaseDuration(90*time.Second))

	first, err := d.Heartbeat(ctx, claimed)
	require.NoError(t, err)
	require.NotEmpty(t, first.LeaseExpiresAt, "Heartbeat must record a lease deadline")
	firstDeadline, err := time.Parse(time.RFC3339Nano, first.LeaseExpiresAt)
	require.NoError(t, err)
	require.Equal(t, clock.Now().Add(90*time.Second), firstDeadline)

	// Reading the run back independently confirms the deadline was
	// actually persisted, not just returned in-memory.
	persisted, err := runs.Get(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, first.LeaseExpiresAt, persisted.LeaseExpiresAt)

	clock.Advance(45 * time.Second)
	second, err := d.Heartbeat(ctx, first)
	require.NoError(t, err)
	secondDeadline, err := time.Parse(time.RFC3339Nano, second.LeaseExpiresAt)
	require.NoError(t, err)

	require.True(t, secondDeadline.After(firstDeadline),
		"the lease deadline must advance as the clock advances and the run heartbeats: first=%s second=%s", firstDeadline, secondDeadline)
	require.Equal(t, 45*time.Second, secondDeadline.Sub(firstDeadline))
}

// TestDispatcher_TickRecordsInitialLeaseOnClaim covers the production path
// (not just the standalone Heartbeat call above): Tick itself must record
// a lease deadline the moment it claims a run, using its injected Clock —
// never time.Now() — so a dispatcher killed immediately after Claim still
// leaves a run Sweeper can eventually reach.
func TestDispatcher_TickRecordsInitialLeaseOnClaim(t *testing.T) {
	client := newTestClient(t)
	ctx := testCtx(t)

	runs := repository.NewRunRepository(client)
	projects := repository.NewProjectRepository(client)
	projectID, runID, enqueuedAt := seedClaimableRun(t, runs, projects)

	clock := newFakeClockAtRandomBase(t)
	executor := &recordingExecutor{}
	d := New(runs, projects, executor, WithClock(clock), WithLeaseDuration(90*time.Second))

	claimed, err := d.Tick(ctx)
	require.NoError(t, err)
	require.True(t, claimed)

	got, err := runs.Get(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.NotEmpty(t, got.LeaseExpiresAt, "Tick must record a lease deadline as soon as it claims a run")

	deadline, err := time.Parse(time.RFC3339Nano, got.LeaseExpiresAt)
	require.NoError(t, err)
	require.Equal(t, clock.Now().Add(90*time.Second), deadline)
}

// TestDispatcher_ExecuteWithHeartbeatRefreshesLeaseWhileExecutorRuns proves
// the background heartbeat loop Tick starts around a long-running Execute
// actually refreshes the lease more than once, rather than only recording
// the initial deadline. blockingExecutor blocks until the test signals it,
// giving the heartbeat loop (a short real interval here — only its
// scheduling is wall-clock; the deadline it writes still comes from the
// injected clock) time to fire.
func TestDispatcher_ExecuteWithHeartbeatRefreshesLeaseWhileExecutorRuns(t *testing.T) {
	client := newTestClient(t)
	ctx := testCtx(t)

	runs := repository.NewRunRepository(client)
	projects := repository.NewProjectRepository(client)
	projectID, runID, enqueuedAt := seedClaimableRun(t, runs, projects)

	clock := newFakeClockAtRandomBase(t)
	release := make(chan struct{})
	executor := &blockingExecutor{release: release}
	d := New(runs, projects, executor,
		WithClock(clock),
		WithLeaseDuration(90*time.Second),
		WithHeartbeatInterval(10*time.Millisecond),
	)

	// Tick's own initial Heartbeat (before Execute even starts) will use
	// clock.Now() as it stands right now — capture that expected deadline
	// before advancing the clock, so we can later prove the background
	// loop moved the persisted deadline strictly past it.
	initialDeadline := clock.Now().Add(90 * time.Second)

	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = d.Tick(ctx)
	}()

	// Give the heartbeat loop several real ticks to fire, advancing the
	// fake clock on each one so a background heartbeat produces a strictly
	// later deadline — this is exercising the same Heartbeat write AC1's
	// direct test does, just driven by the background loop instead of a
	// direct call.
	for i := 0; i < 5; i++ {
		time.Sleep(30 * time.Millisecond)
		clock.Advance(time.Second)
	}
	close(release)
	<-done

	got, err := runs.Get(ctx, projectID, enqueuedAt, runID)
	require.NoError(t, err)
	require.NotEmpty(t, got.LeaseExpiresAt)

	deadline, err := time.Parse(time.RFC3339Nano, got.LeaseExpiresAt)
	require.NoError(t, err)
	// If the background loop never refreshed the lease after Tick's
	// initial Heartbeat, the persisted deadline would still equal
	// initialDeadline. A strictly later deadline proves at least one
	// background heartbeat fired after the clock advanced.
	require.True(t, deadline.After(initialDeadline),
		"expected at least one background heartbeat to have refreshed the lease past its initial deadline %s, got %s", initialDeadline, deadline)
}

// blockingExecutor is a RunExecutor that blocks until release is closed —
// the injected seam TestDispatcher_ExecuteWithHeartbeatRefreshesLeaseWhileExecutorRuns
// needs to hold Tick inside Execute long enough for the background
// heartbeat loop to fire more than once.
type blockingExecutor struct {
	release <-chan struct{}
}

func (e *blockingExecutor) Execute(ctx context.Context, run db.Run, project db.Project) error {
	select {
	case <-e.release:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
