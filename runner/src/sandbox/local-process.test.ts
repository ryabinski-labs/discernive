import { afterEach, describe, expect, it } from 'vitest';

import { LocalProcessSandbox } from './local-process.js';

const sandbox = new LocalProcessSandbox();
const at = process.cwd();

describe('LocalProcessSandbox — it says what it is', () => {
  // #189's R4: a partial implementation of the sandbox is worse than none if
  // it licenses an isolation claim. This implementation isolates nothing, and
  // the run's hand-off carries both fields so no reader downstream can assume
  // otherwise.
  it('names itself and declines to claim isolation', () => {
    expect(sandbox.kind).toBe('local-process');
    expect(sandbox.isolation).toMatch(/^None\./);
  });

  it('tears down safely on a sandbox that never executed anything', async () => {
    const unused = new LocalProcessSandbox();

    await expect(unused.destroy()).resolves.toBeUndefined();
    // Teardown runs on every exit path, including the ones where nothing
    // happened, so it has to be safe more than once.
    await expect(unused.destroy()).resolves.toBeUndefined();
  });
});

describe('LocalProcessSandbox.exec', () => {
  afterEach(() => {
    delete process.env.RUNNER_HMAC_SECRET;
  });

  it('separates the streams and reports the exit code', async () => {
    const result = await sandbox.exec(['sh', '-c', 'echo out; echo err >&2; exit 3'], { cwd: at, timeoutMs: 5_000 });

    expect(result.stdout).toBe('out\n');
    expect(result.stderr).toBe('err\n');
    expect(result.exitCode).toBe(3);
    expect(result.timedOut).toBe(false);
  });

  it('keeps both streams in `combined`, each stream in its own order', async () => {
    const result = await sandbox.exec(['sh', '-c', 'echo one; echo two >&2; echo three'], { cwd: at, timeoutMs: 5_000 });

    // Order *within* a pipe is guaranteed; order *between* the two pipes is
    // not, and this test used to assert that it was. It pinned
    // `combined` to 'one\nthree\ntwo\n' -- the value produced when the shell
    // finishes all three writes before Node reads either pipe, so stdout
    // arrives as one chunk. That is a race, not a contract: give the writes
    // any gap at all and `combined` is 'one\ntwo\nthree\n' instead. It held
    // on an idle machine and failed on a loaded CI runner, where the same
    // suite passed at one step and failed at the next in the same job.
    //
    // So assert what the implementation actually provides: both streams are
    // present, each in its own order, with no claim about how they interleave.
    // A caller that needs true interleaving needs a pty.
    expect(result.stdout).toBe('one\nthree\n');
    expect(result.stderr).toBe('two\n');
    expect(result.combined.split('\n').filter((line) => line.length > 0).sort()).toEqual(['one', 'three', 'two']);
    expect(result.combined.indexOf('one')).toBeLessThan(result.combined.indexOf('three'));
  });

  it('reports a process that could not start rather than throwing', async () => {
    const result = await sandbox.exec(['definitely-not-a-real-binary-9f3a'], { cwd: at, timeoutMs: 5_000 });

    expect(result.spawnError).toBeInstanceOf(Error);
    expect(result.exitCode).toBe(-1);
  });

  it('kills at the wall-clock ceiling and says so, keeping what was printed first', async () => {
    const result = await sandbox.exec(['sh', '-c', 'echo before; sleep 30'], { cwd: at, timeoutMs: 300 });

    expect(result.timedOut).toBe(true);
    expect(result.combined).toContain('before');
    // -1 is "killed by a signal, never exited" — distinct from a real exit
    // code, which is why callers can map it themselves.
    expect(result.exitCode).toBe(-1);
  });

  it('returns -1 for a process killed by a signal, not 0', async () => {
    const result = await sandbox.exec(['sh', '-c', 'kill -9 $$'], { cwd: at, timeoutMs: 5_000 });

    expect(result.exitCode).toBe(-1);
    expect(result.timedOut).toBe(false);
  });

  it("runs in the caller's directory", async () => {
    const result = await sandbox.exec(['sh', '-c', 'pwd'], { cwd: '/tmp', timeoutMs: 5_000 });

    expect(result.stdout.trim()).toMatch(/tmp$/);
  });

  it('withholds the platform’s secrets and delivers the session environment', async () => {
    process.env.RUNNER_HMAC_SECRET = 'hmac-canary-4f2a';

    const result = await sandbox.exec(['sh', '-c', 'echo "cred=[$ACME] platform=[$RUNNER_HMAC_SECRET]"'], {
      cwd: at,
      timeoutMs: 5_000,
      env: { ACME: 'tenant-secret-2c58' },
    });

    expect(result.stdout).toContain('cred=[tenant-secret-2c58]');
    expect(result.stdout).toContain('platform=[]');
  });
});

