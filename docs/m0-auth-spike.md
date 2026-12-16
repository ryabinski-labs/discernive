# M0 Auth Spike — SDK authentication without an API key

> **HISTORICAL — describes a dependency the runner no longer has.** The runner
> dropped `@anthropic-ai/claude-agent-sdk` after the M0 fixture corpus was
> re-recorded on Gemini; `@google/genai` is the only runtime, it authenticates
> with `GEMINI_API_KEY`, and there is no OAuth path to any provider from this
> CLI. `runner/scripts/auth-spike.ts`, referenced throughout below, was deleted
> with the dependency. Nothing here describes how the runner authenticates
> today — see `README.md`'s "Live vs replayed run" section for that. It is kept
> because it is the record of how the Anthropic-era corpus in
> `docs/m0-verdict.md`'s before/after table was paid for, which is the only
> thing that still explains those numbers' cost.

**Outcome: SUCCESS.** The runner's `@anthropic-ai/claude-agent-sdk` dependency authenticates and
completes a live `query()` on this host with `ANTHROPIC_API_KEY` unset, using this machine's
Claude Max OAuth credential. The M0 track continues.

This is a hand-written record of a one-off spike. It is not generated — contrast with
`docs/m0-gates.md`, which is. This task did not touch `m0-gates.md`:

```
$ git diff --exit-code docs/m0-gates.md
$ echo $?
0
```

## What was run

- **Host, not a container.** Executed directly on the operator's macOS machine (containers have
  no keychain, so this could not have worked in one).
- **Working directory:** `runner/`
- **SDK package:** `@anthropic-ai/claude-agent-sdk`
- **SDK version installed:** `0.3.223` (per `runner/node_modules/@anthropic-ai/claude-agent-sdk/package.json`;
  `runner/package.json` pins `^0.3.223`)
- **`ANTHROPIC_API_KEY`:** confirmed **unset** for the run. Checked two ways:
  1. `env | grep -i ANTHROPIC_API_KEY` returned nothing before the run.
  2. The spike script itself (`runner/scripts/auth-spike.ts`) refuses to run and exits non-zero
     if `process.env.ANTHROPIC_API_KEY !== undefined` — an explicit self-check so the script
     cannot silently succeed via a leftover key.
- **`ANTHROPIC_AUTH_TOKEN`:** also confirmed unset (`env | grep -i ANTHROPIC_AUTH_TOKEN` → empty).
  This matters because the SDK/CLI credential-resolution order checks this env var before falling
  back to a stored login credential — see "How the runner authenticates on the host" below.

### Exact command

```
env -u ANTHROPIC_API_KEY npx tsx scripts/auth-spike.ts
```

Run from `runner/`. The script (`runner/scripts/auth-spike.ts`) is a standalone, uncommitted-to-CI
spike: it imports `query` from `@anthropic-ai/claude-agent-sdk`, sends one minimal prompt
(`maxTurns: 1`), and prints every `SDKMessage` plus a summary of the assistant text and the final
`result` message's `total_cost_usd` / `is_error`.

## Result: real assistant message + non-zero cost

The `assistant` message's content block:

```json
{
  "type": "text",
  "text": "AUTH SPIKE OK"
}
```

i.e. the model replied with the literal text **"AUTH SPIKE OK"**, exactly as prompted — a real
completion from the live API, not a fixture or a mock.

The terminal `result` message:

```json
{
  "type": "result",
  "subtype": "success",
  "is_error": false,
  "total_cost_usd": 0.28499899999999995,
  "num_turns": 1,
  "duration_ms": 2442,
  "result": "AUTH SPIKE OK"
}
```

`total_cost_usd` is **non-zero** (`$0.284999...`) and `is_error` is `false` — the vendor billed
this as a real, successful request. The `system` init message earlier in the stream also reports
`"apiKeySource": "none"` — the SDK's own account of how it authenticated: not via an API key.

