import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * The defect #278 reports, and its fix, in one process tree.
 *
 * The property is about one process reading another's /proc entry, so it cannot
 * be established inside this test's own process: the target below is spawned
 * with the canary in its *exec-time* environment, and the reader that goes
 * looking for it is a separate child running as the same uid — which is what a
 * repository command is when it calls `Bash`.
 *
 * Linux only, because the block this is about exists only there. On macOS there
 * is no /proc for a repository command to read either, so there is nothing to
 * skip over: `scrubEnviron` throws `EnvironScrubUnsupportedError` and
 * `src/index.ts` treats it as a non-event.
 */
const describeOnLinux = process.platform === 'linux' ? describe : describe.skip;

const CANARY = 'canary-8f2b1c4d-not-a-real-secret';
const moduleUnderTest = resolve(fileURLToPath(new URL('./environ-scrub.ts', import.meta.url)));

/**
 * The reader is written as a one-liner rather than a fixture file so it is
 * visibly *only* a read of /proc: it is given no canary of its own, so anything
 * it finds it found there.
 */
const READER = "process.stdout.write(require('fs').readFileSync('/proc/' + process.env.TARGET_PID + '/environ'))";

const TARGET = `
import { spawnSync } from 'node:child_process';
import { scrubEnviron } from ${JSON.stringify(moduleUnderTest)};

function readerSees(value) {
  const reader = spawnSync(process.execPath, ['-e', ${JSON.stringify(READER)}], {
    env: { TARGET_PID: String(process.pid), PATH: process.env.PATH ?? '' },
    encoding: 'latin1',
  });
  if (reader.status !== 0) throw new Error('reader failed: ' + reader.stderr);
  return String(reader.stdout ?? '').includes(value);
}

// 1. The leak, before anything is done about it. Asserted rather than assumed:
//    if this is false the rest proves nothing.
console.log('before=' + readerSees(${JSON.stringify(CANARY)}));

// 2. The trap. #278's own probe was a false negative on its first run because
//    it planted the canary with an assignment to process.env — which calls
//    setenv(3), and setenv allocates a new string and repoints the environ
//    array rather than writing back into the contiguous block the kernel
//    exposes. The canary was invisible to the very mechanism under test, so the
//    probe reported no leak while the leak was open.
process.env.SETENV_CANARY = ${JSON.stringify(CANARY + '-setenv')};
console.log('trap=' + readerSees(${JSON.stringify(CANARY + '-setenv')}));

const result = scrubEnviron();

// 3. The property.
console.log('after=' + readerSees(${JSON.stringify(CANARY)}));
// 4. The runner keeps its own environment, or it has lost its API key.
console.log('env_after=' + process.env.SCRUB_CANARY);
// 5. The keep list is still readable, so libc still resolves a PATH.
console.log('path_kept=' + readerSees(process.env.PATH ?? '\\u0000'));
console.log('scrubbed=' + result.scrubbed + ' kept=' + result.kept + ' verified=' + result.verified);
`;

function runTarget(): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), 'environ-scrub-'));
  const target = join(dir, 'target.mts');
  writeFileSync(target, TARGET, 'utf8');
  const tsx = resolve(fileURLToPath(new URL('../../node_modules/.bin/tsx', import.meta.url)));
  const run = spawnSync(tsx, [target], {
    // The canary arrives here, in the environment execve(2) writes onto the
    // child's stack — the only place /proc/<pid>/environ ever reads from.
    env: {
      SCRUB_CANARY: CANARY,
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
    },
    encoding: 'utf8',
  });
  if (run.status !== 0) throw new Error(`target failed (${String(run.status)}): ${run.stderr}`);
  const parsed: Record<string, string> = {};
  for (const field of run.stdout.split(/\s+/)) {
    const eq = field.indexOf('=');
    if (eq > 0) parsed[field.slice(0, eq)] = field.slice(eq + 1);
  }
  return parsed;
}

describeOnLinux('scrubEnviron, against a real /proc', () => {
  it('removes a secret a child could otherwise read out of /proc', () => {
    const got = runTarget();
    // If the leak does not reproduce, this test cannot fail.
    expect(got.before, JSON.stringify(got)).toBe('true');
    expect(got.after, JSON.stringify(got)).toBe('false');
    expect(got.verified, JSON.stringify(got)).toBe('true');
    // And it scrubbed something, or the assertions above are vacuous.
    expect(got.scrubbed, JSON.stringify(got)).not.toBe('0');
  });

  // About the *test*, not the code: it pins that a setenv-planted canary is
  // invisible to /proc even with no scrub in the picture, so nobody rewrites
  // the plant above into the form that cannot fail.
  it('never sees a setenv-planted canary reach the environ block', () => {
    expect(runTarget().trap).toBe('false');
  });

  // Node reads through getenv(3), which points into the block this blanks — so
  // unlike the Go twin it has to hand the process back its own environment.
  it('leaves the process its own environment and the keep list readable', () => {
    const got = runTarget();
    expect(got.env_after, JSON.stringify(got)).toBe(CANARY);
    expect(got.path_kept, JSON.stringify(got)).toBe('true');
  });
});
