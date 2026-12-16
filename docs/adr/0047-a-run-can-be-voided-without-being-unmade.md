# ADR 0047 — A run can be voided without being unmade

**Status:** Accepted
**Date:** 2026-08-27
**Supersedes nothing. Extends:** ADR 0030 (a score nothing measured is withheld, not zero), ADR 0046 (a capability read about is not a capability reached)

## Context

Run `191d9f05` assessed example-app on 2026-08-25 and published **0 · F** with six
critical findings. Every finding said, in effect, that the product crashed on
first interaction.

The product did not crash. The run's browser could not decrypt the identity it
had been handed — a `WebCrypto` `OperationError` inside our own runner, fixed
by #306, which merged *after* the run finished. Every capability the run
touched recorded the target failing, because from inside that browser the
target genuinely appeared to fail.

Nothing about the scoring was wrong. The dimension results were real, the
severity anchors applied correctly, the criticality weights were right, and
`0 · F` is the arithmetically correct product score for the inputs. ADR 0030
made a run that *measured nothing* withhold its score rather than publish a
zero; this run measured plenty. It measured our own defect and attributed it to
somebody else's product.

That record is still live. It sits in the dashboard as the most recent verdict
on example-app, and there is no mechanism in the product that can say so.

The three things we could already do are each wrong:

- **Delete the run.** It takes the evidence with it — and the evidence is the
  only way anyone later checks that the deletion was honest rather than
  convenient. A platform that silently removes its own bad results is a
  platform whose good results mean nothing.
- **Mark it `failed`.** It didn't fail; it completed, burned budget, and
  produced a full report. `failed` is consumed by the dispatch-failure monitor
  and the run queue, both of which would now be wrong about it.
- **Re-run and let the new number supersede it.** That is the right thing to do
  *as well*, but it does not retract the claim. The old report keeps its URL,
  keeps its F, and stays linkable.

## Decision

**A finished run may be voided: marked as not a measurement of the product,
with a mandatory stated reason, while everything it produced stays exactly
where it is.**

Voiding is recorded as `voided_at` / `voided_reason` on the run — a fact
*beside* the status, never a status of its own.

Keeping the status untouched is the load-bearing part. `completed` is true and
stays true: the run finished, it holds evidence, and every queue view, monitor
and GSI keyed on status keeps describing it correctly. What voiding changes is
narrower and more precise — whether the result may be **read as a verdict on
the customer's product**. That is one claim among many the run makes, and it is
the only one being withdrawn. `voided_reason` sits beside `failure_reason` the
same way, for the same reason.

### The score is withheld through the path that already exists

`scoring.Score` sets `ProductScore` to nil for a voided run and puts the void
reason in `ScoreWithheldReason` — the same fields ADR 0030 already defined for
a run that measured nothing.

This is deliberate and is the main design decision in this ADR. Every consumer
of a `Report` already has to branch on `ScoreWithheldReason` before rendering a
score; that rule is stated in `CONVENTIONS.md`, enforced in `ScoreSurface.vue`,
and covered by tests. Routing voiding through it means a voided run inherits
correct behaviour in every renderer that exists today **and every renderer
written later**, including ones nobody thought about while writing this.

A second parallel "do not show this score" flag would have been a rule each
consumer had to learn separately, and the first one to miss it would publish an
F against a product nobody tested — which is the exact failure this ADR exists
to prevent, reintroduced by the fix for it.

The void check runs *last*, after the score is computed, so it wins over a real
number. That direction is the whole point: voiding exists precisely for runs
that did produce one.

### Everything else survives

A voided run keeps its findings, evidence, coverage percentage, capability
table and dimension rollups. All of them remain true statements about **what
the run did**, and they are exactly what someone diagnosing the apparatus
needs. `191d9f05`'s six findings are still the best available description of
how a `WebCrypto` failure presents to an assessment run.

What voiding removes is only the claim that any of it measures the customer's
product.

### The reason is mandatory, and shown verbatim

`VoidRun` rejects an empty reason at the storage layer, not in a handler, so no
caller can reach the invalid state. The reason renders where the score would
have been, under the headline "Run voided", not "Score withheld" — a reader
told a score was withheld goes looking for a measurement problem, and in a
voided run the problem is already named.

A void nobody can evaluate is indistinguishable from a result somebody found
inconvenient. The mechanism only earns trust if disagreeing with it is
possible, which requires the reason to be legible and the evidence to still be
there.

### It is reversible, and it is a person's decision

`UnvoidRun` removes both attributes. A judgement that cannot be withdrawn is
one nobody will make carefully.

Both endpoints carry the same agent guard as cancelling. Voiding changes what
every dashboard says about a product, which makes it exactly the kind of
judgement that must be attributable to a person rather than to an agent acting
on their behalf.

## Consequences

- The dashboard and report stop presenting a voided run's score as a verdict,
  with no per-renderer change, because the withheld-score contract already
  reaches all of them.
- A voided run stays in the run list, keeps its URL, and keeps its timeline —
  which now carries a `run_voided` event, so the change is visible to someone
  scrolling the run rather than only to someone diffing a field.
- Trend and delta computation skip it: a withdrawn measurement is not a
  regression from the last one, so no red arrow appears for it.
- **The mechanism can be misused.** Nothing here distinguishes "our apparatus
  failed" from "we disliked this number". The defences are that the reason is
  mandatory and public, the evidence is preserved and can contradict the
  reason, and the act is attributed and reversible. Those are social defences,
  not technical ones, and that is an accepted limitation rather than an
  oversight.
- Run `191d9f05` is the first thing to be voided under this ADR, once it
  deploys.
