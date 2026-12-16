# ADR 0033: ground truth is per-surface, and its aliases are derived, not observed

## Status

Accepted.

## Context

[ADR 0032](./0032-a-capability-is-one-feature-on-one-surface.md) decided that a
capability is one feature on one surface, and deliberately left the ground-truth
maps alone: "this needs to be a decision, not a side effect of a prompt edit."
This is that decision.

`samples/ground-truth/target-web.json` encoded the opposite rule. All 15 entries
declared `surface: "web"` — including `GET /healthz` and `GET /api/dev/outbox`,
which have no web UI at all — and ten carried the matching `api:` key as an
*alias* of the web entry. Two consequences followed, and both were invisible in
the published number.

**NFR-15's denominator was blind to the axis the corpus disagreed on.** The api
surface had no ground-truth entries of its own, so a run that enumerated 15 api
capabilities and a run that enumerated 2 mapped the same fifteen features. That
is precisely the axis ADR 0032 found the capability-count spread lived on. Recall
reported 100.00% (15/15) and could very nearly not report anything else.

**One recorded key could be credited twice.** `web:profile:view-update` was an
alias of both `web:profile:view-profile` and `web:profile:update-profile`, and
`capabilityIsMapped` answered one capability at a time with no cross-capability
bookkeeping. A run that recorded only that key mapped two capabilities with one
discovery.

Underneath both sat a third problem this repository had already written down and
not yet acted on. `docs/m0-verdict.md` records that the alias tables were
populated *from the runs being scored* — 23 aliases added during the Gemini
re-record, each admitted only where the route matched, each auditable, and none
of it independent. Its own summary: "the model found the capability, under some
name the table was later taught to accept". A recall figure whose denominator is
taught to accept whatever the numerator said is not a measurement.

## Decision

**1. One ground-truth entry per feature per surface.** `target-web.json` becomes
28 entries: 15 api and 13 web.

The api surface is enumerated from `samples/target-web/internal/web/server.go`'s
route table — one entry per `mux.HandleFunc`, no more and no fewer. The web
surface is enumerated from `samples/target-web/frontend/src/router/index.js` plus
the controls those pages carry (log out lives in `AppShell.vue`; search and
delete are controls on the notes list). `check-health` and `list-emails` are api
entries only; neither has a UI, and neither ever did.

Both counts come from the product's source, not from any run. That the api count
(15) matches what the post-ADR-0032 captures enumerate is a *result*, and it is
reported as one.

**2. Aliases are derived by a stated rule, never observed from a run.** Four
rules, applied uniformly to all 28 entries by
`scripts/ground-truth/derive-target-web.py`:

| | rule | source |
| --- | --- | --- |
| R1 | route-descriptor form, `<surface>:<METHOD PATH>:<verb-noun>` | the route table |
| R2 | every synonym in the "not" column of ADR 0032's canonical verb table, substituted for the canonical verb | the prompt's own published table |
| R3 | group synonyms the source itself uses (`health`/`healthz`/`system`, `dev`/`outbox`/`mail`) | route prefixes and handler names |
| R4 | token permutation — the same hyphen-separated tokens, verb last instead of verb first | mechanical |

The script regenerates the committed file. Anyone can re-run it and diff. That
is what "provenance" means here: not a note claiming independence, but a
derivation that can be replayed without consulting a single capture.

This does not un-contaminate `target-api.json` or `target-cli.json`. Their alias
tables are still the observed ones, and `docs/m0-verdict.md`'s caveat still
applies to them in full.

**3. A recorded key is claimed by at most one capability.**
`identity.go`'s `matchGroundTruth` replaces per-capability `capabilityIsMapped`
calls in the recall path. Capabilities match in file order; each takes the first
of its own spellings that no earlier capability has claimed. Greedy first-fit is
exact whenever no two capabilities share a spelling, which
`TestGroundTruthSpellingsAreUnique` now enforces for all three archetypes; the
bookkeeping is the backstop that makes a violation cost a visible miss rather
than a silent extra point.

