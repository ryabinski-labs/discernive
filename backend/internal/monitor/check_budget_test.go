package monitor

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

func TestBudgetBreachCheck_FiresWhenSpendExceedsCeiling(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-over", ProjectID: "proj-1", Status: db.RunStatusCompleted,
		EnqueuedAt: rfc(base.Add(-time.Hour)), BudgetMaxUsd: 8.00, BudgetSpentUsd: 12.50,
	})
	check := NewBudgetBreachCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Len(t, alerts, 1)
	require.Equal(t, AlertBudgetBreached, alerts[0].ID)
	require.Equal(t, "run-over", alerts[0].Instance)
	require.Contains(t, alerts[0].Summary, "$12.50")
	require.Contains(t, alerts[0].Summary, "$8.00")
}

func TestBudgetBreachCheck_UnderCeilingDoesNotFire(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-ok", Status: db.RunStatusCompleted,
		EnqueuedAt: rfc(base.Add(-time.Hour)), BudgetMaxUsd: 8.00, BudgetSpentUsd: 4.10,
	})
	check := NewBudgetBreachCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Empty(t, alerts)
}

// TestBudgetBreachCheck_ZeroCeilingMeansUnconfigured pins db.Run.BudgetMaxUsd's
// own documented distinction: zero is "no ceiling was set", not "a ceiling
// of zero" — treating it as the latter would alert on every unbudgeted run.
func TestBudgetBreachCheck_ZeroCeilingMeansUnconfigured(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-unbudgeted", Status: db.RunStatusCompleted,
		EnqueuedAt: rfc(base.Add(-time.Hour)), BudgetMaxUsd: 0, BudgetSpentUsd: 3.00,
	})
	check := NewBudgetBreachCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Empty(t, alerts)
}

// TestBudgetBreachCheck_CoversFailedRunsToo: a run that blew its budget and
// then failed still spent the money.
func TestBudgetBreachCheck_CoversFailedRunsToo(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-failed-over", Status: db.RunStatusFailed,
		EnqueuedAt: rfc(base.Add(-time.Hour)), BudgetMaxUsd: 6.00, BudgetSpentUsd: 9.00,
	})
	check := NewBudgetBreachCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Len(t, alerts, 1)
}

func TestBudgetBreachCheck_OutsideWindowIsExcluded(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-old", Status: db.RunStatusCompleted,
		EnqueuedAt: rfc(base.Add(-48 * time.Hour)), BudgetMaxUsd: 8.00, BudgetSpentUsd: 20.00,
	})
	check := NewBudgetBreachCheck(runs, WithBudgetWindow(24*time.Hour))

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Empty(t, alerts)
}

func TestBudgetBreachCheck_PropagatesListError(t *testing.T) {
	check := NewBudgetBreachCheck(failingRuns{err: context.DeadlineExceeded})
	_, err := check.Evaluate(context.Background(), base)
	require.Error(t, err)
}

func TestBudgetBreachCheck_IDIsRunBudgetBreached(t *testing.T) {
	require.Equal(t, AlertBudgetBreached, NewBudgetBreachCheck(newFakeRuns()).ID())
}

func TestBudgetBreachCheck_DetailNamesPresetAndTerminationWhenRecorded(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-over", Status: db.RunStatusFailed,
		EnqueuedAt: rfc(base.Add(-time.Hour)), BudgetMaxUsd: 8.00, BudgetSpentUsd: 12.50,
		EffectiveConfig:   &db.RunEffectiveConfig{ScopePreset: "standard"},
		TerminationReason: "budget ceiling exceeded",
	})
	check := NewBudgetBreachCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Len(t, alerts, 1)
	require.Contains(t, alerts[0].Detail, "standard")
	require.Contains(t, alerts[0].Detail, "budget ceiling exceeded")
}

func TestBudgetBreachCheck_DetailNamesAbsentPresetAndTermination(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-over", Status: db.RunStatusCompleted,
		EnqueuedAt: rfc(base.Add(-time.Hour)), BudgetMaxUsd: 8.00, BudgetSpentUsd: 12.50,
	})
	check := NewBudgetBreachCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Len(t, alerts, 1)
	require.Contains(t, alerts[0].Detail, "(none recorded)")
}

// TestBudgetBreachCheck_ContinueModeSmallOverrunDoesNotFire is the case this
// alert used to get wrong, with the numbers it got wrong: run
// e315b7bb1f650ee2c2fd38acd5013d6b spent $8.54 against $8.00 and mailed
// hourly for a day about it. Under `continue` the ceiling is advisory by
// design — the run finished measuring instead of reporting the remainder as
// blocked (budget) — so this is the mechanism working, not failing.
func TestBudgetBreachCheck_ContinueModeSmallOverrunDoesNotFire(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-advisory", Status: db.RunStatusCompleted,
		EnqueuedAt: rfc(base.Add(-time.Hour)), BudgetMaxUsd: 8.00, BudgetSpentUsd: 8.54,
		BudgetEnforcement: "continue",
	})
	check := NewBudgetBreachCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Empty(t, alerts)
}

