package monitor

import (
	"context"
	"time"
)

// Check evaluates one condition against the world and returns the alerts
// that are true right now — not the ones that changed. Deciding what is
// new, what is ongoing and what has cleared is Monitor's job, in one
// place, so a check cannot accidentally page twice for one condition or
// forget to say it ended.
//
// Evaluate returning an error is not itself an alert: a check that cannot
// see the world does not know the world is broken. Monitor logs the error
// and leaves the check's existing alerts alone rather than resolving them
// on missing evidence.
type Check interface {
	// ID is the alert this check raises. One check, one AlertID — the
	// runbook is written for a condition, not for a package.
	ID() AlertID
	// Evaluate returns every currently-true instance of ID's condition.
	// now is always the Monitor's injected clock, never time.Now, so a
	// test can put a run past its timebox without sleeping.
	Evaluate(ctx context.Context, now time.Time) ([]Alert, error)
}

// Clock is the monitor's view of time, injected so every duration in this
// package is a deterministic function of test state.
type Clock interface {
	Now() time.Time
}

type realClock struct{}

func (realClock) Now() time.Time { return time.Now().UTC() }
