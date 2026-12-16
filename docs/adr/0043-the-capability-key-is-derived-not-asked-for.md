# 0043 — The capability key is derived from the project's own vocabulary, not asked of the model

Status: accepted

## Context

ADR 0032 fixed what a capability *is* — one feature on one surface — and gave
`capability_key` a form, `surface:group:verb-noun`, plus a canonical verb table
to keep two readings of the same repository from spelling the same action two
ways. ADR 0041 recorded the premise the whole scheme rests on:

> The web, API and CLI surfaces all get their identity for free, from something
> the product itself declares and that two independent readers cannot disagree
> about: a route, a path plus method, a subcommand.

Half of that is true. The route is exactly as stable as 0041 assumed. The key
is not, because nothing connects the two: the key is prose the model writes
after reading the route, and the stability of the route does not survive the
trip through the model.

### What the keys actually do across runs

Measured over eleven comprehension runs of the same product (example-math) —
three production runs (`c91603a4`, `29803e2d`, `f6fab4ad`) and the eight local
captures taken while confirming ADR 0032's granularity rules — 1,031
capabilities in total.

Capabilities were matched across runs by *normalised entry point*: method
upper-cased, path parameters folded to `:id`, trailing slash dropped, and a
bare path (`/app/settings`) read as a `GET` on that path. Where two runs each
put exactly one capability on the same normalised entry point, those two
capabilities are the same capability — this is an identity the model had no
hand in.

| | run-pair Jaccard, 55 pairs | mean | min | max |
| --- | --- | --- | --- | --- |
| normalised entry point sets | | **0.890** | 0.734 | 1.000 |
| `capability_key` sets | | **0.252** | 0.034 | 0.466 |

The entry points are stable. The keys are not, by a factor of three and a half.
Across 2,662 entry-point-matched pairs, **1,557 — 58.5% — carry different
keys**. Two runs of the same repository agree on what the product does and
disagree on what to call it, more often than not.

### The disagreement has no dominant cause

| class of disagreement | pairs | share | example |
| --- | --- | --- | --- |
| verb differs | 417 | 32.6% | `api:auth:refresh-session` vs `api:auth:update-session` |
| both group and action differ | 340 | 26.6% | `api:app:get-email-prefs` vs `api:email:view-preferences` |
| noun differs, verb same | 284 | 22.2% | `api:billing:create-checkout` vs `…:create-checkout-session` |
| group differs, action same | 235 | 18.4% | `api:health:check-health` vs `api:system:check-health` |

No single rule reaches a third of it. More decisive: some of these are already
covered by rules that exist and are in the shipped prompt. `api:auth:log-out`
against `api:auth:logout` and `api:seats:delete-seat` against
`api:seats:remove-seat` are both *rows in the canonical verb table*. The model
is not missing guidance; it is not reliably following guidance it has been
given, on a field where near-perfect compliance is the only useful outcome.
This is the point at which asking more precisely stops being a strategy.

### Why the obvious fix is wrong

If the route is the stable thing, derive the whole key from the route. Scored
on the same corpus, it works — run-pair Jaccard rises from 0.252 to 0.747 — and
it is unusable, because of what it does inside a single run:

    web:settings:view-settings   <- 11 capabilities
        web:auth:create-passkey
        web:auth:delete-passkey
        web:auth:list-passkeys
        web:email-prefs:update-prefs
        web:email-prefs:view-prefs
        web:export:create-export
        web:seats:create-seat
        web:seats:delete-seat
        web:seats:list-seats
        web:seats:update-seat
        web:settings:view-settings

228 such collisions across the eleven runs. A settings page holds eleven
capabilities and a route-derived key gives them one name — which is precisely
the per-page enumeration ADR 0032's follow-up ruled out and the shipped
per-action rule exists to prevent. The stable handle is not granular enough,
and the granular handle is not stable. That is the whole problem, and any
design that ignores either half is not solving it.

## Decision

**A capability's key is resolved against the keys the project already has,
mechanically, by the runner — not composed afresh by the model on each run.**

The model still proposes a key; that proposal stops being the identity.

1. The control plane exposes the project's current capability vocabulary to the
   runner over the existing per-run authenticated channel — a `GET` alongside
   `/internal/runs/{id}/source`, addressed by run id so the backend resolves the
   project itself and the runner never learns a project id it has no other use
   for. Each entry is a key and its normalised entry points; nothing else.
2. After comprehension, before the hand-off is assembled, the runner rewrites
   each capability's `capability_key` to an existing key when — and only when —
   an existing entry matches on **normalised entry point and verb family** and
   that match is **unique**. Ambiguous and unmatched capabilities keep the key
   the model proposed.
3. The proposed key is retained as an `alias` on the capability whenever it was
   rewritten, so a key appearing in a log line, an older report, or someone's
   notes still resolves.
