# 0021 — NFR-14 measures defect identity, not finding text

Status: accepted; the resolution rule below is superseded by
`0056-a-defect-is-identified-by-its-capability.md`

> **Superseded in part, 2026-08-30.** This ADR's framing stands and is why 0056
> exists: NFR-14 measures which defect a finding describes, not what the run
> called it. What changed is the key. Resolution by
> `(capability, finding_type)` against a table of spellings copied out of the
> runs being scored was measured against a second corpus generation and had no
> predictive power off its own — 7/4/7/5/6 of target-web's seven planted
> defects on the runs it was built from, 0/1/2/1/0 on five later runs against
> the same commit. A finding now resolves to the planted defect on the
> ground-truth capability it names, and the alias table survives only where two
> defects share a capability. Read this ADR for why defect identity is the
> right thing to measure; read 0056 for how it is measured now.

## Context

NFR-14 (PRD §11) is finding-set stability: the mean pairwise Jaccard
similarity of the finding sets produced by N≥5 repeat runs of the same
commit, against a ≥0.8 floor. The published figures were:

| Archetype | normalized | raw |
|---|---|---|
| target-web | 0.18 | 0.00 |
| target-api | 0.38 | 0.03 |
| target-cli | 0.13 | 0.00 |

All three fail, two of them by a factor of six. ADR 0017's capability alias
table had already fixed the capability half of finding identity; these are
the numbers *after* that fix.

Reading the fifteen committed `handoff.json` files behind those numbers
shows the runs do not disagree about the product nearly as much as the
numbers say. target-api's five runs find the same four planted defects every
single time. target-cli's five runs find the same four every time, plus two
extras in one run. What differs is the description:

- **`finding_type` is free text.** One planted defect — the empty-title panic
  in `POST /api/notes` — is recorded as `create-note-empty-title-panic`,
  `internal-server-error-empty-title`, `unhandled-empty-input`,
  `create-note-500-empty` and `panic-on-empty`, one spelling per run.
- **`dimension` drifts.** target-api's idempotency defect is `reliability`
  in four runs and `functional` in the fifth; its error-envelope defect is
  `functional` in three and `reliability` in two.
- **`location` drifts in kind and value.** The same defect is located as
  `route: GET /v1/orders` in one run, `file: internal/api/orders.go` in
  another and `endpoint: GET /v1/orders` in three more.
- **The capability surface drifts.** target-web's notes CRUD is recorded
  under `web:` by two runs and `api:` by three — defensible either way,
  since these are JSON endpoints on a web product, but it is one capability.

The normalized fingerprint at the time was
`(resolved capability, dimension, normalized location)`. Every one of the
four drifts above except the capability one lands inside it, so the same
defect fingerprinted differently in almost every run.

It also had a defect of its own, in the opposite direction. target-web
plants **two** distinct reliability defects on `web:notes:create-note` — an
empty-title panic and a Unicode-excerpt panic. Both carry the same
capability, the same dimension and the same endpoint, so they collapsed to
one fingerprint. A run that found both was measured as having found one.

### How much of the gap is measurement

Hand-mapping all 71 findings in the corpus to the real defect each describes
and recomputing NFR-14 on those identities gives the ceiling that perfect
identity resolution could reach:

| Archetype | published | ceiling | planted defects found, per run |
|---|---|---|---|
| target-web | 0.18 | **0.62** | 7 / 4 / 7 / 5 / 7 of 7 |
| target-api | 0.38 | **0.92** | 4 / 4 / 4 / 4 / 4 of 5 |
| target-cli | 0.13 | **0.87** | 4 / 4 / 4 / 4 / 4 of 5 |

So NFR-14 was two problems wearing one number. For target-api and target-cli
the failure is entirely a measurement artifact and the gate should pass. For
target-web it is not: run 2 found four of the seven planted defects and run 4
found five, while runs 1, 3 and 5 found all seven. No identity scheme can
close that, and it must not be allowed to look as though one did.

## Decision

Give NFR-14's normalized measurement a defect-level identity, resolved from
a committed table, in exactly the shape ADR 0017 established for
capabilities.

