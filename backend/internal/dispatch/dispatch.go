// Package dispatch implements the run-claiming worker loop: it polls the
// GSI2 run queue (repository.RunRepository.Queue), atomically claims one
// queued run at a time (repository.RunRepository.Claim — queued->running,
// apperr.ErrConflict if another dispatcher won the race), resolves that
// run's project, and hands both to a RunExecutor seam that actually invokes
// the runner CLI. Two dispatchers racing the same queued run is the normal
// case, not an error path: exactly one gets to run it, the other moves on
// (see TestDispatcher_ConcurrentDispatchersClaimExactlyOnce).
package dispatch

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
)

// RunExecutor is the exec seam: whatever actually drives a claimed run to
// completion. The production implementation (ExecRunExecutor) shells out to
// `runner run` as a subprocess; tests inject a fake that only records the
// call, so the concurrent-claim test can assert "the winner executes the
// runner command" without spawning a real process.
type RunExecutor interface {
	Execute(ctx context.Context, run db.Run, project db.Project) error
}

// DefaultPollInterval is how often Run polls the queue when the caller
// doesn't override it.
const DefaultPollInterval = 2 * time.Second

// Dispatcher claims and executes queued runs, one at a time per Tick call.
// Safe to run many instances concurrently against the same table — that is
// the entire point (horizontal scaling of run execution) — and Claim's
// atomicity is what keeps them from double-executing the same run.
type Dispatcher struct {
	runs     *repository.RunRepository
	projects *repository.ProjectRepository
	executor RunExecutor
	logger   *slog.Logger

	// clock, leaseDuration and heartbeatInterval drive this dispatcher's
	// half of the lease protocol ADR 0010 describes: clock is never
	// time.Now() directly in a test binary, so a fake can advance it
	// deterministically; leaseDuration is how far past clock.Now() each
	// Heartbeat call sets Run.LeaseExpiresAt; heartbeatInterval is how
	// often the background loop started in Tick calls Heartbeat while
	// executor.Execute is in flight. The sweeper half lives in Sweeper.
	clock             Clock
	leaseDuration     time.Duration
	heartbeatInterval time.Duration
}

// Option configures a Dispatcher beyond its required dependencies.
type Option func(*Dispatcher)

// WithLogger overrides the default slog.Default() logger.
func WithLogger(logger *slog.Logger) Option {
	return func(d *Dispatcher) { d.logger = logger }
}

// WithClock overrides the default realClock — tests inject a fake so lease
// deadlines advance deterministically instead of by sleeping.
func WithClock(clock Clock) Option {
	return func(d *Dispatcher) { d.clock = clock }
}

// WithLeaseDuration overrides DefaultLeaseDuration.
func WithLeaseDuration(d time.Duration) Option {
	return func(disp *Dispatcher) { disp.leaseDuration = d }
}

// WithHeartbeatInterval overrides DefaultHeartbeatInterval.
func WithHeartbeatInterval(interval time.Duration) Option {
	return func(d *Dispatcher) { d.heartbeatInterval = interval }
}

// New builds a Dispatcher. executor is called synchronously, in Tick's
// caller's goroutine, once per successfully claimed run.
func New(runs *repository.RunRepository, projects *repository.ProjectRepository, executor RunExecutor, opts ...Option) *Dispatcher {
	d := &Dispatcher{
		runs:              runs,
		projects:          projects,
		executor:          executor,
		logger:            slog.Default(),
		clock:             realClock{},
		leaseDuration:     DefaultLeaseDuration,
		heartbeatInterval: DefaultHeartbeatInterval,
	}
	for _, opt := range opts {
		opt(d)
	}
	return d
}

