/**
 * The seam every execution of repository-supplied code passes through.
 *
 * `docs/adr/0038-the-sandbox-boundary-is-inside-the-runner.md` sets out why
 * the boundary is here rather than around the runner: the runner holds
 * `RUNNER_HMAC_SECRET` — which authenticates every run's writes, not only its
 * own — and the model credential, and PRD §8.3 AR-8 says neither may exist
 * inside the sandbox. So the trusted runner stays outside and what goes
 * inside is the execution itself.
 *
 * Three call sites execute repository-supplied code and now do it through
 * here: the agent's `Bash` tool, recall's `<cli> --help` enumeration, and
 * `run_command`'s capture of the product under test.
 *
 * This interface deliberately runs a process and nothing more. It does not
 * decide what a non-zero exit *means*, whether a timeout is a result or a
 * failure, or how output is truncated for a reader — those differ per call
 * site and are the call site's business. Centralising them here would have
 * forced three different contracts into one and made this seam impossible to
 * land without changing behaviour.
 */

/** How a stream's byte ceiling is applied while output is being collected. */
export type CaptureMode =
  /**
   * Slice to exactly `maxBytes`. Used where the ceiling is a storage limit
   * and the stored bytes must not exceed it (`run_command`'s artifact, which
   * has to stay under the control plane's `MaxArtifactBytes`).
   */
  | 'exact'
  /**
   * Stop appending once the buffer has reached `maxBytes`, keeping whole
   * chunks. Used where the collected text is truncated again afterwards by
   * something that keeps both ends (`Bash`'s `truncate`), so an exact slice
   * during collection would throw away the tail that truncation is trying to
   * preserve — including the exit-status line.
   */
  | 'soft';

export interface SandboxExecOptions {
  /** Working directory — the mounted repository under test. */
  readonly cwd: string;
  /** Hard wall-clock ceiling for this invocation, in milliseconds. */
  readonly timeoutMs: number;
  /**
   * The session's base environment (`RunnerQueryConfig.env`) — the run's
   * injected tenant credentials. Layered onto `buildChildEnv`'s allowlist;
   * a platform name is dropped however it arrives. See ADR 0037.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Per-stream byte ceiling. Omit for no ceiling. */
  readonly maxBytes?: number;
  /** How `maxBytes` is applied. Ignored when `maxBytes` is absent. */
  readonly captureMode?: CaptureMode;
  /**
   * Stop the process once both streams have reached `maxBytes`.
   *
   * Whether a runaway command should be cut short is the call site's
   * business, not this interface's. `run_command` sets it: once both streams
   * are past the ceiling there is nothing left worth reading, and a CLI that
   * prints without end would otherwise hold its invocation open until the
   * wall-clock timeout and then be reported as a *failure* -- so a `logs` or
   * `dump` subcommand would produce no evidence at all, which is the dead
   * badge `tools/cli-capture.ts`'s ceiling exists to avoid. `Bash` does not
   * set it: it lets a runaway command run to its own timeout and reports the
   * partial output, which is what it has always done.
   *
   * The process is stopped with SIGTERM, so `exitCode` comes back as -1 and
   * `timedOut` stays false -- the caller can tell "I stopped it at my
   * ceiling" apart from "it never finished".
   */
  readonly killOnCeiling?: boolean;
}

export interface SandboxExecResult {
  readonly stdout: string;
  readonly stderr: string;
  /**
   * Both streams in the order the runner read them.
   *
   * Not the order a terminal would show. stdout and stderr are separate
   * pipes, so `sh -c 'echo one; echo two >&2; echo three'` reads as
   * `one\nthree\ntwo\n` — Node delivers stdout's buffered data before
   * stderr's. This is exactly what `Bash` did before the seam existed, and
   * changing it is not in scope here; what is in scope is not describing it
   * as something it is not. A caller that needs true interleaving needs a
   * pty, which is a different piece of work.
   *
   * It is still worth having as one buffer: reconstructing even read order
   * from two separate strings is impossible after the fact.
   */
  readonly combined: string;
  /** The child's exit code, or -1 when it was killed before exiting. */
  readonly exitCode: number;
  /** True when the wall-clock ceiling fired. The caller decides what that means. */
  readonly timedOut: boolean;
  /** Set when the process could not be started at all (ENOENT and friends). */
  readonly spawnError?: Error;
}

export interface Sandbox {
  /**
   * Names the implementation that executed this run — `'local-process'`,
   * `'podman'`, `'kubernetes-job'`. Recorded in the run's evidence, so a
   * report can never imply an isolation property the run did not have. #189's
   * R4 is explicit that a partial implementation is worse than none if it
   * licenses a claim; this is how each step declines to make one.
   */
  readonly kind: string;
  /**
   * Human-readable statement of what this implementation does and does not
   * isolate, carried into the run alongside `kind` so the distinction
   * survives into anything a reader sees.
   */
  readonly isolation: string;
  exec(argv: readonly string[], options: SandboxExecOptions): Promise<SandboxExecResult>;
  /**
   * Releases whatever the sandbox holds. Must be safe to call more than once
   * and on a sandbox that never executed anything — teardown runs on every
   * exit path, including the ones where nothing happened.
   */
  destroy(): Promise<void>;
}
