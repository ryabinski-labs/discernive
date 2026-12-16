// Package dbtest centralizes the single knob every Go test helper's
// *db.Client is built against: which DynamoDB table to use.
//
// Every package that exercises a real DynamoDB Local (internal/db,
// internal/repository, internal/dispatch, internal/runs, internal/routes,
// internal/projects, internal/auth, cmd/seedrun, ...) previously hardcoded
// `TableName: db.DefaultTableName` — the exact same name
// docker-compose.yml's TABLE_NAME defaults to, and therefore the exact
// table docker-compose.yml's `runner` service (backend/cmd/dispatcher, a
// long-lived worker that polls and claims ANY queued run in that table
// every DISPATCH_POLL_INTERVAL_SECONDS) reads and writes. A `go test ./...`
// run against DynamoDB Local while `docker compose up` (started via `make
// up`, exactly as this repo's own test-skip messages tell a developer to
// do) is still running therefore raced the live dispatcher for the very
// rows the tests were asserting atomic-claim semantics over —
// TestDispatcher_ConcurrentDispatchersClaimExactlyOnce and
// TestDispatcher_TickReturnsFalseOnEmptyQueue (internal/dispatch) and
// TestRunRepository_ClaimIsAtomic (internal/repository) all flaked under
// that exact workflow. See docs/adr/0009-test-table-isolation.md.
//
// TableName resolves to a table DIFFERENT from db.DefaultTableName by
// default, so `go test` is hermetic against a live compose stack even when
// both point at the identical DynamoDB Local endpoint/port — no separate
// DynamoDB Local instance, container, or port is needed.
//
// It is also DIFFERENT per `go test` process by default. `go test ./...`
// runs each package's test binary as its own OS process, often
// concurrently (GOMAXPROCS-wide) — internal/repository, internal/runs,
// internal/routes and internal/dispatch (among others) each Enqueue/Claim
// runs of their own as part of their normal test bodies. Dispatcher.Tick
// correctly (this is the production behavior under test) claims the
// OLDEST queued run in the WHOLE table, not scoped to any one project — so
// a single fixed shared table, even one used by nothing but `go test`,
// still lets internal/dispatch's tests race internal/repository's or
// internal/runs' concurrently-running queued-run fixtures, and (across
// repeated sequential `go test` invocations against the same long-lived
// DynamoDB Local instance) lets one invocation's leftover queued rows
// contaminate the next. A random per-process suffix gives every package's
// test binary — and every fresh `go test` invocation — its own table, so
// nothing outside that single process ever writes to it. EnsureTable
// creates it (with GSI1/GSI2) on first use, exactly like the production
// table.
package dbtest

import (
	"crypto/rand"
	"encoding/hex"
	"os"
	"sync"
)

// DefaultTableNamePrefix names the table Go tests use when
// DYNAMODB_TEST_TABLE_NAME is unset — DefaultTableNamePrefix plus a random
// suffix generated once per process. Deliberately distinct from
// db.DefaultTableName ("testing-platform").
const DefaultTableNamePrefix = "testing-platform-test"

var (
	processTableNameOnce sync.Once
	processTableName     string
)

// TableName resolves the table every *db.Client a Go test builds should
// use: DYNAMODB_TEST_TABLE_NAME if set (letting CI or a developer pin every
// process to one shared table of their own choosing — e.g. to inspect
// leftover rows after a failure), else a name unique to this process,
// generated once and cached so every call within the same test binary
// (across however many test functions/files use it) resolves to the same
// table.
func TableName() string {
	if v := os.Getenv("DYNAMODB_TEST_TABLE_NAME"); v != "" {
		return v
	}
	processTableNameOnce.Do(func() {
		processTableName = DefaultTableNamePrefix + "-" + randomSuffix()
	})
	return processTableName
}

func randomSuffix() string {
	b := make([]byte, 6)
	// crypto/rand.Read on the standard library's default Reader never
	// returns an error in practice (it reads from the OS CSPRNG) — a
	// package-level table-name helper has no *testing.T to fail through,
	// so this falls back to a fixed, still-safely-namespaced suffix rather
	// than panicking a whole test binary over an unreadable entropy source.
	if _, err := rand.Read(b); err != nil {
		return "fallback"
	}
	return hex.EncodeToString(b)
}
