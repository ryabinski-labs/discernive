/**
 * Removes the platform's secrets from the runner process's exec-time environ
 * block — the one copy of the environment `buildChildEnv` cannot reach.
 *
 * The gap (#278)
 * --------------
 * `buildChildEnv` gives a repository command a six-name environment and drops
 * every `RUNNER_*`, `GEMINI_API_KEY` and `AWS_*` whatever the caller passes.
 * That works, and it is the wrong place to hold the line: under
 * `LocalProcessSandbox` the command is a child of *this* process, under the
 * same uid, in the same PID namespace, and `/proc/<pid>/environ` is readable
 * by the process owner. So a repository under test could read
 * `RUNNER_HMAC_SECRET` — the key that authenticates every run's events and
 * hand-off, not merely this run's — and `GEMINI_API_KEY` straight out of the
 * runner's own /proc entry, with one `cat` through the `Bash` tool the
 * platform hands the model on purpose.
 *
 * `/proc/<pid>/environ` is not a view of libc's `environ` array. It is a
 * verbatim read of the `[env_start, env_end)` range recorded in
 * `/proc/<pid>/stat`: the block execve(2) wrote onto the initial stack.
 * Nothing in libc rewrites it — setenv(3) allocates and repoints — which is
 * why `delete process.env.X` looks like it works and changes nothing an
 * attacker can see. A process may however write its own address space through
 * `/proc/self/mem`, and that is what this does: the *value* bytes of every
 * entry whose name is not on the keep list are overwritten with zeros, leaving
 * each `NAME=` and every NUL where it was.
 *
 * Why this swaps `process.env`, where the Go twin does not
 * -------------------------------------------------------
 * `backend/internal/procenv` needs no equivalent step because the Go runtime
 * copies every string out of the block before `main`. Node does not:
 * `process.env` reads through getenv(3), which returns pointers *into* this
 * block, so a value zeroed here would read as `''` everywhere in the runner —
 * the run would lose its own API key. So the environment is snapshotted into a
 * plain object first and `process.env` is repointed at it, which is the same
 * end state Go gets for free: the process serves its environment from memory it
 * owns, and the block it leaves behind holds nothing.
 *
 * The snapshot is a plain object, so a later `process.env.X = y` no longer
 * reaches native getenv(3). Nothing in the runner depends on that: children are
 * spawned with `buildChildEnv`, and Playwright and the rest inherit
 * `process.env` itself, which is this object.
 *
 * What this is not
 * ----------------
 * Not a boundary, and it must not be described as one. A child running as the
 * same uid can still reach this process's heap through ptrace(2) or
 * `/proc/<pid>/mem`, where the snapshot lives for as long as the run needs it.
 * It raises the read from one `cat` to process-memory inspection. #189's
 * kernel boundary is what removes it; a per-run, scoped, expiring credential in
 * place of a static key pair is what shrinks what is there to take.
 */
import { closeSync, constants, openSync, readFileSync, writeSync } from 'node:fs';

/**
 * Names whose values stay readable in the block.
 *
 * An allowlist, for the reason `CHILD_ENV_ALLOWLIST` gives: a denylist of
 * secret names is correct only until someone adds a secret to the pod, and
 * nothing about adding it would say so. Each name here is read through
 * getenv(3) *after* startup by something that is not JavaScript, and so cannot
 * be served from the snapshot — libc's own per-exec lookups (`PATH`, `HOME`,
 * `TMPDIR`), ICU's lazy timezone and locale reads (`TZ`, `LANG`, `LC_ALL`),
 * and shell bookkeeping that is non-secret by construction and confusing to
 * blank (`PWD`, `SHLVL`, `TERM`, `HOSTNAME`).
 *
 * Deliberately identical to `procenv.DefaultKeep` on the Go side. Two lists
 * that are meant to be the same list should read as the same list.
 */
export const ENVIRON_KEEP: readonly string[] = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TZ',
  'LANG',
  'LC_ALL',
  'PWD',
  'SHLVL',
  'TERM',
  'HOSTNAME',
];

export interface ScrubResult {
  /** How many entries had their value bytes overwritten. */
  readonly scrubbed: number;
  /** How many entries were left readable. */
  readonly kept: number;
  /**
   * Whether a re-read of `/proc/self/environ` — through the same file an
   * attacker would open, not through anything this module controls — confirms
   * every scrubbed value is gone. `false` means the writes returned no error
   * and changed nothing, which is exactly what a wrong address range produces
   * and the one outcome worth warning about.
   */
  readonly verified: boolean;
}

/** There is no exec-time environ block to scrub, and no /proc to read one out of. */
export class EnvironScrubUnsupportedError extends Error {
  constructor() {
    super('environ scrub: no /proc/self/environ on this platform');
    this.name = 'EnvironScrubUnsupportedError';
  }
}

/** Paths are parameters so a test can drive the parse without a live process. */
export interface ProcPaths {
  readonly stat: string;
  readonly environ: string;
  readonly mem: string;
}

export const PROC_SELF: ProcPaths = {
  stat: '/proc/self/stat',
  environ: '/proc/self/environ',
  mem: '/proc/self/mem',
};

/**
 * The `[start, end)` address range of the exec-time environ block.
 *
 * proc(5) numbers `env_start` 50 and `env_end` 51, both 1-indexed. Field 2 is
 * `comm` — the executable name in parentheses, which the kernel does not
 * escape — so the fields are counted from after the *last* `)` rather than by
 * splitting the whole line. A process named `node (run)` would otherwise shift
 * every index and this would return two unrelated addresses, which is a write
 * to arbitrary memory rather than a failed parse.
 */
