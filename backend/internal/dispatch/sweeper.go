package dispatch

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
)

// Sweeper is the compensation path no in-process defer or Tick-level
// compensating write can reach: a dispatcher killed mid-Execute (process
// killed, node lost, OOM) leaves its claimed run at status="running"
// forever, since Tick's own failRun compensation only runs if the same
// goroutine that claimed the run is still alive to run it. Sweeper instead
// runs independently — on the same worker loop as Dispatcher, see cmd's
// wiring — and notices via the lease Dispatcher.Heartbeat stops refreshing
// once its process is gone. See ADR 0010 for why it requeues once before
// failing, rather than failing on the first expiry.
type Sweeper struct {
	runs   *repository.RunRepository
	clock  Clock
	logger *slog.Logger
}

// SweeperOption configures a Sweeper beyond its required dependencies.
type SweeperOption func(*Sweeper)

// WithSweeperLogger overrides the default slog.Default() logger.
func WithSweeperLogger(logger *slog.Logger) SweeperOption {
	return func(s *Sweeper) { s.logger = logger }
}

// WithSweeperClock overrides the default realClock — tests inject a fake so
// "lease expired" is a deterministic function of clock state, never of a
// wall-clock sleep.
func WithSweeperClock(clock Clock) SweeperOption {
	return func(s *Sweeper) { s.clock = clock }
}

// NewSweeper builds a Sweeper over runs.
func NewSweeper(runs *repository.RunRepository, opts ...SweeperOption) *Sweeper {
	s := &Sweeper{runs: runs, clock: realClock{}, logger: slog.Default()}
	for _, opt := range opts {
		opt(s)
	}
	return s
}

// leaseAction is leaseDecision's verdict for one running run.
type leaseAction int

const (
	// leaseActionNone: the run is within its lease, or has no usable lease
	// recorded at all (see leaseDecision) — Sweep must not touch it.
	leaseActionNone leaseAction = iota
	// leaseActionRequeue: the run's lease expired for the first time
	// (RequeueCount == 0) — move it back to "queued" so a live dispatcher
	// can retry it.
	leaseActionRequeue
	// leaseActionFail: the run's lease expired after it had already been
	// requeued once — fail it terminally rather than retry forever.
	leaseActionFail
)

// leaseDecision is Sweeper's pure decision function (ADR 0010): given one
// running run and now — always the caller's injected Clock.Now(), passed
// in as a plain time.Time so this function has no way to reach for the
// wall clock even by accident — it decides what, if anything, Sweep should
// do about it. Same (run, now) in, same leaseAction out, always; no I/O,
// no clock read, no randomness.
//
// A run with no usable LeaseExpiresAt — never set (claimed outside
// Dispatcher; internal/runs' manual event-ingest transition is the one
// example today) or, in principle, corrupt — is leaseActionNone: Sweeper
// only ever acts on runs that opted into the lease protocol by having one,
// per AC3 ("a run within its lease is never touched").
func leaseDecision(run db.Run, now time.Time) leaseAction {
	deadline, ok := parseLeaseDeadline(run.LeaseExpiresAt)
	if !ok {
		return leaseActionNone
	}
	if now.Before(deadline) {
		return leaseActionNone
	}
	if run.RequeueCount == 0 {
		return leaseActionRequeue
	}
	return leaseActionFail
}

// Sweep lists every "running" run (via the same GSI2 queue view Dispatcher
// itself polls) and applies leaseDecision to each, requeuing or failing the
// ones whose lease has expired. It returns the number of runs it acted on
// (requeued + failed) so callers can log/observe sweep activity; a
// leaseActionNone run is not counted.
//
// Both write paths (RunRepository.Requeue, RunRepository.FailExpiredLease)
// are conditioned on the run still carrying the exact stale LeaseExpiresAt
// this Sweep call observed — apperr.ErrConflict there means a heartbeat or
// a concurrent Sweep call won a race, and is silently skipped rather than
// logged as a failure: losing that race is the system working correctly,
// not an error.
func (s *Sweeper) Sweep(ctx context.Context) (int, error) {
	running, err := s.runs.Queue(ctx, db.RunStatusRunning)
	if err != nil {
		return 0, fmt.Errorf("dispatch: sweeper: listing running runs: %w", err)
	}

	now := s.clock.Now()
	swept := 0
	for _, run := range running {
		switch leaseDecision(run, now) {
		case leaseActionNone:
			continue

		case leaseActionRequeue:
			if _, err := s.runs.Requeue(ctx, run.ProjectID, run.EnqueuedAt, run.RunID, run.LeaseExpiresAt); err != nil {
				if errors.Is(err, apperr.ErrConflict) {
					continue
				}
				s.logger.Error("dispatch: sweeper: requeue failed", "run_id", run.RunID, "error", err)
				continue
			}
			s.logger.Warn("dispatch: sweeper: requeued run with expired lease",
				"run_id", run.RunID, "project_id", run.ProjectID, "lease_expires_at", run.LeaseExpiresAt)
			swept++

		case leaseActionFail:
			reason := fmt.Sprintf(
				"dispatch: sweeper: lease expired at %s and run was already requeued once (requeue_count=%d); failing",
				run.LeaseExpiresAt, run.RequeueCount)
			if _, err := s.runs.FailExpiredLease(ctx, run.ProjectID, run.EnqueuedAt, run.RunID, reason, run.LeaseExpiresAt); err != nil {
				if errors.Is(err, apperr.ErrConflict) {
					continue
				}
				s.logger.Error("dispatch: sweeper: fail failed", "run_id", run.RunID, "error", err)
				continue
			}
			s.logger.Error("dispatch: sweeper: failed run with repeatedly expired lease",
				"run_id", run.RunID, "project_id", run.ProjectID, "lease_expires_at", run.LeaseExpiresAt)
			swept++
		}
	}

	return swept, nil
}

// Run runs Sweep every interval until ctx is cancelled — the sweeper's own
// half of "runs on the same worker loop as the dispatcher": cmd/dispatcher
// starts this alongside Dispatcher.Run, in the same process, so a single
// worker deployment covers both claiming new runs and sweeping stale ones.
// A Sweep error is logged and the loop continues, mirroring Dispatcher.Run.
func (s *Sweeper) Run(ctx context.Context, interval time.Duration) error {
	if interval <= 0 {
		interval = DefaultHeartbeatInterval
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			if _, err := s.Sweep(ctx); err != nil {
				s.logger.Error("dispatch: sweeper: sweep failed", "error", err)
			}
		}
	}
}
