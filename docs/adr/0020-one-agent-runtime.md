# ADR 0020: the runner has one agent runtime, and it is not Anthropic's

## Status

Accepted.

## Context

The runner was built on `@anthropic-ai/claude-agent-sdk`. ADR 0018 added a
Gemini runtime behind the existing `SdkClient` seam so both could be selected
at run time by `RUNNER_MODEL_PROVIDER`, and the M0 fixture corpus was then
re-recorded on `gemini-3.1-pro-preview` (see `docs/m0-capture-log.md` and the
before/after gate table in `docs/m0-verdict.md`). With every committed fixture
recorded through the Gemini runtime, the Anthropic runtime had no remaining
job: nothing in the repository replayed a Claude recording, and no run path
selected it by default.

Two runtimes is not a free option. It cost:

- **A duplicated tool surface.** `phases/testing.ts` built the HTTP capture
  tool and the browser tool twice — once as in-process MCP servers for the
  Claude runtime, once in the provider-neutral `AgentTool` form the Gemini
  runtime consumes — from identical config, wrapping identical
  implementations. The duplication existed precisely so a run could not be
  permitted more through one provider than the other, which is a guard against
  a divergence that only exists because there are two.
- **A test seam shaped like one vendor.** `createSdkClient({ deps.query })`
  was the injection point every phase and pipeline test used. `deps.query`'s
  type was the Claude SDK's `query`, so the fake sessions those tests built
  were typed against a vendor package rather than against anything this
  repository defines.
- **A protocol owned elsewhere.** `SDKMessage` and `Query` were imported from
  the SDK by eleven modules. The Gemini runtime's own message constructors had
  to cast through `as unknown as SDKMessage` because the real union — 37
  variants, most of them about a CLI subprocess this runner never spawned —
  could not be satisfied honestly.
- **A misdirected network guard.** `src/test/network-guard.setup.ts` mocked
  the SDK module because that SDK reached the model by spawning the `claude`
  CLI: outbound traffic from outside this Node process, which the suite's
  `fetch` stub could never have seen.

## Decision

Drop `@anthropic-ai/claude-agent-sdk`. `sdk/gemini/client.ts` is the only
runtime that executes a live session.

1. **`runner/src/sdk/protocol.ts`** declares the message and session protocol
   this package speaks: `SDKMessage` (the four variants the runner actually
   reads — `assistant`, `system`/`init`, `system`/`model_degraded`, `result` —
   plus `user`, which it forwards), `Query`, `SDKControlInterruptResponse` and
   `PermissionMode`. Every variant carries an open index signature.

   **Field names and result-subtype values are unchanged on purpose.** The
   committed fixture corpus was recorded through the retired SDK and is
   replayed by `record/replay-source.ts` unchanged; renaming `session_id` or
   `total_cost_usd` would invalidate fixtures that cost real money to capture,
   for no gain.

2. **`sdk/client.ts` keeps its provider-neutral half** — `RunnerQueryConfig`,
   the tool policy (`buildDisallowedTools`, `evaluateToolCall`,
   `detectMutatingHttpCommand`), and `AuditLog` — and loses the `Options`
   assembly, the `PreToolUse`/`canUseTool` adapters, `toClaudeCompatibleSchema`
   and `createSdkClient`. `createSdkClientFrom` replaces `createSdkClient`'s
   injection point.

3. **The tool surface is built once.** `phases/testing.ts` constructs the HTTP
   capture and browser tools in the provider-neutral form only; the MCP
   wrappers are gone from `tools/http-capture.ts` and `tools/browser.ts`,
   taking the `zod` dependency with them.

4. **`RUNNER_MODEL_PROVIDER` is kept and narrowed to `gemini`.** The variable
   is on the dispatcher's environment allowlist and may already be set in a
   deployed environment; parsing it and rejecting `anthropic` by name turns a
   stale setting into an error the operator reads at startup, rather than a
   value silently ignored while the run uses a provider they did not ask for.

## Consequences

**What is genuinely weaker.**

- **Defence depth on tool calls drops from two gates to one.** The Claude path
  applied `evaluateToolCall` twice — once in the `PreToolUse` hook, once in
  `canUseTool` — because a subprocess could reach a tool by more than one path.
  The Gemini runtime executes every tool in-process through one dispatch
  function, so there is one call path and one gate on it. What replaces the
  second gate is that the surface it defended no longer exists, not another
  gate.
- **`options_hash` changes basis.** `record/recording-sdk-client.ts`
  fingerprinted the assembled `Options` object; it now fingerprints
  `RunnerQueryConfig`. A hash recorded before this change and one recorded
  after differ for an identical session. Nothing in the repository recomputes
  a committed fixture's hash to compare it, so no fixture is invalidated — but
  the field is only meaningful within one side of that boundary.
- **`resolveSkillsRuntime` is gone.** It pinned skill discovery to the
  vendored `skills/` bundle by pointing the Claude subprocess's
  `CLAUDE_CONFIG_DIR` at the repo root and allowing only the `'user'` setting
  source, so `cwd` — the read-only mounted customer repository — could never
  contribute a `.claude/` or `CLAUDE.md`. There is no subprocess and no
  setting-source cascade left to pin: hard invariants 4 and 5 now hold
  structurally, because the runtime has no skill-discovery mechanism at all.
  `skills.ts`'s `loadBundle` still reads the vendored bundle, never the
  operator's own tree, and still stamps `bundle_version` on every fixture.
  `tests/sdk_client_wrapper.bats` now asserts that property directly, and that
  `bundle.json` has exactly one non-test reader.

**What the tests lost, and what replaced it.**

Four tests were removed with the code they covered: two for
`resolveSkillsRuntime`, one for `toClaudeCompatibleSchema`, and one proving
that a forgotten `deps.query` hit the network guard's module mock. The last of
those mattered most, so it is replaced rather than dropped:
`sdk/gemini/client.test.ts` now asserts that a forgotten `deps.createClient`
falls through to the real `GoogleGenAI` and is stopped by the guard. Without
it, "no test makes a live model call" would rest on a guard nothing exercises.

The Claude `Options` golden snapshot is replaced by a session-config golden
(`sdk/testdata/session-config.golden.json`) over `RunnerQueryConfig` — the
object the runtime now reads directly.

**Reversibility.** Adding a second provider means implementing `SdkClient`
against `protocol.ts` and widening `MODEL_PROVIDERS`. `RunnerQueryConfig` and
the tool policy are already the shared contract; nothing in this decision
makes a second runtime harder than the first was, and it removes the
duplicated tool construction a second one would otherwise have inherited.

**`ANTHROPIC_API_KEY` stays reserved** in
`backend/internal/dispatch.reservedEnvNames` even though the dispatcher no
longer forwards it and the runner no longer reads it. Un-reserving a name
widens what a customer may define in their own project config; that list is
cheap to keep broad and expensive to get wrong.

## Makefile exception

`docs/CONVENTIONS.md` requires an ADR before a later task edits the `Makefile`.
This ADR authorizes one comment-only correction: the `test` target's comment
described the offline end-to-end proof as running "in replay mode
(`ANTHROPIC_API_KEY` unset)", which names a variable the runner no longer
reads — the condition that selects replay is now `GEMINI_API_KEY` being unset.
No target, prerequisite or recipe line changes.
