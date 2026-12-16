/**
 * Filesystem primitives shared by every `RepoSource` implementation that
 * checks out a real working copy (`local-path`, `shallow-clone`):
 * blocked-path-aware listing/reading, path-traversal guarding, and
 * recursive chmod to make a checked-out tree read-only (and, for
 * `dispose()`, writable again so it can be removed).
 */
import { mkdtemp, chmod, lstat, readdir, readFile as fsReadFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve as resolvePath } from 'node:path';
import { BlockedPathError, ReadOnlyError, UnsafeRepoEntryError } from './errors.js';
import { findBlockingRule, normalizeRelPath } from './blocked-paths.js';
import type { RepoRelativePath } from './types.js';

/** Directories never walked/listed — version-control internals, not repository source content. */
const SKIPPED_DIR_NAMES = new Set(['.git']);

/** `mkdtemp` under `workDir` (default `os.tmpdir()`) with the given prefix. */
export async function createTempWorkDir(prefix: string, workDir?: string): Promise<string> {
  return mkdtemp(join(workDir ?? tmpdir(), prefix));
}

/**
 * Resolves `relPath` against `rootPath`, refusing any path that would
 * escape it (`..` traversal, or an absolute path pointing elsewhere) —
 * mirrors `runner/src/sdk/client.ts`'s `isInsideRepo` guard, applied here
 * to the repo source's own read boundary rather than the tool-policy write
 * boundary.
 */
export function resolveWithinRoot(rootPath: string, relPath: RepoRelativePath): string {
  const root = resolvePath(rootPath);
  const candidate = isAbsolute(relPath) ? resolvePath(relPath) : resolvePath(root, relPath);
  const rel = relative(root, candidate);
  if (rel !== '' && (rel.startsWith('..') || isAbsolute(rel))) {
    throw new BlockedPathError(relPath, 'no-path-traversal', `Refused to resolve "${relPath}": it escapes the repository working copy rooted at "${root}".`);
  }
  return candidate;
}

/** One path a listing left out, and the `blocked-paths.ts` rule that decided it. */
export interface BlockedPathExclusion {
  readonly path: RepoRelativePath;
  readonly rule: string;
}

/**
 * A listing and what it left out. `.git/**` is not reported — it is version
 * control internals, not repository content, and nothing was hidden from a
 * reader by omitting it. A blocked path is different: it is a file the
 * repository really has and the snapshot really does not, which is the
 * absence-rendered-as-completeness this platform exists to report.
 */
export interface RepoListing {
  readonly files: readonly RepoRelativePath[];
  readonly blocked: readonly BlockedPathExclusion[];
}

/**
 * Recursively lists every file (not directory) under `rootPath`, as
 * repo-relative POSIX paths, skipping `.git/**` and every path
 * `blocked-paths.ts` excludes — and returning the exclusions alongside the
 * files rather than dropping them silently. A blocked directory is reported
 * once, as the directory, rather than as each file underneath it: the walk
 * never descends into it, so enumerating its contents would mean walking a
 * tree specifically in order to name what was refused.
 */
export async function listRepoFilesWithExclusions(rootPath: string): Promise<RepoListing> {
  const results: RepoRelativePath[] = [];
  const blocked: BlockedPathExclusion[] = [];

  async function walk(dirRelPath: string): Promise<void> {
    const dirAbsPath = dirRelPath === '' ? rootPath : join(rootPath, dirRelPath);
    const entries = await readdir(dirAbsPath, { withFileTypes: true });
    for (const entry of entries) {
      const entryRelPath = dirRelPath === '' ? entry.name : `${dirRelPath}/${entry.name}`;
      const rule = findBlockingRule(entryRelPath);
      if (entry.isDirectory()) {
        if (SKIPPED_DIR_NAMES.has(entry.name)) {
          continue;
        }
        if (rule) {
          blocked.push({ path: normalizeRelPath(entryRelPath), rule: rule.name });
          continue;
        }
        await walk(entryRelPath);
      } else if (rule) {
        blocked.push({ path: normalizeRelPath(entryRelPath), rule: rule.name });
      } else {
        results.push(normalizeRelPath(entryRelPath));
      }
    }
  }

  await walk('');
  return { files: results.sort(), blocked: blocked.sort((a, b) => a.path.localeCompare(b.path)) };
}

