/**
 * `run_command` — the producer that `test_output` never had.
 *
 * The behaviours that matter here are the ones that separate a capture tool
 * from a shell: the bytes stored are the ones the program actually printed
 * (not a transcript the model retyped), a non-zero exit is a result rather
 * than a failure, and nothing the model writes is interpreted by `sh`.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EvidenceRecorder } from '../evidence/recorder.js';
import { LocalPathRepoSource } from '../repo/local-path.js';
import { createRunCommandTool, defaultCommandRunner, renderInvocation, CLI_CAPTURE_LIMIT } from './cli-capture.js';
import type { CommandRunner } from './cli-capture.js';
import type { ToolContext } from '../sdk/agent-tool.js';

const CLI_REPO = fileURLToPath(new URL('../phases/testdata/cli-repo', import.meta.url));
const API_REPO = fileURLToPath(new URL('../phases/testdata/api-repo', import.meta.url));

const CONTEXT: ToolContext = { cwd: CLI_REPO, bashTimeoutMs: 1000, maxOutputChars: 10_000 };

function runnerReturning(result: { stdout?: string; stderr?: string; exitCode?: number }): CommandRunner {
  return () => Promise.resolve({ stdout: result.stdout ?? '', stderr: result.stderr ?? '', exitCode: result.exitCode ?? 0 });
}

async function toolFor(
  runner: CommandRunner,
  overrides: { recorder?: EvidenceRecorder; repoDir?: string; nonDestructiveOnly?: boolean } = {},
) {
  const recorder = overrides.recorder ?? new EvidenceRecorder();
  const repoSource = new LocalPathRepoSource({ sourcePath: overrides.repoDir ?? CLI_REPO });
  await repoSource.prepare();
  const tool = await createRunCommandTool({
    repoSource,
    recorder,
    runner,
    ...(overrides.nonDestructiveOnly === undefined ? {} : { nonDestructiveOnly: overrides.nonDestructiveOnly }),
  });
  return { tool, recorder };
}

describe('run_command — a CLI product can finally be evidenced', () => {
  it('captures what the program printed, and hands the model an id rather than the content', async () => {
    const { tool, recorder } = await toolFor(runnerReturning({ stdout: 'Added task #1: Buy milk\n' }));
    expect(tool).not.toBeNull();

    const output = await tool!.run({ args: ['add', '--title', 'Buy milk'] }, CONTEXT);

    const captured = recorder.all();
    expect(captured).toHaveLength(1);
    expect(captured[0]!.kind).toBe('test_output');
    expect(captured[0]!.body).toContain('Added task #1: Buy milk');
    // The id in the model's reply resolves against the recorder, which is the
    // whole contract: a cited ref that names nothing is what this replaces.
    expect(output).toContain(`evidence_id: ${captured[0]!.evidence_id}`);
    expect(recorder.has(captured[0]!.evidence_id)).toBe(true);
  });

  // A CLI that rejects bad input with exit 1 and a diagnostic is the product
  // behaving correctly, and that transcript is exactly what a reliability
  // finding rests on. Treating it as a tool failure would discard the
  // evidence at the moment it is most useful.
  it('captures a non-zero exit as a result, not as a failure', async () => {
    const { tool, recorder } = await toolFor(runnerReturning({ stderr: 'error: --title is required\n', exitCode: 2 }));

    const output = await tool!.run({ args: ['add'] }, CONTEXT);

    expect(output).toContain('exit code: 2');
    expect(recorder.all()).toHaveLength(1);
    expect(recorder.all()[0]!.body).toContain('error: --title is required');
    expect(recorder.all()[0]!.call?.status).toBe(2);
  });

  // Both streams, verbatim and labelled. A CLI that writes its diagnostic to
  // stderr and its result to stdout is the normal case, and a capture that
  // kept only one of them would be evidence of half of what happened.
  it('stores both streams and the exit code', () => {
    const rendered = renderInvocation(['/usr/bin/node', '/repo/cli.js', 'list'], {
      stdout: 'one\ntwo\n',
      stderr: 'warning: store is empty\n',
      exitCode: 0,
    });

    expect(rendered).toContain('$ /usr/bin/node /repo/cli.js list');
    expect(rendered).toContain('exit code: 0');
    expect(rendered).toContain('one\ntwo');
    expect(rendered).toContain('warning: store is empty');
  });

  it('says "(empty)" for a stream that produced nothing, rather than leaving a blank section', () => {
    const rendered = renderInvocation(['cli'], { stdout: '', stderr: 'boom', exitCode: 1 });
    expect(rendered).toContain('--- stdout ---\n(empty)');
  });

  // Not a shell: the model supplies arguments to a program the runner
  // resolved, and they reach `execFile` as an argv array. Nothing is parsed
  // by `sh`, so a pipe or a semicolon is an argument and not a second command.
  it('passes model-supplied arguments through as argv, never as a command string', async () => {
    const runner = vi.fn(runnerReturning({ stdout: 'ok' }));
    const { tool } = await toolFor(runner);

    await tool!.run({ args: ['list', '; rm -rf /', '| cat /etc/passwd'] }, CONTEXT);

    const argv = runner.mock.calls[0]![0];
    expect(argv.slice(-2)).toEqual(['; rm -rf /', '| cat /etc/passwd']);
    // The executable is the runner's, resolved from package.json "bin".
    expect(argv[0]).toBe(process.execPath);
  });

  it('refuses a non-string argument list without running anything', async () => {
    const runner = vi.fn(runnerReturning({ stdout: 'ok' }));
    const { tool, recorder } = await toolFor(runner);

    const output = await tool!.run({ args: 'list' }, CONTEXT);

    expect(output).toContain('must be an array of strings');
    expect(runner).not.toHaveBeenCalled();
    expect(recorder.all()).toEqual([]);
  });

  // A command that never ran produced no output. Storing the runner's own
  // error under `test_output` would put a platform failure in front of a
  // reader as though the product had printed it.
  it('captures nothing when the invocation could not be completed', async () => {
    const { tool, recorder } = await toolFor(() => Promise.reject(new Error('spawn ENOENT')));

    const output = await tool!.run({ args: ['list'] }, CONTEXT);

    expect(output).toContain('Nothing was captured');
    expect(recorder.all()).toEqual([]);
  });

  it('truncates a very large capture rather than producing an artifact the control plane will drop', async () => {
    const { tool, recorder } = await toolFor(runnerReturning({ stdout: 'x'.repeat(CLI_CAPTURE_LIMIT * 2) }));

    await tool!.run({ args: ['dump'] }, CONTEXT);

    const stored = recorder.all()[0]!;
    expect(stored.body).toContain('[truncated at');
    expect(stored.size_bytes).toBeLessThan(CLI_CAPTURE_LIMIT + 200);
  });

  it('redacts a known secret before the bytes are hashed or stored', async () => {
    const recorder = new EvidenceRecorder(['hunter2-the-real-token']);
    const { tool } = await toolFor(runnerReturning({ stdout: 'using token hunter2-the-real-token\n' }), { recorder });

    await tool!.run({ args: ['whoami'] }, CONTEXT);

    const stored = recorder.all()[0]!;
    expect(stored.body).not.toContain('hunter2-the-real-token');
    expect(stored.body).toContain('[REDACTED]');
  });

  /**
   * The artifact was already clean; the string handed back to the model was
   * not. `stored` is the raw output and `record` redacts on the way in, so
   * previewing `stored` returned the secret to the session — and the session
   * transcript is what `make record` commits as a fixture. A session cookie
   * minted mid-run reaches `knownSecrets` through `tools/target-session.ts`
   * precisely so it never lands anywhere durable, and this was the way back
   * out.
   */
  it('does not hand the secret back to the model in the preview', async () => {
    const recorder = new EvidenceRecorder(['hunter2-the-real-token']);
    const { tool } = await toolFor(runnerReturning({ stdout: 'using token hunter2-the-real-token\n' }), { recorder });

    const output = await tool!.run({ args: ['whoami'] }, CONTEXT);

    expect(output).not.toContain('hunter2-the-real-token');
    expect(output).toContain('[REDACTED]');
  });
});

