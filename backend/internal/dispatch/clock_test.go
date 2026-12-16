package dispatch

import (
	"crypto/rand"
	"encoding/binary"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// fakeClock is the injected Clock test double every lease/heartbeat/sweeper
// test in this package uses instead of the wall clock: Now() returns
// whatever was last set, and Advance moves it forward deterministically —
// no test in this file (or any _test.go in this package) sleeps to wait
// out a lease.
type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func newFakeClock(now time.Time) *fakeClock {
	return &fakeClock{now: now}
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

// Advance moves the fake clock forward by d and returns the new value.
func (c *fakeClock) Advance(d time.Duration) time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
	return c.now
}

// newFakeClockAtRandomBase returns a fakeClock starting at a randomized
// point in time, unique per call. Every sweeper/lease test in this package
// shares one DynamoDB Local table for the lifetime of the whole `go test`
// binary (per docs/adr/0009-test-table-isolation.md — isolation is only
// guaranteed *between* processes, not between test functions within one),
// and internal/dispatch.Sweeper.Sweep, like Dispatcher.Tick, deliberately
// scans every "running" run in the table, not just the one a given test
// created. Two tests that both started their fake clock at the same fixed
// instant (e.g. midnight on some fixed date) would leave leftover
// "running" rows whose absolute LeaseExpiresAt values collide, so a later
// test's Sweep call sweeps a stray row alongside its own and inflates the
// count it asserts on. Randomizing each test's base instant makes that
// collision astronomically unlikely, the same way uniqueID does for
// project/run ids.
func newFakeClockAtRandomBase(t *testing.T) *fakeClock {
	t.Helper()
	b := make([]byte, 8)
	_, err := rand.Read(b)
	require.NoError(t, err)
	// Spread bases across roughly a 200-year window either side of the
	// Unix epoch so successive leases (seconds to minutes apart) never
	// wrap into another test's range.
	offsetSeconds := int64(binary.BigEndian.Uint64(b)%(200*365*24*3600)) - 100*365*24*3600
	return newFakeClock(time.Unix(offsetSeconds, 0).UTC())
}
