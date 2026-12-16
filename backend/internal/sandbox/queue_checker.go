package sandbox

import (
	"context"
	"fmt"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// RunLister queries runs by status.
type RunLister interface {
	Queue(ctx context.Context, status string) ([]db.Run, error)
}

// RepositoryRunQueueChecker implements RunQueueChecker using RunRepository or any RunLister.
type RepositoryRunQueueChecker struct {
	runs RunLister
}

// NewRepositoryRunQueueChecker constructs a new RepositoryRunQueueChecker.
func NewRepositoryRunQueueChecker(runs RunLister) *RepositoryRunQueueChecker {
	return &RepositoryRunQueueChecker{runs: runs}
}

// HasActiveRuns checks if any runs are currently in "queued" or "running" status.
func (c *RepositoryRunQueueChecker) HasActiveRuns(ctx context.Context) (bool, error) {
	queued, err := c.runs.Queue(ctx, db.RunStatusQueued)
	if err != nil {
		return false, fmt.Errorf("sandbox: querying queued runs: %w", err)
	}
	if len(queued) > 0 {
		return true, nil
	}

	running, err := c.runs.Queue(ctx, db.RunStatusRunning)
	if err != nil {
		return false, fmt.Errorf("sandbox: querying running runs: %w", err)
	}
	return len(running) > 0, nil
}
