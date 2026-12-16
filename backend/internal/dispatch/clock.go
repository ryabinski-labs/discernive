package dispatch

import "time"

// Clock abstracts "now" so every lease/heartbeat decision in this package
// is testable without sleeping and without a hidden dependency on the wall
// clock: production wiring uses realClock (time.Now), tests inject a fake
// that advances deterministically (see fakeClock in clock_test.go). No
// decision function in this package calls time.Now() directly — see ADR
// 0010.
type Clock interface {
	Now() time.Time
}

// realClock is the production Clock: a thin wrapper over time.Now so it
// can be passed around as a value satisfying Clock.
type realClock struct{}

func (realClock) Now() time.Time { return time.Now() }
