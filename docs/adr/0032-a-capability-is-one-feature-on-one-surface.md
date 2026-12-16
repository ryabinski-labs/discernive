# 0032 — A capability is one feature on one surface, and its key comes from a fixed vocabulary

Status: accepted

## Context

NFR-9 asks that repeat comprehension runs of the same product, on the same
commit, enumerate roughly the same number of capabilities: the target is a
spread of ≤5. On `samples/target-web` the measured spread is **11.89**, and the
gates harness has been reporting that as run-to-run nondeterminism — the model
seeing more of the product on some days than others.

It is not. Six live comprehension captures of `samples/target-web` are
committed under `runner/fixtures/pipeline/`, all `gemini-3.1-pro-preview`, all
the same repository. Counting the capabilities each one enumerated, and
splitting that count by surface:

| capture | api | web | total |
| --- | --- | --- | --- |
| `target-web` | 2 | 13 | 15 |
| `target-web/run-2` | 15 | 12 | 27 |
| `target-web/run-3` | 2 | 13 | 15 |
| `target-web/run-4` | 15 | 11 | 26 |
| `target-web/run-5` | 14 | 12 | 26 |
| `target-web-gemini` | 15 | 11 | 26 |

The web column moves gently, 11 to 13. The api column is either **2 or 14–15**,
with nothing in between. The spread is not a distribution around a mean; it is
one binary decision, taken once per run.

The two API capabilities that survive in the 15-runs name the decision exactly.
They are `api:health:check-status` and `api:dev:read-outbox` — the only two
endpoints in the sample that have **no web counterpart**. Every API capability
those runs omitted was one whose feature is also reachable through the UI. The
model did not fail to see the API. It saw the API, decided that a REST endpoint
sitting behind a web form is that form's implementation detail rather than a
capability of its own, and declined to list it twice.

Both readings are defensible, and neither prompt forbids either. Nothing in
`runner/src/prompts/system/product-manager.md`, and nothing in
`comprehension.ts`'s `CHECKPOINT_PROTOCOL`, ever says whether one feature
reachable on two surfaces is one capability or two. The `surface` field is
required on every capability, which hints at the answer, but a hint is not a
rule — so the model settles it afresh each run, and the count nearly doubles
depending on how it settles.

A second, independent instability sits in the same file. The prompt already
demands stable keys:

> Give the same real `capability_key` every time you see it, even across
> different comprehension runs of the same repository.

It demands it without supplying any means to comply. Across those same six
runs the union of distinct `capability_key` values is **50**, for a product
with roughly thirteen features on two surfaces. Only **five** keys appear in
all six runs. Fourteen appear in exactly one. `web:auth` alone carries thirteen
spellings — `log-in`/`login`/`login-user`, `log-out`/`logout`/`logout-user`,
`sign-up`/`signup`/`register-user`, `request-password-reset`/`request-reset`,
`reset-password`/`confirm-password-reset` — for five real capabilities. The
`group` segment drifts too: `api:health` in one run, `api:system` in the next.

Two runs cannot be compared through a field that is a fresh act of naming each
time, which is the same shape as the duplicate-laden map observed on example-math
(219 mapped against 75 selected). The schema has an `aliases` field for exactly
this problem and its own description concedes the limit: it is *"only
meaningful for hand-built ground-truth maps … the runner's live comprehension
phase never emits it, since a run has no independent way to know what else the
same capability might be called."* Ground truth was given an escape hatch; live
runs were left with the instruction and no vocabulary.

One thing this is **not**, and a later reader should not re-chase it: the raw
`structured_output` of several captures does lose capabilities the run had
already announced — `target-web` delivers an empty array against 15
`CAPABILITY_FOUND` checkpoints, `run-2` delivers 1 against 27. That is real,
and it is already handled. `runner/src/phases/comprehension-reconcile.ts`
rebuilds the map from the checkpoint stream and records why it had to. The
counts in the table above are post-reconciliation, which is what the harness
reads.

## Decision

**A capability is one feature on one surface.** A feature reachable through
both a web UI and an HTTP API is two capabilities, one per surface, each with
its own key and its own `entry_points`. A surface with no counterpart
elsewhere — a health probe, a scheduled job, a CLI subcommand — is listed once,
on the surface it actually has. Inventing an `api:` twin for a feature that has
no route of its own is the same error in the other direction.

The justification is not that this is the more natural reading; it is that this
platform tests things. The web form and the endpoint behind it are exercised by
different tools, score against different dimensions, and fail independently — a
REST route that skips the validation its form performs is a common real defect,
and a map that lists only the web half tells every phase downstream that half
the product does not exist.

