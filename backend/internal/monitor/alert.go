// Package monitor is the process that notices. Everything else in this
// system reports what it is doing; nothing reads those reports back and
// says "this is wrong" to a human who is not already looking.
//
// The incident this package exists because of (docs/product-evaluation-2026-08-10.md)
// is the reason its default check is not the obvious one. On 2026-08-10 the
// API was healthy: GET /readyz returned 200 throughout, every replica was
// Ready, and a readiness alarm would have stayed green for the entire
// outage. What was broken was the runner's route back to the control plane,
// so events, snapshots and the terminal result hand-off all failed silently.
// The run sat at "running" with a heartbeat that kept arriving, the UI
// showed "still working", and a human found it by reading pod logs.
//
// The signal that catches that shape is the absence of progress, not the
// presence of an error: a run in "running" past the timebox it was given.
// internal/dispatch.Sweeper cannot see it either — the dispatcher was alive
// and refreshing its lease the whole time, so the lease never expired and
// the sweeper correctly did nothing. See docs/adr/0035-the-watcher-is-a-third-process.md.
package monitor

import (
	"fmt"
	"time"
)

// AlertID identifies one alert condition. Each one has a runbook at
// docs/runbooks/<id>.md, and runbook_test.go fails the build if it does
// not — an alert that pages someone at 03:00 with no instructions is a
// notification, not an alert, and the gap is invisible until the night it
// matters.
type AlertID string

const (
	// AlertRunStalled is the 2026-08-10 alert: a run has been "running"
	// longer than the timebox it was given. Listed first because it is
	// the one that catches the incident this package was built for.
	AlertRunStalled AlertID = "run-stalled"
	// AlertAPIUnready is the API failing its own dependency-aware
	// readiness check, or being unreachable altogether.
	AlertAPIUnready AlertID = "api-unready"
	// AlertDispatchFailures is runs failing at a rate that says the
	// platform is broken rather than that one target is.
	AlertDispatchFailures AlertID = "dispatch-failure-rate"
	// AlertBudgetBreached is a run that spent past the ceiling its scope
	// preset set (FR-8.2) — the ceiling is meant to bound spend, so a
	// breach means the bound did not hold.
	AlertBudgetBreached AlertID = "run-budget-breached"
)

// AllAlertIDs is every alert this package can raise. The runbook test
// walks it, so an alert added without being listed here loses its runbook
// guarantee — which is why every constructor below takes its ID from this
// list rather than spelling one inline.
func AllAlertIDs() []AlertID {
	return []AlertID{
		AlertRunStalled,
		AlertAPIUnready,
		AlertDispatchFailures,
		AlertBudgetBreached,
	}
}

// RunbookPath is where the runbook for id lives, relative to the
// repository root.
func (id AlertID) RunbookPath() string {
	return "docs/runbooks/" + string(id) + ".md"
}

// State is whether a notification is announcing a condition or its end.
type State string

const (
	// StateFiring: the condition is true now.
	StateFiring State = "firing"
	// StateResolved: the condition was true and is no longer. Sent so a
	// human who was paged learns it cleared without having to go and
	// check — the absence of a second page is not information.
	StateResolved State = "resolved"
)

// Alert is one instance of one condition.
type Alert struct {
	// ID is the condition. Alert, of the four above.
	ID AlertID
	// Instance distinguishes two live instances of the same condition —
	// a run ID for the per-run alerts, empty for the ones that are
	// global to the deployment. It is the deduplication key together
	// with ID: the same (ID, Instance) seen on two consecutive ticks is
	// one ongoing alert, not two.
	Instance string
	// Summary is the one line a pager shows.
	Summary string
	// Detail is what the responder reads first — the facts the runbook
	// would otherwise open by telling them to go and collect.
	Detail string
	// FiredAt is when the condition was first observed by this process.
	FiredAt time.Time
}

// Key is the deduplication identity of an alert.
func (a Alert) Key() string {
	if a.Instance == "" {
		return string(a.ID)
	}
	return string(a.ID) + "/" + a.Instance
}

// Notification is what a Notifier delivers: an alert plus whether it is
// starting or ending.
type Notification struct {
	Alert Alert
	State State
	// SentAt is when the Monitor decided to send, which for a resolution
	// is later than Alert.FiredAt.
	SentAt time.Time
}

// Subject is the notification's one-line subject, carrying enough to
// triage without opening it.
func (n Notification) Subject() string {
	switch n.State {
	case StateResolved:
		return fmt.Sprintf("[discernive] RESOLVED %s — %s", n.Alert.ID, n.Alert.Summary)
	default:
		return fmt.Sprintf("[discernive] FIRING %s — %s", n.Alert.ID, n.Alert.Summary)
	}
}

// Body is the notification's plain-text body. Every body ends with the
// runbook path, because AC2 of the issue this package closes is that every
// alert links to a runbook — and a link that is generated from the alert's
// own ID cannot be forgotten for one alert while being present on three.
func (n Notification) Body() string {
	firedFor := ""
	if n.State == StateResolved && !n.Alert.FiredAt.IsZero() {
		firedFor = fmt.Sprintf("Was firing for: %s\n", n.SentAt.Sub(n.Alert.FiredAt).Round(time.Second))
	}
	return fmt.Sprintf(
		"%s\n\nAlert:     %s\nInstance:  %s\nState:     %s\nFirst seen: %s\n%s\n%s\n\nRunbook: %s\n",
		n.Alert.Summary,
		n.Alert.ID,
		instanceOrNone(n.Alert.Instance),
		n.State,
		n.Alert.FiredAt.UTC().Format(time.RFC3339),
		firedFor,
		n.Alert.Detail,
		n.Alert.ID.RunbookPath(),
	)
}

func instanceOrNone(instance string) string {
	if instance == "" {
		return "(whole deployment)"
	}
	return instance
}
