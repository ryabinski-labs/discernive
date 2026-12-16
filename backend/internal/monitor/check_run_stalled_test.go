package monitor

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// fakeRuns is an in-memory runLister — every check in this package reads
// through the same narrow interface, so one fake exercises all of them
// without DynamoDB Local. Queue/QueueSince return copies to keep a test's
// mutation of its own fixture from leaking into what the check observed.
type fakeRuns struct {
	byStatus map[string][]db.Run
}

func newFakeRuns() *fakeRuns { return &fakeRuns{byStatus: map[string][]db.Run{}} }

func (f *fakeRuns) add(run db.Run) *fakeRuns {
	f.byStatus[run.Status] = append(f.byStatus[run.Status], run)
	return f
}

func (f *fakeRuns) Queue(_ context.Context, status string) ([]db.Run, error) {
	return append([]db.Run(nil), f.byStatus[status]...), nil
}

func (f *fakeRuns) QueueSince(_ context.Context, status, enqueuedFrom string) ([]db.Run, error) {
	var out []db.Run
	for _, run := range f.byStatus[status] {
		if run.EnqueuedAt >= enqueuedFrom {
			out = append(out, run)
		}
	}
	return out, nil
}

// failingRuns always errors — every check must report the error rather
// than silently returning no alerts, which would read as "nothing is
// wrong" to Monitor.
type failingRuns struct{ err error }

func (f failingRuns) Queue(context.Context, string) ([]db.Run, error)              { return nil, f.err }
func (f failingRuns) QueueSince(context.Context, string, string) ([]db.Run, error) { return nil, f.err }

var base = time.Date(2026, 8, 19, 12, 0, 0, 0, time.UTC)

func rfc(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

func TestRunStalledCheck_FiresPastTimeboxPlusGrace(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-1", ProjectID: "proj-1", Status: db.RunStatusRunning,
		EnqueuedAt: rfc(base.Add(-(DefaultTimeboxMinutes*time.Minute + DefaultStallGrace + time.Minute))),
	})
	check := NewRunStalledCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Len(t, alerts, 1)
	require.Equal(t, "run-1", alerts[0].Instance)
	require.Equal(t, AlertRunStalled, alerts[0].ID)
}

func TestRunStalledCheck_WithinTimeboxDoesNotFire(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-1", ProjectID: "proj-1", Status: db.RunStatusRunning,
		EnqueuedAt: rfc(base.Add(-10 * time.Minute)),
	})
	check := NewRunStalledCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Empty(t, alerts)
}

// TestRunStalledCheck_UsesTheRunsOwnTimeboxWhenPresent is the case a
// hand-off actually arrived: a Quick run (20 minutes) must not get 90
// minutes of grace just because the check has a platform default.
func TestRunStalledCheck_UsesTheRunsOwnTimeboxWhenPresent(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-quick", ProjectID: "proj-1", Status: db.RunStatusRunning,
		EnqueuedAt:      rfc(base.Add(-40 * time.Minute)),
		EffectiveConfig: &db.RunEffectiveConfig{TimeboxMinutes: 20},
	})
	check := NewRunStalledCheck(runs, WithStallGrace(5*time.Minute))

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Len(t, alerts, 1, "40 minutes exceeds a 20-minute timebox plus 5-minute grace")
}

// TestRunStalledCheck_NoHandoffStillFires is the 2026-08-10 shape itself:
// the run never got far enough to stamp EffectiveConfig at all, because the
// hand-off never arrived. The check must still fire off the platform
// default rather than treating an absent timebox as "no ceiling".
func TestRunStalledCheck_NoHandoffStillFires(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-no-handoff", ProjectID: "proj-1", Status: db.RunStatusRunning,
		EnqueuedAt:      rfc(base.Add(-(DefaultTimeboxMinutes*time.Minute + DefaultStallGrace + time.Minute))),
		EffectiveConfig: nil,
	})
	check := NewRunStalledCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Len(t, alerts, 1)
}

func TestRunStalledCheck_UnparseableEnqueuedAtIsSkippedNotTreatedAsInfinitelyOld(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-bad-ts", ProjectID: "proj-1", Status: db.RunStatusRunning,
		EnqueuedAt: "not-a-timestamp",
	})
	check := NewRunStalledCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Empty(t, alerts, "an unparseable enqueue time must not be treated as infinitely old")
}

func TestRunStalledCheck_PropagatesListError(t *testing.T) {
	check := NewRunStalledCheck(failingRuns{err: context.DeadlineExceeded})
	_, err := check.Evaluate(context.Background(), base)
	require.Error(t, err)
}

func TestRunStalledCheck_IDIsRunStalled(t *testing.T) {
	require.Equal(t, AlertRunStalled, NewRunStalledCheck(newFakeRuns()).ID())
}

func TestRunStalledCheck_DetailNamesTheRecordedLease(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-1", ProjectID: "proj-1", Status: db.RunStatusRunning,
		EnqueuedAt:     rfc(base.Add(-(DefaultTimeboxMinutes*time.Minute + DefaultStallGrace + time.Minute))),
		LeaseExpiresAt: "2026-08-19T11:00:00Z",
	})
	check := NewRunStalledCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Len(t, alerts, 1)
	require.Contains(t, alerts[0].Detail, "2026-08-19T11:00:00Z")
}

func TestRunStalledCheck_WithTimeboxFuncOverridesResolution(t *testing.T) {
	runs := newFakeRuns().add(db.Run{
		RunID: "run-1", ProjectID: "proj-1", Status: db.RunStatusRunning,
		EnqueuedAt: rfc(base.Add(-10 * time.Minute)),
	})
	check := NewRunStalledCheck(runs, WithTimeboxFunc(func(db.Run) time.Duration { return time.Minute }), WithStallGrace(0))

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Len(t, alerts, 1, "an overridden 1-minute timebox with no grace must flag a 10-minute-old run")
}

func TestRunStalledCheck_EmptyEnqueuedAtIsSkipped(t *testing.T) {
	runs := newFakeRuns().add(db.Run{RunID: "run-1", Status: db.RunStatusRunning, EnqueuedAt: ""})
	check := NewRunStalledCheck(runs)

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Empty(t, alerts)
}
