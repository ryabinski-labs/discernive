# ADR 0034: the score is published as an interval, because M0 said it must be

## Status

Accepted.

## Context

docs/PRD.md §6.3 made the point estimate conditional, and named the condition:

> **Point estimate vs. interval.** A score is published as a bare number only
> if M0 demonstrates that it deserves to be one. If measured run-to-run
> variance (NFR-9) cannot be brought inside ±5 points by the §6.2 remedies, the
> platform publishes a **confidence interval** — "74 ±6, grade C" — rather than
> a point estimate. […] The decision is made on M0 data, not in advance.

M0 data is in. `docs/m0-verdict.md` returned **NO-GO** on reproducibility, and
`docs/m0-gates.md` measures NFR-9's Product Score spread against its 5-point
target as:

| strategy | target-web | target-api | target-cli | worst |
| --- | --- | --- | --- | --- |
| step@1 | 11.89 | 4.07 | 11.17 | **11.89** |
| continuous@1 | 5.74 | 2.20 | 10.71 | **10.71** |
| hysteresis@1 | 11.89 | 4.07 | 11.17 | **11.89** |

Every strategy is outside target on at least two archetypes. The §6.2 remedies
have been tried — that is what three strategies *are* — and continuous@1, the
best of them, still measures a 10.71-point spread. The condition §6.3 set is
met, and it was met some time ago: scores have gone on rendering as bare numbers
with a failing gate underneath them.

That is R11 exactly — "score presented as more objective than it is" — and it is
the one risk in the register that the product's own UI was actively realising.

## Decision

**Publish the range.** `Report.ProductScoreInterval` carries a ± half-width and
the evidence for it, and every surface that renders a score renders the interval
with it.

1. **The half-width is derived, not chosen.** It is half the worst measured
   NFR-9 spread for the strategy the score was computed under, rounded **up** to
   two decimals — 5.95 for step@1 and hysteresis@1, 5.36 for continuous@1. Up,
   not to-nearest: an interval that understates known variance defeats its own
   purpose. `ScoreInterval` carries `MeasuredSpreadPoints` and a plain-language
   `Basis` alongside the number, because a "±5.95" a reader cannot interrogate
   is the same unearned authority the interval exists to remove.

2. **The interval disappears on its own.** `ScoreIntervalFor` returns nil for any
   strategy whose measured spread is at or inside NFR-9's 5-point target. This
   is not a mode, a flag, or an operator setting: the day the gate passes, the
   bare number returns, for that strategy, without anyone deciding it should.

3. **The constants cannot silently go stale.** `internal/scoring` is pure
   arithmetic — no I/O, no fixtures — so the measured spreads are hard-coded
   there, and a hard-coded measurement has an expiry date nobody can see.
   `TestScoreIntervalMatchesMeasuredSpread` (backend/cmd/harness) recomputes each
   strategy's worst spread from the same committed fixtures `make gates` reads,
   and fails if the constants disagree. It fails on exactly two events, and both
   want a human: the corpus changed, or someone edited the constants by hand.

4. **The grade range is published too, and it is the sharper number.** Grade
   bands D, C and B are 10 points wide. The interval is 11.90. So **no score in
   the graded range can fit its own interval inside one band**: while NFR-9
   fails, the platform cannot report a letter grade its own repeat runs would
   agree on. `ScoreInterval.GradeRange` says so — an 86.67 renders as "87 ±5.95,
   B, could be A–B" rather than a green A-adjacent B.

   F is the exception, and only because it spans 0–60, six times the interval's
   width. "Reliably F" is the one verdict this measurement still delivers alone.

5. **An unresolved grade does not render as a pass.** `ScoreSurface`'s grade chip
   drops from `pass` to `warn` when the range spans more than one band — the same
   reasoning that already downgrades a green A over partial coverage. A letter
   the measurement does not settle should not be the most reassuring thing on the
   page.

6. **The prop is required, and `null` is a statement.** `ScoreSurface` declares
   `score_interval` with no default and no `?`, like `score`, `coverage_pct`,
   `recall_estimate` and `strategy_id` before it, and refuses to render at all if
   a caller never passed it. "74" and "74 ±6" are different claims about how much
   the number is worth; a forgotten prop must not silently publish the stronger
   one. A caller with no interval owed passes `null` and says so.

7. **Briefs carry it too.** A brief is the copy-paste artifact — it lands in a
   Slack message or a ticket, detached from the surface that qualified it. The
   rendering most likely to be quoted at someone must not be the one claiming the
   most precision.

## Consequences

**Nothing about the score changed.** `ProductScore` is the same
criticality-weighted average it was, computed by the same arithmetic. What
changed is that it stopped being published as though it had no known variance.
No customer's score moves; some customers' *grades* stop being asserted.

**The UI gets less quotable, on purpose.** "87 ±5.95, B, could be A–B" is worse
copy than "87, B". PRD §6.3 anticipated this and answered it: "It costs some
rhetorical force in the UI; a score that quietly wobbles between reports costs
considerably more." A demo is the place this will hurt, and a demo is also where
overstating the number does the most damage.

**A withheld score gets no interval.** ADR 0030 withholds a score no capability
produced; an interval around a number that was never published would reintroduce
exactly the fabricated verdict that ADR removed.

**This does not fix NFR-9.** It is the honest rendering of a gate that fails, not
a substitute for passing it. #187 remains open, and its measurement half — a full
repeat-run corpus recorded after the ADR 0032 surface rule — is untouched by this
change. What this closes is the part of #187 that was never about measurement:
the platform's own stated fallback had not been taken.

## Reversing this

Delete `measuredSpreadByStrategy`'s rows and `ScoreIntervalFor` returns nil
everywhere; the surfaces already handle that path, because it is the same path
they will take when the gate passes. The prop stays required — a caller should
still have to say "no interval owed" rather than forget.

The reason to reverse would be NFR-9 coming inside target, and that reverses
itself. Reversing it while the gate still fails means deciding the number
deserves more confidence than its own repeat runs give it, which is the decision
§6.3 exists to prevent.
