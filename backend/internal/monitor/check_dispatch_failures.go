package monitor

import (
	"context"
	"fmt"
	"time"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// Defaults for DispatchFailureCheck. A rate alone is a bad alert: one run
// enqueued and one run failed is a 100% failure rate and means nothing, so
// the minimum sample is what stops the first bad run of a quiet morning
// from paging. An hour is long enough to collect a sample at this
// platform's run volume and short enough that the alert is about now.
const (
	DefaultFailureWindow    = time.Hour
	DefaultFailureRate      = 0.5
	DefaultFailureMinSample = 4
)

// DispatchFailureCheck raises AlertDispatchFailures when the share of runs
// that failed, out of the runs that reached any terminal state in the
// window, crosses a threshold.
//
// It counts what the platform did, not what a target did. That distinction
// is real and this check cannot fully make it: a customer whose staging
// environment is down produces failed runs that are not the platform's
// fault. The threshold and minimum sample are there to make a single bad
// target unable to page anyone on its own, and the runbook's first step is
// to separate the two. Alerting on a rate this coarse is a deliberate
// starting point — the issue that asked for this named alert fatigue as
// the risk and asked for four signals rather than everything measurable.
type DispatchFailureCheck struct {
	runs      runLister
	window    time.Duration
	rate      float64
	minSample int
}

// DispatchFailureOption configures a DispatchFailureCheck.
type DispatchFailureOption func(*DispatchFailureCheck)

// WithFailureWindow overrides DefaultFailureWindow.
func WithFailureWindow(window time.Duration) DispatchFailureOption {
	return func(c *DispatchFailureCheck) {
		if window > 0 {
			c.window = window
		}
	}
}

// WithFailureThreshold overrides the rate and minimum sample.
func WithFailureThreshold(rate float64, minSample int) DispatchFailureOption {
	return func(c *DispatchFailureCheck) {
		if rate > 0 {
			c.rate = rate
		}
		if minSample > 0 {
			c.minSample = minSample
		}
	}
}

// NewDispatchFailureCheck builds a DispatchFailureCheck over runs.
func NewDispatchFailureCheck(runs runLister, opts ...DispatchFailureOption) *DispatchFailureCheck {
	c := &DispatchFailureCheck{
		runs:      runs,
		window:    DefaultFailureWindow,
		rate:      DefaultFailureRate,
		minSample: DefaultFailureMinSample,
	}
	for _, opt := range opts {
		opt(c)
	}
	return c
}

// ID implements Check.
func (c *DispatchFailureCheck) ID() AlertID { return AlertDispatchFailures }

// Evaluate implements Check.
func (c *DispatchFailureCheck) Evaluate(ctx context.Context, now time.Time) ([]Alert, error) {
	from := now.Add(-c.window).UTC().Format(time.RFC3339Nano)

	failed, err := c.runs.QueueSince(ctx, db.RunStatusFailed, from)
	if err != nil {
		return nil, fmt.Errorf("monitor: dispatch-failure-rate: listing failed runs: %w", err)
	}
	completed, err := c.runs.QueueSince(ctx, db.RunStatusCompleted, from)
	if err != nil {
		return nil, fmt.Errorf("monitor: dispatch-failure-rate: listing completed runs: %w", err)
	}

	// Cancelled runs are left out of both halves on purpose: a human
	// stopping a run is not the platform failing and not the platform
	// succeeding, and putting cancellations in the denominator would let
	// a busy operator dilute a real failure rate below the threshold.
	sample := len(failed) + len(completed)
	if sample < c.minSample {
		return nil, nil
	}
	observed := float64(len(failed)) / float64(sample)
	if observed < c.rate {
		return nil, nil
	}

	return []Alert{{
		ID: AlertDispatchFailures,
		Summary: fmt.Sprintf("%d of %d runs failed in the last %s (%.0f%%)",
			len(failed), sample, c.window, observed*100),
		Detail: fmt.Sprintf(
			"window:     %s (runs enqueued since %s)\nfailed:     %d\ncompleted:  %d\nrate:       %.0f%% (threshold %.0f%%, minimum sample %d)\n\n%s\n\n"+
				"This counts terminal runs; cancelled runs are in neither half. A single\n"+
				"broken customer target can produce failed runs that are not a platform\n"+
				"fault — the runbook's first step separates the two.",
			c.window, from, len(failed), len(completed), observed*100, c.rate*100, c.minSample,
			failureReasonSummary(failed)),
		FiredAt: now,
	}}, nil
}

// failureReasonSummary lists the distinct failure reasons in the window,
// with counts. It is the single most useful thing to put in front of a
// responder: identical reasons across every failure means one cause, and
// the reason string already names the stage that failed.
func failureReasonSummary(failed []db.Run) string {
	if len(failed) == 0 {
		return "failure reasons: (none recorded)"
	}
	counts := map[string]int{}
	order := []string{}
	for _, run := range failed {
		reason := run.FailureReason
		if reason == "" {
			reason = "(no failure_reason recorded)"
		}
		if _, seen := counts[reason]; !seen {
			order = append(order, reason)
		}
		counts[reason]++
	}
	out := "failure reasons:"
	for _, reason := range order {
		out += fmt.Sprintf("\n  %2d x %s", counts[reason], reason)
	}
	return out
}
