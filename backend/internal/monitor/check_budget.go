package monitor

import (
	"context"
	"fmt"
	"time"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// DefaultBudgetWindow bounds how far back the budget check looks. A breach
// is worth knowing about on the day it happens; re-reading every run ever
// completed would page about a breach that was investigated last month.
const DefaultBudgetWindow = 24 * time.Hour

// DefaultBudgetOverrunRatio is how far past its ceiling a run may go, as a
// fraction of that ceiling, before the overrun stops being explicable by
// the runner's "continue" mode and starts being a runaway.
//
// A quarter is not a measurement, it is a band. Under "continue" the run
// crosses the line and then finishes whatever it had already started, so
// the overrun is roughly one dispatch's tail — observed at 6-12% of an
// $8.00 ceiling. 25% sits clear of that and far below anything that would
// show up on an invoice as a surprise. It is an option so a deployment
// that finds the band wrong can move it without a release.
const DefaultBudgetOverrunRatio = 0.25

// BudgetEnforcementStop is the runner's hard-limit mode: at the ceiling the
// pipeline stops dispatching and marks the remainder blocked (budget).
// Mirrors BudgetEnforcement in runner/src/budget.ts.
const BudgetEnforcementStop = "stop"

// BudgetBreachCheck raises AlertBudgetBreached for a terminal run whose
// spend went past the ceiling its scope preset set (FR-8.2) by more than
// that run's enforcement mode can account for.
//
// The ceiling exists so a run cannot cost an unbounded amount, and there
// are two ways the runner can hold it. Under `enforcement: "stop"` it is a
// hard limit: at the line the pipeline stops dispatching. Under the
// default `"continue"` it is advisory: the run finishes measuring and
// reports the overrun as a number, because a report whose headline score
// is computed from the fraction of the product the money reached reads as
// an assessment rather than the partial sample it is (runner/src/budget.ts).
//
// So spend above the ceiling means opposite things in the two modes, and
// this check is the only place that has to tell them apart:
//
//   - "stop": any overrun at all. Dispatch was supposed to have halted and
//     money leaked past it anyway, which is a defect in the mechanism that
//     bounds spend — the one part of the system whose failure mode is
//     money.
//   - "continue", or an unreported mode: only an overrun beyond
//     DefaultBudgetOverrunRatio of the ceiling. Below the band this is the
//     mechanism working as designed, and alerting on it trains the reader
//     to filter the alert that would have caught the runaway.
//
// An empty enforcement is treated as "continue" rather than as unknown-and-
// therefore-alarming: it is the runner's default, and it is also what a
// failed run records (SetRunBudget carries the two numbers and nothing
// else). The band still applies, so a genuinely unbounded run is caught
// whether or not the mode was reported.
//
// It reads completed *and* failed runs. A run that blew its budget and
// then failed spent the money either way, and the failure is the more
// likely shape: money that escapes its bound tends to end badly.
type BudgetBreachCheck struct {
	runs         runLister
	window       time.Duration
	overrunRatio float64
}

// BudgetBreachOption configures a BudgetBreachCheck.
type BudgetBreachOption func(*BudgetBreachCheck)

// WithBudgetWindow overrides DefaultBudgetWindow.
func WithBudgetWindow(window time.Duration) BudgetBreachOption {
	return func(c *BudgetBreachCheck) {
		if window > 0 {
			c.window = window
		}
	}
}

// WithBudgetOverrunRatio overrides DefaultBudgetOverrunRatio. A ratio of
// zero makes every overrun alert under every mode; negative values are
// ignored rather than inverting the comparison.
func WithBudgetOverrunRatio(ratio float64) BudgetBreachOption {
	return func(c *BudgetBreachCheck) {
		if ratio >= 0 {
			c.overrunRatio = ratio
		}
	}
}

// NewBudgetBreachCheck builds a BudgetBreachCheck over runs.
func NewBudgetBreachCheck(runs runLister, opts ...BudgetBreachOption) *BudgetBreachCheck {
	c := &BudgetBreachCheck{runs: runs, window: DefaultBudgetWindow, overrunRatio: DefaultBudgetOverrunRatio}
	for _, opt := range opts {
		opt(c)
	}
	return c
}

// ID implements Check.
func (c *BudgetBreachCheck) ID() AlertID { return AlertBudgetBreached }

// Evaluate implements Check.
func (c *BudgetBreachCheck) Evaluate(ctx context.Context, now time.Time) ([]Alert, error) {
	from := now.Add(-c.window).UTC().Format(time.RFC3339Nano)

	var alerts []Alert
	for _, status := range []string{db.RunStatusCompleted, db.RunStatusFailed} {
		runs, err := c.runs.QueueSince(ctx, status, from)
		if err != nil {
			return nil, fmt.Errorf("monitor: run-budget-breached: listing %s runs: %w", status, err)
		}
		for _, run := range runs {
			// A zero ceiling is "no ceiling was configured", not "a
			// ceiling of zero" — see db.Run.BudgetMaxUsd. Treating it as
			// zero would make every run with no configured budget a
			// breach, which is the classic way an alert gets muted.
			if run.BudgetMaxUsd <= 0 || run.BudgetSpentUsd <= run.BudgetMaxUsd {
				continue
			}
			over := run.BudgetSpentUsd - run.BudgetMaxUsd
			if !c.worthSaying(run, over) {
				continue
			}
			alerts = append(alerts, Alert{
				ID:       AlertBudgetBreached,
				Instance: run.RunID,
				Summary: fmt.Sprintf("run %s spent $%.2f against a $%.2f ceiling",
					run.RunID, run.BudgetSpentUsd, run.BudgetMaxUsd),
				Detail: fmt.Sprintf(
					"project:     %s\nrun:         %s\nstatus:      %s\nenqueued at: %s\nceiling:     $%.2f\nspent:       $%.2f\nover by:     $%.2f (%.0f%%)\npreset:      %s\nenforcement: %s\ntermination: %s\n\n%s",
					run.ProjectID, run.RunID, run.Status, run.EnqueuedAt,
					run.BudgetMaxUsd, run.BudgetSpentUsd, over, over/run.BudgetMaxUsd*100,
					presetOrNone(run.EffectiveConfig), enforcementOrNone(run.BudgetEnforcement),
					terminationOrNone(run.TerminationReason), c.why(run)),
				FiredAt: now,
			})
		}
	}
	return alerts, nil
}

// worthSaying answers whether an overrun is one this run's enforcement mode
// cannot account for. See the type comment for why the two modes differ.
func (c *BudgetBreachCheck) worthSaying(run db.Run, over float64) bool {
	if run.BudgetEnforcement == BudgetEnforcementStop {
		return true
	}
	return over > run.BudgetMaxUsd*c.overrunRatio
}

// why says which of the two readings this alert is, in the body, so the
// reader is not left to infer it from the enforcement line.
func (c *BudgetBreachCheck) why(run db.Run) string {
	if run.BudgetEnforcement == BudgetEnforcementStop {
		return "This run was configured to stop dispatching at its ceiling and spent\n" +
			"past it anyway. The mechanism that bounds spend did not hold, and the\n" +
			"next run does not know that either."
	}
	return fmt.Sprintf(
		"This run's ceiling was advisory — it finished measuring rather than\n"+
			"reporting the remainder as blocked (budget), which is the runner's\n"+
			"default. The overrun is past %.0f%% of the ceiling, which is more than\n"+
			"finishing the work in flight accounts for.", c.overrunRatio*100)
}

func presetOrNone(cfg *db.RunEffectiveConfig) string {
	if cfg == nil || cfg.ScopePreset == "" {
		return "(none recorded)"
	}
	return cfg.ScopePreset
}

func enforcementOrNone(mode string) string {
	if mode == "" {
		return "(none recorded, read as continue)"
	}
	return mode
}

func terminationOrNone(reason string) string {
	if reason == "" {
		return "(none recorded)"
	}
	return reason
}
