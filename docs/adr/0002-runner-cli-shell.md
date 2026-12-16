# 0002 — Runner CLI shell: hand-rolled parser, fixture format, command stubs

## Status

Accepted

## Context

`runner/` needed a strict-TypeScript CLI (`run`, `record`, `replay`) with typed env
config before any phase task adds real SDK behaviour. Three choices here are easy
for a later agent to reverse without realizing they were deliberate:

1. **Argument parsing.** Only the agent SDK (`@anthropic-ai/claude-agent-sdk` at the
   time of this ADR; `@google/genai` since), `ajv`, `vitest` and
   `tsx` were specified as dependencies. Rather than pull in `commander`/`yargs`,
   `src/cli/flags.ts` hand-rolls parsing against a small `FlagSpec[]`/`PositionalSpec`
   contract (`src/cli/types.ts`). `src/cli/help.ts` renders `--help` directly from
   the same specs, so the CLI can never drift out of sync with its own help text —
   the single largest cause of stale `--help` output in hand-maintained CLIs.
2. **Fixture format.** `record`/`replay` need a shared on-disk shape before either
   is fully implemented. `src/record/fixture-schema.ts` defines a `RunFixture`
   envelope (`fixture_version`, `recorded_at`, `project`, `run_id`, `messages`) and
   validates it with `ajv`, but only requires each message to carry a `type: string`
   — it does **not** attempt to model the SDK's full `SDKMessage` discriminated
   union. Tightening per-message-type schemas is deliberately left to the phase
   task that produces each message kind, once real recordings exist to validate
   against.
3. **`run`/`record` command bodies.** Both validate their flags, check the project
   path exists, and load typed env config, then throw a `NotImplementedError`
   (exit code 1) naming what's missing (`src/phases`, `src/transport`,
   `src/prompts`, or a live `query()` call) rather than exiting 0 and pretending to
   have done something. `replay` has no such stub — it's fully implemented against
   the fixture format above and is the only command exercised by `npm test`.

## Consequences

- A phase task implementing `run` replaces the `NotImplementedError` in
  `src/cli/commands/run-command.ts` with a real call into `src/phases`; the flag
  parsing, project-path validation, and typed env config around it should not need
  to change.
- A phase task implementing `record` does the same in
  `src/record/record-command.ts`, and should use `writeFixture` from
  `src/record/fixture.ts` so recorded fixtures automatically satisfy what `replay`
  already validates.
- If a later task's needs outgrow the hand-rolled parser (subcommand nesting,
  shell completion, etc.), swapping in `commander`/`yargs` is a contained change
  scoped to `src/cli/` — no other module depends on the parser's internals, only
  on `CommandSpec`/`ParsedCommand` from `src/cli/types.ts`.