// Heartbeat extends run's lease deadline to d.clock.Now() plus this
// dispatcher's leaseDuration, and persists it via RunRepository.Heartbeat.
// Exposed as its own method — not just invoked internally from Tick's
// background loop — so a test can assert "the deadline advances while the
// run heartbeats" by calling it directly against an injected Clock, without
// waiting on a real ticker (AC1). Returns apperr.ErrConflict (wrapped) if
// run is no longer "running", or if run's attempt is no longer the current
// one -- which is how a superseded dispatcher finds out it lost the run and
// stops executing (see heartbeatLoop, and db.HeartbeatRun).
func (d *Dispatcher) Heartbeat(ctx context.Context, run db.Run) (db.Run, error) {
	deadline := formatLeaseDeadline(d.clock.Now().Add(d.leaseDuration))
	updated, err := d.runs.Heartbeat(ctx, run.ProjectID, run.EnqueuedAt, run.RunID, deadline, run.Attempt)
	if err != nil {
		return db.Run{}, fmt.Errorf("dispatch: heartbeat run %s: %w", run.RunID, err)
	}
	return updated, nil
}

// Tick attempts to claim and execute exactly one queued run. It walks the
// queue oldest-first and tries each candidate in turn — a run another
// dispatcher claimed first (apperr.ErrConflict) is skipped, not treated as
// an error, so one dispatcher losing a race still makes forward progress on
// the next candidate. Returns claimed=true iff this call claimed (and ran)
// a run.
func (d *Dispatcher) Tick(ctx context.Context) (claimed bool, err error) {
	queued, err := d.runs.Queue(ctx, db.RunStatusQueued)
	if err != nil {
		return false, fmt.Errorf("dispatch: listing queued runs: %w", err)
	}

	for _, candidate := range queued {
		// ClaimForDispatch, not Claim: this is a dispatcher taking the run,
		// so it mints the fencing attempt it will hand to the runner. See
		// db.ClaimRunForDispatch for why the ingest-path claim does not.
		run, claimErr := d.runs.ClaimForDispatch(ctx, candidate.ProjectID, candidate.EnqueuedAt, candidate.RunID)
		if errors.Is(claimErr, apperr.ErrConflict) {
			// Another dispatcher won this run — try the next candidate.
			continue
		}
		if claimErr != nil {
			return false, fmt.Errorf("dispatch: claiming run %s: %w", candidate.RunID, claimErr)
		}

		d.logger.Info("dispatch: claimed run", "run_id", run.RunID, "project_id", run.ProjectID)

		// Record the lease deadline immediately, before doing anything else
		// with the claimed run: a dispatcher killed between Claim and here
		// would otherwise leave a "running" run with no lease at all, which
		// Sweeper (by design — see leaseDecision's doc comment) never
		// touches. This is the write AC1 asserts advances over successive
		// heartbeats.
		leased, hbErr := d.Heartbeat(ctx, run)
		if hbErr != nil {
			dispatchErr := fmt.Errorf("dispatch: recording initial lease for claimed run %s: %w", run.RunID, hbErr)
			// run (not leased, which is the zero value on error) is the
			// pre-heartbeat claimed run failRun needs to address the item.
			d.failRun(ctx, run, dispatchErr)
			return true, dispatchErr
		}
		run = leased

		project, projErr := d.projects.Get(ctx, run.TenantID, run.ProjectID)
		if projErr != nil {
			dispatchErr := fmt.Errorf("dispatch: resolving project %s for claimed run %s: %w", run.ProjectID, run.RunID, projErr)
			d.failRun(ctx, run, dispatchErr)
			return true, dispatchErr
		}

		if execErr := d.executeWithHeartbeat(ctx, run, project); execErr != nil {
			dispatchErr := fmt.Errorf("dispatch: executing run %s: %w", run.RunID, execErr)
			d.failRun(ctx, run, dispatchErr)
			return true, dispatchErr
		}
		return true, nil
	}

	return false, nil
}

