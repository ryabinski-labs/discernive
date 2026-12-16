/**
 * `run_command` — the capture tool for a product whose interface is a command
 * line.
 *
 * Why this exists
 * ---------------
 * `finding.schema.json` offers seven evidence kinds. Two had a producer:
 * `api_response` (`http-capture.ts`) and `screenshot` (`browser.ts`). Both
 * need something this product does not have — the first a base URL, the second
 * a rendered page — so a CLI capability could be *exercised*, through the
 * general-purpose `Bash` tool, and could not be *evidenced* by anything at
 * all. Across the recorded corpus, `target-cli` runs cite `test_output` 14
 * times and `log` 9 times: the model reached for the only kinds that described
 * what it had actually done, and every one of those refs named nothing,
 * because nothing in the runner could produce one.
 *
 * The distinction `../evidence/recorder.ts` exists to preserve holds here
 * exactly as it does for HTTP: the runner runs the command and records the
 * real bytes. A transcript the model retyped into a finding is not evidence of
 * what the product printed, and `Bash` — whose output passes through the model
 * before anything sees it — can only ever produce that.
 *
 * What it deliberately is not
 * ---------------------------
 * Not a shell. `execFile` with an argv array, never a command string, so
 * nothing the model writes is interpreted by `sh`: no pipes, no substitution,
 * no chaining. The executable is resolved by the runner from the repository's
 * own `package.json` `bin` (or supplied by the caller); the model chooses
 * arguments to *that* program and nothing else.
 *
 * Not a replacement for `Bash`. The agent keeps `Bash` for reading the repo
 * and for anything that is not the product under test. This tool captures the
 * product's own output, which is the part a finding rests on.
 */
import { LocalProcessSandbox } from '../sandbox/local-process.js';
import type { AgentTool, ToolContext } from '../sdk/agent-tool.js';
import type { Sandbox } from '../sandbox/types.js';
import type { EvidenceRecorder } from '../evidence/recorder.js';
import type { RepoSource } from '../repo/types.js';
import { detectCliFromPackageJson } from '../phases/recall/cli-help.js';

/**
 * Ceiling on the bytes stored per capture. Well under the control plane's
 * 1 MiB `MaxArtifactBytes`, so a verbose command produces a truncated artifact
 * rather than one that is dropped on ingest — a stated truncation is evidence,
 * a dropped artifact is a dead badge.
 */
export const CLI_CAPTURE_LIMIT = 256 * 1024;

/** Used when a caller supplies no sandbox — the pre-seam behaviour. */
const defaultSandbox = new LocalProcessSandbox();

/** What the model is shown inline. The full bytes live in the artifact. */
const PREVIEW_LIMIT = 4000;

/** Hard ceiling on one invocation, independent of the phase's own timebox. */
const COMMAND_TIMEOUT_MS = 30_000;

/** Runs one invocation and captures its streams — injectable so no test spawns a real process. */
export type CommandRunner = (
  argv: readonly string[],
  options: {
    readonly cwd: string;
    readonly timeoutMs: number;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly sandbox?: Sandbox;
  },
) => Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>;

/**
 * Real process execution.
 *
 * `spawn`, not `execFile`, and the reason is the whole point of this tool.
 * `execFile` buffers each stream and rejects with ENOBUFS once `maxBuffer` is
 * exceeded, killing the child and discarding everything it had already
 * printed. Node's default is 1 MiB, so a CLI dumping its store — precisely the
 * case a reader most wants to see — produced no evidence at all, and this
 * module's own truncation ceiling was unreachable. Reading the streams here
 * means a verbose command yields a *stated* truncation, which is evidence,
 * rather than a dropped capture, which is a dead badge.
 *
 * Unlike `recall/cli-help.ts`'s runner, a non-zero exit is a *result*: a CLI
 * that rejects bad input with exit 1 and a diagnostic on stderr is the product
 * behaving correctly, and that transcript is exactly what a reliability
 * finding rests on. Only a spawn failure or a timeout throws.
 */