**Verbs come from a fixed table.** The prompt now carries a canonical verb for
each common action (`create` / `view` / `list` / `search` / `update` /
`delete`, plus `log-in` / `log-out` / `sign-up` / `request-password-reset` /
`reset-password` / `check-health`) together with the synonyms it displaces.
Where no row fits, the action is named in the product's own words in
`verb-noun` order. The `group` segment takes the same discipline: one name per
product area across the whole map.

Both rules live in `runner/src/prompts/system/product-manager.md`, alongside
the `capability_key` form they constrain.

## What this deliberately does not do

It does not tighten the JSON Schema. `capability_key`'s pattern stays
`^[a-z]+:[a-z0-9/-]+:[a-z0-9-]+$`. A closed verb enum would reject every
capability map captured before this ADR, including the committed fixture corpus
and every stored production run, and it would reject legitimate verbs for
products whose actions this table never anticipated. The vocabulary is a
prompt-level convention precisely so that violating it produces a slightly
worse key, not a failed run.

It does not rename anything already recorded. Committed fixtures, stored maps,
and past reports keep the keys they were captured with. There is no migration
here and no backfill; this changes what future comprehension emits.

It does not add an `aliases` emitter to the live phase. That remains
impossible for the reason the schema already states — a single run has no
independent knowledge of what else a capability might be called. Fixing the
vocabulary is the alternative to needing aliases, not a step toward them.

It does not claim to have been verified. A prompt change is observable only in
a live model run; no test in this repository can demonstrate that the rules
took. See "How this gets confirmed" below.

It does not touch the ground-truth maps, **which encode the opposite rule and
now disagree with this one.** All 15 capabilities in
`samples/ground-truth/target-web.json` are `surface: "web"` — including
`web:health:health-check` and `web:auth:dev-outbox`, which are API endpoints
with no web UI at all — and ten of them carry the matching `api:` key as an
*alias*, so `api:notes:list-notes` resolves to the same ground-truth entry as
`web:notes:list-notes`. Ground truth models features; this ADR models features
per surface.

That disagreement has a measurable effect that predates this ADR and should
not be attributed to it: NFR-15 reports **100.00% (15/15 mapped)** for
target-web, and under this arrangement it very nearly cannot report anything
else. The api surface has no ground-truth entries of its own, so a run that
enumerates all fifteen api capabilities and a run that enumerates two both map
the same fifteen features. Recall is measuring against a denominator that is
blind to exactly the axis the captures disagree on.

Aligning ground truth is a separate change with a real consequence — target-web
ground truth would roughly double, and NFR-15's target-web figure would fall
below 100% — so it is deliberately not bundled here. It is the obvious next
step and it needs to be a decision, not a side effect of a prompt edit.

## Alternatives rejected

**Collapse to one capability per feature, with a primary surface.** Fewer
capabilities, simpler map, and it matches the two runs that produced 15. It was
rejected because it discards the distinction the product exists to test: with
one capability per feature there is no place to record that the API accepted an
input the form rejected. It would also make `surface` a decoration rather than
part of a capability's identity, while the schema requires it on every entry.

**Leave the rule unwritten and widen NFR-9's target.** Cheapest option, and
honest in the narrow sense that the spread is real. Rejected because it treats
a specification gap as a property of the model. The metric would then be
measuring whether the prompt happened to be read one way today, which is not
what NFR-9 was written to measure.

**Buy more repeat runs to pin down the distribution.** This was the option on
the table when the split was still believed to be a spread. Once the split is
known to be bimodal on a single unstated rule, more samples estimate that coin
flip more precisely and do nothing to remove it.

**Enforce the vocabulary in the schema.** Rejected for the reason above: it
converts every pre-existing map into a validation failure, and a comprehension
run that fails validation loses the whole map rather than one imperfect key.

## How this gets confirmed

Nothing in the test suite can confirm it. The only evidence that these rules
take is a live comprehension capture, and the check is cheap — one comprehension
run of `samples/target-web` costs about $0.41, and the phase is independently
recordable, so no testing phase or target environment is needed to answer the
question.

The confirmation is four fresh captures, and it has a pass mark set in advance:
every run enumerates the API surface (api ≥ 14, not 2), the totals fall within
NFR-9's ≤5 spread, and the union of distinct keys across the four runs
approaches the per-run count instead of doubling it. If the api column is still
bimodal after this change, the rule is not the cause and this ADR is wrong —
record that outcome rather than re-reading the prompt for a better wording.

