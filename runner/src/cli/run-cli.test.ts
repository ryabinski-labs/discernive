import { describe, expect, it, vi } from 'vitest';
import { runCli } from './run-cli.js';

function captureIo() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: { stdout: (line: string) => stdout.push(line), stderr: (line: string) => stderr.push(line) },
    stdout,
    stderr,
  };
}

describe('runCli', () => {
  it('prints top-level help (with every subcommand and its flags) and exits 0 for --help', async () => {
    const { io, stdout } = captureIo();
    const code = await runCli(['--help'], io);
    expect(code).toBe(0);
    const text = stdout.join('\n');
    expect(text).toContain('run');
    expect(text).toContain('record');
    expect(text).toContain('replay');
    expect(text).toContain('--project');
    expect(text).toContain('--run-id');
    expect(text).toContain('--fixture');
  });

  it('prints top-level help when called with no arguments', async () => {
    const { io, stdout } = captureIo();
    const code = await runCli([], io);
    expect(code).toBe(0);
    expect(stdout.join('\n')).toContain('Usage: runner');
  });

  it('prints the version for --version', async () => {
    const { io, stdout } = captureIo();
    const code = await runCli(['--version'], io);
    expect(code).toBe(0);
    expect(stdout[0]).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('exits 2 with help on an unknown command', async () => {
    const { io, stderr } = captureIo();
    const code = await runCli(['bogus'], io);
    expect(code).toBe(2);
    expect(stderr.join('\n')).toContain('Unknown command "bogus"');
  });

  it('exits 2 on missing required flags for run', async () => {
    const { io, stderr } = captureIo();
    const code = await runCli(['run'], io);
    expect(code).toBe(2);
    expect(stderr.join('\n')).toContain('Missing required flag "--project"');
  });

  it('run is wired up (no longer NotImplementedError): a project with no recorded replay fixture reports a clear usage error instead', async () => {
    const { io, stderr } = captureIo();
    const code = await runCli(['run', '--project', '.', '--run-id', 'abc'], io);
    expect(code).toBe(2);
    const text = stderr.join('\n');
    expect(text).not.toContain('not implemented');
    expect(text).toContain('No replay fixtures found');
  });

  // A present-but-unparseable --attempt fails the run instead of quietly
  // running unfenced. For a run the control plane has fenced, unfenced means
  // every event and the hand-off are rejected: the run executes to
  // completion, spends its whole budget, and delivers nothing, with no single
  // failure to point at. See run-command.ts.
  it.each([['nope'], ['0'], ['-1'], ['2.5'], ['']])(
    'exits 2 rather than running unfenced when --attempt is %j',
    async (bad) => {
      const { io, stderr } = captureIo();
      const code = await runCli(['run', '--project', '.', '--run-id', 'abc', '--attempt', bad], io);
      expect(code).toBe(2);
      expect(stderr.join('\n')).toContain('--attempt');
    },
  );

  it('exits 2 with usage help when --project points at a missing directory', async () => {
    const { io, stderr } = captureIo();
    const code = await runCli(['run', '--project', './does-not-exist', '--run-id', 'abc'], io);
    expect(code).toBe(2);
    expect(stderr.join('\n')).toContain('does not exist');
  });

  it('replays the committed example fixture end to end with no network call', async () => {
    const { io, stdout } = captureIo();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const code = await runCli(['replay', 'fixtures/example-run'], io);
    logSpy.mockRestore();
    expect(code).toBe(0);
    expect(stdout).toEqual([]);
  });

  it('shows command-scoped help for "replay --help"', async () => {
    const { io, stdout } = captureIo();
    const code = await runCli(['replay', '--help'], io);
    expect(code).toBe(0);
    expect(stdout.join('\n')).toContain('<fixture>');
  });
});
