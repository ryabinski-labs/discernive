# Runbooks

One file per alert `internal/monitor` can raise, named for the alert's ID.
`backend/internal/monitor/runbook_test.go` fails the build if an alert has no
runbook here, or if a runbook here names no alert — an alert that wakes
someone at 03:00 with no instructions is a notification, not an alert, and the
gap is invisible until the night it matters.

| Alert | Runbook | What it means |
|---|---|---|
| `run-stalled` | [run-stalled.md](run-stalled.md) | A run has been `running` past the timebox it was given |
| `api-unready` | [api-unready.md](api-unready.md) | `GET /readyz` has failed consecutive probes, or the API is unreachable |
| `dispatch-failure-rate` | [dispatch-failure-rate.md](dispatch-failure-rate.md) | Runs are failing at a rate that suggests the platform, not one target |
| `run-budget-breached` | [run-budget-breached.md](run-budget-breached.md) | A run finished having spent past its FR-8.2 ceiling |

## What a runbook here has to contain

Each one answers three questions, in this order, and nothing else:

1. **What this means** — the condition in one paragraph, including what it
   does *not* mean, because the cheapest thing a runbook can do at 03:00 is
   stop someone chasing the wrong cause.
2. **What to check** — commands, in order, with what each answer rules in or out.
3. **What to do** — the actions, and explicitly which ones are safe to take
   without waking anyone else.

## Where the alerts come from

`backend/internal/monitor` — a separate process from the API and the
dispatcher, for the reason in
[ADR 0035](../adr/0035-the-watcher-is-a-third-process.md). Delivery is email
through the same SES relay the API sends magic links with.

## Related

- [Restore drill](../restore-drill.md) — the backup half of §10.6/NFR-12.
- [ADR 0035](../adr/0035-the-watcher-is-a-third-process.md) — why the watcher
  is its own process and why progress, not health, is the signal.