/**
 * Removes every blocked path from a working copy the caller owns, returning
 * what it removed. Call it in `prepare()`, before `makeTreeReadOnly` — a
 * read-only directory will not let its entries be unlinked.
 *
 * Filtering the listing is not enough on its own, and this is the difference
 * that matters. A `RepoSource` is the only way *phase code* reads the
 * repository, but it is not the only thing with a filesystem: the platform
 * hands the model a `Bash` tool on purpose (docs/adr/0053), and `cat .env`
 * does not go through `readFile`. So the guarantee has to be that the file is
 * not there, not that one API declines to name it.
 *
 * Safe only because every source prepares into a temp directory it created
 * itself (`createTempWorkDir`) — `local-path` copies precisely so that
 * `prepare()` never touches the caller's original directory. Nothing here may
 * ever be pointed at a path the caller supplied.
 *
 * `.git/` is left alone, as it is everywhere else here: it is version-control
 * internals rather than repository content, and `shallow-clone.ts` already
 * takes care that no credential is written into it.
 */
export async function pruneBlockedPaths(rootPath: string): Promise<readonly BlockedPathExclusion[]> {
  const removed: BlockedPathExclusion[] = [];

  async function walk(dirRelPath: string): Promise<void> {
    const dirAbsPath = dirRelPath === '' ? rootPath : join(rootPath, dirRelPath);
    for (const entry of await readdir(dirAbsPath, { withFileTypes: true })) {
      const entryRelPath = dirRelPath === '' ? entry.name : `${dirRelPath}/${entry.name}`;
      if (entry.isDirectory() && SKIPPED_DIR_NAMES.has(entry.name)) {
        continue;
      }
      const rule = findBlockingRule(entryRelPath);
      if (rule) {
        await rm(join(rootPath, entryRelPath), { recursive: true, force: true });
        removed.push({ path: normalizeRelPath(entryRelPath), rule: rule.name });
        continue;
      }
      if (entry.isDirectory()) {
        await walk(entryRelPath);
      }
    }
  }

  await walk('');
  return removed.sort((a, b) => a.path.localeCompare(b.path));
}

/** `listRepoFilesWithExclusions`, for the callers that only want the files — every `RepoSource.listFiles()`. */
export async function listRepoFiles(rootPath: string): Promise<readonly RepoRelativePath[]> {
  return (await listRepoFilesWithExclusions(rootPath)).files;
}

/** What `validateRepoTree` did with the symlinks it found. Empty under the default, which refuses them. */
export interface RepoTreeValidation {
  readonly skippedSymlinks: readonly string[];
}

export interface ValidateRepoTreeOptions {
  /**
   * `'refuse'`, the default, rejects the whole tree at the first symlink.
   *
   * `'skip'` records it and does not descend into it, which is what
   * `./local-path.ts` asks for and what nothing else does. The escape being
   * guarded against is *following* the link, and a skipped link is never
   * followed — so this is not a weaker rule, it is the same rule applied to
   * one entry instead of to the tree. The distinction that matters is between
   * skipping and skipping silently: a snapshot quietly missing files is the
   * absence-rendered-as-completeness this platform exists to report, which is
   * why the skipped paths come back rather than being dropped here.
   */
  readonly symlinks?: 'refuse' | 'skip';
}

/**
 * Refuses filesystem entries whose target can differ from their path. This is
 * applied before a snapshot is exposed to phase code or chmodded: following a
 * symlink during either operation could read or modify files outside the
 * repository. Hard links are rejected too because they share an inode with a
 * file outside the snapshot.
 */
export async function validateRepoTree(
  rootPath: string,
  options: ValidateRepoTreeOptions = {},
): Promise<RepoTreeValidation> {
  const skipSymlinks = options.symlinks === 'skip';
  const skippedSymlinks: string[] = [];

  async function walk(dirPath: string, dirRelPath: string): Promise<void> {
    for (const entry of await readdir(dirPath, { withFileTypes: true })) {
      const entryPath = join(dirPath, entry.name);
      const entryRelPath = dirRelPath === '' ? entry.name : `${dirRelPath}/${entry.name}`;
      const entryStat = await lstat(entryPath);
      if (entryStat.isSymbolicLink()) {
        if (!skipSymlinks) {
          throw new UnsafeRepoEntryError(entryRelPath, 'symbolic-link');
        }
        // Recorded and not descended into, whether it points at a file or a
        // directory — descending is the escape, and `lstat` above is what
        // keeps this branch from ever resolving the target.
        skippedSymlinks.push(entryRelPath);
        continue;
      }
      if (entryStat.isDirectory()) {
        await walk(entryPath, entryRelPath);
        continue;
      }
      if (!entryStat.isFile()) {
        throw new UnsafeRepoEntryError(entryRelPath, 'non-regular-file');
      }
      if (entryStat.nlink > 1) {
        throw new UnsafeRepoEntryError(entryRelPath, 'hard-link');
      }
    }
  }

  const rootStat = await lstat(rootPath);
  if (!rootStat.isDirectory()) {
    throw new UnsafeRepoEntryError(rootPath, 'non-directory-root');
  }
  await walk(rootPath, '');
  return { skippedSymlinks };
}

