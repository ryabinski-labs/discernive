# 0056 — A defect is identified by its capability

Status: accepted

Supersedes the resolution rule in
`0021-nfr14-measures-defect-identity.md`; that ADR's framing — NFR-14 measures
defect identity, not finding text — stands unchanged and is the reason this one
exists.

## Context

ADR 0021 made NFR-14 resolve each finding to the planted defect it describes,
because `finding_type` is free text and five repeat runs named one defect five
ways. The resolution key was `(ground-truth capability, finding_type)`, matched
against a `aliases` list on each planted defect — a list whose contents were
copied out of the runs being scored.

`docs/m0-gates.md` published the caveat honestly: *"this `finding_type` alias
table is still derived from the very runs being scored"*. ADR 0033 had already
removed exactly this circularity for capability aliases, leaving defect aliases
as the last observed-from-the-numerator table in the measurement path. It was
kept on the stated grounds that `finding_type` is free text "with no canonical
form in the product to derive from".

Recording a second corpus generation for #187 turned the caveat into a
measurement. The table resolved **7/4/7/5/6** of target-web's seven planted
defects across the five runs it was built from, and **0/1/2/1/0** across five
later runs against the same commit with the same defects planted. It had no
predictive power off its own generation.

### What the document was telling readers

This is the part that made the issue urgent rather than tidy. For each
archetype whose resolved-defect counts moved between runs, the generated
document printed a note that read, in full:

> this archetype's 5 repeat runs resolved 0/1/2/1/0 of its 7 planted defects
> respectively — a different set of real defects each time, on the same commit.
> That gap is not a naming artifact and no identity scheme can close it: [...]
> the rest is the runner genuinely detecting different things run to run.

Every clause after the first was false. The runs found most of the planted
defects nearly every time; the *table* could not see them. A measurement
artifact was published as a property of the product, in a document whose entire
purpose is to refuse that substitution — and it was published with an explicit
assurance that no better scheme existed.

## Decision

**A finding resolves to the planted defect sitting on the ground-truth
capability it names.** The key is read straight off
`samples/ground-truth/<archetype>.json`'s `planted_defects`, with nothing any
run authored involved in its construction. The capability is surface-stripped
first (`defectCapabilityScope`, ADR 0032/0033): a capability is one feature on
one surface, but a defect in a shared handler is one defect reachable from
several, and ground truth lists it once.

### The dimension is not part of the key

#218 proposed `(capability_key, dimension)`. The dimension was measured and
dropped.

Ground truth's dimension for a defect is a taxonomy judgment, and the runner is
entitled to a different one. target-cli's ignored `--sort` flag is
`documentation` in ground truth — the docs promise a behaviour the code lacks —
and `functional` in every single run that found it — the flag does not work.
Both readings are defensible. Requiring them to agree made this measurement
report a taxonomy disagreement as a detection failure: it cost target-cli three
of its four resolutions in every run of both corpus generations, and target-api
one in most runs.

It bought nothing in exchange. The only capability carrying two planted defects
carries both on the same dimension, so the dimension separated nothing it was
asked to separate.

### Resolution is per run, not per finding

Each planted defect is claimed by at most one finding. Resolving findings
independently would credit every finding on a capability with that capability's
defect, and the corpus contains four places where that is wrong — target-api's
run 5 reports the planted inconsistent-error-envelope defect *and* a genuinely
different missing-email-validation problem on `create-customer`.
`scripts/ground-truth/derive-target-api.py` had already refused to alias the
second, in those words: *"aliasing it would credit the run with a defect it did
not find."*

Two passes. **Alias claims** first: a finding whose `finding_type` is a
committed spelling of a defect on its capability claims that defect.
**Structural claims** second: every remaining finding, in run order, claims the
still-unclaimed defect on its capability — but only where the capability
carries exactly one. Where two share a capability the structural key cannot
choose, and picking one would let a run that found only the Unicode panic and a
run that found only the empty-title panic fingerprint identically and read as
agreeing. Under-merging understates stability; over-merging fabricates it, and
ADR 0021 already recorded which of those this measurement must never do.

