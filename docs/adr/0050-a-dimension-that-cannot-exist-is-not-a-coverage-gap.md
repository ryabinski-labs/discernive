# 0050 — A dimension that cannot exist is not a coverage gap

Status: accepted

## Context

The platform ran against itself on 2026-08-27 (run `ac6745ba…`, 61
capabilities). The result was 427 dimension results, of which **237 — 55% —
came back `blocked`**, and a coverage number of 44.5%.

Reading the blocked set by hand, 123 of the 237 look like this:

```json
{ "dimension": "visual",      "confidence": "blocked", "blocked_reason": "api" }
{ "dimension": "usability",   "confidence": "blocked", "blocked_reason": "Not a web surface (api)" }
{ "dimension": "performance", "confidence": "blocked", "blocked_reason": "api surface, which is not measured by the web performance probe." }
```

Three results per non-web capability, 34 API capabilities plus 5 CLI and 2
background. Every one of them is a browser-driven probe correctly declining a
capability it cannot load, and every one of them was filed as a thing the run
had failed to reach.

Two of those three are not the same fact as the third, and the run had no way
to say so.

- **An HTTP endpoint renders nothing.** There is no screenshot to take, no
  layout to judge, no tab order to walk. No re-run, no budget, no better tool
  produces a D5 result here, because there is no D5 here. Nothing was missed.
- **An HTTP endpoint has a latency.** D6 is entirely real for it. The
  measurement is missing because *our* probe drives a browser — a gap in this
  platform, and one we should be held to.

`blocked` meant both. Three things followed from that:

1. **Coverage understated the platform's reach.** 190 scored of 427 attempted
   is 44.5%. Against the 304 pairs that could ever have produced a result it
   is 62.5% — a nineteen-point error, in the direction that makes the product
   look worse than it is, published under a heading §6.4 of the PRD calls
   "the honesty guardrail".
2. **Every API capability read `partial`.** `capabilityStatusFor` degrades to
   Partial the moment any dimension is unscored. So a capability tested to
   completion on all five dimensions it actually has was published as
   partially assessed — for want of a screenshot nobody could ever have taken.
3. **The real gap hid inside the false one.** D6-on-an-API is a genuine hole
   in this product's coverage. Sitting in a list of 237 alongside 123
   category errors, nobody was ever going to find it.

## Decision

A fifth confidence, `not_applicable`, meaning: **this dimension does not exist
for this capability.** It is excluded from every score exactly as `blocked` is,
and differs from it in one respect that changes every number downstream — it is
not a coverage gap, because nothing was missed.

The distinction is **not the producer's to make.** A dimension a model may
declare inapplicable is a dimension a model may decline, and declining is
cheaper than measuring every single time. This is the same argument
`classifyDimensionReach` settled one axis over, and it resolves the same way:

- `runner/src/schemas/applicability.json` holds one **(dimension × surface)**
  table. Two enforced readers: `runner/src/env/applicability.ts` builds
  producer prompts from it, `backend/internal/scoring/applicability.go`
  enforces it, and a conformance test fails on any cell where the two
  disagree. A producer reading a laxer table than the scorer *is* the escape
  hatch.
- `NormalizeApplicability` reconciles every producer-authored confidence
  against the table before scoring sees it, in both directions. A
  `not_applicable` claimed for a measurable pair becomes `blocked`, keeps the
  producer's own reason, and lands back in the coverage gaps. A `blocked` on
  an inapplicable pair becomes `not_applicable` — which is what makes this fix
  land on runs whose prompts have not caught up, including every run already
  in the database when its report is regenerated.
- Every rewrite is disclosed on `ScoreIntegrity.ApplicabilityRewrites`. A run
  whose producers systematically excuse themselves is a run whose coverage is
  being quietly inflated; correcting that silently would leave the next reader
  with a clean report and no way to tell anything had needed fixing.

### The table, and the line it does not cross

Only two dimensions are inapplicable anywhere:

| dimension | inapplicable on | why |
|---|---|---|
| usability (D3) | api, background | PRD §7.4 scopes D3 to a human interface. A CLI has one — help text, flag names, error messages — and keeps D3. An endpoint's consumer is a program; a background job has no operator. |
| visual (D5) | api, cli, background | The only dimension whose subject is a rendering. |

Every other dimension applies on every surface, **including surfaces nothing
currently measures.** That is the load-bearing half of this decision. A command
invocation has a duration; a background worker can hold more privilege than it
needs; a mobile client stores tokens. None of the three is observable by this
platform today, and "we cannot see it" is precisely what `blocked` is for.

Calling performance and security inapplicable off the web would have
reclassified all 123 results, produced a much better-looking coverage number,
and deleted four fifths of this platform's real remaining work from its own
report. The value of the new confidence is entirely in what it refuses to
absorb.

On the run that prompted this: 77 of the 123 reclassify, 46 stay blocked.

## Consequences

- `Confidence` gains two predicates, `Scores()` and `IsCoverageGap()`, which
  are deliberately not each other's negation. Callers that branched on
  `== ConfidenceBlocked` are the bug this ADR is about; the predicates are
  what make the next one a compile-time question rather than a silent one.
- A CLI's usability and an API's performance now appear in coverage gaps
  *alone*, unmixed with category errors. They are ours, and they are visible.
- `not_applicable` requires a reason in the same field `blocked` does
  (`blocked_reason`, kept for wire compatibility and re-documented as "why
  there is no score"). The sentence itself is written by
  `scoring.NotApplicableReason`, not by the producer — the run that prompted
  this had three producers describing one situation three ways, one of them
  with the single word `"api"`.
- If a text-rendering rubric ever ships, D5-on-CLI is the line to change, and
  it should change rather than be worked around.
