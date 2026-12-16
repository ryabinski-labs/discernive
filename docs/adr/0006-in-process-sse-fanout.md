# ADR 0006 — In-process pub/sub for SSE fan-out; a RunIndex lookup item for bare run ids

**Status:** Accepted
**Date:** 2026-08-06

## Context

`docs/PRD.md` §8.2 names Steada (Redis) as the production fan-out for live
run events: `Streams SDKMessage events → control plane → Steada → SSE →
UI`. Steada exists to solve one problem — a client's `GET
/runs/{id}/events` connection can land on control-plane replica A while the
runner's `POST /internal/runs/{id}/events` for that same run lands on
replica B, and without a shared broker, replica A never learns an event
happened.

`docker-compose.yml` runs exactly one `backend` replica (M0/M1). There is no
second replica for an event to land on. Standing up Redis/Steada today
buys nothing this milestone can observe and adds an infrastructure
dependency to every `make up` and every test run.

Separately: every `/runs/{id}` route (`GET /runs/{id}`, `GET
/runs/{id}/events`, `POST /runs/{id}/cancel`) receives a bare run id. The
primary `Run` item is keyed `PK = PROJECT#<id>`, `SK = RUN#<ts>#<run_id>`
(`docs/PRD.md` §8.5) — a bare run id alone cannot address it, and
`docs/CONVENTIONS.md` forbids querying outside a named access pattern (no
scan, no `filter` over `ListRunsByProject`).

## Decision

1. **`internal/runs.Hub`** is a plain in-process `map[runID]set[chan
   db.RunEvent]` guarded by a mutex. `Service.appendEvent` (the single path
   every event — ingested or synthesized for enqueue/cancel — goes through)
   persists the event and then calls `Hub.Publish` in the same goroutine,
   synchronously, before returning from the HTTP handler that triggered it.
   A subscriber's channel is buffered (`subscriberBuffer = 32`); `Publish`
   never blocks on a slow subscriber — it drops for that subscriber and
   moves on, because AC4's no-duplicates/no-gaps guarantee is satisfied
   against durable storage (`ListEventsSince`), not against this channel. A
   dropped live event just means the affected client's next reconnect
   (with `Last-Event-ID`) replays it from storage instead.

2. **`RunIndex`** (`internal/db/run.go`) is a second item written in the
   same `TransactWriteItems` call as the primary `Run` item: `PK =
   RUN#<run_id>`, `SK = INDEX`, carrying only `project_id`, `enqueued_at`
   and `tenant_id`. `GetRunByID` is a `GetItem` on this index followed by a
   `GetItem` on the primary item it points at — two point reads, no scan,
   no new GSI. It is written once, at `EnqueueRun` time, and never updated
   — `project_id`/`enqueued_at` are immutable for a run's lifetime, so
   there is no dual-write drift to guard against on every subsequent status
   transition (those only ever touch the primary item).

## Consequences

- Swapping `Hub` for a Redis-backed pub/sub implementation when the control
  plane goes multi-replica is a single-seam change: `Service` depends only
  on `Subscribe(runID) (<-chan db.RunEvent, func())` and `Publish(runID,
  event)`, so `internal/routes/runs.go` and every call site do not change.
  This mirrors how `internal/transport.Transport` documents `mtls` as a
  seam today and ships `hmac-http` first.
- Every SSE subscriber that falls behind (buffer full) simply reconnects;
  no code path today alerts an operator that a drop happened. If that
  becomes observable pain, the fix is a dropped-event counter/metric on
  `Hub`, not a redesign — `Publish`'s non-blocking contract is load-bearing
  for keeping `POST /internal/runs/{id}/events` fast regardless of how many
  browser tabs are watching.
- `internal/db` gains one more item kind per run (`RunIndex`) at negligible
  storage cost, in exchange for every `/runs/{id}` route being a point-read
  chain instead of a scan or a new GSI.

## Alternatives considered

- **Stand up Steada (Redis) now.** Rejected for this milestone: solves a
  problem (cross-replica fan-out) that does not exist yet with a single
  `backend` replica, and would be the only Redis dependency in
  `docker-compose.yml` — every `make up`/`make test` pays for it before any
  scenario needs it.
- **A GSI keyed on run id alone**, sized to answer "find this run's
  `PROJECT#<id>`/`RUN#<ts>#<run_id>` key" directly. Rejected: a GSI query is
  eventually consistent and no cheaper in practice than the two strongly
  consistent point reads `RunIndex` already gives; it would also be the
  third GSI this table needs, past the two `docs/PRD.md` §8.5 names.
- **Poll `ListRunEvents` from the client instead of SSE.** Rejected outright
  by the acceptance criteria (a named `event:` stream with a 15s heartbeat
  and `Last-Event-ID` replay), not just as a design preference.