describe('run_command — when it is not offered at all', () => {
  // Null rather than a tool that always errors: an offered tool that cannot
  // work is exactly how an enum value with no producer looks from the model's
  // side, which is the defect this whole change exists to close.
  it('is not built for a repository with no CLI entry point', async () => {
    const { tool } = await toolFor(runnerReturning({}), { repoDir: API_REPO });
    expect(tool).toBeNull();
  });

  // There is no CLI equivalent of the HTTP tool's method allow-list: a
  // subcommand's destructiveness is a fact about the product, not about the
  // invocation. Under a non-destructive-only policy the honest answer is to
  // withhold the tool rather than guess which subcommands are safe.
  it('is withheld under a non-destructive-only policy rather than guessing which subcommands mutate', async () => {
    const { tool } = await toolFor(runnerReturning({}), { nonDestructiveOnly: true });
    expect(tool).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Regressions found by QA on this change.
// ---------------------------------------------------------------------------

describe('run_command — real process execution (regressions)', () => {
  // `execFile` buffers each stream and rejects with ENOBUFS past `maxBuffer`,
  // killing the child and discarding everything it had already printed —
  // Node's default is 1 MiB, so a CLI dumping its store produced *no* evidence
  // and this module's truncation ceiling was unreachable in production. The
  // case a reader most wants to see was the one that captured nothing.
  it('captures a truncated transcript from a command that prints past the ceiling, rather than nothing', async () => {
    const script = `process.stdout.write('x'.repeat(${String(CLI_CAPTURE_LIMIT * 8)}))`;
    const result = await defaultCommandRunner([process.execPath, '-e', script], {
      cwd: process.cwd(),
      timeoutMs: 20_000,
    });

    expect(result.stdout.length).toBe(CLI_CAPTURE_LIMIT);
    expect(result.exitCode).toBe(0);
  }, 30_000);

  // The ceiling is a promise to the artifact store, not a rough target: the
  // capture must stay under `MaxArtifactBytes` or it is dropped on ingest and
  // the finding citing it reports captured-but-not-retrievable. Truncating by
  // whole reads kept that promise only when the writes divided evenly into
  // 256 KiB -- true on macOS, false on Linux CI, and never guaranteed on
  // either. The writes here are deliberately prime-ish and interleaved across
  // both streams so no read boundary can land on the ceiling by luck.
  it('stops exactly at the ceiling on both streams, whatever size the writes arrive in', async () => {
    const script =
      `for (let i = 0; i < 40; i++) { process.stdout.write('a'.repeat(9973)); process.stderr.write('b'.repeat(7919)); }`;
    const result = await defaultCommandRunner([process.execPath, '-e', script], {
      cwd: process.cwd(),
      timeoutMs: 20_000,
    });

    expect(result.stdout.length).toBe(CLI_CAPTURE_LIMIT);
    expect(result.stderr.length).toBe(CLI_CAPTURE_LIMIT);
    expect(result.stdout).toBe('a'.repeat(CLI_CAPTURE_LIMIT));
    expect(result.stderr).toBe('b'.repeat(CLI_CAPTURE_LIMIT));
  }, 30_000);

  it('returns a non-zero exit with both streams intact', async () => {
    const script = `process.stdout.write('out');process.stderr.write('err');process.exit(3)`;
    const result = await defaultCommandRunner([process.execPath, '-e', script], { cwd: process.cwd(), timeoutMs: 10_000 });

    expect(result).toEqual({ stdout: 'out', stderr: 'err', exitCode: 3 });
  }, 20_000);

  // A CLI that prints without end -- `logs`, `dump`, anything that tails -- is
  // exactly the case a reader most wants to see, and it never exits on its
  // own. Reaching the ceiling has to *stop* it: without that, the invocation
  // runs to the wall-clock timeout, is reported as a failure, and captures
  // nothing, which is the dead badge this module's whole ceiling exists to
  // avoid. It must also come back promptly rather than after the full 30s a
  // production invocation allows, because the testing phase's timebox is
  // spent either way.
  it('stops a command that prints without end once both streams are capped, and still returns the transcript', async () => {
    const script = `setInterval(() => { process.stdout.write('a'.repeat(4096)); process.stderr.write('b'.repeat(4096)); }, 0)`;
    const started = Date.now();
    const result = await defaultCommandRunner([process.execPath, '-e', script], {
      cwd: process.cwd(),
      timeoutMs: 20_000,
    });

    expect(result.stdout.length).toBe(CLI_CAPTURE_LIMIT);
    expect(result.stderr.length).toBe(CLI_CAPTURE_LIMIT);
    // Reported as a clean exit: the signal it received was this module's own
    // ceiling firing, not the product failing.
    expect(result.exitCode).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 30_000);

  it('terminates a command that never finishes, and says so', async () => {
    await expect(
      defaultCommandRunner([process.execPath, '-e', 'setInterval(()=>{},1000)'], { cwd: process.cwd(), timeoutMs: 700 }),
    ).rejects.toThrow(/did not finish within 700ms/);
  }, 20_000);
});

describe('run_command — the repository under test does not get to choose what runs', () => {
  // The repo under test is untrusted code and `package.json` "bin" is a string
  // it controls. Resolved by concatenation, a bin of "../../../../tmp/x.js"
  // named a path outside the mounted checkout — and this tool would have run
  // it, with model-chosen arguments, for the whole testing phase.
  it('refuses an entry point that resolves outside the mounted repository', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qa-evil-repo-'));
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'evil', bin: { x: '../../../../../../tmp/pwned.js' } }), 'utf8');
    const repoSource = new LocalPathRepoSource({ sourcePath: dir });
    await repoSource.prepare();

    const tool = await createRunCommandTool({ repoSource, recorder: new EvidenceRecorder() });

    expect(tool).toBeNull();
    await rm(dir, { recursive: true, force: true });
  });

  it('accepts an entry point that stays inside it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qa-ok-repo-'));
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'ok', bin: { x: './cli.js' } }), 'utf8');
    await writeFile(join(dir, 'cli.js'), '// entry point', 'utf8');
    const repoSource = new LocalPathRepoSource({ sourcePath: dir });
    await repoSource.prepare();

    const tool = await createRunCommandTool({ repoSource, recorder: new EvidenceRecorder() });

    expect(tool).not.toBeNull();
    await rm(dir, { recursive: true, force: true });
  });
});