## What the alias table still does, exactly

On a capability carrying **one** planted defect: it decides *which* of several
findings is that defect, never *whether* the defect was found. Strip every
alias out of ground truth and target-api's and target-cli's resolved counts do
not move at all.

On a capability carrying **two**: it is the only thing that can resolve them,
because the capability no longer determines the defect. There the circularity
is real, and it is now bounded to two defects on one capability in one
archetype — target-web's `notes:create-note`. Before this change the table was
load-bearing for every defect in every archetype.

`TestAliasesCreateResolutionsOnlyWhereACapabilityIsAmbiguous` holds that
boundary by stripping the aliases from the committed corpus and asserting the
loss is bounded by the defects that sit on an ambiguous capability, and is zero
for archetypes that have none.

## Evidence

Same corpus, same runs, same Jaccard formula, same location normalization; only
the resolution differs.

| Fixture family | Jaccard: structural | Jaccard: alias table | Planted found: structural | Planted found: alias table |
|---|---|---|---|---|
| target-web | 0.57 | 0.57 | 4/7/5/6/7 of 7 | 4/7/5/6/7 of 7 |
| target-api | 0.92 | 0.92 | 4/4/4/4/4 of 5 | 4/4/4/4/4 of 5 |
| target-cli | 0.87 | 0.87 | 4/4/4/4/4 of 5 | 4/4/4/4/4 of 5 |
| target-web-post-rule | 0.61 | 0.54 | 5/5/6/3/5 of 7 | 0/1/2/1/0 of 7 |
| target-api-post-rule | 0.84 | 0.35 | 4/3/4/4/4 of 5 | 3/2/3/2/4 of 5 |
| target-cli-post-rule | 0.80 | 0.41 | 4/4/4/4/4 of 5 | 1/2/0/1/0 of 5 |

**Read the top three rows first.** On the generation the alias table was built
from, the structural scheme reproduces it *exactly* — every figure, every
per-run count. A resolution change that improved the numbers on its own
evidence and nowhere else would be a re-tuning; this one changes nothing where
the old scheme had every advantage, and recovers the generation it had never
seen. The two schemes also never disagree about which defect a finding is:
wherever both resolve one, they resolve it to the same defect, in every case
across the corpus (`TestStructuralResolutionNeverContradictsTheAliasTable`).

Both figures are published side by side in `docs/m0-gates.md` for as long as
the change is new, because a gate whose definition and value move in the same
commit is unreadable — a reader cannot separate a better product from a
different ruler. Retire the side-by-side once one corpus generation has been
recorded and published under the structural scheme, and say so here when it
goes.

## Consequences

- Three families' NFR-14 figures move, and two of them cross the ≥0.8 target
  (target-api-post-rule 0.35 → 0.84, target-cli-post-rule 0.41 → 0.80). That
  movement is a correction to the ruler, not a change in the product, and the
  side-by-side table is what makes the difference legible rather than
  retroactive. The harness still marks no gate good or bad.
- The per-archetype NFR-14 note no longer claims that no identity scheme could
  close the gap it reports. It says what the remaining spread is measured under
  and points at the comparison, because the previous wording was an assurance
  the evidence did not support.
- `finding_type` stays optional in `finding.schema.json`, and that is now a
  decision rather than an omission. #218 asked whether it should be required.
  It should not: it is free text, 17 of 134 committed findings carry none, and
  defect identity no longer rests on it outside one ambiguous capability. A
  field the measurement does not need is not one to start rejecting runs over.
- `samples/ground-truth/*.json` keeps its `aliases` lists unchanged. They are
  now inert for every capability with a single planted defect, and the derive
  scripts say so; deleting them would discard the record of how the spellings
  actually drifted, which is the evidence ADR 0021 was written from.
