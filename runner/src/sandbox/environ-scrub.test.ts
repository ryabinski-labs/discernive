import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ENVIRON_KEEP, EnvironScrubUnsupportedError, environRange, parseEntries, scrubEnviron } from './environ-scrub.js';

// A /proc/<pid>/stat line has 52 fields and the second is the executable name
// in parentheses, which the kernel does not escape. These build the shapes that
// break naive splitting, so the index arithmetic is proven against them rather
// than only against the well-behaved line a developer happens to have.
function statLine(comm: string, envStart: string, envEnd: string): string {
  const middle = Array.from({ length: 47 }, () => '0'); // fields 3..49
  return `1 (${comm}) ${middle.join(' ')} ${envStart} ${envEnd} 0\n`;
}

describe('environRange', () => {
  it('reads env_start and env_end from the fields proc(5) numbers 50 and 51', () => {
    expect(environRange(statLine('runner', '140737488344000', '140737488347000'))).toEqual({
      start: 140737488344000,
      end: 140737488347000,
    });
  });

  // The failure this guards is not a parse error. A comm containing a space
  // shifts every field by one, so the function returns `arg_end` and
  // `env_start` — two real addresses, in the right ballpark, describing a range
  // the environ block does not occupy. The scrub would then write zeros over
  // whatever is there, and nothing would look wrong until the process died
  // somewhere else entirely.
  it.each(['my app', 'node (run)', 'a) (b', '((('])('survives a comm containing %j', (comm) => {
    expect(environRange(statLine(comm, '4096', '8192'))).toEqual({ start: 4096, end: 8192 });
  });

  it.each([
    ['end below start', statLine('n', '8192', '4096')],
    ['a block larger than any real one', statLine('n', '0', '1073741824')],
    ['no comm field', '1 runner 0 0\n'],
    ['too few fields', '1 (n) 0 0 0\n'],
    ['an unparseable env_start', statLine('n', 'not-a-number', '8192')],
  ])('refuses %s', (_name, line) => {
    expect(() => environRange(line)).toThrow();
  });
});

describe('parseEntries', () => {
  it('locates each value by absolute address', () => {
    const entries = parseEntries(Buffer.from('PATH=/usr/bin\0GEMINI_API_KEY=sk-secret\0EMPTY=\0', 'latin1'), 1000);
    expect(entries).toEqual([
      // 'PATH=' is 5 bytes, so the value starts at base+5 and runs 8.
      { name: 'PATH', valueStart: 1005, valueLen: 8 },
      // The second record begins at offset 14, after PATH's NUL.
      { name: 'GEMINI_API_KEY', valueStart: 1000 + 14 + 15, valueLen: 9 },
      { name: 'EMPTY', valueStart: 1000 + 39 + 6, valueLen: 0 },
    ]);
  });

  // A record with no '=' is not a NAME=VALUE pair. Overwriting "the bytes after
  // the '='" when there is no '=' would mean computing a length from -1.
  it('skips a record with no equals sign without losing the one after it', () => {
    const entries = parseEntries(Buffer.from('PATH=/bin\0malformed\0TZ=UTC\0', 'latin1'), 0);
    expect(entries.map((e) => e.name)).toEqual(['PATH', 'TZ']);
  });
});

// ENVIRON_KEEP is an allowlist and its whole value is that a name absent from
// it is scrubbed. This pins the property that matters: nothing carrying a
// credential is on it.
describe('ENVIRON_KEEP', () => {
  it.each([
    'GEMINI_API_KEY',
    'ANTHROPIC_API_KEY',
    'RUNNER_HMAC_SECRET',
    'RUNNER_SNAPSHOT_TOKEN',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'CONTROL_PLANE_URL',
    'TABLE_NAME',
  ])('does not leave %s readable in the environ block', (name) => {
    expect(ENVIRON_KEEP).not.toContain(name);
  });

  // Deliberately the same list as procenv.DefaultKeep on the Go side. Two lists
  // meant to be the same list should read as the same list, and this is what
  // says so when one of them is edited.
  it('matches the Go dispatcher keep list', () => {
    expect([...ENVIRON_KEEP]).toEqual(['PATH', 'HOME', 'TMPDIR', 'TZ', 'LANG', 'LC_ALL', 'PWD', 'SHLVL', 'TERM', 'HOSTNAME']);
  });
});

