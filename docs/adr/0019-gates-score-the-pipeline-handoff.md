# ADR 0019: the reproducibility gates score the pipeline's hand-off, not the raw model stream

## Status

Accepted.

## Context

`backend/cmd/harness` computed every M0 gate (NFR-9, NFR-14, NFR-15, NFR-16) by
reading each live fixture's `messages.ndjson` and taking the last `result`
message's `structured_output`: the capability set for recall, the
`dimension_results`/`findings` for reproducibility. That was correct while a
fixture's `structured_output` and the product's answer were the same object.

They stopped being the same object when `runner/src/phases/comprehension-reconcile.ts`
landed. A comprehension run writes down what it finds twice — one
`CAPABILITY_FOUND:` checkpoint per capability as it discovers them, and one
structured Capability Map at the end — and the final map is sometimes badly
lossy. Reconciliation repairs the map from the run's own checkpoints, and the
pipeline has scored the repaired map ever since; `messages.ndjson` still holds
the unrepaired one, correctly, because a fixture is a recording of what the
model said and must stay that.

On the Anthropic corpus the gap was invisible: those runs serialised what they
discovered, so repaired and unrepaired agreed. Re-recording the corpus on
Gemini made the gap decisive. Measured on the recordings this ADR was written
against:

| fixture | capabilities in `messages.ndjson` | capabilities in the hand-off |
|---|---|---|
| `target-web/run-2` comprehension | 1 | 27 |
| `target-web` comprehension | 0 | 15 |
| `target-api` comprehension | 0 | 13 |

The harness did not merely understate those runs. It **failed outright**:

```
harness gates: computing reproducibility gates: scoring target-web repeat run 0
  under step@1: dimension result references unknown capability_key
  "web:auth:login": invalid input
exit status 1
```

The testing phase had run against the repaired map, so its `dimension_results`
named capabilities the raw map did not contain, and `internal/scoring`
rejected the pair. No gate rendered a number at all.

Three ways out were considered and rejected:

- **Port reconciliation into the harness (Go).** It duplicates non-trivial
  identity-matching logic across two languages. This repository already has
  the scar: `runner/src/redact/redact.ts` is a hand-maintained port of
  `backend/internal/redact/patterns.go`, the two drifted by one character in a
  regex, and the drift made redaction non-idempotent and the committed-fixture
  secret scan fail on a fixture that was never unsafe.
- **Write the repaired map into the fixture.** A fixture would stop being a
  recording. The evidence of what the model actually emitted — the thing that
  makes the defect diagnosable at all — would be gone.
- **Make the harness skip capability keys it does not recognise.** The gates
  would compute, silently, against a fraction of the run. `target-web/run-2`
  would have been scored as a 1-capability product. Rendering absence as
  completeness is the specific failure this repository's reporting rules exist
  to prevent.

## Decision

1. **Each recorded fixture pair carries a committed `handoff.json`** — the
   hand-off a replayed run of that pair produces — beside its `comprehension/`
   and `testing/` directories, at both layouts ADR-0011 defines
   (`<archetype>/handoff.json` and `<archetype>/run-N/handoff.json`).

2. **`runner/scripts/generate-handoffs.ts` generates it**, via
   `npm run generate:handoffs` in `runner/`. It replays each pair through
   `runPipeline` using `createFixtureSdkClient` — the same replay client
   `runner run --replay` uses — so the file is byte-for-byte what a replayed
   run returns, and generating it never makes a model call. `--check` verifies
   every file is present and current without writing, for CI.

3. **`backend/cmd/harness` prefers `handoff.json`** when one sits beside a
   fixture pair, and falls back to the raw `structured_output` when it does
   not (the legacy single-phase fixtures under `fixtures/comprehension/<name>`
   have no pair directory). Which half of the pair a `meta.json` belongs to is
   read from its directory name, not sniffed from an output shape, because the
   hand-off carries both phases' payloads.

4. **`meta.json` remains the only source of provenance** — `capture`,
   `cost_usd`, `project`. The hand-off supplies what the run *concluded*;
   `meta.json` supplies what the run *was*. NFR-16 still divides real recorded
   cost, and a `capture: "synthetic"` fixture is still never opened.

## Consequences

- The gates now measure what the product returns. That is the number the
  document is about; it was previously the number the model emitted before the
  product finished with it.
- `handoff.json` is a generated file that must be regenerated and committed
  whenever a fixture is re-recorded. `npm run generate:handoffs -- --check`
  makes a stale one a build failure rather than a quietly wrong gate.
- Repairs stay visible: the hand-off's top-level `comprehension_notes` carries
  reconciliation's own account of every change it made, so a reader of the
  gates can see that a run's map was rebuilt and why.
- The runner keeps the repair, the harness keeps the arithmetic. This preserves
  `docs/CONVENTIONS.md` hard invariant 1 (scoring arithmetic is Go-only):
  reconciliation is not scoring, and no scoring moved.