(The cost is higher than a bare single-turn call because `query()` with default options loads the
full ambient Claude Code project context available on this host — vendored skills, MCP servers,
subagent definitions, etc. — as a large cached system prompt, ~28.4K cache-creation input tokens.
That's an artifact of running the spike from an interactive host session, not something the
runner's actual production `createSdkClient()` wrapper does — see `runner/src/sdk/client.ts`,
which builds an explicit, minimal `Options` object rather than inheriting ambient config.)

## Total live spend for this task

**$0.284999... (one call), well under the $15 budget.** No other live calls were made for this
task — the spike script executes exactly one `query()`, and it was run exactly once.

## How the runner authenticates on the host (credential source, preconditions, what must NOT be set)

Step by step, this is what happened and what has to be true for it to happen again:

1. **Credential source: the macOS login keychain.** The credential lives in the system keychain
   under service name `Claude Code-credentials`, key `claudeAiOauth`. It was created previously by
   an interactive `claude` CLI login on this machine (i.e. someone already ran the equivalent of
   `claude login` / the OAuth device flow once, before this spike). Inspected directly for this
   spike via:

   ```
   security find-generic-password -s "Claude Code-credentials" -w
   ```

   which returns a JSON blob containing (among other profiles) a `claudeAiOauth` object with
   `accessToken` (`sk-ant-oat...`), `refreshToken` (`sk-ant-ort...`), `expiresAt`,
   `refreshTokenExpiresAt`, `scopes` (includes `user:inference`), and `subscriptionType: "max"` —
   confirming this is a Claude Max subscription OAuth credential, not an API key.

2. **The SDK spawns a bundled `claude` executable, not a network client you configure directly.**
   `@anthropic-ai/claude-agent-sdk`'s `query()` spawns Claude Code's own CLI binary (vendored
   inside the npm package — see `pathToClaudeCodeExecutable` in `sdk.d.ts`: "Uses the built-in
   executable if not specified"). That binary owns credential resolution, not the calling
   TypeScript code.

3. **Credential resolution order, first match wins** (this is the same order documented for the
   `claude`/`ant` CLIs generally): explicit API key/token env vars, then a configured OAuth
   profile, then — on this host — the keychain-stored login credential. Concretely:
   - `ANTHROPIC_API_KEY` — **must be unset** (not even an empty string; an empty string still
     "counts" as set and would short-circuit the fallback). Confirmed unset for this run.
   - `ANTHROPIC_AUTH_TOKEN` — **must also be unset**. Confirmed unset for this run.
   - No `ANTHROPIC_PROFILE`/`ant auth login` profile was in play here; the fallback that actually
     served this request was the keychain entry from step 1.
4. **Environment preconditions that were true on this host:**
   - macOS with a Keychain (this cannot work in a container — no keychain — which is why the task
     required running on the host).
   - A prior interactive Claude Code login had already populated
     `Claude Code-credentials` / `claudeAiOauth` with a live (non-expired) Claude Max token.
   - Network egress to the Anthropic API.
5. **What must NOT be set:** `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` must both be absent
   from the process environment. Either one, even set to an empty string, takes precedence over
   the keychain-backed credential and changes (or breaks) the auth path being tested here.

## Scope / non-goals

- This does **not** change how the runner's production code (`runner/src/sdk/client.ts`) builds
  its `query()` options — that wrapper already runs with pinned `settingSources` and an explicit
  option set for other reasons (see its file-header doc comment). This spike only proves the
  underlying transport-level fact: OAuth-without-API-key auth works for this SDK version on this
  host.
- `runner/scripts/auth-spike.ts` is **not** referenced by `package.json` scripts, `Makefile`,
  `runner/vitest.config.ts`, or any GitHub Actions workflow. `make test` invokes `vitest run`
  only, which — per `runner/src/test/network-guard.setup.ts` — mocks
  `@anthropic-ai/claude-agent-sdk`'s `query()` and throws if the real one is ever called, so no
  committed test path can reach the network. `make test` remains offline; this spike is a manual,
  documented, one-off script only.
