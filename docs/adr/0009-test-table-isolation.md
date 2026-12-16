# ADR 0009: Go tests use a random-per-process DynamoDB table, never the production-named one

## Status

Accepted.

## Context

`docker-compose.yml`'s `runner` service (`backend/cmd/dispatcher`, added by
the run-execution-wiring task, `restart: unless-stopped`) is a long-lived
worker that polls the GSI2 run queue every `DISPATCH_POLL_INTERVAL_SECONDS`
and atomically claims (`RunRepository.Claim`) *any* queued run in the table
it's pointed at — `TABLE_NAME`, defaulting to `db.DefaultTableName`
(`"testing-platform"`), the exact same default every Go test helper's
`*db.Client` used (`TableName: db.DefaultTableName`).

Before this task, nothing wrote to that table continuously — the old
`runner` service ran a one-shot `heartbeat` command and exited
(`restart: "no"`). Once the dispatcher became long-lived, `go test ./...`
run against DynamoDB Local while `docker compose up` (`make up`) was still
running raced the live dispatcher for rows `internal/dispatch`'s and
`internal/repository`'s tests assert atomic-claim semantics over —
`TestDispatcher_ConcurrentDispatchersClaimExactlyOnce` and
`TestDispatcher_TickReturnsFalseOnEmptyQueue` flaked (2 of 3 runs) under
exactly the workflow the tests' own skip messages recommend (`start it with
make up`).

A first fix (a single shared `testing-platform-test` table, distinct from
the production default) closed that gap but surfaced a second,
structurally identical one: `go test ./...` runs different *packages* as
separate, often-concurrent OS processes, and `internal/repository`,
`internal/runs`, `internal/routes` and `internal/dispatch` each
Enqueue/Claim runs of their own in their normal test bodies.
`Dispatcher.Tick` correctly (this is the exact behavior under test) claims
the oldest queued run in the *whole* table, not scoped to one project — so
even a table nothing but `go test` ever touched still let sibling packages'
concurrently-running test bodies contaminate `internal/dispatch`'s
expectations, and let one `go test` invocation's leftover queued rows
survive (DynamoDB Local's `-inMemory` table is long-lived across
invocations, only reset by restarting the container) to contaminate the
next.

## Decision

`backend/internal/dbtest` (`TableName()`) is the single place every Go test
helper's `*db.Client` gets its table name from. Default: a name unique
*per test process* — `testing-platform-test-<random 12 hex chars>`,
generated once (`sync.Once`) and cached for the lifetime of that process, so
every test function within one package's binary shares one table (as
before) but no two processes (whether that's two different packages within
one `go test ./...` invocation, two sequential `go test` invocations, or a
live `docker compose`-managed dispatcher) ever share one.
`DYNAMODB_TEST_TABLE_NAME` overrides this for a developer who wants every
process pinned to one shared table (e.g. to inspect leftover rows after a
failure with a DynamoDB Local admin tool).

Every package that previously wrote `TableName: db.DefaultTableName` in a
test helper (`internal/db`, `internal/repository`, `internal/dispatch`,
`internal/runs`, `internal/routes`, `internal/projects`, `internal/auth`,
`cmd/seedrun`) now writes `TableName: dbtest.TableName()`.

## Consequences

- `go test ./...` is fully hermetic against a live `docker compose up`
  (including its long-lived, continuously-polling `runner`/dispatcher
  service) and against itself (no cross-package or cross-invocation
  contamination) — verified by running the full suite 5 times back-to-back
  with the complete compose stack up, zero failures, after this change
  (it failed 2/3 times before it, and still failed — differently — with
  only the first, single-shared-table fix).
- DynamoDB Local (`-inMemory`) accumulates one empty-ish table per test
  process across repeated local `go test` runs until the container itself
  is restarted (`docker compose down` / `make down`). This is a
  local-dev-only cosmetic cost, not a correctness one — nothing reads a
  stale table, and every `go test` invocation creates its own via
  `EnsureTable` regardless of what's already there.
- `internal/dispatch`'s own production code (`Dispatcher.Tick`,
  `RunRepository.Queue`) is untouched — the fix is entirely in test
  wiring. The dispatcher still, correctly, claims any queued run in
  whatever table it's configured against; that behavior is exactly what
  `TestDispatcher_ConcurrentDispatchersClaimExactlyOnce` needs to hold
  within its own isolated table.
