package monitor

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

func TestDispatchFailureCheck_BelowMinimumSampleNeverFires(t *testing.T) {
	runs := newFakeRuns()
	for i := 0; i < 3; i++ {
		runs.add(db.Run{RunID: "f" + string(rune('a'+i)), Status: db.RunStatusFailed, EnqueuedAt: rfc(base.Add(-time.Minute))})
	}
	// 3 failed, 0 completed = 100% failure — but below DefaultFailureMinSample.
	check := NewDispatchFailureCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Empty(t, alerts, "a 100%% rate over 3 runs is below the minimum sample of 4")
}

func TestDispatchFailureCheck_FiresAboveThreshold(t *testing.T) {
	runs := newFakeRuns()
	for i := 0; i < 6; i++ {
		runs.add(db.Run{RunID: "f" + string(rune('a'+i)), Status: db.RunStatusFailed, EnqueuedAt: rfc(base.Add(-time.Minute)), FailureReason: "dispatch: executing run: boom"})
	}
	for i := 0; i < 2; i++ {
		runs.add(db.Run{RunID: "c" + string(rune('a'+i)), Status: db.RunStatusCompleted, EnqueuedAt: rfc(base.Add(-time.Minute))})
	}
	// 6 of 8 = 75%, above the default 50% threshold, sample of 8 clears the minimum.
	check := NewDispatchFailureCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Len(t, alerts, 1)
	require.Equal(t, AlertDispatchFailures, alerts[0].ID)
	require.Contains(t, alerts[0].Detail, "dispatch: executing run: boom")
}

func TestDispatchFailureCheck_BelowRateDoesNotFire(t *testing.T) {
	runs := newFakeRuns()
	for i := 0; i < 2; i++ {
		runs.add(db.Run{RunID: "f" + string(rune('a'+i)), Status: db.RunStatusFailed, EnqueuedAt: rfc(base.Add(-time.Minute))})
	}
	for i := 0; i < 8; i++ {
		runs.add(db.Run{RunID: "c" + string(rune('a'+i)), Status: db.RunStatusCompleted, EnqueuedAt: rfc(base.Add(-time.Minute))})
	}
	// 2 of 10 = 20%, below the default 50% threshold.
	check := NewDispatchFailureCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Empty(t, alerts)
}

// TestDispatchFailureCheck_CancelledRunsAreExcludedFromTheSample pins the
// deliberate choice: cancellations count toward neither half, so an
// operator who cancels a batch of runs cannot dilute a real failure rate
// below the threshold.
func TestDispatchFailureCheck_CancelledRunsAreExcludedFromTheSample(t *testing.T) {
	runs := newFakeRuns()
	for i := 0; i < 6; i++ {
		runs.add(db.Run{RunID: "f" + string(rune('a'+i)), Status: db.RunStatusFailed, EnqueuedAt: rfc(base.Add(-time.Minute))})
	}
	for i := 0; i < 2; i++ {
		runs.add(db.Run{RunID: "c" + string(rune('a'+i)), Status: db.RunStatusCompleted, EnqueuedAt: rfc(base.Add(-time.Minute))})
	}
	for i := 0; i < 20; i++ {
		runs.add(db.Run{RunID: "x" + string(rune('a'+i)), Status: db.RunStatusCancelled, EnqueuedAt: rfc(base.Add(-time.Minute))})
	}
	check := NewDispatchFailureCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Len(t, alerts, 1, "20 cancellations must not dilute the 75%% failed/completed rate below threshold")
}

func TestDispatchFailureCheck_OutsideWindowIsExcluded(t *testing.T) {
	runs := newFakeRuns()
	for i := 0; i < 6; i++ {
		runs.add(db.Run{RunID: "f" + string(rune('a'+i)), Status: db.RunStatusFailed, EnqueuedAt: rfc(base.Add(-2 * time.Hour))})
	}
	check := NewDispatchFailureCheck(runs, WithFailureWindow(time.Hour))

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Empty(t, alerts, "failures 2 hours ago are outside the 1-hour window")
}

func TestDispatchFailureCheck_PropagatesListError(t *testing.T) {
	check := NewDispatchFailureCheck(failingRuns{err: context.DeadlineExceeded})
	_, err := check.Evaluate(context.Background(), base)
	require.Error(t, err)
}

func TestDispatchFailureCheck_IDIsDispatchFailureRate(t *testing.T) {
	require.Equal(t, AlertDispatchFailures, NewDispatchFailureCheck(newFakeRuns()).ID())
}

func TestDispatchFailureCheck_WithFailureThresholdOverridesRateAndMinSample(t *testing.T) {
	runs := newFakeRuns()
	for i := 0; i < 3; i++ {
		runs.add(db.Run{RunID: "f" + string(rune('a'+i)), Status: db.RunStatusFailed, EnqueuedAt: rfc(base.Add(-time.Minute))})
	}
	runs.add(db.Run{RunID: "c1", Status: db.RunStatusCompleted, EnqueuedAt: rfc(base.Add(-time.Minute))})
	// 3 of 4 = 75%. Default min sample is 4 (met), default rate is 50% (crossed) —
	// so tighten the sample floor to prove the override actually took effect.
	check := NewDispatchFailureCheck(runs, WithFailureThreshold(0.9, 10))

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Empty(t, alerts, "sample of 4 is below the overridden minimum of 10")
}

func TestDispatchFailureCheck_NoFailuresStillReportsNoneRecorded(t *testing.T) {
	runs := newFakeRuns()
	for i := 0; i < 6; i++ {
		runs.add(db.Run{RunID: "f" + string(rune('a'+i)), Status: db.RunStatusFailed, EnqueuedAt: rfc(base.Add(-time.Minute))})
	}
	check := NewDispatchFailureCheck(runs, WithFailureThreshold(0.5, 4))
	// All failed, no reason set on any — exercises the empty-reason branch.
	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Len(t, alerts, 1)
	require.Contains(t, alerts[0].Detail, "(no failure_reason recorded)")
}