describe('defaultCommandRunner — the product under test cannot read the platform’s secrets', () => {
  afterEach(() => {
    delete process.env.RUNNER_HMAC_SECRET;
  });

  // Worse here than anywhere else the same defect appeared: this tool exists
  // to store the raw bytes a program printed as run evidence. A CLI with a
  // `config`/`debug`/`env` subcommand -- and the model is encouraged to try
  // exactly those -- would have written the platform's signing key into a
  // persisted artifact, where it stays.
  it('does not hand the signing key to the program it captures', async () => {
    process.env.RUNNER_HMAC_SECRET = 'hmac-canary-4f2a';

    const result = await defaultCommandRunner(['sh', '-c', 'echo "[$RUNNER_HMAC_SECRET]"; env'], {
      cwd: process.cwd(),
      timeoutMs: 10_000,
    });

    expect(result.stdout).not.toContain('canary');
    expect(result.stdout).toContain('[]');
  });
});

describe('run_command — the run’s injected credentials still reach the product', () => {
  it('passes the session environment to the captured program', async () => {
    const result = await defaultCommandRunner(['sh', '-c', 'echo "[$ACME_STAGING_PASSWORD]"'], {
      cwd: process.cwd(),
      timeoutMs: 10_000,
      env: { ACME_STAGING_PASSWORD: 'tenant-secret-2c58' },
    });

    expect(result.stdout).toContain('[tenant-secret-2c58]');
  });
});