// TestBudgetBreachCheck_StopModeAnyOverrunFires is the other half of the same
// distinction, at the same numbers. Under `stop` the pipeline was supposed to
// have quit dispatching at $8.00, so $0.54 that escaped it is a defect in the
// bound however small the number is.
func TestBudgetBreachCheck_StopModeAnyOverrunFires(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-hard-limit", Status: db.RunStatusCompleted,
		EnqueuedAt: rfc(base.Add(-time.Hour)), BudgetMaxUsd: 8.00, BudgetSpentUsd: 8.54,
		BudgetEnforcement: "stop",
	})
	check := NewBudgetBreachCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Len(t, alerts, 1)
	require.Contains(t, alerts[0].Detail, "enforcement: stop")
	require.Contains(t, alerts[0].Detail, "did not hold")
}

// TestBudgetBreachCheck_UnreportedEnforcementReadsAsContinue pins the
// direction the unknown case is wrong in. Empty is what a hand-off predating
// the field records, and what a failed run records — treating it as `stop`
// would re-fire on every historical run at once.
func TestBudgetBreachCheck_UnreportedEnforcementReadsAsContinue(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-old-handoff", Status: db.RunStatusCompleted,
		EnqueuedAt: rfc(base.Add(-time.Hour)), BudgetMaxUsd: 8.00, BudgetSpentUsd: 8.54,
	})
	check := NewBudgetBreachCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Empty(t, alerts)
}

// TestBudgetBreachCheck_UnreportedEnforcementStillCaughtByTheBand is what
// stops the previous test from being a mute. Whatever the mode, an overrun
// this size is not the tail of the work already in flight.
func TestBudgetBreachCheck_UnreportedEnforcementStillCaughtByTheBand(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-runaway", Status: db.RunStatusCompleted,
		EnqueuedAt: rfc(base.Add(-time.Hour)), BudgetMaxUsd: 8.00, BudgetSpentUsd: 31.00,
	})
	check := NewBudgetBreachCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Len(t, alerts, 1)
	require.Contains(t, alerts[0].Detail, "(none recorded, read as continue)")
	require.Contains(t, alerts[0].Detail, "advisory")
}

// TestBudgetBreachCheck_BandIsExclusiveAtTheLine: a run exactly at the band
// has not passed it. Otherwise the band's own boundary is an alert.
func TestBudgetBreachCheck_BandIsExclusiveAtTheLine(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-at-the-band", Status: db.RunStatusCompleted,
		EnqueuedAt: rfc(base.Add(-time.Hour)), BudgetMaxUsd: 8.00, BudgetSpentUsd: 10.00,
		BudgetEnforcement: "continue",
	})
	check := NewBudgetBreachCheck(runs, WithBudgetOverrunRatio(0.25))

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Empty(t, alerts)
}

// TestBudgetBreachCheck_ZeroRatioRestoresEveryOverrun is the escape hatch: a
// deployment that wants the old any-dollar-over behaviour back can have it
// without a release.
func TestBudgetBreachCheck_ZeroRatioRestoresEveryOverrun(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-a-cent-over", Status: db.RunStatusCompleted,
		EnqueuedAt: rfc(base.Add(-time.Hour)), BudgetMaxUsd: 8.00, BudgetSpentUsd: 8.01,
		BudgetEnforcement: "continue",
	})
	check := NewBudgetBreachCheck(runs, WithBudgetOverrunRatio(0))

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Len(t, alerts, 1)
}

// TestBudgetBreachCheck_NegativeRatioIsIgnored: an inverted comparison would
// alert on the runs inside the band and stay silent on the ones outside it,
// which is worse than any threshold.
func TestBudgetBreachCheck_NegativeRatioIsIgnored(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-advisory", Status: db.RunStatusCompleted,
		EnqueuedAt: rfc(base.Add(-time.Hour)), BudgetMaxUsd: 8.00, BudgetSpentUsd: 8.54,
		BudgetEnforcement: "continue",
	})
	check := NewBudgetBreachCheck(runs, WithBudgetOverrunRatio(-1))

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Empty(t, alerts)
}

// TestBudgetBreachCheck_DetailQuantifiesTheOverrun: the reader's first
// question is whether this is a rounding question or an event, and the
// percentage is what answers it without opening the table.
func TestBudgetBreachCheck_DetailQuantifiesTheOverrun(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-runaway", Status: db.RunStatusCompleted,
		EnqueuedAt: rfc(base.Add(-time.Hour)), BudgetMaxUsd: 8.00, BudgetSpentUsd: 16.00,
		BudgetEnforcement: "continue",
	})
	check := NewBudgetBreachCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Len(t, alerts, 1)
	require.Contains(t, alerts[0].Detail, "over by:     $8.00 (100%)")
}
