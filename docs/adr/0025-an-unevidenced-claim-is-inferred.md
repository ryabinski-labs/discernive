# 0025 — A run that captured nothing may not claim it observed anything

Status: accepted

## Context

`confidence` on `dimension_result.schema.json` is one of two model-authored
enums the scoring engine trusts (see `backend/internal/scoring/weights.go`).
`tested` and `partial` both carry a rollup multiplier of 1.0 — a dimension
result claiming either counts at full weight toward the Product Score, and
rolls its capability up to `CapabilityStatusTested`.

Nothing checked that claim against what the run actually recorded.

The asymmetry is exact. `finding.schema.json` sets `evidence` `minItems: 1`
(hard invariant 2), enforced at the tool-call layer, and an unevidenced finding
is dropped. `dimension_result.schema.json` requires no evidence at all. So a
run that *fails* must show its work, and a run that finds nothing needs none —
and a run that finds nothing is exactly the run that scores 100. The guard was
on the failure path only.

Issue #174 is what that cost. Production run `085edab` returned a grade A over
31 capabilities with **zero** artifacts of any kind. It was not a storage
fault: every `discernive-api` replicaset back to `2026-08-14T01:39:22Z` carries
`EVIDENCE_BUCKET_NAME`, and `cmd/api/main.go`'s "bucket unset" warning appears
zero times in the pod logs. Nothing was captured because nothing was
performed. `pipeline.ts` mounts the customer repository into the same session
as the target tools, so reading the source and reporting five clean dimensions
is both available to the model and cheaper than exercising anything.

## Decision

At hand-off, and in code rather than in a prompt:

> **A run that captured no artifact at all may not claim any dimension was
> directly observed.**

Every non-blocked `tested`/`partial` result from such a run is admitted as
`inferred` (`runner/src/evidence/attribution.ts`), its rationale carrying the
reason, and the run reports a `phase_degraded` note naming the counts.

Three consequences follow from existing code, with no further change:

- `inferred` already carries `ConfidenceWeightInferred` (0.6), so the
  assessment still scores — at reduced weight.
- `capabilityStatusFor` already returns `CapabilityStatusPartial` the moment
  one scored dimension is not `tested`, so the capability reports Partial.
- `blocked` is untouched. It already contributes nothing, and rewriting one
  would strip the `blocked_reason` a coverage gap is built from (hard
  invariant 6).

The report earns two additions in return: `scenarios_run` is carried onto
`scoring.DimensionScore` and rendered per capability, and a Live run with an
empty artifact list says so at the score rather than only in the evidence
section three screens down.

## What this deliberately does not claim

**The check is run-wide, not per-capability.** Evidence is content-addressed
and carries no capability attribution: `tools/http-capture.ts` and
`tools/browser.ts` record what they performed, not what the model believed it
was exercising. Batch boundaries would not narrow it either — `testingBatchSize`
is unset in production, so the whole scope is one batch. Asking the model to
declare a capability alongside each capture would put the attribution back in
model-authored text, which is the thing this rule exists because we cannot
trust.

So a run that captured *one* artifact keeps every other capability's `tested`
claim. That is over-credit, and it is the honest ceiling of what run-wide
attribution can assert. Narrowing it needs per-capability attribution at the
tool layer, which is a separate change.

**The rule applies regardless of `run_mode`.** A replayed run does not execute
tools, so its recorder is empty and its results are admitted as `inferred`.
This is intended. The rule is about what was captured, not about who was
watching, and a mode-scoped guard is a guard with a documented bypass —
`run_mode` is decided by which `SdkClient` was constructed. Replay stays
deterministic (same input, same output); it simply scores at 0.6 and reports
Partial, which is consistent with the Replay badge the report already shows.

`runner/fixtures/pipeline/target-api/golden-handoff.json` encoded the defect on
disk — 22 `tested` results, zero evidence — and was regenerated.

## Alternatives rejected

**Instruct the testing prompt not to claim `tested` without evidence.** A
prompt is a request; the schema already asks for `evidence` on findings and the
model complies there because the tool-call layer refuses otherwise. There is no
equivalent refusal available for a field whose correctness depends on something
outside the response, so this has to be a post-hoc check — the one place
`docs/CONVENTIONS.md` permits it, because no schema can express it.

**Block the capability instead of downgrading it.** `blocked` means "could not
be exercised", and this run could have been — it chose not to be. Blocking
would also erase the assessment entirely, when a source-derived reading of a
capability is a real, if weaker, input. `inferred` is the enum that already
means exactly this.

**Withhold the score.** The withheld path exists for a run that scored nothing
(`reports/service.go`), and this run scored something. Withholding here would
tell an operator the platform failed, when what happened is that the run
produced a thinner assessment than it claimed.

## Reversing this

Delete the `downgradeUnevidencedResults` call in `pipeline.ts`'s `finish()`
and regenerate `runner/fixtures/pipeline/target-api/golden-handoff.json`. Do
not reverse it by scoping the guard to `run_mode: 'live'` — that reintroduces
a bypass rather than a decision.