// failRun is the compensating write for a Tick failure after a run has
// already been claimed: without it the run is stuck at status=running
// forever — GSI2PK=STATUS#running never surfaces it for requeue, and
// ClaimRun's "status=queued" condition refuses to re-claim it. dispatchErr
// (already wrapped with the failing stage — "resolving project ..." or
// "executing run ...") becomes the run's FailureReason, so both the
// dispatch log and the run resource the runs API returns name what went
// wrong.
//
// If the compensating Fail itself errors — e.g. the run was concurrently
// cancelled out from under this Tick — that error is logged separately,
// alongside (never in place of) the original dispatchErr that triggered
// it, rather than swallowing one or the other.
//
// A conflict is only news when the run is still non-terminal. Cancellation
// is the ordinary path into this branch: cancelling kills the executor, the
// kill surfaces here as a dispatch error, and Fail's running->failed
// condition then refuses because the run is already "cancelled". That is the
// system working, and it used to be reported as
// "run may be stranded in running" at ERROR — an alarm for a strand that had
// not happened, on a run the user had just cancelled themselves.
func (d *Dispatcher) failRun(ctx context.Context, run db.Run, dispatchErr error) {
	if _, failErr := d.runs.Fail(ctx, run.ProjectID, run.EnqueuedAt, run.RunID, dispatchErr.Error()); failErr != nil {
		if errors.Is(failErr, apperr.ErrConflict) {
			current, getErr := d.runs.Get(ctx, run.ProjectID, run.EnqueuedAt, run.RunID)
			if getErr == nil && isTerminalRunStatus(current.Status) {
				d.logger.Info("dispatch: run reached a terminal status before the compensating fail could write one",
					"run_id", run.RunID, "status", current.Status, "dispatch_error", dispatchErr)
				return
			}
		}
		d.logger.Error("dispatch: compensating fail also failed; run may be stranded in running",
			"run_id", run.RunID, "dispatch_error", dispatchErr, "fail_error", failErr)
	}
}

// isTerminalRunStatus reports whether a run has already settled, in which
// case nothing is stranded and no further write is owed. Named against
// db's status constants so a new terminal status is a compile-time
// prompt to come back here rather than a silent new false alarm.
func isTerminalRunStatus(status string) bool {
	switch status {
	case db.RunStatusCompleted, db.RunStatusFailed, db.RunStatusCancelled:
		return true
	default:
		return false
	}
}

// executeWithHeartbeat runs executor.Execute while a background goroutine
// refreshes run's lease every d.heartbeatInterval — the mechanism that
// keeps a long-running Execute's lease alive so Sweeper never mistakes a
// live dispatcher for a dead one. The loop is stopped and drained before
// executeWithHeartbeat returns, whether Execute succeeded or failed, so it
// never outlives the Tick call that started it.
func (d *Dispatcher) executeWithHeartbeat(ctx context.Context, run db.Run, project db.Project) error {
	executionCtx, stopExecution := context.WithCancel(ctx)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		d.heartbeatLoop(executionCtx, run, stopExecution)
	}()

	err := d.executor.Execute(executionCtx, run, project)
	stopExecution()
	wg.Wait()
	return err
}

// heartbeatLoop calls Heartbeat every d.heartbeatInterval until ctx is
// cancelled (by executeWithHeartbeat, once Execute returns). A heartbeat
// failure — most commonly apperr.ErrConflict because Sweeper already
// requeued or failed this run out from under a dispatcher that in fact
// hung rather than died — is logged and the loop keeps trying; it never
// panics and never takes Execute down with it, mirroring "a failing phase
// degrades, it never kills the run" (docs/CONVENTIONS.md).
func (d *Dispatcher) heartbeatLoop(ctx context.Context, run db.Run, stopExecution context.CancelFunc) {
	ticker := time.NewTicker(d.heartbeatInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if _, err := d.Heartbeat(ctx, run); err != nil {
				d.logger.Warn("dispatch: heartbeat failed", "run_id", run.RunID, "error", err)
				if errors.Is(err, apperr.ErrConflict) {
					stopExecution()
					return
				}
			}
		}
	}
}

// Run polls the queue every pollInterval (DefaultPollInterval if zero)
// until ctx is cancelled. A Tick error is logged and the loop continues —
// one failed run must never take the whole worker down, mirroring the
// runner's own "a failing phase degrades, it never kills the run"
// invariant (docs/CONVENTIONS.md).
func (d *Dispatcher) Run(ctx context.Context, pollInterval time.Duration) error {
	if pollInterval <= 0 {
		pollInterval = DefaultPollInterval
	}
	ticker := time.NewTicker(pollInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			if _, err := d.Tick(ctx); err != nil {
				d.logger.Error("dispatch: tick failed", "error", err)
			}
		}
	}
}
