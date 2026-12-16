# 0029 — The hand-off is checked before the money is spent, and a rejection says why

Status: accepted

## Context

`POST /internal/runs/{id}/results` is the one call that turns ninety minutes of
work into a stored assessment. `backend/internal/runs.validateResultsReferences`
guards it, and rejects with `400` on four conditions:

- a duplicate `capability_key`
- a dimension result naming a capability that is not in the map
- a mapped capability with no dimension result
- a finding naming a capability that is not in the map

Every one of those is a structural property of the capability map. Three of the
four are decidable the instant comprehension returns. None requires a target,
a browser, or a single dollar of model spend.

They were checked last.

Production run `6439d01a` (2026-08-17) mapped 69 capabilities for
`example-org/example-math`, provisioned `https://example.com/`, tested all 69
against the live target, ran its recall cross-check, assembled a hand-off, and
posted it at 08:21:48Z. The control plane answered `400`. The run's own event
stream ends `Run failed — no report was produced`. Elapsed: ninety minutes.
Spend: **$7.35 of an $8.00 ceiling**. Assessment retained: none — not the
findings, not the dimension results, not the recall measurement.

And the reason is gone. `transport/results-client.ts` threw
`` `${url} responded ${status}` `` and discarded `response.body`. The
control-plane access log records `status: 400` and nothing else. The dispatcher
log records `exit status 1`. Which of the four rules fired is not recoverable
from any surviving record, so the defect could not be fixed by reading logs —
only by reasoning about what the run's data must have looked like.

What the data does say: of the 69 capabilities the run tested, **68 names are
distinct and "View Budget" appears twice**. The project's accumulated map holds
219 distinct capability keys for a product with roughly ninety real
capabilities, including five separate keys for one free budget calculator. Key
instability at that scale makes a within-run duplicate unsurprising.

Nothing prevented it. `capability_map.schema.json` has no uniqueness
constraint — JSON Schema cannot express "unique by object property" — and the
runner never validates its hand-off against `handoff.schema.json` before
posting, so the runner and the control plane can disagree and only the control
plane finds out.

## Decision

> **A property the control plane will reject the whole hand-off for is repaired
> at the moment it becomes knowable, and a rejection that still happens carries
> its reason.**

Three changes, all in the runner:

**`dedupeCapabilityKeys` runs immediately after comprehension**, before
provisioning, before the first testing batch, before any spend
(`phases/comprehension-reconcile.ts`, called from `pipeline.ts`). Capabilities
sharing a `capability_key` collapse to the first occurrence, a
`comprehension_notes` entry names each collapsed key and its count, and a
`phase_degraded` event on `comprehension` makes it visible on the run.

**`blockUnassessedCapabilities` backstops the hand-off** (`env/blocked.ts`).
Any mapped capability still carrying no dimension result gets one blocked result
per scored dimension, reason `not_assessed:`. This is defence in depth rather
than the primary guard — `phases/testing.ts` already backfills a `not_covered:`
result for a capability inside a dispatched batch that produced nothing, and
that is the common case. This catches the capability that never reached a batch
at all.

**`ResultsTransportClient.post` reads the response body** into the thrown error,
bounded to 2,000 characters, best-effort so an unreadable body cannot replace
the status code with an error about reading it.

## Why collapse rather than fail

A duplicate key is a comprehension defect, not a reason to refuse to assess a
product. The run knows what the capability is; it listed it twice. Failing at
comprehension would trade a hand-off that loses everything for a comprehension
that loses everything, which is not an improvement — it would only move the
same total loss four minutes earlier and make it cheaper, not smaller.

Matching is **exact**, deliberately narrower than the case-insensitive,
entry-point-aware identity `reconcileWithCheckpoints` uses. This function must
remove exactly what the control plane would reject and nothing else. A broader
match here silently deletes a capability the backend would have accepted, and a
wrong merge deletes a real assessment — the same reasoning that keeps
`reconcileWithCheckpoints` from matching on name similarity.

## What this deliberately does not do

**It does not relax the control plane.** `validateResultsReferences` is right to
reject a malformed hand-off; a duplicate key genuinely has no single meaning in
storage, and `internal/scoring.Score` independently returns `apperr.ErrConflict`
for the same shape. The defect was never the rule. It was that the rule was
enforced only at the end, by the one party that could not do anything about it.

**It does not make the hand-off idempotent or retryable.** A rejected post is
still fatal and still loses the run. Making result ingestion resumable — so a
run that fails validation can be repaired and re-posted instead of re-run — is
the larger fix and is not attempted here.

**It does not validate the hand-off against `handoff.schema.json` before
posting.** That would close the runner/control-plane drift class properly rather
than case by case, and it should be done. It needs the schema and
`validateResultsReferences` reconciled first, since they do not currently
express the same constraints.

**It does not fix capability-key instability.** 219 keys for ninety capabilities
is the upstream cause, and the reason a within-run duplicate happens at all.
That is comprehension's identity problem — the one `samples/ground-truth/*.json`
carries an alias table to work around, and
`docs/adr/0028-the-digest-decides-what-comprehension-can-see.md` argues is at
least partly a starved digest.

**It does not prove which rule fired on `6439d01a`.** The evidence points at the
duplicate key and the reasoning above explains why the missing-dimension-result
rule is unlikely (the testing phase already backfills it). But the body was
discarded, so this is inference. The first change is what makes the next one a
fact instead.

## Alternatives rejected

**Log the body and change nothing else.** Cheapest, and it makes the *next*
occurrence diagnosable — but it leaves a run able to spend a full budget before
discovering a defect it could have found for free, which is the actual failure.

**Enforce uniqueness in `capability_map.schema.json`.** JSON Schema cannot
express uniqueness over an object property without `uniqueItems` on a
projection, and the structured-output call binds this schema at the tool-call
layer (hard invariant 2). A constraint the provider cannot enforce is not a
constraint.

**Reject at comprehension and fail the run.** See "why collapse rather than
fail". It is the same loss, earlier.

**Have the control plane deduplicate on ingest.** It would fix this run, and it
puts repair of a runner defect inside the boundary that exists to distrust
runner output. Hard invariant 1's separation is worth more than one round trip.

## Reversing this

Remove the `dedupeCapabilityKeys` call in `pipeline.ts` after the
zero-capabilities check, the `blockUnassessedCapabilities` call in `finish`, and
the body read in `transport/results-client.ts`. Do not reverse the body read on
its own: without it, the next hand-off rejection is again a run that cost real
money and left the single number `400` behind.