/**
 * Reads one file as UTF-8 text, throwing `BlockedPathError` (naming the rule
 * and stating its reason) before ever touching disk if `relPath` matches a
 * blocked-path rule — the check runs regardless of whether the file exists,
 * so a `readFile('.claude/settings.json')` or `readFile('.env')` against a
 * repo that has no such file still reports the block, not `ENOENT`. That
 * property is what makes the refusal readable: an `ENOENT` would tell a
 * caller the repository has no `.env`, which is a different and possibly
 * false statement.
 */
export async function readRepoFile(rootPath: string, relPath: RepoRelativePath): Promise<string> {
  const normalized = normalizeRelPath(relPath);
  const rule = findBlockingRule(normalized);
  if (rule) {
    throw BlockedPathError.fromRule(normalized, rule);
  }
  const absPath = resolveWithinRoot(rootPath, normalized);
  const fileStat = await lstat(absPath);
  if (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.nlink > 1) {
    throw new UnsafeRepoEntryError(normalized, fileStat.isSymbolicLink() ? 'symbolic-link' : 'non-regular-or-hard-linked-file');
  }
  return fsReadFile(absPath, 'utf8');
}

/**
 * Every `RepoSource.writeFile` delegates here — always rejects, never
 * touches disk. Returns a rejected `Promise<never>` rather than throwing
 * synchronously so callers (and `expect(...).rejects`) see a consistent
 * async contract regardless of which `RepoSource` implementation refused.
 */
export function refuseWrite(sourceKind: string, rootPath: string, relPath: RepoRelativePath): Promise<never> {
  return Promise.reject(
    new ReadOnlyError(
      `${sourceKind} RepoSource is read-only: refused to write "${relPath}" under "${rootPath}". A RepoSource never mutates the repository under test (docs/PRD.md AR-4, docs/CONVENTIONS.md hard invariant 3).`,
    ),
  );
}

const READ_ONLY_DIR_MODE = 0o555;
const READ_ONLY_FILE_MODE = 0o444;
const WRITABLE_DIR_MODE = 0o755;
const WRITABLE_FILE_MODE = 0o644;

async function chmodTree(rootPath: string, dirMode: number, fileMode: number): Promise<void> {
  const rootStat = await lstat(rootPath);
  if (rootStat.isSymbolicLink()) {
    await rm(rootPath, { force: true });
    return;
  }
  await chmod(rootPath, rootStat.isDirectory() ? dirMode : fileMode);
  if (!rootStat.isDirectory()) {
    return;
  }
  const entries = await readdir(rootPath, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = join(rootPath, entry.name);
    const entryStat = await lstat(entryPath);
    if (entryStat.isSymbolicLink()) {
      await rm(entryPath, { force: true });
    } else if (entryStat.isDirectory()) {
      await chmodTree(entryPath, dirMode, fileMode);
    } else {
      await chmod(entryPath, fileMode);
    }
  }
}

/**
 * Recursively chmods a checked-out working copy read-only: `0o555` on
 * directories (readable/traversable, not writable — new entries can't be
 * created or removed), `0o444` on files. This is the filesystem-level
 * enforcement layer underneath the `RepoSource` API's `writeFile` refusal —
 * a tool that bypasses the `RepoSource` object entirely and shells out to
 * write inside the working copy still hits `EACCES`/`EPERM`.
 */
export async function makeTreeReadOnly(rootPath: string): Promise<void> {
  await validateRepoTree(rootPath);
  await chmodTree(rootPath, READ_ONLY_DIR_MODE, READ_ONLY_FILE_MODE);
}

/** Reverses `makeTreeReadOnly` so `dispose()` can remove the working copy (deleting entries requires a writable parent directory). */
export async function makeTreeWritable(rootPath: string): Promise<void> {
  await chmodTree(rootPath, WRITABLE_DIR_MODE, WRITABLE_FILE_MODE);
}

/** Best-effort recursive removal of a working copy: makes it writable first so `rm` can actually delete a read-only tree, then removes it. Never throws if it's already gone. */
export async function disposeWorkingCopy(rootPath: string | undefined): Promise<void> {
  if (rootPath === undefined) {
    return;
  }
  try {
    await realpath(rootPath);
  } catch {
    return; // already gone
  }
  await makeTreeWritable(rootPath);
  await rm(rootPath, { recursive: true, force: true });
}