export function environRange(statText: string): { start: number; end: number } {
  const close = statText.lastIndexOf(')');
  if (close < 0) throw new Error('environ scrub: stat line has no comm field');
  // Index 0 of this array is field 3 (state), so field N is at index N - 3.
  const fields = statText.slice(close + 1).trim().split(/\s+/);
  const start = Number(fields[50 - 3]);
  const end = Number(fields[51 - 3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
    throw new Error(`environ scrub: stat line has no usable env_start/env_end (got ${fields[47]}, ${fields[48]})`);
  }
  if (end < start) throw new Error(`environ scrub: env_end ${end} is below env_start ${start}`);
  // A range this size is not an environ block, and zeroing across it would be
  // a self-inflicted memory corruption. The kernel caps argv+envp at a quarter
  // of the stack rlimit; 8 MiB is far above any real one. Refusing is the safe
  // direction: being wrong here costs unboundedly, declining costs a warning.
  const maxBlock = 8 << 20;
  if (end - start > maxBlock) {
    throw new Error(`environ scrub: env block of ${end - start} bytes exceeds the ${maxBlock}-byte sanity ceiling`);
  }
  return { start, end };
}

interface Entry {
  readonly name: string;
  /** Address of the first byte after `=`. */
  readonly valueStart: number;
  /** Value length in bytes, excluding the terminating NUL. */
  readonly valueLen: number;
}

/**
 * Splits the block into `NAME=VALUE` records, by absolute address. A record
 * with no `=` is skipped: it is not a pair, so there is no value to remove, and
 * rewriting it would only corrupt whatever it is.
 */
export function parseEntries(block: Buffer, base: number): Entry[] {
  const entries: Entry[] = [];
  let offset = 0;
  while (offset < block.length) {
    let end = offset;
    while (end < block.length && block[end] !== 0) end++;
    if (end > offset) {
      const record = block.subarray(offset, end);
      const eq = record.indexOf(0x3d); // '='
      if (eq >= 0) {
        entries.push({
          name: record.subarray(0, eq).toString('latin1'),
          valueStart: base + offset + eq + 1,
          valueLen: record.length - eq - 1,
        });
      }
    }
    offset = end + 1;
  }
  return entries;
}

/**
 * Overwrites the value bytes of every entry whose name is not in `keep`, then
 * repoints `process.env` at a snapshot taken beforehand.
 *
 * Must be called before this process spawns anything that runs
 * repository-supplied code. A scrub that runs after the child is already
 * reading is not a fix, it is a race.
 *
 * Throws rather than reporting a failure inline, because the two outcomes want
 * different log lines: `EnvironScrubUnsupportedError` is a non-event on a
 * developer's macOS, and every other error means the runner is holding a
 * documented exposure and should say so.
 */
export function scrubEnviron(keep: readonly string[] = ENVIRON_KEEP, paths: ProcPaths = PROC_SELF): ScrubResult {
  let statText: string;
  let block: Buffer;
  try {
    statText = readFileSync(paths.stat, 'utf8');
    block = readFileSync(paths.environ);
  } catch {
    throw new EnvironScrubUnsupportedError();
  }

  const { start, end } = environRange(statText);
  // The kernel truncates its environ read at env_end, so a shorter block than
  // the range is normal — the tail is NUL padding it declines to hand back. A
  // *longer* one means the two sources disagree about this process, and the
  // addresses computed from one cannot be trusted against bytes from the other.
  if (block.length > end - start) {
    throw new Error(`environ scrub: ${paths.environ} returned ${block.length} bytes for a ${end - start}-byte range`);
  }

  const kept = new Set(keep);
  const entries = parseEntries(block, start);
  // Taken before the write, because after it getenv(3) reports every scrubbed
  // name as empty and this is the only remaining copy.
  const snapshot: NodeJS.ProcessEnv = { ...process.env };

  // O_WRONLY as a numeric flag, not the 'w' string: 'w' is O_WRONLY|O_CREAT|
  // O_TRUNC, and while truncation is meaningless on procfs it is not meaningless
  // on the ordinary file the fixture tests point this at — which is how the
  // difference surfaced. Opening with exactly the flag intended is the version
  // that means the same thing against both.
  const fd = openSync(paths.mem, constants.O_WRONLY);
  let scrubbed = 0;
  const scrubbedNames: string[] = [];
  try {
    for (const entry of entries) {
      if (kept.has(entry.name)) continue;
      scrubbed++;
      if (entry.valueLen === 0) continue;
      scrubbedNames.push(entry.name);
      // Zeros rather than filler: the entry keeps its `NAME=` and its NUL, so
      // the record stays well-formed and getenv(3) reports the variable as
      // present and empty. A reader of /proc/<pid>/environ sees the name and no
      // value, which is the honest rendering — the variable *is* set, and its
      // value is not available here.
      writeSync(fd, Buffer.alloc(entry.valueLen), 0, entry.valueLen, entry.valueStart);
    }
  } finally {
    closeSync(fd);
  }

  // Only now: while the writes could still throw, `process.env` must keep
  // working, and a half-scrubbed block with a live proxy is a working process.
  Object.defineProperty(process, 'env', {
    value: snapshot,
    writable: true,
    enumerable: true,
    configurable: true,
  });

  return { scrubbed, kept: entries.length - scrubbed, verified: verify(paths.environ, scrubbedNames) };
}

function verify(environPath: string, scrubbedNames: readonly string[]): boolean {
  if (scrubbedNames.length === 0) return true;
  let raw: Buffer;
  try {
    raw = readFileSync(environPath);
  } catch {
    return false;
  }
  const remaining = new Set(scrubbedNames);
  for (const record of raw.toString('latin1').split('\0')) {
    const eq = record.indexOf('=');
    if (eq < 0) continue;
    if (remaining.has(record.slice(0, eq)) && record.slice(eq + 1) !== '') return false;
  }
  return true;
}