## Confirmed — 2026-08-19

The four captures the section above asked for were recorded against
`samples/target-web` on `gemini-3.1-pro-preview`, into a separate fixture
family (`runner/fixtures/pipeline/target-web-surface-rule/`) so they could not
be folded into the pre-ADR `target-web` family and quietly move its gate
numbers. Comprehension only; no target environment was configured. Total spend
**$1.7442**, against the ~$1.64 estimated in advance.

| capture | api | web | total | cost |
| --- | --- | --- | --- | --- |
| `target-web-surface-rule` | 15 | 13 | 28 | $0.4615 |
| `target-web-surface-rule/run-2` | 15 | 13 | 28 | $0.4526 |
| `target-web-surface-rule/run-3` | 15 | 13 | 28 | $0.3673 |
| `target-web-surface-rule/run-4` | 15 | 13 | 28 | $0.4628 |

Against the three pass conditions set in advance:

1. **Every run enumerates the API surface (api ≥ 14, not 2).** All four read
   api = 15. The bimodal 2-or-14–15 split is gone; no run took the "endpoint
   behind a form is an implementation detail" reading.
2. **Totals fall within NFR-9's ≤5 spread.** The spread is **0** — 28 in every
   run. The pre-ADR captures ran 15/15/26/26/27.
3. **The union of distinct keys approaches the per-run count.** 29 distinct
   keys across four runs against a mean of 28.00 per run, a ratio of 1.036.
   Before this ADR, six captures produced a union of 50 against roughly 22 per
   run. **27 of the 29 keys appear in all four runs**; previously 5 of 50 did.

The residual is one key in one run: `api:dev:list-emails` in runs 1, 2 and 4
versus `api:dev:view-outbox` in run 3 — the dev mailbox, which is the one
capability in this sample that no row of the canonical verb table names and
whose noun is genuinely ambiguous. That is the shape of drift the vocabulary
was meant to leave behind: a disagreement about what a thing is called, in one
run, on the one capability the table does not cover — not a disagreement about
whether half the product exists.

Three caveats this does not escape:

- **This is comprehension only, on one archetype.** NFR-9 and NFR-14 are
  scored on the full pipeline, and target-cli's spread (10.71–11.17) has not
  been re-measured. A capability count that stops moving is a necessary
  condition for those gates, not the gates themselves.
- **Four captures cannot distinguish a stable rule from a lucky streak** at
  better than the resolution four samples give. The union-of-keys figure is
  the stronger evidence here, because it would degrade under drift even if the
  counts happened to agree.
- **The ground-truth disagreement named above is now live, not theoretical.**
  Every one of these runs enumerates 15 api capabilities that target-web ground
  truth models as aliases of web entries. Filed as
  ryabinski-labs/discernive#188.

  **Resolved by [ADR 0033](./0033-ground-truth-is-per-surface-and-its-aliases-are-derived.md)** on the same day. `target-web.json` is now 28 entries — 15 api, 13 web — derived from the product's route table and Vue router rather than from any capture. Two predictions in this section are worth checking against what happened: ground truth did roughly double, and NFR-15's union figure did *not* fall. It stayed at 100%, now 28/28, because the four captures above enumerate the whole api surface. What the doubled denominator exposed is per-capture: the pre-rule captures score 50.00–92.86% individually, and 6 of the corpus's 20 live captures land under NFR-15's 85% target once the union stops covering for them.

Recorded per this ADR's own instruction to write down the outcome either way.
The rule holds.


## Follow-up — the same gap, one surface over — 2026-08-25

The rule above holds where it was aimed. It does not cover the mirror question,
and on a real product that mirror question is now the whole spread.

Three production comprehension runs of `example-math` (project
`proj_b602aa6ca41d2874b5112672fc08d0ac`), all on the deployed runner carrying
both sections this ADR added to `product-manager.md`:

| run | web | web mutating | api | api mutating | total |
| --- | --- | --- | --- | --- | --- |
| `c91603a4` (08-23) | 19 | **0** | 52 | 16 | 75 |
| `29803e2d` (08-24) | 40 | **21** | 47 | 31 | 91 |
| `f6fab4ad` (08-24) | 19 | **5** | 44 | 23 | 65 |

The api column did what this ADR asked of it: 44–52, no run took the
"endpoint behind a form is an implementation detail" reading, and the bimodal
2-or-15 split this ADR was written about does not appear. The web column is
now carrying the instability instead, and the mutating sub-column names the
decision exactly — 0, 21, 5.

