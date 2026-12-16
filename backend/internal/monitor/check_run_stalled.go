package monitor

import (
	"context"
	"fmt"
	"time"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// DefaultTimeboxMinutes is the timebox a stalled-run check assumes when
// the run itself carries none. It matches the Standard scope preset
// (internal/projects.scopePresets), which is the preset a caller who did
// not choose one gets.
//
// This fallback is not an edge case, it is the main path for the incident
// this check exists for. EffectiveConfig is stamped from the runner's
// hand-off, and on 2026-08-10 no hand-off ever arrived — the route back to
// the control plane was the thing that was broken. A check that could only
// read the timebox off the hand-off would have been blind to exactly the
// outage it was written to catch.
const DefaultTimeboxMinutes = 90

// DefaultStallGrace is added to a run's timebox before it counts as
// stalled. The timebox is the runner's own budget, and a run legitimately
// spends a little past it finishing the turn it is in and posting its
// results; paging on the timebox itself would page on every slow run.
const DefaultStallGrace = 15 * time.Minute

// runLister is the slice of repository.RunRepository this package uses.
// Narrow on purpose: a watcher holds a read-only view of the system it
// watches, and nothing here should be able to write a run.
type runLister interface {
	Queue(ctx context.Context, status string) ([]db.Run, error)
	QueueSince(ctx context.Context, status, enqueuedFrom string) ([]db.Run, error)
}

// TimeboxFunc resolves how long a run was allowed to take.
type TimeboxFunc func(db.Run) time.Duration

// timeboxFromRun prefers what the run says it enforced and falls back to
// the platform default. See DefaultTimeboxMinutes for why the fallback
// carries the weight it does.
func timeboxFromRun(run db.Run) time.Duration {
	if run.EffectiveConfig != nil && run.EffectiveConfig.TimeboxMinutes > 0 {
		return time.Duration(run.EffectiveConfig.TimeboxMinutes) * time.Minute
	}
	return DefaultTimeboxMinutes * time.Minute
}

// RunStalledCheck raises AlertRunStalled for every run that has been
// "running" for longer than its timebox plus a grace period.
//
// It deliberately overlaps with internal/dispatch.Sweeper without
// duplicating it. The sweeper acts on a dead dispatcher — a lease that
// stopped being refreshed — and repairs the run. This check acts on a live
// dispatcher that is getting nowhere, which the sweeper cannot see at all
// because the lease is being refreshed exactly as designed, and it repairs
// nothing: it tells a human. Those are different failures with different
// responses, which is why this is a second thing and not a flag on the
// first.
type RunStalledCheck struct {
	runs    runLister
	timebox TimeboxFunc
	grace   time.Duration
}

// RunStalledOption configures a RunStalledCheck.
type RunStalledOption func(*RunStalledCheck)

// WithStallGrace overrides DefaultStallGrace.
func WithStallGrace(grace time.Duration) RunStalledOption {
	return func(c *RunStalledCheck) { c.grace = grace }
}

// WithTimeboxFunc overrides how a run's allowed duration is resolved.
func WithTimeboxFunc(fn TimeboxFunc) RunStalledOption {
	return func(c *RunStalledCheck) { c.timebox = fn }
}

// NewRunStalledCheck builds a RunStalledCheck over runs.
func NewRunStalledCheck(runs runLister, opts ...RunStalledOption) *RunStalledCheck {
	c := &RunStalledCheck{runs: runs, timebox: timeboxFromRun, grace: DefaultStallGrace}
	for _, opt := range opts {
		opt(c)
	}
	return c
}

// ID implements Check.
func (c *RunStalledCheck) ID() AlertID { return AlertRunStalled }

// Evaluate implements Check.
func (c *RunStalledCheck) Evaluate(ctx context.Context, now time.Time) ([]Alert, error) {
	running, err := c.runs.Queue(ctx, db.RunStatusRunning)
	if err != nil {
		return nil, fmt.Errorf("monitor: run-stalled: listing running runs: %w", err)
	}

	var alerts []Alert
	for _, run := range running {
		enqueued, ok := parseRunTime(run.EnqueuedAt)
		if !ok {
			// A run whose own enqueue time is unreadable cannot be aged.
			// Skipping it is the honest choice: the alternative is to
			// treat an unparseable string as "infinitely old" and page
			// for a data defect under a runbook about stalled runs.
			continue
		}
		allowed := c.timebox(run) + c.grace
		age := now.Sub(enqueued)
		if age <= allowed {
			continue
		}
		alerts = append(alerts, Alert{
			ID:       AlertRunStalled,
			Instance: run.RunID,
			Summary: fmt.Sprintf("run %s has been running for %s (allowed %s)",
				run.RunID, age.Round(time.Minute), allowed.Round(time.Minute)),
			Detail: fmt.Sprintf(
				"project:      %s\nrun:          %s\nenqueued at:  %s\nage:          %s\ntimebox+grace: %s\nlease expires: %s\nrequeues:     %d\n\n"+
					"A live dispatcher is holding this run — the lease is being refreshed, so\n"+
					"internal/dispatch.Sweeper will never touch it. The run is not making\n"+
					"progress, or its results cannot reach the control plane.",
				run.ProjectID, run.RunID, run.EnqueuedAt, age.Round(time.Minute),
				allowed.Round(time.Minute), leaseOrNone(run.LeaseExpiresAt), run.RequeueCount),
			FiredAt: now,
		})
	}
	return alerts, nil
}

func leaseOrNone(raw string) string {
	if raw == "" {
		return "(none recorded)"
	}
	return raw
}

// parseRunTime parses the RFC3339Nano timestamps internal/runs writes.
func parseRunTime(raw string) (time.Time, bool) {
	if raw == "" {
		return time.Time{}, false
	}
	t, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return time.Time{}, false
	}
	return t.UTC(), true
}