// The write itself, driven against files rather than a live /proc.
//
// `scrubEnviron` takes its three paths as a parameter for exactly this: the
// integration test in environ-scrub.linux.test.ts proves the addresses are the
// right addresses on a real process, and this proves the arithmetic that
// decides *which* bytes get overwritten — on every platform, including the
// macOS a developer is reading this on. A `mem` file whose offsets are the same
// as the block's own is the same pwrite(2) the real one issues, minus the
// address space.
describe('scrubEnviron, against fixture files', () => {
  const originalEnv = Object.getOwnPropertyDescriptor(process, 'env');

  afterEach(() => {
    // scrubEnviron repoints process.env, which in this process is the one every
    // other test in the run shares.
    if (originalEnv !== undefined) Object.defineProperty(process, 'env', originalEnv);
  });

  function fixture(block: string): { paths: { stat: string; environ: string; mem: string }; read: () => string } {
    const dir = mkdtempSync(join(tmpdir(), 'scrub-fixture-'));
    const bytes = Buffer.from(block, 'latin1');
    const paths = { stat: join(dir, 'stat'), environ: join(dir, 'environ'), mem: join(dir, 'mem') };
    // env_start 0, env_end at the end of the block: the addresses are file
    // offsets here, which is what makes the same code writable against a file.
    const middle = Array.from({ length: 47 }, () => '0').join(' ');
    writeFileSync(paths.stat, `1 (node) ${middle} 0 ${bytes.length} 0\n`);
    writeFileSync(paths.environ, bytes);
    writeFileSync(paths.mem, bytes);
    return { paths, read: () => readFileSync(paths.mem).toString('latin1') };
  }

  it('blanks the value of every entry off the keep list and leaves the keep list alone', () => {
    const { paths, read } = fixture('PATH=/usr/bin\0GEMINI_API_KEY=sk-secret\0RUNNER_HMAC_SECRET=hmac\0');

    const result = scrubEnviron(['PATH'], paths);

    expect(result.scrubbed).toBe(2);
    expect(result.kept).toBe(1);
    // The names and the record structure survive; only the values are gone.
    // Built from the lengths rather than written out as escapes, because the
    // property being asserted is that each blanked value is *the same length it
    // was* — overwritten in place, not removed, so every following address still
    // points where this function computed it would. A literal would state that
    // by accident.
    const blanked = (name: string, value: string): string => `${name}=` + '\0'.repeat(value.length) + '\0';
    expect(read()).toBe('PATH=/usr/bin\0' + blanked('GEMINI_API_KEY', 'sk-secret') + blanked('RUNNER_HMAC_SECRET', 'hmac'));
  });

  it('hands the process back its own environment rather than the blanked block', () => {
    const { paths } = fixture('GEMINI_API_KEY=sk-secret\0');
    const before = process.env.PATH;

    scrubEnviron([], paths);

    // A snapshot, not the live proxy — but it still answers.
    expect(process.env.PATH).toBe(before);
  });

  // verified is the second read, and it is the only thing that can tell a write
  // that worked from a write that returned no error and changed nothing.
  it('reports unverified when the block still carries a value it claims to have scrubbed', () => {
    const { paths } = fixture('GEMINI_API_KEY=sk-secret\0');
    // The environ file is what verification re-reads, and the mem file is what
    // the write lands in. Pointing them at different files is what a wrong
    // address range looks like from the outside: the write succeeds, the read
    // is unchanged.
    const untouched = mkdtempSync(join(tmpdir(), 'scrub-verify-'));
    const environ = join(untouched, 'environ');
    writeFileSync(environ, Buffer.from('GEMINI_API_KEY=sk-secret\0', 'latin1'));

    expect(scrubEnviron([], { ...paths, environ }).verified).toBe(false);
  });

  it('reports the platform as unsupported when there is no such block to read', () => {
    expect(() => scrubEnviron([], { stat: '/nonexistent/stat', environ: '/nonexistent/environ', mem: '/nonexistent/mem' })).toThrow(
      EnvironScrubUnsupportedError,
    );
  });

  it('refuses a block longer than the range its own stat line declares', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scrub-mismatch-'));
    const middle = Array.from({ length: 47 }, () => '0').join(' ');
    writeFileSync(join(dir, 'stat'), `1 (node) ${middle} 0 4 0\n`);
    writeFileSync(join(dir, 'environ'), 'PATH=/usr/bin\0');
    writeFileSync(join(dir, 'mem'), 'PATH=/usr/bin\0');

    expect(() =>
      scrubEnviron([], { stat: join(dir, 'stat'), environ: join(dir, 'environ'), mem: join(dir, 'mem') }),
    ).toThrow(/returned 14 bytes for a 4-byte range/);
  });
});
