# ADR 0011: `runner record` drives the real phase pipeline; `make record` takes PROJECT/FIXTURE

## Status

Accepted.

## Context

`runner/src/record/record-command.ts` fired one generic `client.run(prompt, config)`
call with an operator-supplied `--prompt` and no `structuredOutputSchema`, then drained
the resulting `Query` and discarded every message except a count (`// Drain the
wrapper`). A recording produced this way is one arbitrary prompt/response pair — it
never touches `runComprehensionPhase`/`runTestingPhase` (`runner/src/phases/`), never
binds a real JSON Schema via `outputFormat: { type: 'json_schema' }`
(`docs/CONVENTIONS.md` hard invariant 2), and cannot stand in for what a live pipeline
run actually produces. `runner/src/record/fixture-project.ts` and
`cli/commands/run-command.ts`'s replay mode already assume a fixture layout of
`fixtures/pipeline/<project>/comprehension/` + `fixtures/testing/<project>/` — a
fixture this command wrote could not even be replayed by the pipeline it was meant to
stand in for.

Separately, `Makefile`'s `record` target invoked `npm run cli -- record` with zero
arguments, while `--project`, `--fixture` and (at the time) `--prompt` were all
`required: true` on the command spec — `make record` always exited on a usage error
before reaching any SDK call.

## Decision

1. **`record-command.ts` drives `runComprehensionPhase` then `runTestingPhase`** — the
   same two functions `pipeline.ts`'s `runPipeline` dispatches — instead of a bare
   `client.run(prompt)`. This is the "same phase functions it dispatches" alternative
   explicitly available over calling `runPipeline` itself: `runPipeline` also owns
   budget governance, the recall phase, an `EventSink`, and `postHandoff`, none of
   which are relevant to *recording* a fixture, so pulling in the two phase functions
   directly keeps the command focused and independently testable without a live model
   call (`record-command.test.ts` stubs `SdkClient` and asserts both dispatches occur,
   each carrying its own real `structuredOutputSchema`).
2. **Each phase's `sdkClient.run()` call is wrapped individually** by a new
   `createRecordingSdkClient` (`record/recording-sdk-client.ts`), which records that
   one live `Query` to its own fixture directory via the existing `recordQuery`
   wrapper (`recorder.ts`, unchanged) — secrets are redacted before write exactly as
   before. Fixture directories match the layout `fixture-project.ts` already resolves
   for replay: `<fixturesDir>/pipeline/<fixture>/comprehension/` and
   `<fixturesDir>/testing/<fixture>/`. A fixture `runner record` writes is therefore
   immediately replayable by `runner run --replay` with no extra wiring.
3. **Testing is only recorded when a target environment is configured** —
   `TARGET_BASE_URL` + attestation env vars, the same knobs `run-command.ts` already
   reads for live/replay runs — resolved through the real `EnvironmentProvider` seam
   (`env/registry.ts`), not a hand-rolled "ready" `TargetEnv`. Recording a testing
   session against a target that was never actually provisioned would just capture
   "every capability blocked," not a real testing session; `runner record` with no
   target configured still records comprehension and exits 0, matching how
   `runner run` already degrades gracefully with no environment provider.
4. **`--prompt` is removed** (previously `required: true`) — the pipeline's own phase
   functions own their prompts (`buildTaskPrompt` in `comprehension.ts`/`testing.ts`);
   there is no longer a free-text prompt for an operator to supply.
5. **`Makefile`'s `record` target now requires and forwards `PROJECT`/`FIXTURE`**
   (`make record PROJECT=samples/target-api FIXTURE=target-api`, optionally
   `RUN_ID=...`), guarded by a clear usage message when either is missing, instead of
   invoking the CLI with zero arguments. This is `Makefile` EXCEPTION 4 (see its header
   comment) — the target name and the command it invokes (`npm run cli -- record`) are
   unchanged; only the arguments forwarded to it are fixed.

## Consequences

- A recorded fixture is a real phase dispatch: `meta.json` + `messages.ndjson` per
  phase, capturing the full `SDKMessage` stream `comprehension.ts`/`testing.ts` would
  see live, bound to the real `CAPABILITY_MAP_SCHEMA`/`TESTING_OUTPUT_SCHEMA`.
- `make record PROJECT=<path> FIXTURE=<id>` reaches the real SDK call path (fails only
  on `ANTHROPIC_API_KEY` being unset, or on the live call itself) instead of exiting on
  a usage error — verified without spending API credit by running it with
  `ANTHROPIC_API_KEY` unset and checking the failure is `ConfigError: ANTHROPIC_API_KEY
  is not set`, not a flag-parsing error.
- `record-command.test.ts` exercises the whole recording path — dispatch, schema
  binding, per-phase fixture write, message-count fidelity — with a stubbed
  `SdkClient` and an in-memory `EnvironmentProvider`, so `npm test` still makes no live
  model call and no network call.
- Recording a fixture for a project with no matching target still requires the
  operator to set `TARGET_BASE_URL` (and attestation) first; this is a slightly higher
  bar than the old command (which recorded *something* unconditionally, just not
  anything useful) but matches how a real run's testing phase is gated today.

## Alternatives considered

- **Call `runPipeline` directly.** Rejected for this command: `runPipeline` requires a
  `RepoSource`/budget governor/`EventSink`/`postHandoff` wiring that exists to serve a
  full run, and batches testing dispatches by `testingBatchSize` — none of that is
  necessary to record one comprehension session and one testing session, and it would
  make the unit test drag in an `EventSink` stub and a `postHandoff` stub purely to
  observe two `sdkClient.run()` calls. `pipeline.ts`'s own doc comment and this task's
  acceptance criteria both allow dispatching "the same phase functions it dispatches"
  as an equivalent, and that is what's implemented.
- **Keep `--prompt` optional, forward it to the phase functions.** Rejected: neither
  `runComprehensionPhase` nor `runTestingPhase` accepts a prompt override — their
  prompts are built from the repository digest / capability map they're given, which
  is the point (a fixture must reflect what the real pipeline actually sends). An
  accepted-but-ignored flag would be a silent no-op, worse than removing it.