describe('LocalProcessSandbox.exec — the two capture modes', () => {
  // The modes exist because the two ceilings mean different things. Collapsing
  // them into one would have changed behaviour at a call site, which is the
  // thing this seam had to land without doing.
  it("'exact' slices to the ceiling, because those bytes become a stored artifact", async () => {
    const result = await sandbox.exec(['sh', '-c', `printf 'a%.0s' $(seq 1 5000)`], {
      cwd: at,
      timeoutMs: 10_000,
      maxBytes: 1_000,
      captureMode: 'exact',
    });

    expect(result.stdout).toHaveLength(1_000);
  });

  it("'soft' keeps whole chunks, because what it collects is truncated again by something that keeps both ends", async () => {
    const result = await sandbox.exec(['sh', '-c', `printf 'a%.0s' $(seq 1 5000)`], {
      cwd: at,
      timeoutMs: 10_000,
      maxBytes: 1_000,
      captureMode: 'soft',
    });

    // At or over the ceiling, never sliced mid-chunk — an exact slice here
    // would throw away the tail `truncate` is trying to preserve, including
    // the exit-status line the model needs.
    expect(result.stdout.length).toBeGreaterThanOrEqual(1_000);
  });

  it('gives the combined buffer both streams’ allowance', async () => {
    const result = await sandbox.exec(['sh', '-c', `printf 'a%.0s' $(seq 1 5000); printf 'b%.0s' $(seq 1 5000) >&2`], {
      cwd: at,
      timeoutMs: 10_000,
      maxBytes: 1_000,
      captureMode: 'exact',
    });

    // A command that fills only one stream still gets its whole allowance.
    expect(result.combined).toHaveLength(2_000);
  });

  it('collects without a ceiling when none is given', async () => {
    const result = await sandbox.exec(['sh', '-c', `printf 'a%.0s' $(seq 1 5000)`], { cwd: at, timeoutMs: 10_000 });

    expect(result.stdout).toHaveLength(5_000);
  });
});

// ---------------------------------------------------------------------------
// killOnCeiling — whether a runaway command is cut short is the call site's
// choice, and the two call sites that set a ceiling disagree. `run_command`
// stops it, because the transcript it already has is the evidence and a
// timeout would throw that away. `Bash` does not, because that is what it has
// always done and the seam is not the place to change it.
// ---------------------------------------------------------------------------

describe('LocalProcessSandbox — the ceiling can stop the process, when the caller asks', () => {
  const floods = `while :; do printf 'a%.0s' $(seq 1 500); printf 'b%.0s' $(seq 1 500) >&2; done`;

  it('stops a command that never ends once both streams reach the ceiling', async () => {
    const result = await sandbox.exec(['sh', '-c', floods], {
      cwd: at,
      timeoutMs: 20_000,
      maxBytes: 2_000,
      captureMode: 'exact',
      killOnCeiling: true,
    });

    expect(result.stdout).toHaveLength(2_000);
    expect(result.stderr).toHaveLength(2_000);
    // Killed, so it never exited on its own -- but not by the wall-clock
    // ceiling. The caller has to be able to tell those apart: one is "I
    // stopped it at my limit", the other is "it never finished".
    expect(result.exitCode).toBe(-1);
    expect(result.timedOut).toBe(false);
  }, 30_000);

  it('lets the same command run to its own timeout when the caller does not ask', async () => {
    const result = await sandbox.exec(['sh', '-c', floods], {
      cwd: at,
      timeoutMs: 1_500,
      maxBytes: 2_000,
      captureMode: 'soft',
    });

    expect(result.timedOut).toBe(true);
    // The partial output survives the timeout -- `Bash` reports it.
    expect(result.combined.length).toBeGreaterThan(0);
  }, 30_000);
});
