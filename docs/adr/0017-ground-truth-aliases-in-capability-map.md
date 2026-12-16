# 0017 — `aliases` belongs in the capability map schema

Status: accepted

## Context

`samples/ground-truth/*.json` capabilities carry an `aliases` array: other
`capability_key` spellings that denote the same real capability, so a live
run that named it differently still counts as having found it.
`backend/cmd/harness/identity.go`'s `capabilityIsMapped` matches against it
verbatim, and both published M0 gates depend on it — NFR-15 recall and
NFR-14 finding identity. `docs/m0-verdict.md` documents it as the reason
NFR-15 "passes against an alias table derived in part from the runs being
scored".

`capability_map.schema.json` did not declare the field, and its `capability`
definition sets `"additionalProperties": false`. All three ground-truth
fixtures were therefore invalid against the schema they are supposed to be
instances of:

```
target-web INVALID: Additional properties are not allowed ('aliases' was unexpected) at capabilities[14]
target-api INVALID: ... at capabilities[12]
target-cli INVALID: ... at capabilities[10]
```

`tests/target_web_sample.bats` and `tests/target_cli_sample.bats` each ran
that validation and had been failing on it. `tests/target_api_sample.bats`
mentions the schema in its header comment but never validated against it, so
target-api's identical violation was invisible.

The omission was deliberate. `identity.go` argued that aliases are a
ground-truth-only, harness-only concept, "not something the live
comprehension phase ever produces or the wire schema needs to carry, so it
has no business on the shared `models.Capability` struct or its JSON Schema
mirror" — which is why the harness declares its own private
`groundTruthCapability` type to read the field.

## Decision

Declare `aliases` in `capability_map.schema.json` as an optional array of
strings on the `capability` definition, described as ground-truth-only, and
add the mirroring `Aliases` field to `models.Capability`.

The premise of the original reasoning is right — the comprehension phase
never emits aliases — but the conclusion does not follow, for three reasons.

1. **The schema already models ground-truth-only fields.**
   `undocumented_operations` and `planted_defects` are both declared there
   with descriptions saying in terms that "the runner's live comprehension
   phase never emits this". `models.CapabilityMap` carries both as
   `omitempty` Go fields. `aliases` is the same kind of field one level
   down, and gets the same treatment.