**4. Defect identity is surface-insensitive.** A capability is one feature on one
surface. A *defect* in a shared handler is one defect reachable from several, and
ground truth lists it once. `defectCapabilityScope` strips the surface segment on
both sides of NFR-14's defect resolution.

This is not a refinement — it is required by decision 1. Moving target-web's
seven planted defects onto their api capabilities (every reproduction in that
README is an HTTP-level one) dropped NFR-14's normalized target-web figure from
0.61 to 0.24, and defect resolution from 4/7/5/6/7 to 4/0/5/6/0, with no change
whatever in what any run detected. Two runs had filed those findings under `web:`
keys. Surface-scoping restores 4/7/5/6/7 exactly.

**5. NFR-15 publishes the per-capture spread beside the union.** The gate divides
by the union of every live capture for an archetype, so a capability one capture
missed counts as mapped if any other found it. A customer gets one run.
`docs/m0-gates.md` now recomputes recall per capture and prints both.

## Consequences

**NFR-15's union figure did not move. That is the finding, not a null result.**
target-web still reads 100.00%, now 28/28 rather than 15/15. The denominator
nearly doubled and the union still covers it, because the four post-ADR-0032
captures enumerate the full api surface. What moved is what the union was
concealing:

| capture | enumerated | recall vs 28 |
| --- | --- | --- |
| target-web | 15 | 50.00% |
| target-web/run-2 | 27 | 92.86% |
| target-web/run-3 | 15 | 50.00% |
| target-web/run-4 | 26 | 89.29% |
| target-web/run-5 | 26 | 89.29% |
| target-web-gemini | 26 | 89.29% |
| target-web-surface-rule ×4 | 28 | 96.43–100.00% |

**6 of 20 live captures across the whole corpus fall under NFR-15's own 85%
target when measured on their own**, against a union figure of 100% on every
archetype. The worst is not target-web at all: `target-cli` run-1 enumerates 11
capabilities and maps 4, for 36.36%. `target-cli.json` is untouched by this ADR —
that capture has always been that bad, and the union has always hidden it.

**NFR-14's target-web figure falls 0.61 → 0.57, and the lower number is the
honest one.** Defect resolution is unchanged at 4/7/5/6/7, so the movement is
entirely in *unplanted* findings: an `api:` finding and a `web:` finding about the
same route used to collapse into one identity through the old alias table, and
under ADR 0032 they are genuinely two. The gate was failing at 0.61 and fails at
0.57; what changed is that it is no longer flattered by a ground-truth file that
denied the api surface existed.

**What this does not do.** It does not supply an independent denominator — the
route table is a better denominator than the old one, but it is still this
repository's own reading of the product, which is what [#153](https://github.com/ryabinski-labs/discernive/issues/153)
exists to fix. It does not re-derive `target-api.json` or `target-cli.json`. And
it does not change a single gate verdict: NFR-15 still reads 100% at the union,
NFR-14 still fails, and M0's exit criteria are exactly where they were.

**One residual naming gap.** ADR 0032's canonical verb table has no row for a dev
mailbox, and the four verification captures split 3–1 between `api:dev:list-emails`
and `api:dev:view-outbox` — the only key that is not identical across all four.
R2 does not generate that variant (it is a granularity disagreement, one record
versus many, not a synonym), so `target-web-surface-rule/run-3` correctly reads
96.43% rather than 100%. Adding the row to the prompt is the fix; teaching the
alias table to accept the run's spelling is the thing this ADR exists to stop.

## Reversing this

Restore the previous `target-web.json` from git, revert `matchGroundTruth` to
per-capability `capabilityIsMapped` calls, and drop `defectCapabilityScope`.
NFR-15 returns to 15/15 and NFR-14's target-web to 0.61. Nothing else depends on
the shape of these files.

The reason to reverse would be evidence that per-surface entries measure
something worse. Note what would *not* be such evidence: recall falling. That is
the intended effect of a denominator that can finally see the axis the runs
disagree on.
