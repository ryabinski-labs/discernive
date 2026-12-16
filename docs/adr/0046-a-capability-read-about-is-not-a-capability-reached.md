# ADR 0046 — A capability read about is not a capability reached

**Status:** Accepted
**Date:** 2026-08-27
**Supersedes nothing. Extends:** ADR 0025 (an unevidenced claim is inferred), ADR 0030 (a score nothing measured is withheld, not zero)

## Context

Run `191d9f05` assessed example-app on 2026-08-25. It mapped 79 capabilities and
reached six. The other 73 split cleanly by surface, and not one of them was
blocked by anything about the product:

| Surface | Capabilities | What stopped the run |
|---|---|---|
| mobile | 49 | the runner has no JDK, and a pod cannot open `/dev/kvm` (ADR 0042) |
| api | 21 | the identity is an origin-bound signing key the platform cannot hold |
| cli / background | 3 | no Go toolchain on the runner (since fixed, `d3862b2`) |
| web | 6 | nothing — all six were measured |

The report said so. Coverage read 8%, the coverage-gaps list named 73
capabilities with the reason for each, and the score surface carried a
"partial coverage" badge. Whatever else was wrong with that run, its
arithmetic was honest about its own reach.

D4 shipped the following day. D4 is the documentation producer and it is the
only one with no surface filter: it lists every capability in the map and
assesses it against the repository mounted for the run. Its only tool is
`capture_doc`, which reads the mounted checkout.

So on the next run those same 73 capabilities would each have come back
`documentation: tested` — truthfully, because a model really can open an
Android capability's README on a host with no device and read it carefully.
And each of those results, arriving in `internal/scoring`, would have:

- given the capability a non-zero weighted denominator, so it stopped being
  `blocked`;
- satisfied `observedAtLeastOnce`, so it entered Coverage's numerator;
- taken a `CapabilityScore` and a letter grade, computed from documentation
  alone — 100 and an A for a well-documented capability with no findings;
- and left `CoverageGaps` entirely, taking `mobile_unavailable:` and
  `identity_out_of_reach:` with it.

The identical run, reaching the identical six capabilities, would have
published close to full coverage, an empty gap list, and a product grade that
measured how good example-app's README is.

This is the failure ADR 0025 found in `inferred`, one level up and much better
disguised. There, a run that captured nothing downgraded every result to
`inferred` and still reported 100% coverage. Here nothing is downgraded and
nothing is fabricated: every individual number is correct and the report as a
whole says a run tested a product it never opened.

PRD §6.4.1 names this as the thing that matters most in the whole document —
"Coverage can read 100% while half the product is untested, and nothing in the
definition above would notice" — and it is right that the definition above
would not notice. §6.4's formula, `(tested + partial) / mapped`, qualifies the
numerator by confidence and by nothing else, because when it was written every
dimension ran against the running product and the qualification was free.

## Decision

**A dimension earns coverage only if measuring it required reaching the
capability.**

Concretely, in `internal/scoring`:

1. `reachedOnItsOwnSurface` replaces `observedAtLeastOnce` as Coverage's
   numerator test. It keeps ADR 0025's confidence rule — `tested` or `partial`,
   never `inferred` — and adds a second condition: the dimension must be one
   that could only have been measured against the running product.
   `classifyDimensionReach` is an allowlist over the seven dimensions, so a
   dimension nobody has classified earns no coverage rather than earning it
   silently, and `TestEveryDimensionIsClassified` fails when
   `canonicalDimensions` grows a member the switch does not name.

2. A new `CapabilityStatusUnreached` covers the capability whose only
   non-blocked evidence comes from a dimension that never touched it. It is out
   of Coverage's numerator and out of ProductScore, exactly as `blocked` is; it
   stays in `CoverageGaps` carrying the reason a reaching dimension recorded;
   and it carries no `Score` and no `Grade`, because hard invariant 6 forbids a
   coverage gap reading as passing and a documentation-only capability computes
   to an A.

3. The documentation result itself is kept — on the capability's `Dimensions`,
   with its own score and confidence, and in the documentation rollup. It
   measured a real dimension. What it may not do is stand in for the capability.

4. `Methodology` gains a `capabilities_unreached` limitation, placed second so
   that on a run where it fires it is read before the numbers it qualifies.

And in the runner, `phases/assessment.ts`:

5. D4's confidence rule now splits on the running product rather than on how
   carefully the model read. It previously distinguished "opened and read the
   documentation" from "reasoning from the repository's shape" — both of which
   are repository work — so a conscientious model answered `tested`, which PRD
   §6.4 defines as *directly exercised with evidence*. It now reserves `tested`
   for a judgement made against the capability actually running and directs
   everything assessed from the repository alone to `inferred`, which is what
   §6.4's table has always called "judged from static analysis / code reading
   only".

## Consequences

**This is a change to a specified behaviour, not a bug fix, and it is written
down as one.** PRD §6.4/§6.5 define Coverage and ProductScore without any
dimension qualification, and under those formulas as written an unreached
capability has a scored dimension and therefore counts. §6.4.1 is the clause
this decision serves, against §6.4's formula. The PRD needs the amendment; this
ADR is the record of why.

**Point 5 says D4 is repository-only, and PRD §7.4 says it should not be.**
§7.4 defines D4's sufficiency sub-criterion empirically — a subagent is given
only the documentation and asked to complete the capability's primary task
*against the running product* — and D4's own prompt already tells the model
in-product help counts and is often better evidence than a README. That
subagent does not exist, and the producer has no tool that could reach the
product to look. `classifyDimensionReach`'s documentation arm flips to
`reaches: true` on the day it ships, and says so at the call site. Until then
the safe answer and the accurate one are the same one.

**Coverage will read lower on runs that were already honest.** A web capability
whose documentation D4 assessed from in-product help — if that ever becomes
possible — is under-reported by this rule. That is the deliberate direction: a
dimension that under-reports is visible and correctable, and one that
over-reports is the failure this ADR exists to prevent.

**Stored `Coverage` values change meaning at this commit.** `db.Run.Coverage`
rows written before it use the old numerator, and `reports/service.go` picks a
`ScoreDelta` baseline by `Coverage > 0`, so the first run after this change may
be compared against a run whose coverage meant something slightly broader. The
delta is a comparison of two honest numbers computed differently; it is not
backfilled, because rewriting a stored measurement is worse than a one-run
discontinuity.

**Five statuses, and three of them are coverage gaps.** Every renderer that
branched on "blocked, else excluded" labelled an unreached capability
`Excluded` — this product's word for one a human deliberately removed, which
tells a customer they made a decision they did not make. The vocabulary is
restated by hand in the Go types, two TypeScript unions, the run brief and the
glossary, with nothing linking them; each was updated here and nothing prevents
the next one drifting.
