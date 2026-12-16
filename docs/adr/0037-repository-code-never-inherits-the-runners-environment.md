# ADR 0037: repository code never inherits the runner's environment

## Status

Accepted.

## Context

Node's `child_process.spawn` and `execFile` default to `env: process.env`.
Three call sites in the runner relied on that default while executing code the
platform does not control:

- `sdk/gemini/builtin-tools.ts` — the agent's `Bash` tool, `sh -c <command>`
  where the command is chosen by the model, in the repository's directory.
- `phases/recall/cli-help.ts` — `defaultCliRunner`, which invokes
  `<cli> --help` during recall. Recall runs by default on every run, and the
  executable is resolved from the repository's own `package.json` `bin`
  (issue #224 is the companion defect: that string was not even confined to
  the checkout).
- `tools/cli-capture.ts` — `defaultCommandRunner`, which runs the product
  under test and stores its raw stdout and stderr as run evidence.

The runner's environment is not incidental. `runnerEnvironment` in
`backend/internal/dispatch/exec_executor.go` is a deliberate allowlist, and it
forwards `RUNNER_HMAC_SECRET`, `GEMINI_API_KEY` and `RUNNER_SNAPSHOT_TOKEN`,
alongside the tenant credentials `Execute` resolves for the run. So the
default meant:

```
$ echo "$RUNNER_HMAC_SECRET"
```

run from inside a repository under test returned the platform's signing key.

`RUNNER_HMAC_SECRET` is the key `internal/transport` verifies every envelope
against. It is not scoped to a run: a party holding it can sign events and a
hand-off for *any* run id. The evidence chain the last three pieces of work
were about — the reproducibility corpus (#187), evidence kinds with real
producers (#212), attempt fencing (#191) — all rest on that signature meaning
something.

The comment above the `spawn` asserted the opposite of what the code did:

> `env` is inherited from the runner process, which is where the model
> credential deliberately is not (hard invariant 8 — the key is held by the
> runner, never handed to the sandbox).

That was the intent, and nothing implemented it. It also cited hard invariant
8, which is about redaction before persistence and says nothing about process
environments — there was no invariant to point at, which is part of why the
gap went unnoticed.

`repo/shallow-clone.ts` had solved the same problem for `git` specifically
(`buildIsolatedGitEnv`), so the pattern already existed in the tree. It simply
had not been generalised to the places that execute repository code.

## Decision

A child process running repository-supplied code gets an environment built by
`runner/src/sandbox/child-env.ts`'s `buildChildEnv`, never `process.env`.

`CHILD_ENV_ALLOWLIST` is `PATH`, `HOME`, `TMPDIR`, `TZ`, `LANG`, `LC_ALL` —
what a command needs to be a working process — plus four `GIT_*` pins that
keep a repo command away from the ambient credential store.

**The run's injected tenant credentials are still delivered, explicitly.**
They have to be: `phases/testing.ts`'s `describeCredentials` tells the model,
in the system prompt, that named variables "are set in your execution
environment and hold this target's test account and secrets […] Read them
from the environment when a capability needs authentication." A capability
that comes back blocked because the platform did not deliver its credential
is a platform defect reported as a product result.

`RunnerQueryConfig.env` has been documented as exactly this channel — "base
environment the session's shell tool runs under — explicit, not read from
`process.env` implicitly" — since the interface was written, and the Gemini
runtime never read it. The credentials arrived only because `spawn` inherited
everything, which is the same accident that handed the shell
`RUNNER_HMAC_SECRET`. This ADR makes the documented channel real: `ToolContext`
carries the session environment, the `Bash` tool and `run_command` spawn under
it, and recall's `--help` enumeration — which needs no credential to print a
usage string — runs on the base allowlist alone.

`buildChildEnv` refuses a platform name arriving through that channel whatever
the caller passes. The dispatcher already refuses to let a project define one
(`credentialEnv`, see issue #228), but a boundary that holds only as long as
the other end validates is not a boundary, and this is the last code between a
value and a process running repository code.

**Allowlist, not denylist**, and that is the load-bearing half of the
decision. A denylist is correct until someone adds a secret to the runner's
environment, and nothing about adding it would say so. This is the property
`runnerEnvironment` already relies on one layer up: a new `RUNNER_*` var is
dropped, not inherited, unless someone names it.

Adds hard invariant 16.

## Consequences

**What this is not.** It is not the sandbox. PRD §8.3 AR-8 ("zero platform
secrets in the sandbox") is one of ten acceptance criteria in #189, and this
implements the process-level half of that one. A repository that achieves code
execution still runs as the runner process, on the runner's filesystem, with
the runner's network position. #189's kernel boundary is what addresses that;
this addresses the repository that never needed to escape anything, because
the secret was already in its environment.

**What it costs.** A repository command that depended on an inherited variable
now does not see it unless the session states it. Ordinary tooling is
unaffected — `node`, `npm`, `npx`, `git`, `python3`, `mktemp` and `os.tmpdir()`
were all exercised under the allowlist and resolve normally — because every
variable removed was platform configuration, which a repository command has no
claim on. A Mode A flow that wants a repo's own suite pointed at the
provisioned target will have to pass `TARGET_*` through the session
environment explicitly rather than getting it by accident. Explicit is the
point.

**How it is pinned.** Each of the three call sites has a test that plants a
canary in `process.env` and asserts the tool's own output does not contain it
— at the call site, not only against `buildChildEnv`, because the defect was
never in the helper. Both directions are pinned end to end through the Gemini
runtime: a session configured with a tenant credential sees it in the `Bash`
tool's output, and a `RUNNER_HMAC_SECRET` in `process.env` comes back empty
from the same session. The `Bash` containment test was confirmed to fail with
`env: process.env` restored, and the delivery test with the `config.env`
threading removed.

## Alternatives considered

**Redact the secrets out of tool output.** `internal/redact` already scrubs
known secret values before anything is persisted, and it would have caught the
canary in the artifact. It does not help: the value was still *in the
process*, readable by a command that writes it to a file, posts it, or encodes
it past a literal-string matcher. Redaction is a last line for accidental
disclosure, not a boundary against code that is trying.

**Stop forwarding the secrets to the runner.** `GEMINI_API_KEY` is needed by
the runner to drive the model, and `RUNNER_HMAC_SECRET` to sign its writes.
The runner is the trusted process here; the boundary belongs between it and
the code it executes, which is exactly where this puts it.

**Wait for #189.** #189 is sized at 4–6 weeks and gated on an external
security review. The exposure is live on the Mode B path today.
