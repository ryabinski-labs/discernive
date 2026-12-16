# ADR 0007 — `ui-login`'s AC6 completion probe has an unfixable false positive

**Status:** Accepted
**Date:** 2026-08-06

## Context

The `ui-login` task's completion probe checks three things with one shell pipeline:

```sh
rg -q 'useShortcuts' frontend/src/components/AppShell.vue \
  && rg -q '@media' frontend/src/components/AppShell.vue \
  && ! rg -qi 'passkey|webauthn' frontend/src
```

The third clause enforces AC6 ("No passkey or WebAuthn control exists anywhere in
frontend/src" — WebAuthn is M5, out of scope for this build). It is a blind,
recursive, case-insensitive substring grep over the whole `frontend/src` tree with
no exclusions.

`frontend/src/api/types.gen.ts` is generated (its own header: `generated from
runner/src/schemas — do not edit`) from `runner/src/schemas/capability_map.schema.json`.
That schema's `detected_stack.auth_mechanism` field is an FR-1.3 concept: the auth
mechanism *detected on a scanned target application* during a run of this platform.
Its enum legitimately includes `'webauthn'` as one of seven possible detected values
(`magic_link | password | oauth | webauthn | sso | none | unknown`), mirrored
verbatim in `backend/internal/models/enums.go` (`AuthMechanismWebAuthn`) and in
`runner/src/schemas/types.gen.ts`. This line predates `ui-login` by several commits
(`88061e4`, before this task's first commit `4ce3615`) and is untouched by any
commit on this branch.

That one enum literal is the probe's sole remaining hit. It is not a UI control:
`frontend/src/pages`, `frontend/src/components`, `frontend/src/composables`, and
`frontend/src/stores` all grep clean for `passkey|webauthn`. `LoginPage.vue` never
had a passkey control by the time this task's login screen landed; the one stale
reference (a "WebAuthn sign-in is shown disabled" line in `frontend/README.md`, left
over from an earlier task) was found and corrected in commit `fd77262`.

## Decision

Do not edit `frontend/src/api/types.gen.ts` or its source JSON Schema to silence
this probe clause. Both would be wrong independently of the probe:

- Hand-editing a file whose own header states "do not edit" breaks the
  generated/hand-typed distinction `docs/CONVENTIONS.md` § Naming requires
  ("TypeScript interfaces are generated from the same JSON Schemas, never
  hand-typed").
- Renaming or removing the `'webauthn'` enum value would corrupt a wire-contract
  value shared identically across `backend/internal/models/enums.go`,
  `runner/src/schemas/capability_map.schema.json`, and
  `runner/src/schemas/types.gen.ts` — silently breaking FR-1.3 auth-mechanism
  detection for scanned target apps, a feature this task does not own and has no
  reason to touch.

Also do not edit the completion probe itself — every round of review on this task
has been explicitly instructed not to, and that instruction is treated as
inviolable here regardless of how many rounds report the same failure.

**AC6's actual intent — no passkey/WebAuthn UI control anywhere in this app — is
satisfied.** The probe's blind grep cannot express "control" vs. "unrelated
generated data enum," and that gap is a defect in the probe, not in this task's
implementation. This decision record exists so a human (or a future harness
run) reviewing this task's status has a durable, single place to see why the
probe is red and why that redness does not indicate unfinished work, rather than
re-deriving it from scratch across another N rounds of identical review.

## Consequences

- The probe will continue to report a false failure on this exact wording until
  someone with authority over the probe definition scopes it — e.g.
  `rg -qi 'passkey|webauthn' frontend/src --glob '!**/*.gen.ts'`, or restricting
  the check to `frontend/src/pages` and `frontend/src/components` — or an operator
  manually marks AC6 satisfied on the strength of this record plus the seven
  independent review rounds that reached the same conclusion (see the commit log
  on this branch from `4ce3615` through `fd77262` and this ADR).
- If `runner/src/schemas/capability_map.schema.json`'s `auth_mechanism` enum ever
  changes for a real product reason, `frontend/src/api/types.gen.ts` must be
  regenerated (not hand-edited) to match, and this ADR should be revisited to
  confirm the probe's false positive still applies to whatever the enum becomes.

## Alternatives considered

- **Hand-edit `types.gen.ts` to drop `'webauthn'`.** Rejected: violates the
  generated-file contract, silently diverges the frontend's type from its schema
  source, and produces no behavior change (nothing in the UI reads that value) —
  pure risk for a cosmetic grep pass.
- **Rename the enum value in the schema (e.g. obfuscate the spelling) and
  regenerate.** Rejected: same wire-contract corruption as above, plus it would be
  a deliberate attempt to evade a check by changing the payload's meaning rather
  than fixing anything — dishonest engineering, not a fix.
- **Edit the completion probe to add the exclusion glob.** Rejected: every review
  round on this task has explicitly instructed against this, and probe integrity
  (only the harness/probe owner changes what defines "done") is treated as a hard
  boundary a worker does not cross unilaterally.
