# 0030 — A score nothing measured is withheld, not zero, and `inferred` is not coverage

Status: accepted

## Context

Two defects in `internal/scoring`, found by probing `Score()` rather than by
reading it. Both are about the same thing: the report answering a question it
had no measurement for.

**A run that measured nothing graded the product F.**

```go
productScore := 0.0
if productDenominator > 0 {
    productScore = round2(productNumerator / productDenominator)
}
```

`productDenominator` is the sum of criticality weights over capabilities that
actually scored. When every capability is blocked, excluded, or has no usable
dimension result, it is zero — and `productScore` keeps its `float64` zero
value, which `letterGrade` publishes as **F**.

```
ALL BLOCKED -> product_score=0 product_grade="F" coverage=0
```

`testdata/all_blocked.golden.json` committed `"product_score": 0,
"product_grade": "F"`, and the assertion that pinned it read:

```go
require.InDelta(t, 0.0, r.ProductScore, 0.001, "blocked capabilities contribute nothing, not a zero score")
```

The message already said the right thing. The type could not express it.

Hard invariant 6 says `blocked` "never reads as passing". It did not read as
passing — it read as *failing*, which for a customer is the worse of the two
wrong answers. A run blocked by a browser that would not start (ADR 0027), a
provisioning failure, or the production-policy gate would hand back an F about
a product it never reached. The capability level already had this right:
`CapabilityReport.Score` is `*float64` and nil for blocked, asserted three lines
below by `require.Nil(t, cr.Score, "a blocked capability must never carry a
score")`. Only the product level disagreed with it.

**A run that observed nothing reported 100% coverage.**

```
ALL INFERRED, NO FINDINGS -> product_score=100 product_grade="A" coverage=100
```

ADR 0025 downgrades an unevidenced `tested`/`partial` result to `inferred` at
0.6 weight. But 0.6 is a weight in a weighted mean, and a weighted mean of
identical values is that value: with every dimension at 5, the score stays 100
however the weights move. So 0025's downgrade does not, and cannot, move the
number.

Worse, `inferred` was counted as covered. PRD §6.4 defines Coverage's numerator
as tested+partial; `inferred` maps to capability status `Partial`, and coverage
counted statuses. So a run that captured no artifact at all reported **100%
coverage** — absence rendered as completeness, which is the single thing
Coverage exists to prevent.

This is not hypothetical. Production run `085edab6` (2026-08-16) published
**100 · A** with **0 evidence artifacts**, 2 of 7 dimensions measured, and 0%
recall.

## Decision

> **`ProductScore` is nullable, and `inferred` is not coverage.**

`scoring.Report.ProductScore` becomes `*float64`. When `productDenominator` is
zero it stays nil, `ProductGrade` stays empty, and a new
`ScoreWithheldReason` names which of the three cases applies — nothing mapped,
everything excluded, or everything blocked. `ScoreDelta` and the strategy
`Band` are both skipped: a withheld run is not a regression from the last one,
and banding 0.0 is how `F` appeared.

Coverage's numerator counts a capability only when at least one of its
dimensions is `tested` or `partial` (`observedAtLeastOnce`). `inferred` still
scores, still at ADR 0025's reduced weight, still reports capability status
Partial. It simply stops counting as ground the run covered.

The frontend gains `scoreIsWithheld(runMode, productScore)` beside the existing
`isValidRunMode`, so both routes to "no score" land on the same
`ScoreWithheldNotice`, which now takes the backend's reason when it has one.

## What this deliberately does not do

**It does not change ADR 0025's choice of `inferred` over `blocked`.** 0025 was
right that an unevidenced claim is weaker evidence, not absent evidence, and
blocking it would report a coverage gap the run does not have. What changes is
only that weaker evidence stops being counted as covered ground.

**It does not stop a fully-inferred run publishing a high score.** A run with
one artifact and thirty inferred results can still print 100 — now beside a
coverage figure that says how little of the product that describes, which is
what hard invariant 7's mandatory pairing is for. Making `inferred` shrink the
score toward a prior is a real option and a different decision.

**It does not make the persisted run summary nullable.** `db.Run.Score` is a
bare `float64` and a withheld score persists there as 0
(`internal/runs.completeWithComputedScore`). Safe only because no surface
renders that field as a grade — the dashboard shows a scored-run count and
links to the report, which withholds properly. Making the stored summary
nullable is the follow-up.

**It does not touch `report.json` export.** The exported payload carries
`product_score: null` and the reason, so it is honest; nothing yet stops a
downstream reader coercing null to 0.

## Alternatives rejected

**Withhold in the frontend only.** Smallest change, and the existing
run-mode withholding is already frontend-only and documented as defensive. But
the number is wrong at the source, and `report.json` export, the API and any
future consumer would each have to re-derive the rule. Hard invariant 1 puts
scoring arithmetic in Go; the decision about whether a score exists belongs
with it.

**Keep `ProductScore float64` and add a `ScoreWithheld bool`.** Avoids the
pointer and the wire change. It also leaves `0` sitting in the field for every
consumer that forgets to check the flag, which is exactly the failure mode
being fixed — the zero value *is* the bug.

**Report `blocked`-everything as `0 · F` but relabel the grade.** Puts the
correction in presentation and leaves a false number underneath, so any export,
API consumer or trend line still sees 0.

**Stop mapping `inferred` to capability status `Partial`.** Would fix coverage
as a side effect, and would break ADR 0025's stated behaviour (`inferred` →
Partial) which the report surfaces deliberately. Computing coverage from
dimension confidence directly keeps both rules intact.

## Reversing this

Restore `ProductScore float64` / `ProductGrade Grade`, delete
`ScoreWithheldReason`, `withheldReasonFor` and `observedAtLeastOnce`, restore
the unconditional `band := strategy.Band(...)`, and regenerate the goldens.
Do not reverse only the coverage half: a run that captured nothing would then
report 100% coverage beside a withheld score, which reads as "we covered
everything and decline to grade it" — a worse sentence than either defect
alone.