Discovery is not what moved. Comparing `entry_points` rather than keys, all
three runs enumerated the **identical 19 web routes**, and 36 api routes are
common to all three (`c91603a4` found 7 more: five WebAuthn endpoints,
`/app/outreach/{id}`, `/app/outreach/{id}/replied`). Every run saw the same
product. They disagreed about how many capabilities that product has.

`c91603a4` names its own reading in its provenance: its web `entry_points` are
Vue files — `frontend/src/pages/LandingPage.vue`, `BudgetPage.vue` — one
capability per page component, and therefore zero actions. This ADR's surface
rule does not forbid that. It says a feature reachable on two surfaces is two
capabilities, and gives `web:notes:create-note` as the example; it never says
that one *route* holds several capabilities, so a run that decides the web
surface is its page list satisfies every sentence in it.

The mobile guidance in `comprehension.ts`'s `CHECKPOINT_PROTOCOL` had already
had to state this for its own surface — "never one screen class and never one
source file" — for the same reason, and its presence there made the absence on
web easier to miss rather than harder.

**Decision: on web and api, a capability is an action, not a destination.** One
route commonly carries several; a route that only displays is one `view-`
capability and that is the correct answer for it. Added as "One capability per
action, not per page" in `runner/src/prompts/system/product-manager.md`,
immediately before the `capability_key` form.

### What this costs downstream, and why it is worth recording separately

`f6fab4ad` scored **coverage 87.69%** against a map holding 5 web mutating
capabilities where the rule above finds roughly 21. The percentage is high in
part because the denominator is short. A capability that was never enumerated
is not scored as uncovered — it is not scored at all — so under-enumeration
raises the coverage figure it should lower. Any comparison of coverage between
runs whose maps differ in granularity is measuring the granularity.

### How this gets confirmed — and why not on `samples/target-web`

This ADR's own confirmation protocol does not transfer. `samples/target-web`
already produces action-level web capabilities and is pinned at the ceiling:
all four `target-web-surface-rule` captures return web = 13 with 9 of them
mutating, against 8 page components. The page-versus-action question does not
arise there, so four fresh captures would return 13 before the change and 13
after it and would confirm nothing.

Confirming this needs a target where routes and actions genuinely diverge —
`example-math` has 19 routes and ~21 web actions, and is the product the spread
was measured on. Comprehension is independently recordable and needs no target
environment, so the check is four comprehension-only captures against that
repository, with the pass mark set here in advance: every run reports web
mutating ≥ 15, the web total spread across the four runs is ≤ 5, and no run's
web `entry_points` name a page component instead of a route.

Until those captures exist this section is a decision with a rationale, not a
confirmed rule, and it should not be cited as one.

### Confirmed on two of three conditions — 2026-08-25

Four comprehension-only captures against `example-math` at `d8700b0`,
`gemini-3.1-pro-preview`, no target environment, recorded into
`runner/fixtures/pipeline/example-math-action-rule/`. The repository was
snapshotted with `git archive HEAD` — the working clone carries a
`frontend/node_modules` whose `.bin` symlinks the snapshot builder refuses, so
the first four attempts died in three seconds and spent nothing. Production
clones from GitHub and never sees that; it is a local artifact, not a defect.
Total spend **$3.8625**, against the $2–4 estimated in advance. One capture
died mid-session on a transient `fetch failed` and was re-run.

| capture | total | web | web mutating | api | web entry_points naming a file |
| --- | --- | --- | --- | --- | --- |
| 1 | 97 | 42 | 24 | 51 | 1 |
| 2 | 111 | 42 | 25 | 64 | 0 |
| 3 | 101 | 47 | 27 | 51 | 27 |
| 4 | 98 | 43 | 24 | 51 | 0 |

Against the three conditions set above:

1. **Web mutating ≥ 15 in every run — PASS.** 24, 25, 27, 24. The production
   runs this section was written about read 0, 21, 5.
2. **Web total spread ≤ 5 — PASS**, and only just: 42/42/47/43 is exactly 5.
   The pre-change production spread was 21.
3. **No web `entry_points` naming a page component — FAIL.** 29 across the four
   captures.

The rule took on the axis it was written for. The condition it failed is worth
reading carefully, because the failure is not the behaviour the condition was
aimed at.