export const defaultCommandRunner: CommandRunner = async (argv, options) => {
  // Through the run's sandbox (ADR 0038). The product under test
  // authenticates with the same injected tenant credentials the agent is told
  // about; it is the platform's secrets that must not be here, and
  // `sandbox/child-env.ts` is what withholds them.
  const result = await (options.sandbox ?? defaultSandbox).exec(argv, {
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
    // Sliced exactly, not softly: this ceiling is a storage limit. The bytes
    // become an artifact and have to stay under the control plane's
    // `MaxArtifactBytes`, so a verbose command yields a stated truncation
    // rather than a dropped capture.
    maxBytes: CLI_CAPTURE_LIMIT,
    captureMode: 'exact',
    // Stop a command that prints without end as soon as both streams are past
    // the ceiling, rather than letting it hold this invocation open until the
    // wall-clock timeout -- which would be reported as a failure and capture
    // nothing. A stated truncation is evidence; a dropped artifact is a dead
    // badge, and a `logs`/`dump` subcommand is exactly the case a reader most
    // wants to see.
    killOnCeiling: true,
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  if (result.spawnError !== undefined) {
    throw result.spawnError;
  }
  if (result.timedOut) {
    throw new Error(`the command did not finish within ${String(options.timeoutMs)}ms and was terminated`);
  }
  // Unlike `recall/cli-help.ts`'s runner, a non-zero exit is a *result*: a CLI
  // that rejects bad input with exit 1 and a diagnostic on stderr is the
  // product behaving correctly, and that transcript is exactly what a
  // reliability finding rests on. Only a spawn failure or a timeout throws.
  //
  // -1 is the sandbox's "killed by a signal, never exited" -- which here means
  // the capture ceiling was reached and the process was stopped on purpose, so
  // it is reported as a clean exit rather than as a failure of the product.
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode === -1 ? 0 : result.exitCode };
};

export interface CliCaptureConfig {
  /** The repository under test — supplies both the working directory and the CLI's own entry point. */
  readonly repoSource: RepoSource;
  readonly recorder: EvidenceRecorder;
  /**
   * Executable and leading arguments, e.g. `{ command: process.execPath, args:
   * ['/abs/cli.js'] }`. Omit to detect from the repo's `package.json` `bin`,
   * the same detection `recall/cli-help.ts` enumerates the CLI's surface with —
   * so the tool exercises the entry point recall already measured against.
   */
  readonly entryPoint?: { readonly command: string; readonly args?: readonly string[] };
  readonly runner?: CommandRunner;
  /**
   * When true the tool is not built at all.
   *
   * There is no CLI equivalent of `http-capture.ts`'s method allow-list: a
   * subcommand's destructiveness is a fact about the product, not about the
   * invocation, and nothing here can read it. Under a non-destructive-only
   * policy the honest answer is to withhold the tool rather than to guess
   * which subcommands are safe — fail closed, as the production gate in
   * `../phases/testing.ts` does.
   */
  readonly nonDestructiveOnly?: boolean;
}

/** Renders one invocation as the stored artifact: what was run, what it exited with, and both streams verbatim. */
export function renderInvocation(
  argv: readonly string[],
  result: { readonly stdout: string; readonly stderr: string; readonly exitCode: number },
): string {
  const parts = [`$ ${argv.join(' ')}`, ``, `exit code: ${String(result.exitCode)}`];
  parts.push(``, `--- stdout ---`, result.stdout.length > 0 ? result.stdout : '(empty)');
  parts.push(``, `--- stderr ---`, result.stderr.length > 0 ? result.stderr : '(empty)');
  return parts.join('\n');
}

/**
 * Builds the `run_command` tool, or `null` when this run has no CLI to point
 * it at — no detectable entry point, or a policy that withholds it. Null
 * rather than a tool that always errors: an offered tool that cannot work is
 * how an enum value with no producer looks from the model's side.
 */
export async function createRunCommandTool(config: CliCaptureConfig): Promise<AgentTool | null> {
  if (config.nonDestructiveOnly === true) {
    return null;
  }
  const entryPoint = config.entryPoint ?? (await detectCliFromPackageJson(config.repoSource));
  if (entryPoint === null || entryPoint === undefined) {
    return null;
  }
  const baseArgv = [entryPoint.command, ...(entryPoint.args ?? [])];
  const runner = config.runner ?? defaultCommandRunner;
  const cwd = config.repoSource.rootPath;

  return {
    name: 'run_command',
    description:
      'Runs the product under test as a command line and captures its exact output as evidence. ' +
      'Pass only the arguments after the executable itself — the runner supplies the entry point. ' +
      'Returns an evidence_id you must cite in any finding this invocation supports. ' +
      'This is not a shell: arguments are passed directly to the program, so pipes, redirection and ' +
      'command chaining do not work here. Use Bash for anything that is not the product itself.',
    parameters: {
      type: 'object',
      properties: {
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Arguments to the product\'s CLI, e.g. ["add", "--title", "Buy milk"].',
        },
      },
      required: ['args'],
    },
    async run(input: Record<string, unknown>, context: ToolContext): Promise<string> {
      const raw = input.args;
      if (!Array.isArray(raw) || raw.some((arg) => typeof arg !== 'string')) {
        return 'run_command: "args" must be an array of strings. No command was run and nothing was captured.';
      }
      const args = raw as string[];
      const argv = [...baseArgv, ...args];

      let result: { stdout: string; stderr: string; exitCode: number };
      try {
        // The product under test authenticates with the same injected tenant
        // credentials the agent is told about; it is the platform's secrets that
        // must not be here. `context.env` states which.
        result = await runner(argv, {
          cwd,
          timeoutMs: COMMAND_TIMEOUT_MS,
          env: context.env,
          ...(context.sandbox === undefined ? {} : { sandbox: context.sandbox }),
        });
      } catch (error) {
        // Not captured as evidence. A command that never ran produced no
        // output, and storing the runner's own error under `test_output`
        // would put a platform failure in front of a reader as though the
        // product had printed it.
        return `run_command: the invocation could not be completed (${error instanceof Error ? error.message : String(error)}). Nothing was captured.`;
      }

      const rendered = renderInvocation(argv, result);
      const truncated = rendered.length > CLI_CAPTURE_LIMIT;
      const stored = truncated
        ? `${rendered.slice(0, CLI_CAPTURE_LIMIT)}\n\n[truncated at ${String(CLI_CAPTURE_LIMIT)} bytes]`
        : rendered;

      const captured = config.recorder.record({
        kind: 'test_output',
        contentType: 'text/plain',
        summary: `${args.join(' ')} → exit ${String(result.exitCode)}`,
        body: stored,
        // `path` carries the invocation rather than a URL path: it is the
        // same question — what did the runner do to obtain this — asked of a
        // different interface. The executable itself is deliberately left
        // out; it is an absolute path on the runner's disk, not a fact about
        // the product.
        call: { path: args.join(' '), status: result.exitCode },
      });

      // Built from the *stored* artifact, not from the raw bytes. `record`
      // redacts before it hashes, so `captured.body` is the redacted text
      // while `stored` is not. Previewing `stored` handed the model a
      // credential the artifact itself had been careful to strip — and put
      // it in the session transcript, which is recorded as a fixture — for a
      // secret the recorder had already been told about. A session cookie
      // minted mid-run reaches `knownSecrets` through
      // `tools/target-session.ts` precisely so it never lands anywhere
      // durable; this was the one path back out.
      const redacted = captured.body;
      const preview = redacted.length > PREVIEW_LIMIT ? `${redacted.slice(0, PREVIEW_LIMIT)}\n[preview truncated]` : redacted;
      return [
        `exit code: ${String(result.exitCode)}`,
        `evidence_id: ${captured.evidence_id}`,
        `Cite this exact evidence_id in any finding this invocation supports.`,
        ``,
        preview,
      ].join('\n');
    },
  };
}
