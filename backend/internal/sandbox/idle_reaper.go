package sandbox

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"
)

// RunQueueChecker inspects whether any test runs are queued or executing.
type RunQueueChecker interface {
	HasActiveRuns(ctx context.Context) (bool, error)
}

// Default reaper configuration
const (
	DefaultIdleThreshold = 15 * time.Minute
	DefaultCheckInterval = 1 * time.Minute
)

// IdleReaper automatically decommissions the ephemeral sandbox when no runs
// have been queued or active for an idle threshold duration.
type IdleReaper struct {
	provisioner   Provisioner
	checker       RunQueueChecker
	idleThreshold time.Duration
	checkInterval time.Duration
	logger        *slog.Logger

	mu         sync.Mutex
	lastActive time.Time
}

// ReaperOption configures an IdleReaper.
type ReaperOption func(*IdleReaper)

// WithIdleThreshold overrides the idle threshold.
func WithIdleThreshold(d time.Duration) ReaperOption {
	return func(r *IdleReaper) { r.idleThreshold = d }
}

// WithCheckInterval overrides the polling interval.
func WithCheckInterval(d time.Duration) ReaperOption {
	return func(r *IdleReaper) { r.checkInterval = d }
}

// WithReaperLogger overrides the default logger.
func WithReaperLogger(logger *slog.Logger) ReaperOption {
	return func(r *IdleReaper) { r.logger = logger }
}

// NewIdleReaper constructs a new IdleReaper.
func NewIdleReaper(provisioner Provisioner, checker RunQueueChecker, opts ...ReaperOption) *IdleReaper {
	r := &IdleReaper{
		provisioner:   provisioner,
		checker:       checker,
		idleThreshold: DefaultIdleThreshold,
		checkInterval: DefaultCheckInterval,
		logger:        slog.Default(),
		lastActive:    time.Now(),
	}
	for _, opt := range opts {
		opt(r)
	}
	return r
}

// Tick executes one evaluation cycle of the idle reaper.
func (r *IdleReaper) Tick(ctx context.Context) error {
	r.mu.Lock()
	defer r.mu.Unlock()

	hasActive, err := r.checker.HasActiveRuns(ctx)
	if err != nil {
		return fmt.Errorf("sandbox: idle reaper checking active runs: %w", err)
	}

	now := time.Now()
	if hasActive {
		r.lastActive = now
		return nil
	}

	idleDuration := now.Sub(r.lastActive)
	if idleDuration < r.idleThreshold {
		// Not yet idle enough to tear down
		return nil
	}

	status, err := r.provisioner.GetStatus(ctx)
	if err != nil {
		return fmt.Errorf("sandbox: idle reaper checking sandbox status: %w", err)
	}

	if !status.Active {
		// Already offline
		return nil
	}

	r.logger.Info("sandbox: idle threshold exceeded with no active runs; tearing down ephemeral sandbox",
		"idle_duration", idleDuration.String(),
		"threshold", r.idleThreshold.String(),
		"pool_id", status.PoolID,
	)

	if err := r.provisioner.TearDownSandbox(ctx); err != nil {
		return fmt.Errorf("sandbox: idle reaper tearing down sandbox: %w", err)
	}

	r.logger.Info("sandbox: idle teardown complete")
	return nil
}

// Run executes the periodic idle reaper loop until ctx is cancelled.
//
// It announces both ends of its own life. This loop was once started on the
// API's 30-second startup context, so it returned on its first select at
// every boot and the ephemeral sandbox was never reaped — for months, the
// only visible sign was a node pool that stayed up. A reaper that says when
// it starts and why it stopped makes that failure one grep away instead of
// an infrastructure bill.
func (r *IdleReaper) Run(ctx context.Context) {
	r.logger.Info("sandbox: idle reaper started",
		"threshold", r.idleThreshold.String(),
		"check_interval", r.checkInterval.String(),
	)

	ticker := time.NewTicker(r.checkInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			r.logger.Warn("sandbox: idle reaper stopped; nothing will tear the sandbox down until it runs again",
				"cause", context.Cause(ctx),
			)
			return
		case <-ticker.C:
			if err := r.Tick(ctx); err != nil {
				r.logger.Warn("sandbox: idle reaper tick failed", "error", err)
			}
		}
	}
}