1. `planted_defect` in `capability_map.schema.json` gains two optional,
   ground-truth-only fields: `defect_key` (a stable name for the entry) and
   `aliases` (the `finding_type` strings live runs have actually used for
   it). `models.PlantedDefect` mirrors them.

2. `samples/ground-truth/*.json` populates both for all 17 planted defects,
   with every alias read off this repository's own committed fixtures.
   The capability alias tables gain the 13 further spellings those fixtures
   use that no entry named yet.

3. `normalizedFindingFingerprint` resolves a finding's capability first
   (unchanged), then looks `(resolved capability, finding_type)` up in the
   defect table. On a hit the `defect_key` **is** the identity — dimension
   and location are dropped, because both drift between runs describing the
   same defect. On a miss the fingerprint is unchanged from before:
   `(resolved capability, dimension, normalized location)`.

The resolver key carries the capability, not just `finding_type`, because
target-cli legitimately uses `ignored-argument` for two different defects on
two different capabilities. An alias claimed by two defects on the same
capability is a **hard error** that stops the report — unlike the capability
resolver, which resolves a collision last-wins. The asymmetry is deliberate:
capability keys are namespaced triples a human authored to be distinct,
whereas these aliases are free text copied out of live runs, where a real
collision is possible. Silently merging two defects would report the runs as
agreeing more than they do, which is the one direction this measurement must
never err in.

Published figures after the change:

| Archetype | before | after | ceiling | gate |
|---|---|---|---|---|
| target-web | 0.18 | 0.61 | 0.62 | still fails |
| target-api | 0.38 | 0.92 | 0.92 | **passes** |
| target-cli | 0.13 | 0.87 | 0.87 | **passes** |

`docs/m0-gates.md` gains a generated note stating what the normalized figure
now resolves, and — for any archetype whose runs found a *different number*
of planted defects — a second note naming those per-run counts explicitly.
target-web's reads "resolved 4/7/5/7/7 of its 7 planted defects", so the
residual is on the page as a detection problem rather than hidden inside a
single number.

(That quoted note now reads 4/7/5/6/7: `target-web/run-5` was re-recorded
later, under the required-`entry_points` schema, and the fresh run resolved 6
of the 7. The figures in this ADR are the ones it was decided on and are left
as recorded; `docs/m0-gates.md` is the current table.)

## Consequences

**The raw figure is untouched.** `findingFingerprint` still mirrors
`internal/repository.Fingerprint` byte for byte, still publishes 0.00 / 0.03
/ 0.00, and product scoring is not in this path at all. The normalized
figure remains a second, harness-only measurement reported beside it, never
in place of it.

**The alias table is derived from the runs being scored.** This is the same
honest weakness `docs/m0-verdict.md` already records for NFR-15, and it is
worth stating plainly: a sixth run that invents a sixth name for the
empty-title panic will not resolve until someone adds that name. The table
is a record of observed spellings, not a predictor. What it buys is that the
number stops being dominated by vocabulary; what it costs is that the number
is only as complete as the corpus behind it.

**Unplanted findings under-merge rather than over-merge.** A finding no
planted defect names keeps the old (capability, dimension, location)
identity, so two runs that found the same unplanted thing in two different
places still count as two. That understates agreement — target-web lands at
0.61 against its 0.62 ceiling for exactly this reason. Understating is the
correct direction: the alternative invents stability that was not measured.

**This does not fix the underlying instability, and is not a substitute for
doing so.** The findings genuinely carry a different `finding_type`,
`dimension`, `location.kind` and capability surface for the same defect on
every run. `internal/repository.Fingerprint` sees all of that drift, so a
customer re-running a test against an unchanged product gets findings that
look new because they are spelled differently — the raw 0.00 is a real
statement about the product, not only about the harness. Constraining the
runner so identity is stable at the source is the actual fix; this ADR makes
the gate measure the right thing while that remains open.

**NFR-14 still fails as a corpus gate.** Two of three archetypes now clear
0.8. target-web does not, and the reason is now legible: on the same commit,
the runner finds between four and seven of seven planted defects depending
on the run. That is the next piece of work, and it is a detection problem,
not a measurement one.