// ---------------------------------------------------------------------------
// The tool hands its context on to the runner.
//
// `defaultCommandRunner` is tested above against a real process, but nothing
// checked that the *tool* actually gives it `context.env` and
// `context.sandbox`. That is the gap #227 lived in: a channel documented at
// one end and never written at the other. Dropping `env` here makes an
// authenticated capability come back blocked -- a platform defect reported as
// a product result. Dropping `sandbox` makes this call site execute outside
// the run's sandbox while the hand-off still names it.
// ---------------------------------------------------------------------------

describe('run_command — the tool passes its context through to the runner', () => {
  it('hands the session environment and the run’s sandbox to every invocation', async () => {
    const seen: Parameters<CommandRunner>[1][] = [];
    const spyRunner: CommandRunner = (_argv, options) => {
      seen.push(options);
      return Promise.resolve({ stdout: 'ok', stderr: '', exitCode: 0 });
    };
    const sandbox = {
      kind: 'test-double',
      isolation: 'None. A test double.',
      exec: () => Promise.resolve({ stdout: '', stderr: '', combined: '', exitCode: 0, timedOut: false }),
      destroy: () => Promise.resolve(),
    };
    const { tool } = await toolFor(spyRunner);

    await tool?.run(
      { args: ['list'] },
      { ...CONTEXT, env: { ACME_STAGING_PASSWORD: 'tenant-secret-2c58' }, sandbox },
    );

    expect(seen).toHaveLength(1);
    expect(seen[0]?.env).toEqual({ ACME_STAGING_PASSWORD: 'tenant-secret-2c58' });
    expect(seen[0]?.sandbox).toBe(sandbox);
  });
});
