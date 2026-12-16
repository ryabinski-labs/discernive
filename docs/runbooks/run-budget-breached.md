# Runbook: `run-budget-breached`

> A run finished having spent more past its FR-8.2 ceiling than the mode it
> was running under can account for.

## What this means

Every run carries a cost ceiling materialised from its scope preset — $6.00
for Quick, $8.00 for Standard (`backend/internal/projects/scope.go`). There
are two ways the runner holds it, and the alert means a different thing under
each. The mode is on the run as `budget_enforcement` and in the alert body on
the `enforcement:` line.

**`stop`** — a hard limit. At the ceiling the pipeline stops dispatching and
marks the untested remainder `blocked (budget)`. Any spend past the line is
the alert: dispatch was supposed to have quit and money escaped it anyway.

**`continue`** — advisory, and the runner's default. The run finishes
measuring and reports the overrun as a number, because a report whose
headline score is computed from the fraction of the product the money reached
reads as an assessment rather than the partial sample it is
(`runner/src/budget.ts`, "Why the ceiling can be advisory"). Passing the
ceiling is the mechanism working. So under this mode the alert fires only
past a band — 25% of the ceiling by default, `MONITOR_BUDGET_OVERRUN_RATIO`
to move it — which is well clear of the tail of work already in flight and
well below anything that would surprise you on an invoice.

An **unrecorded** mode reads as `continue`: it is the runner's default, it is
what a hand-off predating the field carries, and it is what a failed run
carries (the failure path writes the two numbers and nothing else). The band
still applies, so an unbounded run is caught either way.

This is the one alert whose failure mode is money. It is not urgent in the
way an outage is — the money is already spent by the time anyone reads it —
but past the band it is the only signal that the mechanism bounding spend has
stopped bounding it, and the next run does not know that either.

The alert covers completed *and* failed runs. A run that blew its budget and
then failed spent the money either way, and that is the more likely shape:
money that escapes its bound tends to end badly.

**What it does not mean.** A run with no ceiling configured is not a breach —
`budget_max_usd` of zero means "no ceiling was configured", not "a ceiling of
zero", and the check skips those rather than treating every unbudgeted run as
an alert.

## What to check

### 1. Which mode, and how far over?

The alert body carries the ceiling, the spend, the overage in dollars *and as
a percentage of the ceiling*, the scope preset, the enforcement mode and the
termination reason. Read the mode first — it decides which of the two
paragraphs above you are in — then the percentage.

```sh
aws dynamodb query \
  --table-name "$TABLE_NAME" --index-name GSI2 \
  --key-condition-expression 'GSI2PK = :pk AND GSI2SK >= :since' \
  --expression-attribute-values '{":pk":{"S":"STATUS#completed"},":since":{"S":"<24h ago, RFC3339>"}}' \
  --projection-expression 'run_id,budget_max_usd,budget_spent_usd,budget_enforcement,termination_reason'
```

### 2. Under `stop`: did the run degrade at all?

`degraded_phases` records what the run dropped to stay in budget, and
`termination_reason` records why it stopped.

An empty `degraded_phases` on an over-budget `stop` run is the finding: the
ceiling was never enforced, rather than enforced late. A populated one that
still went over means the accounting lags the spend — the run degraded, but
only after the money was gone.

### 3. Under `continue`: is the ceiling simply too low now?

A run past the band under `continue` has not broken anything; it has cost
more than the preset says a run of its shape costs. If the same project keeps
landing there, the preset is the stale number, not the run. Compare against
what comparable runs spend before moving it — a ceiling raised to match one
expensive run stops being a bound.

### 4. Is the pricing table right?

Cost is computed against `runner/fixtures/pricing.json`, whose list price is
marked `"provisional": true`. A provider price change that the table has not
caught up with makes every run under-report its spend until it suddenly does
not.

```sh
grep -n 'provisional\|price' runner/fixtures/pricing.json
```

### 5. Is it a specific model or provider?

```sh
kubectl logs deploy/discernive-runner --since=24h | grep -Ei 'budget|degrade|cost'
```

## What to do

**Safe without waking anyone:**

- **`continue`, moderately past the band.** Note it and move on. The run
  bought coverage with the overage, which is what the mode is for. It is
  worth a line on the tracker rather than a change.
- **`stop`, small overage, degrade recorded.** Accounting lag: the run
  degraded, but the last dispatch's cost landed after the check. Same
  treatment.
- **Stale pricing table.** Update `runner/fixtures/pricing.json` and re-check
  the NFR-16 cost gate; the gate passes against the provisional list price, so
  a stale table makes the gate meaningless as well as the ceiling.
- **One project consistently over.** Lower that project's scope preset until
  the cause is understood.

**Wake someone if:**

- A run is multiples of its ceiling under either mode. That is unbounded
  spend, and the next run will do it again.
- A `stop` run went over with an empty `degraded_phases`. The hard limit is
  not being applied, and every project on that preset is exposed until it is.
- Every run in the window breached. The ceiling is not being applied at all.

## Afterwards

The ceiling is the only thing standing between a bug and an unbounded bill.
If this fired for a reason other than accounting lag or a preset that has
fallen behind what a run costs, the fix belongs in the runner's budget
enforcement with a test that puts a run over its ceiling and asserts what
that run's mode promises — not in the alert threshold.

The band exists so that the *intended* overrun does not train you to filter
this mail. If you find yourself doing that anyway, the band is wrong; move
`MONITOR_BUDGET_OVERRUN_RATIO` rather than the filter.
