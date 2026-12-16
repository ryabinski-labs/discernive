package repository

import (
	"context"
	"fmt"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// RunRepository is the repository for Run entities. Enqueue/Claim/Complete
// are the run lifecycle's three transitions, all operating on GSI2 (the
// run-queue index) under the hood — see internal/db/run.go.
type RunRepository struct {
	db *db.Client
}

// NewRunRepository builds a RunRepository over client.
func NewRunRepository(client *db.Client) *RunRepository {
	return &RunRepository{db: client}
}

// Enqueue creates a run in the "queued" status.
func (r *RunRepository) Enqueue(ctx context.Context, run db.Run) error {
	if err := r.db.EnqueueRun(ctx, run); err != nil {
		return fmt.Errorf("repository: RunRepository.Enqueue: %w", err)
	}
	return nil
}

// Claim atomically transitions a run from "queued" to "running". Returns
// apperr.ErrConflict if the run was not queued — including the case where
// another caller claimed it first (AC4).
func (r *RunRepository) Claim(ctx context.Context, projectID, enqueuedAt, runID string) (db.Run, error) {
	run, err := r.db.ClaimRun(ctx, projectID, enqueuedAt, runID)
	if err != nil {
		return db.Run{}, fmt.Errorf("repository: RunRepository.Claim: %w", err)
	}
	return run, nil
}

// ClaimForDispatch is Claim plus a new fencing attempt — see
// db.ClaimRunForDispatch. Used by internal/dispatch; the event-ingest
// transition in internal/runs keeps using Claim.
func (r *RunRepository) ClaimForDispatch(ctx context.Context, projectID, enqueuedAt, runID string) (db.Run, error) {
	run, err := r.db.ClaimRunForDispatch(ctx, projectID, enqueuedAt, runID)
	if err != nil {
		return db.Run{}, fmt.Errorf("repository: RunRepository.ClaimForDispatch: %w", err)
	}
	return run, nil
}

// Heartbeat refreshes a running run's lease deadline to leaseExpiresAt (an
// RFC3339Nano timestamp the caller — internal/dispatch.Dispatcher, from its
// injected Clock — computes; this method performs no clock reads of its
// own). Returns apperr.ErrConflict if the run is not "running".
func (r *RunRepository) Heartbeat(ctx context.Context, projectID, enqueuedAt, runID, leaseExpiresAt string, expectedAttempt int64) (db.Run, error) {
	run, err := r.db.HeartbeatRun(ctx, projectID, enqueuedAt, runID, leaseExpiresAt, expectedAttempt)
	if err != nil {
		return db.Run{}, fmt.Errorf("repository: RunRepository.Heartbeat: %w", err)
	}
	return run, nil
}

// Requeue moves a run whose lease expired back to "queued" (ADR 0010's
// requeue-once step), conditioned on the run still carrying the exact
// stale expectedLeaseExpiresAt the caller observed. Returns
// apperr.ErrConflict if that condition no longer holds (a heartbeat or
// another sweep pass won the race).
func (r *RunRepository) Requeue(ctx context.Context, projectID, enqueuedAt, runID, expectedLeaseExpiresAt string) (db.Run, error) {
	run, err := r.db.RequeueRun(ctx, projectID, enqueuedAt, runID, expectedLeaseExpiresAt)
	if err != nil {
		return db.Run{}, fmt.Errorf("repository: RunRepository.Requeue: %w", err)
	}
	return run, nil
}

// FailExpiredLease terminally fails a run whose lease expired a second time
// (ADR 0010's fail step), conditioned like Requeue on the exact stale
// expectedLeaseExpiresAt the caller observed. Returns apperr.ErrConflict if
// that condition no longer holds.
func (r *RunRepository) FailExpiredLease(ctx context.Context, projectID, enqueuedAt, runID, reason, expectedLeaseExpiresAt string) (db.Run, error) {
	run, err := r.db.FailExpiredLeaseRun(ctx, projectID, enqueuedAt, runID, reason, expectedLeaseExpiresAt)
	if err != nil {
		return db.Run{}, fmt.Errorf("repository: RunRepository.FailExpiredLease: %w", err)
	}
	return run, nil
}

// Complete atomically transitions a run from "running" to "completed",
// recording its final score and coverage. Returns apperr.ErrConflict if the
// run was not running.
func (r *RunRepository) Complete(ctx context.Context, projectID, enqueuedAt, runID string, score, coverage float64) (db.Run, error) {
	run, err := r.db.CompleteRun(ctx, projectID, enqueuedAt, runID, score, coverage)
	if err != nil {
		return db.Run{}, fmt.Errorf("repository: RunRepository.Complete: %w", err)
	}
	return run, nil
}

// Get fetches a run by project, enqueue timestamp and id. Returns
// apperr.ErrNotFound if no such run exists.
func (r *RunRepository) Get(ctx context.Context, projectID, enqueuedAt, runID string) (db.Run, error) {
	run, err := r.db.GetRun(ctx, projectID, enqueuedAt, runID)
	if err != nil {
		return db.Run{}, fmt.Errorf("repository: RunRepository.Get: %w", err)
	}
	return run, nil
}

// GetByID resolves a bare run id to the primary Run item. Returns
// apperr.ErrNotFound if no such run exists.
func (r *RunRepository) GetByID(ctx context.Context, runID string) (db.Run, error) {
	run, err := r.db.GetRunByID(ctx, runID)
	if err != nil {
		return db.Run{}, fmt.Errorf("repository: RunRepository.GetByID: %w", err)
	}
	return run, nil
}

// SetRunMode persists run_mode onto an existing run — see db.Client.SetRunMode.
func (r *RunRepository) SetRunMode(ctx context.Context, projectID, enqueuedAt, runID, runMode string) error {
	if err := r.db.SetRunMode(ctx, projectID, enqueuedAt, runID, runMode); err != nil {
		return fmt.Errorf("repository: RunRepository.SetRunMode: %w", err)
	}
	return nil
}

func (r *RunRepository) SetRunResultMetadata(ctx context.Context, projectID, enqueuedAt, runID string, metadata db.RunResultMetadata) error {
	if err := r.db.SetRunResultMetadata(ctx, projectID, enqueuedAt, runID, metadata); err != nil {
		return fmt.Errorf("repository: RunRepository.SetRunResultMetadata: %w", err)
	}
	return nil
}

// SetRunBudget persists what a run spent and the ceiling it spent against,
// for a run that will not produce a hand-off — see db.Client.SetRunBudget.
func (r *RunRepository) SetRunBudget(ctx context.Context, projectID, enqueuedAt, runID string, maxUsd, spentUsd float64) error {
	if err := r.db.SetRunBudget(ctx, projectID, enqueuedAt, runID, maxUsd, spentUsd); err != nil {
		return fmt.Errorf("repository: RunRepository.SetRunBudget: %w", err)
	}
	return nil
}

// Fail atomically transitions a run from "running" to "failed", recording
// reason as the run's FailureReason. Returns apperr.ErrConflict if the run
// was not running.
func (r *RunRepository) Fail(ctx context.Context, projectID, enqueuedAt, runID, reason string) (db.Run, error) {
	run, err := r.db.FailRun(ctx, projectID, enqueuedAt, runID, reason)
	if err != nil {
		return db.Run{}, fmt.Errorf("repository: RunRepository.Fail: %w", err)
	}
	return run, nil
}

// Cancel atomically transitions a run to "cancelled" from "queued" or
// "running". Returns apperr.ErrConflict if the run is already terminal.
func (r *RunRepository) Cancel(ctx context.Context, projectID, enqueuedAt, runID string) (db.Run, error) {
	run, err := r.db.CancelRun(ctx, projectID, enqueuedAt, runID)
	if err != nil {
		return db.Run{}, fmt.Errorf("repository: RunRepository.Cancel: %w", err)
	}
	return run, nil
}

// Void marks a terminal run as not a measurement of the product, carrying the
// reason a reader needs to judge whether that was honest. Returns
// apperr.ErrConflict if the run has not finished yet.
func (r *RunRepository) Void(ctx context.Context, projectID, enqueuedAt, runID, reason, at string) (db.Run, error) {
	run, err := r.db.VoidRun(ctx, projectID, enqueuedAt, runID, reason, at)
	if err != nil {
		return db.Run{}, fmt.Errorf("repository: RunRepository.Void: %w", err)
	}
	return run, nil
}

// Unvoid restores a voided run to being read as a measurement. Returns
// apperr.ErrConflict if the run was not voided.
func (r *RunRepository) Unvoid(ctx context.Context, projectID, enqueuedAt, runID string) (db.Run, error) {
	run, err := r.db.UnvoidRun(ctx, projectID, enqueuedAt, runID)
	if err != nil {
		return db.Run{}, fmt.Errorf("repository: RunRepository.Unvoid: %w", err)
	}
	return run, nil
}

// NextEventSeq atomically allocates the next event sequence number for a
// run's SSE timeline.
func (r *RunRepository) NextEventSeq(ctx context.Context, projectID, enqueuedAt, runID string) (int64, error) {
	seq, err := r.db.NextEventSeq(ctx, projectID, enqueuedAt, runID)
	if err != nil {
		return 0, fmt.Errorf("repository: RunRepository.NextEventSeq: %w", err)
	}
	return seq, nil
}

// List returns every run for a project, oldest enqueued first.
func (r *RunRepository) List(ctx context.Context, projectID string) ([]db.Run, error) {
	list, err := r.db.ListRunsByProject(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("repository: RunRepository.List: %w", err)
	}
	return list, nil
}

// Queue returns every run currently in the given status, FIFO
// (oldest-enqueued-first) — the operator queue view.
func (r *RunRepository) Queue(ctx context.Context, status string) ([]db.Run, error) {
	list, err := r.db.QueryRunQueue(ctx, status)
	if err != nil {
		return nil, fmt.Errorf("repository: RunRepository.Queue: %w", err)
	}
	return list, nil
}

// QueueSince returns runs in the given status enqueued at or after
// enqueuedFrom, FIFO — the bounded form of Queue, for callers that read a
// terminal-status partition on a loop. See db.QueryRunQueueSince.
func (r *RunRepository) QueueSince(ctx context.Context, status, enqueuedFrom string) ([]db.Run, error) {
	list, err := r.db.QueryRunQueueSince(ctx, status, enqueuedFrom)
	if err != nil {
		return nil, fmt.Errorf("repository: RunRepository.QueueSince: %w", err)
	}
	return list, nil
}