4. Resolution runs immediately after `dedupeCapabilityKeys`, before
   provisioning, recall and testing. No finding needs re-pointing, because no
   finding exists yet: the testing phase is handed the resolved map and cites
   resolved keys from the start. This is the one place in the pipeline where
   the key can be changed without a remap pass.

Measured by running the shipped resolver over the same corpus — all 110
ordered run pairs, each run resolved against another run's vocabulary, 10,310
capabilities:

| outcome | capabilities | share |
| --- | --- | --- |
| already carried the project's key | 4,120 | 40.0% |
| rewritten onto the project's key | 1,780 | **17.3%** |
| **carry one project name** | **5,900** | **57.2%** |
| ambiguous — declined, key left as proposed | 754 | 7.3% |
| first-seen — nothing to resolve to | 3,656 | 35.5% |

Key agreement across runs goes from **40.0% to 57.2%**, and the resolver
introduced **zero duplicate keys and dropped zero capabilities** across all 110
pairs. That +17.3 points is stated as what this reaches, not as a target: it is
what the rule achieves against a single prior run's vocabulary, and it does not
become 100% by trying harder. The remaining 35.5% are capabilities the project
had not seen before, whose first naming no mechanism can stabilise; they become
the vocabulary the next run resolves against.

### Why this shape

It is the shape `runner/src/evidence/reidentify.ts` already uses for the same
class of problem: derive the identity from what is actually stable, rewrite the
records that carried the old one, remap the citations, and record what moved.
That pass exists because an identity the producer composes and a consumer
verifies will drift; this is the same failure one field over.

Resolution is conservative in one direction on purpose. A wrong *rewrite*
merges two real capabilities and silently shrinks the scoring denominator — the
failure mode `budget-should-not-truncate-coverage` and the ADR 0032 follow-up
both exist to prevent. A missed rewrite only leaves a key as unstable as it is
today. So a tie is never broken by guessing: ambiguity keeps the model's key.

## What this deliberately does not do

- **It does not change the key's form.** `surface:group:verb-noun` and the
  schema pattern stand. A route still never appears in the key.
- **It does not stabilise the 23.9% that are genuinely new.** A capability seen
  for the first time is named by the model, and the first naming of anything is
  unimprovable by this mechanism. It becomes vocabulary for the next run.
- **It does not resolve across projects.** Vocabulary is per project; two
  products that both have a settings page are not related.
- **It does not touch the canonical verb table.** The table still constrains
  what the model proposes, and the verb family used for matching is derived
  from it. Nothing here licenses dropping it — a first-seen capability is named
  by that table alone.
- **It does not re-key capabilities already stored.** Existing rows keep their
  keys; the vocabulary is what makes new runs converge onto them. There is no
  migration.
- **It does not make `QueryCapabilityHistory` complete.** It makes it work for
  the capabilities that recur under a resolved key. History for a capability
  whose key was ambiguous every run stays as thin as it is now.

## Consequences

- The comprehension phase gains a network dependency on the control plane
  between enumeration and hand-off. It must be non-fatal: a vocabulary fetch
  that fails leaves every key as proposed, which is exactly today's behaviour,
  and the run continues. A run must never fail because the keys could not be
  made prettier.
- The first run of a project is unchanged in every respect — there is no
  vocabulary yet.
- `aliases` starts being emitted by live comprehension. The schema currently
  documents it as ground-truth-only ("the runner's live comprehension phase
  never emits it"); that sentence becomes wrong and is corrected with this
  change.
- `backend/cmd/harness` matches aliases verbatim for recall and finding
  identity. Runner-emitted aliases will now appear in captured fixtures, so the
  harness sees a field it previously only saw in hand-built ground truth. Its
  behaviour on that field is unchanged, but the gates output must be confirmed
  byte-identical before and after, as it was for the ADR 0032 fixtures.
- `backend/internal/capabilities/ids.go` documents the key form as
  `surface:entry_point:normalized-name` with the example `web:/login:magic-link-signin`.
  That predates ADR 0032 and is now doubly wrong; it is corrected here.
- Key stability becomes measurable as a run-over-run property rather than a
  thing believed about the prompt. The corpus script and the four measurements
  above are the baseline any future change is compared against.

## Reversing this

Stop calling the vocabulary endpoint. Keys revert to whatever the model
proposes, which is what ships today; nothing stored needs to change, because
resolution only ever wrote keys that were already the project's own. The
aliases left behind stay valid and are ignored by everything that does not look
for them.

The reason to reverse it is evidence that resolution merged two capabilities
that were not the same — a route serving two genuinely different actions that
the verb family failed to separate. That shows up as a capability count that
drops without the map getting smaller, and it is the specific thing to watch on
the first production runs after this ships.