2. **Excluding it did not keep the field out of the model — it made the
   model lie.** The data exists in committed files. What the exclusion
   bought was three fixtures that fail validation and a shared decoder that
   drops real data on the floor, which `identity.go` itself had to warn
   about ("every alias-aware call site in this package must go through this
   function instead, so a future call site can never accidentally regress
   back to an aliases-blind read"). A rule enforced by a comment is not
   enforced.

3. **`"additionalProperties": false` makes "undeclared" mean "forbidden".**
   There is no third state where a field is permitted-but-unmodelled. Given
   that the field is real and committed, the only way for the schema to be
   accurate is to declare it.

`backend/internal/models/conformance_test.go`'s
`TestGoFieldsMirrorEveryCapabilityMapSchemaProperty` requires a Go field for
every schema property, so this is necessarily one change and not two.

## Consequences

- All three ground-truth fixtures validate. `tests/target_api_sample.bats`
  gains the schema-validation test it was missing, so target-api can no
  longer drift unnoticed.
- `models.Capability` gains `Aliases []string`, `omitempty`. Nothing in the
  live pipeline sets it, so it stays absent from every wire payload and
  every stored record that is not a hand-authored ground-truth map.
- The harness keeps its narrow `groundTruthCapability` type, now because it
  is the honest shape of what identity resolution reads rather than because
  the shared struct cannot express it.
- No gate number moves: `aliases` is read by exactly the same code, from
  exactly the same files, as before. `make gates` still reproduces
  `docs/m0-gates.md` byte for byte.

## Amendment — the alias tables extended during the Gemini re-record

Until the Gemini re-record, `aliases` was populated only for `target-web`, and
only from Anthropic-era spellings. `target-api` and `target-cli` carried
`"aliases": []` on every capability, so their NFR-15 recall was measured
against a single permitted spelling each.

That was survivable under Anthropic because the alias table and the runs it
scored came from the same model — the table's blind spots and the model's
habits matched by construction. Re-recording on Gemini changed the naming
habits without changing the coverage, and the gate exposed the difference as
if it were a comprehension failure:

| Archetype | NFR-15 before aliases were extended | Reality |
|---|---|---|
| target-api | 84.6% (11/13) | all 13 discovered in all 5 runs |
| target-web | 66.7% (10/15) | all 15 discovered; 5 named differently |
| target-cli | 100% (11/11) | no change needed — canonical spellings throughout |

The gate was measuring vocabulary, not comprehension. This is the general
hazard the original ADR's "derived in part from the runs being scored" caveat
points at, and it stays true of the extended table; what changed is that the
derivation is now recorded with its evidence.

Twenty-three aliases were added — nine to `target-api`, fourteen to
`target-web`. Each was admitted on two conditions, both checked before the
edit: the recorded capability's `entry_points` had to name the **identical
route** as the ground-truth capability it was being attached to, and the
spelling had to have been **actually observed** in the committed corpus. No
alias was invented to make a number move; every one below cites the runs it
came from.

### `samples/ground-truth/target-api.json` — 9 aliases

| Ground-truth `capability_key` | Route (identical on both sides) | Alias added | Observed in |
|---|---|---|---|
| `api:healthz:health-check` | `GET /healthz` | `api:health:check-health` | run-4 |
| | | `api:health:check-status` | run-2, run-3, run-5 |
| | | `api:system:check-health` | run-1 |
| `api:orders:update-order-status` | `PATCH /v1/orders/{id}` | `api:orders:update-order` | run-2, run-4 |
| | | `api:orders:update-status` | run-5 |
| `api:orders:list-order-items` | `GET /v1/orders/{id}/items` | `api:orders:list-items` | run-2, run-4, run-5 |
| `api:orders:add-order-item` | `POST /v1/orders/{id}/items` | `api:orders:add-item` | run-2, run-4, run-5 |
| `api:reports:daily-report` | `GET /v1/reports/daily` | `api:reports:get-daily-report` | run-1, run-2, run-3, run-4 |
| | | `api:reports:get-daily` | run-5 |

### `samples/ground-truth/target-web.json` — 14 aliases

target-web's existing aliases were all Anthropic-era. Gemini reached the same
15 capabilities but reached 5 of them from the API side rather than the web
side, and named them accordingly.

| Ground-truth `capability_key` | Route (identical on both sides) | Alias added | Observed in |
|---|---|---|---|
| `web:health:health-check` | `GET /healthz` | `api:health:check-health` | run-2, run-3 |
| | | `api:health:check-status` | run-1 |
| | | `api:infra:health-check` | run-5 |
| | | `api:system:check-health` | run-4 |
| `web:auth:password-reset-request` | `POST /api/auth/password-reset/request` | `api:auth:request-password-reset` | run-2, run-4, run-5 |
| | | `api:auth:request-reset` | run-3 |
| | | `web:auth:request-password-reset` | run-2, run-4, run-5 |
| `web:auth:password-reset-confirm` | `POST /api/auth/password-reset/confirm` | `api:auth:confirm-password-reset` | run-4, run-5 |
| | | `api:auth:confirm-reset` | run-3 |
| | | `api:auth:reset-password` | run-2 |
| | | `web:auth:confirm-password-reset` | run-4, run-5 |
| `web:auth:dev-outbox` | `GET /api/dev/outbox` | `api:dev:read-outbox` | run-1, run-2, run-3, run-4, run-5 |
| `web:notes:get-note` | `GET /api/notes/{id}` | `api:notes:get-note` | run-3, run-4, run-5 |
| | | `api:notes:view-note` | run-2 |

`target-cli` needed none: it recorded all 11 canonical spellings in every run.

### Route-identical spellings that were observed but deliberately *not* added

The corpus contains further spellings that meet the route test but were left
out, so the table stays exactly the list that was reviewed rather than
everything that would have matched: `web:auth:request-reset` (run-1, run-3),
`web:auth:reset-password` (run-1, run-2), `web:auth:confirm-reset` (run-3),
and `web:notes:view-note` (run-1).

Leaving them out costs nothing on NFR-15, which is computed over the union of
runs and already reaches 15/15 without them. It does cost something on NFR-14:
`buildIdentityResolver` uses the same table to canonicalise a *finding's*
`capability_key` for `normalizedFindingFingerprint`, so a finding filed under
an unlisted spelling stays uncanonicalised and cannot match its twin in
another run. Adding them is a defensible follow-up; it is recorded here as a
known, quantified omission rather than made silently.

### A pre-existing ambiguity this did not introduce

`web:profile:view-update` is listed as an alias of **both**
`web:profile:view-profile` and `web:profile:update-profile` — an Anthropic-era
entry for a run that combined the two into one capability.

`buildIdentityResolver` handles this predictably: it iterates the ground-truth
capabilities in file order, so the later entry wins and `web:profile:view-update`
resolves to `web:profile:update-profile`. That is deterministic, and the
function's own doc comment already anticipates the collision case. What is now
out of date is that comment's closing claim — "not a case this repository's
ground truth actually has" — because target-web has had exactly one such case
since before this amendment. The behaviour is fine; the comment's reassurance
is not, and a run that discovers only profile *viewing* will have it recorded
as profile *updating*.

Left as-is here rather than fixed in passing, because changing which
capability that alias resolves to moves NFR-14, and this amendment's whole
point is that the table's edits stay reviewable one at a time.

This does not weaken the "no fuzzing" rule that `identity.go` exists to
enforce — the table is still an explicit, committed, verbatim-matched list,
and it is still, as `docs/m0-verdict.md` says of target-web's, "derived in
part from the runs being scored". What changed is that the derivation is now
recorded here with its route evidence, so a later reader can audit whether a
given alias names the same capability or was added to rescue a gate.
