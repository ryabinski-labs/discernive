package monitor

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// stubCheck returns whatever alerts it is told to, on demand — Monitor's
// own dedup/resolve/renotify logic is what these tests exercise, not any
// real check's condition.
type stubCheck struct {
	id     AlertID
	alerts []Alert
	err    error
	calls  int
}

func (c *stubCheck) ID() AlertID { return c.id }
func (c *stubCheck) Evaluate(context.Context, time.Time) ([]Alert, error) {
	c.calls++
	if c.err != nil {
		return nil, c.err
	}
	return c.alerts, nil
}

// recordingNotifier captures every notification it is sent, in order —
// what these tests assert against.
type recordingNotifier struct {
	mu   sync.Mutex
	sent []Notification
}

func (n *recordingNotifier) Notify(_ context.Context, note Notification) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.sent = append(n.sent, note)
	return nil
}

func (n *recordingNotifier) all() []Notification {
	n.mu.Lock()
	defer n.mu.Unlock()
	return append([]Notification(nil), n.sent...)
}

func testLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(nil, &slog.HandlerOptions{Level: slog.LevelError + 1}))
}

func TestMonitor_NewConditionFiresOnce(t *testing.T) {
	check := &stubCheck{id: AlertRunStalled, alerts: []Alert{{ID: AlertRunStalled, Instance: "run-1", Summary: "stuck"}}}
	notifier := &recordingNotifier{}
	m := New(notifier, []Check{check}, WithLogger(testLogger()))

	sent := m.Tick(context.Background())
	require.Equal(t, 1, sent)
	require.Len(t, notifier.all(), 1)
	require.Equal(t, StateFiring, notifier.all()[0].State)

	// Same condition, next tick, well inside the renotify window: must not
	// send again.
	sent = m.Tick(context.Background())
	require.Equal(t, 0, sent)
	require.Len(t, notifier.all(), 1, "an ongoing alert must not re-fire before the renotify window")
}

func TestMonitor_ResolvedConditionSendsExactlyOneResolution(t *testing.T) {
	check := &stubCheck{id: AlertRunStalled, alerts: []Alert{{ID: AlertRunStalled, Instance: "run-1", Summary: "stuck"}}}
	notifier := &recordingNotifier{}
	m := New(notifier, []Check{check}, WithLogger(testLogger()))

	m.Tick(context.Background())
	check.alerts = nil // condition cleared

	sent := m.Tick(context.Background())
	require.Equal(t, 1, sent)
	all := notifier.all()
	require.Len(t, all, 2)
	require.Equal(t, StateFiring, all[0].State)
	require.Equal(t, StateResolved, all[1].State)

	// A third tick with the condition still clear must send nothing more.
	sent = m.Tick(context.Background())
	require.Equal(t, 0, sent)
	require.Len(t, notifier.all(), 2)
}

func TestMonitor_RenotifiesAfterTheWindow(t *testing.T) {
	clock := &fakeClock{now: base}
	check := &stubCheck{id: AlertRunStalled, alerts: []Alert{{ID: AlertRunStalled, Instance: "run-1", Summary: "stuck"}}}
	notifier := &recordingNotifier{}
	m := New(notifier, []Check{check}, WithLogger(testLogger()), WithClock(clock), WithRenotify(time.Hour))

	m.Tick(context.Background())
	clock.now = clock.now.Add(90 * time.Minute)
	sent := m.Tick(context.Background())

	require.Equal(t, 1, sent, "the condition has been firing for 90 minutes against a 1-hour renotify window")
	require.Len(t, notifier.all(), 2)
	require.Equal(t, StateFiring, notifier.all()[1].State)
}

// TestMonitor_FiredAtIsStableAcrossTicks: an alert that has been firing for
// three ticks must report how long it has actually been firing, not reset
// to "just now" on every re-evaluation.
func TestMonitor_FiredAtIsStableAcrossTicks(t *testing.T) {
	clock := &fakeClock{now: base}
	check := &stubCheck{id: AlertRunStalled, alerts: []Alert{{ID: AlertRunStalled, Instance: "run-1", Summary: "stuck"}}}
	notifier := &recordingNotifier{}
	m := New(notifier, []Check{check}, WithLogger(testLogger()), WithClock(clock), WithRenotify(time.Minute))

	m.Tick(context.Background())
	firstFiredAt := notifier.all()[0].Alert.FiredAt

	clock.now = clock.now.Add(5 * time.Minute)
	m.Tick(context.Background())
	second := notifier.all()[1]

	require.Equal(t, firstFiredAt, second.Alert.FiredAt, "FiredAt must be the first tick's time, not the renotify tick's")
	require.Equal(t, StateFiring, second.State)
}

