/**
 * The environment a child process gets when the thing it runs came from the
 * repository under test.
 *
 * Why this exists
 * ---------------
 * Node's `spawn`/`execFile` default to `env: process.env`. Three call sites
 * relied on that default while running code the platform does not control:
 * the agent's `Bash` tool (`sdk/gemini/builtin-tools.ts`), the recall phase's
 * `--help` enumeration (`phases/recall/cli-help.ts`, whose executable the
 * repo's own `package.json` names), and `run_command`
 * (`tools/cli-capture.ts`, which runs the product under test and stores its
 * raw bytes as run evidence).
 *
 * The runner process's environment is where the dispatcher deliberately puts
 * `RUNNER_HMAC_SECRET` (the platform's signing key — it authenticates every
 * run's events and hand-off, not just this run's), `GEMINI_API_KEY`,
 * `RUNNER_SNAPSHOT_TOKEN`, and the tenant credentials resolved for the run
 * (`backend/internal/dispatch/exec_executor.go`'s `runnerEnvironment`). Every
 * one of those was readable by `env` from inside a repository command, and in
 * `run_command`'s case would have been written into a stored artifact.
 *
 * PRD §8.3 **AR-8** states the invariant: zero platform secrets in the
 * sandbox. This is the process-level half of it. The kernel boundary (#189)
 * is what stops a repo that has escaped its process; this stops the repo that
 * never needed to.
 *
 * Allowlist, not denylist
 * -----------------------
 * The set below is exhaustive and the reason is the failure mode of the
 * alternative: a denylist is correct only until someone adds a secret to the
 * runner's environment, and nothing about adding it would say so. Under an
 * allowlist a new `RUNNER_*` var is simply absent from the child — the same
 * property `runnerEnvironment` relies on one layer up.
 *
 * `repo/shallow-clone.ts`'s `buildIsolatedGitEnv` is the same idea for `git`
 * specifically, and predates this; it stays as it is because it also has to
 * pin git's own credential-store behaviour.
 */

/**
 * The names a command legitimately needs to be a working process at all: an
 * executable search path, a home directory for tool caches, a scratch
 * directory, and locale/timezone so output is not mojibake.
 *
 * Notably absent, and each for a reason:
 * - `RUNNER_*`, `GEMINI_API_KEY`, `CONTROL_PLANE_URL` — the platform's own
 *   configuration and secrets. AR-8.
 * - The tenant credentials the dispatcher injects. Those exist so the runner
 *   can drive the *target*, via `sdk/gemini/target-tools.ts`; a repository
 *   command has no claim on them, and a second tenant's repo reaching them
 *   would be a cross-tenant disclosure.
 * - `TARGET_*` — the provisioning vars. A repo command does not address the
 *   target; the tools do. If Mode A (#199) ever needs a repo's own suite
 *   pointed at the target, that is an explicit `overrides` argument at the
 *   call site, not a silent inheritance.
 * - `NODE_OPTIONS`, `LD_PRELOAD` — injection primitives, and already reserved
 *   against tenant configuration in `exec_executor.go`.
 */
export const CHILD_ENV_ALLOWLIST: readonly string[] = ['PATH', 'HOME', 'TMPDIR', 'TZ', 'LANG', 'LC_ALL'];

/**
 * Names an override may never introduce, whatever the caller passes.
 *
 * In production `overrides` is the run's injected tenant credentials, and the
 * dispatcher already refuses to let a project define a name the platform sets
 * (`credentialEnv` in `backend/internal/dispatch/exec_executor.go`, which
 * bars the `RUNNER_`/`TARGET_` prefixes and everything `runnerEnvironment`
 * emits). This is the same rule restated on the receiving side, because a
 * boundary that holds only as long as the other end validates is not a
 * boundary — and this is the last code between a value and a process running
 * repository code.
 */
function isPlatformName(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    upper.startsWith('RUNNER_') ||
    upper === 'GEMINI_API_KEY' ||
    upper === 'ANTHROPIC_API_KEY' ||
    upper === 'CONTROL_PLANE_URL' ||
    upper === 'TABLE_NAME' ||
    upper === 'MAILBOX_API_KEY' ||
    upper === 'MAILBOX_BASE_URL' ||
    upper.startsWith('AWS_')
  );
}

/**
 * Builds the environment for a child process running repository-supplied
 * code. `overrides` layers on top — in production the run's injected tenant
 * credentials (PRD FR-2.1), which the target's own test account needs and
 * which `phases/testing.ts` tells the model are present. An `undefined` value
 * is dropped rather than passed as the string "undefined", and a platform
 * name is dropped whatever the caller says.
 */
export function buildChildEnv(overrides: Readonly<Record<string, string | undefined>> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of CHILD_ENV_ALLOWLIST) {
    const value = process.env[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }
  // A repo command that shells out to git must not reach the ambient
  // credential store or prompt for one, the same guarantee
  // `buildIsolatedGitEnv` gives the runner's own clone.
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_ASKPASS = 'true';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  for (const [name, value] of Object.entries(overrides)) {
    if (value !== undefined && !isPlatformName(name)) {
      env[name] = value;
    }
  }
  return env;
}
