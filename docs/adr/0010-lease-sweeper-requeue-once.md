# ADR 0010: Lease/heartbeat sweeper requeues an expired run once, then fails it

## Status

Accepted.

## Context

`internal/dispatch.Dispatcher.Tick` claims a run (`queued -> running`) and
then executes it. If `Tick`'s own goroutine fails after the claim — a
project lookup error, or the runner subprocess exiting non-zero — `failRun`
compensates in-process, moving the run to `failed` with a reason. That
compensation cannot run if the *process* dies mid-`Execute` (killed,
OOM, node lost): the goroutine that would call `failRun` is the one that's
gone. Before this task, such a run was stuck at `status=running` forever —
invisible to `GSI2PK=STATUS#running`'s own queue view for retry, and
un-reclaimable because `ClaimRun`'s condition requires `status=queued`.

There is no SQS in this run (the Terraform DLQ variables are unused by any
Go code, and this task doesn't change that), so the "process died mid-job"
problem needs an in-table answer: a lease.

## Decision

Every run claimed by `Dispatcher.Tick` gets a `LeaseExpiresAt` deadline,
set immediately after `Claim` and refreshed every `heartbeatInterval`
(default 30s) by a goroutine that runs alongside `executor.Execute` for the
lease's duration (default 90s — comfortably longer than the heartbeat
interval so ordinary jitter never lets a live dispatcher's own lease
lapse). `internal/dispatch.Sweeper` runs on the same worker loop
(`cmd/dispatcher`, a second goroutine in the same process as `Dispatcher`),
scanning the `running` queue and applying a pure decision function,
`leaseDecision(run, now)`, that never reads the wall clock — `now` is
always the caller's injected `Clock`.

**A run whose lease has expired is requeued once, then failed on a second
expiry** (`RequeueCount` tracks this): `leaseDecision` returns
`leaseActionRequeue` the first time (`RequeueCount == 0`), and
`leaseActionFail` on every expiry after that. The requeue path
(`RunRepository.Requeue`) clears the lease and moves the run back to
`queued` so any live dispatcher can claim it again; the fail path
(`RunRepository.FailExpiredLease`) sets a `FailureReason` naming the stale
lease deadline. Both writes are conditioned on the run still carrying the
exact stale `LeaseExpiresAt` the sweeper observed, so a dispatcher that
heartbeats (i.e. was alive after all) between `Sweep`'s list and its write
wins the race instead of being clobbered.

We chose requeue-once over fail-immediately because the dominant failure
mode a lease sweeper exists to catch — a dispatcher process being killed —
is exactly the case where the *work itself* was likely not the problem: the
runner subprocess it shelled out to may simply need to run again on a
surviving dispatcher. Failing immediately would turn every infra hiccup
(a node drain, a deploy restart) into a customer-visible failed run.
Requeuing forever, on the other hand, would silently retry a run whose
*work* is what's fatal (a target that always crashes the runner) without
bound. Requeuing exactly once before failing gives the infra-hiccup case
one real chance to succeed elsewhere while still bounding a genuinely-fatal
run to a small, fixed number of attempts (2) before it surfaces as failed.

## Consequences

- A `Run` gains two new fields: `LeaseExpiresAt` (RFC3339Nano, empty
  outside `running`) and `RequeueCount` (persists across the
  `running -> queued -> running` cycle a requeue causes, since neither
  `ClaimRun` nor `HeartbeatRun` touch it — only `RequeueRun` increments it).
  Both are `omitempty`, so every existing `Run` item and every existing
  reader of the `runs` API is unaffected.
- `ClaimRun`'s own signature is unchanged — the lease is set by a separate
  `HeartbeatRun` call `Dispatcher.Tick` makes right after claiming. This
  keeps every other `Claim` call site (the manual event-ingest transition
  in `internal/runs`, `cmd/seedrun`, every existing test) working
  unmodified; a run claimed outside `Dispatcher` simply never has a lease,
  and `leaseDecision` treats "no lease recorded" as "never touch it" — such
  a run is outside this sweeper's scope, not a regression.
- A run that gets requeued and then successfully claimed again keeps its
  `EnqueuedAt`/`GSI2SK`, so it re-enters the queue at its *original* FIFO
  position, not the back of the line.
- `cmd/dispatcher` starts `Sweeper.Run` as a second goroutine alongside
  `Dispatcher.Run` in the same process/loop — one `runner` service
  (`docker-compose.yml`) both dispatches and sweeps; this is not a second
  deployable. `SWEEP_INTERVAL_SECONDS` (default 30s) controls its cadence,
  mirroring `DISPATCH_POLL_INTERVAL_SECONDS`.
- No Go code imports an SQS client anywhere in this change (verified by
  `cd backend && ! rg -q 'aws-sdk-go-v2/service/sqs' .`) — the lease lives
  entirely in the existing DynamoDB run item, not a queue.

- *(Amended by ADR 0036.)* The requeue cycle described above leaves no way to
  tell the superseded attempt's writes from the live one's — a requeued run
  keeps its `RunID`, and `RequeueRun` removes the only lease value there was.
  ADR 0036 adds a monotonic `Attempt` to the run and to the signed envelope,
  and the control plane rejects a write from an attempt that no longer holds
  the run.
