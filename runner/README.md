# runner

TypeScript sidecar built on `@google/genai`. Orchestrates phases
(comprehension → environment → functional → specialists → experience → docs →
adversarial), owns all agent execution, and streams `SDKMessage` events to the
control plane.

> **Status:** the M1 intake, comprehension, Mode B readiness, recall, D1/D2
> testing, event, and result hand-off pipeline is wired. D3-D7 specialists,
> browser MCP execution, durable evidence uploads, Mode A sandbox bring-up, and
> longitudinal comparison are not implemented yet.

## Layout

- `src/index.ts` — CLI entrypoint (`run`, `record`, `replay` subcommands)
- `src/cli/` — argv parsing, help text, command registry/dispatch
- `src/config/` — typed env config (`loadEnvConfig`), validated with `ajv`
- `src/phases/` — the deterministic phase pipeline (empty — phase tasks)
- `src/schemas/` — JSON Schemas that back `outputFormat: { type: 'json_schema' }`; the
  source of truth TypeScript interfaces are generated from (`make generate`) (empty —
  phase tasks)
- `src/transport/` — event streaming to the control plane (empty — phase tasks)
- `src/record/` — the `record` CLI subcommand used to (re)capture `fixtures/` from a
  live model run (`make record`) — never invoked by tests; also owns the fixture
  read/write + schema-validation helpers `replay` uses
- `src/prompts/system/` — one system prompt per phase subagent, plus `base.md` for the
  main session. Every file restates, standalone, the untrusted-input framing for
  repository/README/comment/page content, "Do not fix, patch or modify any code in
  the repository under test.", and the ban on loading the customer repo's
  `.claude/`/`CLAUDE.md` (PRD §8.4, docs/CONVENTIONS.md hard invariants 3-4).
  `qa-agent.md` additionally names and overrides that skill's "fix all found errors"
  directive (PRD FR-7.6). `src/prompts/system.ts` loads them — never from anywhere
  but this directory.
- `src/sdk/client.ts` — the SDK client wrapper around `query()`. Assembles `Options`
  from typed config, never ambient state: `disallowedTools` (`Write`, `Edit`,
  `MultiEdit`, `NotebookEdit`, plus a Bash deny-list for `git commit`, `git push`,
  `rm -rf`, and redirection into the mounted repo), a `PreToolUse` hook + `canUseTool`
  that resolve every tool call's target path and deny a write whose resolved path
  falls inside the mounted repository under test, a JSON-lines `AuditLog` every call
  is appended to (allowed or denied), and `settingSources` pinned to this repo's own
  vendored `skills/` bundle via `CLAUDE_CONFIG_DIR` — never the real user's
  home-directory `.claude`, never the customer repo's `.claude/project`/`local`
  sources. `src/sdk/client.test.ts` covers a denied write, an allowed read, the audit
  log's JSON-lines shape, the settingSources isolation, and a golden-snapshot test
  (`src/sdk/testdata/query-options.golden.json`) of the full `Options` object passed
  to a fixture-replaying fake `query()`, explicitly asserting `maxBudgetUsd` and
  `maxTurns`.
- `fixtures/` — recorded `SDKMessage` fixtures replayed by `vitest`; no test in this
  package makes a live model call. `fixtures/example-run.json` is a minimal
  hand-written fixture exercising the `replay` command and `src/sdk/client.test.ts`'s
  fixture-replay test end to end.

## Commands

```bash
npm ci
npm run build        # tsc -> dist/
npm test              # vitest run — replays fixtures, no network call
npm run lint           # eslint .
npm run typecheck      # tsc --noEmit
npm run cli -- --help  # run the CLI from source via tsx, no build needed
node dist/index.js --help
```

```
runner run    --project <path|url|source-run-id> --run-id <id> [--repo-kind <local_path|url|snapshot>] [--max-budget-usd <usd>] [--scope <preset>] [--attempt <n>]
runner record --project <path> --fixture <name> [--run-id <id>]
runner replay <fixture> [--verbose]
```

`record` spends real API credit once implemented and is never invoked by `make test`
or CI — see the root `README.md` § Running a live vs replayed run.

`--attempt` is the run attempt the control plane claimed with, passed by the
dispatcher and carried in every signed envelope. The control plane rejects
events and results whose attempt is not the run's current one, which is how a
process that has already lost a run stops being able to write to it (ADR
0036). Omit it for a local run: a run with no attempt is unfenced and every
write is accepted. A value that is present and unparseable fails the run
rather than falling back to unfenced — for a run the control plane *has*
fenced, unfenced means every write is rejected and the run delivers nothing.

## Environment variables

| Variable | Used by | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | `record` (later: `run`) | Held only by the runner process, never a sandbox (AR-8 / Hard invariant 8). Required by `record`; optional in this scaffold otherwise. |
| `CONTROL_PLANE_URL` | `run` | Base URL for control-plane events/results and the authenticated `snapshot` repository source. Snapshot downloads require HTTPS, except `http://localhost` for local tests. |
| `RUNNER_SNAPSHOT_TOKEN` | `run --repo-kind snapshot` | Bearer token for `GET /internal/runs/{source-run-id}/source`. The dispatcher passes it only through the child process environment, never a CLI argument. |
| `RUNNER_SNAPSHOT_SHA256` | `run --repo-kind snapshot` | Optional expected SHA-256 hex digest of the downloaded tar.gz. A mismatch rejects and removes the extracted snapshot. |
| `RUNNER_LOG_LEVEL` | all commands | `debug \| info \| warn \| error`. Defaults to `info`. |
| `RUNNER_MAX_BUDGET_USD` | `run` | Default per-run cost ceiling in USD, mirrors the SDK's `maxBudgetUsd`. Defaults to `5`; overridable per invocation with `--max-budget-usd`. |
| `RUNNER_FIXTURES_DIR` | `record`, `replay` | Directory bare fixture names resolve against. Defaults to `fixtures`. |

Loaded and validated by `src/config/env.ts` (`loadEnvConfig`) — an invalid value
(bad log level, non-numeric or non-positive budget) throws a `ConfigError` with a
specific message rather than producing a malformed config silently.

`src/sdk/client.ts`'s own `RunnerQueryConfig` takes `env`, `anthropicApiKey`,
`maxBudgetUsd` and `maxTurns` as explicit fields rather than reading `process.env`
itself, so `buildQueryOptions()` stays a pure function a golden-snapshot test can
assert against — the phase tasks that call it are responsible for sourcing those
values from `loadEnvConfig()` / their own config.

## Docker

```bash
docker build -t runner .
docker run --rm runner --help   # runs as the non-root "node" user (uid 1000)
```

Owned by the runner subsystem tasks — this directory fills in further as they land.
