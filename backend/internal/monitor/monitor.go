package monitor

import (
	"context"
	"log/slog"
	"sort"
	"time"
)

// DefaultInterval is how often Monitor evaluates every check. The issue
// this package closes sets a five-minute detection target; a minute leaves
// room for the API-readiness check's two-probe threshold and for a
// notifier that is briefly unreachable, and still detects inside it.
const DefaultInterval = time.Minute

// DefaultRenotify is how long an alert stays quiet after it has been sent
// before it is sent again. An alert that repeats every tick trains people
// to filter it; an alert that never repeats is forgotten by lunchtime.
const DefaultRenotify = time.Hour

// firingAlert is what Monitor remembers between ticks about one live
// condition.
type firingAlert struct {
	alert      Alert
	lastNotify time.Time
}

// Monitor evaluates every check on a tick and decides what to say.
//
// Checks answer "what is true now"; Monitor is the only thing that knows
// what was true last time. That split is the whole design: it means adding
// a fifth check cannot get deduplication subtly wrong, and it means the
// rule that a cleared condition is announced exists once rather than four
// times.
type Monitor struct {
	checks   []Check
	notifier Notifier
	clock    Clock
	logger   *slog.Logger
	renotify time.Duration

	// firing is keyed by Alert.Key(). Deliberately in memory and not in
	// the table: this state is "have I already told someone", which is a
	// property of this process's run, and persisting it would mean a
	// restarted monitor stays silent about a condition nobody was ever
	// told about. Re-notifying after a restart is the safe direction to
	// be wrong in.
	firing map[string]firingAlert
}

// Option configures a Monitor.
type Option func(*Monitor)

// WithLogger overrides slog.Default().
func WithLogger(logger *slog.Logger) Option {
	return func(m *Monitor) { m.logger = logger }
}

// WithClock overrides the real clock.
func WithClock(clock Clock) Option {
	return func(m *Monitor) { m.clock = clock }
}

// WithRenotify overrides DefaultRenotify.
func WithRenotify(d time.Duration) Option {
	return func(m *Monitor) {
		if d > 0 {
			m.renotify = d
		}
	}
}

// New builds a Monitor over checks, delivering through notifier.
func New(notifier Notifier, checks []Check, opts ...Option) *Monitor {
	m := &Monitor{
		checks:   checks,
		notifier: notifier,
		clock:    realClock{},
		logger:   slog.Default(),
		renotify: DefaultRenotify,
		firing:   map[string]firingAlert{},
	}
	for _, opt := range opts {
		opt(m)
	}
	return m
}

// Tick evaluates every check once and sends whatever notifications that
// implies. It returns the number of notifications sent.
//
// A check that errors does not resolve its existing alerts. A watcher that
// went blind must not report that everything cleared — the failure it
// cannot see is more likely to be the same one that blinded it.
func (m *Monitor) Tick(ctx context.Context) int {
	now := m.clock.Now()

	current := map[string]Alert{}
	blind := map[AlertID]bool{}
	for _, check := range m.checks {
		alerts, err := check.Evaluate(ctx, now)
		if err != nil {
			blind[check.ID()] = true
			m.logger.Error("monitor: check failed",
				"alert_id", string(check.ID()), "error", err)
			continue
		}
		for _, alert := range alerts {
			current[alert.Key()] = alert
		}
	}

	sent := 0
	sent += m.notifyFiring(ctx, now, current)
	sent += m.notifyResolved(ctx, now, current, blind)
	return sent
}

// notifyFiring sends for conditions that are newly true, or that have been
// true long enough to say again.
func (m *Monitor) notifyFiring(ctx context.Context, now time.Time, current map[string]Alert) int {
	sent := 0
	for _, key := range sortedKeys(current) {
		alert := current[key]
		known, seen := m.firing[key]
		if seen {
			// Keep the original FiredAt: an ongoing condition started
			// when it started, and resetting it every tick would make
			// every alert look one tick old however long it had run.
			alert.FiredAt = known.alert.FiredAt
			if now.Sub(known.lastNotify) < m.renotify {
				m.firing[key] = firingAlert{alert: alert, lastNotify: known.lastNotify}
				continue
			}
		}
		if m.send(ctx, Notification{Alert: alert, State: StateFiring, SentAt: now}) {
			sent++
		}
		// Recorded as notified even if delivery failed. The alternative
		// retries every tick forever against a notifier that is down,
		// and the log line the send failure already wrote is the signal
		// that the notifier itself needs attention.
		m.firing[key] = firingAlert{alert: alert, lastNotify: now}
	}
	return sent
}

// notifyResolved sends for conditions that were true and are not any more.
func (m *Monitor) notifyResolved(ctx context.Context, now time.Time, current map[string]Alert, blind map[AlertID]bool) int {
	sent := 0
	for _, key := range sortedKeys(m.firing) {
		known := m.firing[key]
		if _, still := current[key]; still {
			continue
		}
		if blind[known.alert.ID] {
			continue
		}
		if m.send(ctx, Notification{Alert: known.alert, State: StateResolved, SentAt: now}) {
			sent++
		}
		delete(m.firing, key)
	}
	return sent
}

func (m *Monitor) send(ctx context.Context, n Notification) bool {
	if err := m.notifier.Notify(ctx, n); err != nil {
		m.logger.Error("monitor: delivering notification failed",
			"alert_id", string(n.Alert.ID), "instance", n.Alert.Instance,
			"state", string(n.State), "error", err)
		return false
	}
	m.logger.Warn("monitor: notification sent",
		"alert_id", string(n.Alert.ID), "instance", n.Alert.Instance,
		"state", string(n.State), "runbook", n.Alert.ID.RunbookPath())
	return true
}

// Run ticks every interval until ctx is cancelled. It ticks once
// immediately: a monitor that waits a full interval before its first look
// is blind for that interval, which on a restart during an incident is the
// interval that matters.
func (m *Monitor) Run(ctx context.Context, interval time.Duration) error {
	if interval <= 0 {
		interval = DefaultInterval
	}
	m.Tick(ctx)

	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			m.Tick(ctx)
		}
	}
}

// sortedKeys makes a tick's notification order deterministic, so a test
// asserting on two simultaneous alerts is not flaky and an operator
// reading two mails knows they arrive in a stable order.
func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
