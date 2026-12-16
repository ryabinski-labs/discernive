# ADR 0035: the watcher is a third process, and it watches for silence, not errors

## Status

Accepted.

## Context

On 2026-08-10 the platform was down for the length of one whole run, and
nothing in the system said so. `docs/product-evaluation-2026-08-10.md` records
what happened:

> A pod dialling it is DNAT'd straight to an ingress-nginx pod that expects a
> PROXY-protocol preamble the connection does not carry, so it is dropped.
> Every event, every snapshot download, and every result hand-off fails.
> […] The UI showed `Running · still working — last update 2s ago` with one
> `Run was enqueued.` line, for the entire run. The heartbeat kept the stream
> looking healthy while it carried nothing.

It was found by a human reading pod logs, which the review recorded as the
finding, not the incident. Every piece of evidence needed to see this from
outside already existed — the run's status, its enqueue time, its events — and
nothing was reading them.

Two things about this incident constrain the design more than "add alerting"
does:

1. **`GET /readyz` stayed green the entire time.** It is dependency-aware
   (`backend/internal/routes/readyz.go`) and correctly reported the API could
   reach its table, because the API could. The thing that was broken was the
   *runner's* route back to the control plane. A readiness alarm would not have
   fired for one second of this outage.
2. **`internal/dispatch.Sweeper` correctly did nothing.** The dispatcher that
   claimed the run was alive the whole time and kept refreshing its lease —
   ADR 0010's compensation path exists for a dead dispatcher, and this one
   never died. Sweeper is not a gap here; it is working exactly as designed on
   a condition that never occurred.

The signal that would have caught this is neither of the above: it is that the
run made no progress. A run sitting at `running` with a heartbeat and nothing
behind it is functionally the same failure whether the cause is a broken
control-plane route, a wedged event client, or something nobody has seen yet.

## Decision

**A separate process, `cmd/monitor`, probes the platform from outside and
alerts on the absence of progress before it alerts on any specific error.**

1. **It is a third process, not a goroutine in the API or the dispatcher.**
   Both of those were healthy participants in the 2026-08-10 outage — the API
   was serving `/readyz` correctly, the dispatcher was heartbeating correctly.
   A watcher sharing a process with either would have shared its blind spot.
   The only vantage point that would have caught this incident is one that
   depends on neither.

2. **`run-stalled` is checked first and is the alert this ADR is named for.**
   It asks one question — has this run been `running` longer than its
   timebox — using data every run already carries (`EnqueuedAt`,
   `EffectiveConfig.TimeboxMinutes`). It requires no new instrumentation and
   would have fired on 2026-08-10 within one interval of the timebox expiring.

3. **Deliberately not the same signal as `Sweeper`.** Sweeper acts on a lease
   that stopped refreshing — a dead dispatcher — and repairs the run by
   requeuing or failing it. `run-stalled` acts on a lease that *is* refreshing
   while the run makes no progress, and it does not repair anything: it tells
   a human. These are different failures (`internal/monitor/check_run_stalled.go`'s
   doc comment states this explicitly) and conflating them into one signal
   would have hidden 2026-08-10 inside "the sweeper says this is fine."

4. **Three more checks cover the rest of the issue's named signals**
   (`api-unready`, `dispatch-failure-rate`, `run-budget-breached`) —
   deliberately four, not "everything measurable." The issue that asked for
   this named alert fatigue as the risk to avoid.

5. **Every alert has a runbook, and the binding is enforced by a test,
   not a convention.** `internal/monitor/runbook_test.go` fails the build if
   an `AlertID` has no file at `docs/runbooks/<id>.md`, and fails it the other
   direction if a runbook names no alert. An alert that pages someone with no
   instructions is a notification, not an alert, and a convention that says so
   in a comment is exactly the kind of gap this ADR exists to close.

6. **A monitor with nowhere to send is refused at boot in production**, not
   defaulted to logging. `cmd/monitor`'s `buildNotifier` returns an error if
   `APP_ENV=production` and no `MONITOR_ALERT_RECIPIENTS` is set. Logging to a
   stream nobody reads is the exact shape of the incident this exists to
   prevent — the information existed, in pod logs, and reached nobody.

7. **Delivery is the SES relay the platform already has**, not a new
   third-party dependency. `infra/PROD-CONFIG.md` has carried a "Nightlamp
   project, API key, alert recipients — required before production sign-off"
   row since before there was anything to send it. `monitor.Notifier` is an
   interface for a reason: when Nightlamp (or any other paging tool) is
   provisioned, it is a second implementation, not a change to any check.

## Consequences

**Detection no longer depends on someone reading logs.** The stated success
metric is mean time to detection under five minutes; `DefaultInterval` (one
minute) plus `DefaultUnreadyThreshold`/renotify windows are chosen to fit
inside that target for every alert in this package.

**A live dispatcher holding a run that makes no progress now pages, where
before it looked identical to a slow run.** This is the entire point, and it
means `run-stalled` will fire on genuinely slow runs too until the default
timebox and grace are tuned against real traffic. That tradeoff is deliberate:
a check tuned to never false-positive on a slow run would also never have
caught 2026-08-10, where the run was not slow, it was stopped.

**Monitor state does not survive a restart.** Deduplication and renotify
timing live in memory (`Monitor.firing`), not in the table. A restarted
monitor re-notifies about everything still firing rather than staying silent
about a condition nobody was ever told about — the safe direction to be wrong
in, and cheaper than the alternative of persisting alert state for a process
whose entire job is to notice when persistence is the thing that's broken.

**This does not replace the restore drill.** §10.6/NFR-12's other half —
backups being provable, not just configured — is a separate, one-time
operational action recorded in `docs/restore-drill.md`, not something this
package can automate away.

## Reversing this

Delete `cmd/monitor`, its Kubernetes manifest, and `internal/monitor`. Nothing
else in the system depends on it — `RunRepository.QueueSince` and
`db.QueryRunQueueSince` are read-only additions no other caller uses, and
would simply go unused. The reason to reverse this would be replacing it
wholesale with a hosted APM/alerting product; if that happens, keep the
runbooks — they are about the conditions, not about this package.