Capture 3 enumerated actions correctly — 47 web capabilities, 27 of them
mutating — and then cited a component for 27 of them, because **an in-page
action has no route of its own to cite**:

    web:timeline:view-tool         ['GET /tools/timeline']
    web:timeline:create-timeline   ['frontend/src/pages/TimelineToolPage.vue']

Capture 1's single instance is the same shape: `web:auth:log-out` pointing at
`SiteHeader.vue`, a header button with no route anywhere.

That is a gap this change created. Demanding one capability per action produces
capabilities that no HTTP method and path reaches, and neither this ADR nor
`product-manager.md` says what their entry point should be. It matters because
`entry_points` is the only field phase 1.8 matches a map against when it
re-discovers the surface independently — a `.vue` path cannot match anything a
live crawl finds, so those 27 capabilities score as unmapped against a product
that plainly has them. The next change is to say that an in-page action's entry
point is the route it is reached on, never the file that renders it; that has
not been made and is not confirmed here.

### What these captures did not improve

`capability_key` stability is untouched and is materially worse here than the
target-web figure this ADR reported. Across the four captures the union of
distinct keys is **214** against a mean of 101.75 per run — a ratio of
**2.103**, where `target-web-surface-rule` measured 1.036. **36 of 214 keys
appear in all four captures.** The canonical verb table and the one-group-name
rule are in force in these runs and are not sufficient at this repository's
size.

This is the same instability documented at the top of this ADR, on a product
roughly four times the size of the sample it was confirmed against, and it is
the reason `GSI1`/`QueryCapabilityHistory` — whose whole purpose is one
capability's score trend across runs — has almost no series to plot. Fixing it
means giving the stored key a derivation rather than asking the model to be
consistent, which is a larger change than a prompt edit and is deliberately not
attempted here.

### Second round — the entry-point gap closed, and what it may have cost — 2026-08-25

The gap named above was closed in the same prompt section: an in-page action's
entry point is the route it is reached on, an action present on every page names
the request it issues, and a source path is reserved for capabilities that have
no route at all. Four fresh captures, same repository and commit, recorded under
a separate fixture id `example-math-entrypoint-rule` so the round above stays
readable as the before. Spend **$4.4170**; **$8.2795** across both rounds.

| capture | total | web | web mutating | api | web entry_points naming a file |
| --- | --- | --- | --- | --- | --- |
| 1 | 94 | 25 | 7 | 64 | 0 |
| 2 | 97 | 42 | 25 | 51 | 0 |
| 3 | 93 | 38 | 21 | 51 | 0 |
| 4 | 109 | 45 | 27 | 58 | 0 |

3. **No web `entry_points` naming a page component — PASS.** 29 to **0**, in
   every capture. This condition is settled.
1. **Web mutating ≥ 15 in every run — FAIL**, minimum 7.
2. **Web total spread ≤ 5 — FAIL**, spread 20.

Both failures are one capture. The other three read web 42/38/45 and mutating
25/21/27, which is the band round 1 measured. Across both rounds, seven of eight
captures sit at 38–47 web and 21–27 mutating.

**Whether the entry-point rule caused the eighth is not established, and the
obvious mechanism is contradicted by the data.** The guess worth testing was
that naming a shared route makes the model merge capabilities onto it; capture 2
places ten capabilities on `GET /app/settings` and is the healthiest of the
four, while the low capture shares almost no route and simply enumerated less of
the authenticated app surface. One capture in four does not separate a rule from
noise, and this section does not claim it does.

Both rules are kept. Reverting would trade a decisive, measured fix — 29
capabilities that could not be matched against a live crawl, now zero — for a
cost that could not be substantiated. Conditions 1 and 2 are recorded here as
**unresolved at n = 4**, to be settled against production example-math runs, which
happen anyway and each of which is another sample of exactly this. If the low
reading recurs there, the entry-point paragraph is the first thing to suspect
and this section is the record that it was suspected in advance.

**Key stability got worse again, not better.** Union of 226 distinct keys across
the four captures against a mean of 98.25 per run — ratio **2.300**, from 2.103
in round 1 — with **20 of 226 keys appearing in all four**. Nothing in either
round addressed this, and nothing prompt-level plausibly will.

## Reversing this

Delete the "One capability per surface it is reachable on" section, the
"One capability per action, not per page" section (added by the 2026-08-25
follow-up above), and the "Canonical verbs" subsection from
`runner/src/prompts/system/product-manager.md`. Nothing else depends on them:
no schema constrains them, no test asserts them, no stored data was written to
match them. Comprehension returns to settling both questions per run, and
NFR-9's target-web spread returns to roughly 12.