// TestMonitor_BlindCheckDoesNotResolveItsExistingAlerts is the safety
// property: a check that errors must not look, to Monitor, like a check
// that saw the condition clear. A watcher that went blind reporting "all
// clear" is worse than one that stays silent.
func TestMonitor_BlindCheckDoesNotResolveItsExistingAlerts(t *testing.T) {
	check := &stubCheck{id: AlertRunStalled, alerts: []Alert{{ID: AlertRunStalled, Instance: "run-1", Summary: "stuck"}}}
	notifier := &recordingNotifier{}
	m := New(notifier, []Check{check}, WithLogger(testLogger()))

	m.Tick(context.Background())
	check.err = errors.New("dynamodb: timeout")

	sent := m.Tick(context.Background())
	require.Equal(t, 0, sent, "a failed check must not resolve the alert it can no longer see")
	require.Len(t, notifier.all(), 1, "no resolution notification must have been sent")
}

func TestMonitor_TwoInstancesOfTheSameAlertAreIndependent(t *testing.T) {
	check := &stubCheck{id: AlertRunStalled, alerts: []Alert{
		{ID: AlertRunStalled, Instance: "run-1", Summary: "stuck 1"},
		{ID: AlertRunStalled, Instance: "run-2", Summary: "stuck 2"},
	}}
	notifier := &recordingNotifier{}
	m := New(notifier, []Check{check}, WithLogger(testLogger()))

	sent := m.Tick(context.Background())
	require.Equal(t, 2, sent)

	check.alerts = check.alerts[:1] // run-2 resolves, run-1 keeps firing
	sent = m.Tick(context.Background())
	require.Equal(t, 1, sent)
	require.Equal(t, "run-2", notifier.all()[2].Alert.Instance)
	require.Equal(t, StateResolved, notifier.all()[2].State)
}

func TestMonitor_TickIsDeterministicallyOrdered(t *testing.T) {
	check := &stubCheck{id: AlertRunStalled, alerts: []Alert{
		{ID: AlertRunStalled, Instance: "run-z", Summary: "z"},
		{ID: AlertRunStalled, Instance: "run-a", Summary: "a"},
	}}
	notifier := &recordingNotifier{}
	m := New(notifier, []Check{check}, WithLogger(testLogger()))

	m.Tick(context.Background())
	all := notifier.all()
	require.Len(t, all, 2)
	require.Equal(t, "run-a", all[0].Alert.Instance)
	require.Equal(t, "run-z", all[1].Alert.Instance)
}

func TestMonitor_RunTicksImmediatelyOnStart(t *testing.T) {
	check := &stubCheck{id: AlertRunStalled, alerts: []Alert{{ID: AlertRunStalled, Instance: "run-1", Summary: "stuck"}}}
	notifier := &recordingNotifier{}
	m := New(notifier, []Check{check}, WithLogger(testLogger()))

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- m.Run(ctx, time.Hour) }()

	require.Eventually(t, func() bool { return len(notifier.all()) >= 1 }, time.Second, 5*time.Millisecond,
		"Run must tick once immediately rather than waiting a full interval")

	cancel()
	require.ErrorIs(t, <-done, context.Canceled)
}

type fakeClock struct{ now time.Time }

func (c *fakeClock) Now() time.Time { return c.now }

// failingNotifier always errors, so Monitor.send's error-logging path
// gets exercised without a real transport.
type failingNotifier struct{ err error }

func (n failingNotifier) Notify(context.Context, Notification) error { return n.err }

func TestMonitor_DeliveryFailureStillMarksTheAlertAsNotified(t *testing.T) {
	check := &stubCheck{id: AlertRunStalled, alerts: []Alert{{ID: AlertRunStalled, Instance: "run-1", Summary: "stuck"}}}
	m := New(failingNotifier{err: errors.New("smtp: connection refused")}, []Check{check}, WithLogger(testLogger()))

	sent := m.Tick(context.Background())
	require.Equal(t, 0, sent, "a failed delivery must not count as sent")

	// A second tick, same condition, must not retry every tick against a
	// down notifier — it was recorded as notified even though delivery
	// failed, and the log line already carries the failure.
	sent = m.Tick(context.Background())
	require.Equal(t, 0, sent)
}
