/**
 * `local-path` `RepoSource` — checks out a directory already on local disk
 * (a sample fixture repo, a developer's local checkout) into a read-only
 * working copy. It copies rather than pointing straight at `sourcePath` so
 * `prepare()`/`dispose()` never mutate or chmod the caller's original
 * directory — only the copy this source owns.
 *
 * What it copies is the *repository*, not the directory. When `sourcePath` is
 * the root of a git work tree, the file list comes from git and honours the
 * checkout's own ignore rules; otherwise the whole directory is copied, as it
 * always was. See `prepare()` and `selectionMode` for why, and what each mode
 * costs.
 *
 * Alone among the sources, it skips symlinks instead of refusing the tree that
 * holds one, and reports what it skipped through `skippedSymlinks`.
 */
import { execFile } from 'node:child_process';
import { cp, lstat, mkdir, realpath } from 'node:fs/promises';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { promisify } from 'node:util';
import { UnsafeRepoEntryError } from './errors.js';
import { createTempWorkDir, disposeWorkingCopy, listRepoFiles, makeTreeReadOnly, pruneBlockedPaths, readRepoFile, refuseWrite, validateRepoTree } from './fs-helpers.js';
import type { BlockedPathExclusion } from './fs-helpers.js';
import type { RepoRelativePath, RepoSource } from './types.js';

const execFileAsync = promisify(execFile);

/** How many file copies are in flight at once. The work is syscall-bound, so a small pool is most of the win and an unbounded one exhausts file descriptors on a large checkout. */
const COPY_CONCURRENCY = 32;

/**
 * Runs `git` in `cwd` and resolves with its stdout. Injectable so tests can
 * drive selection — including the "git is not installed" fallback — without
 * depending on a real repository being present.
 */
export type GitFileLister = (args: readonly string[], cwd: string) => Promise<string>;

export const defaultGitFileLister: GitFileLister = async (args, cwd) => {
  const { stdout } = await execFileAsync('git', args as string[], {
    cwd,
    // The ambient global git config is deliberately *not* isolated here, unlike
    // `shallow-clone.ts`: `--exclude-standard` reads `core.excludesFile`, and
    // the developer's own ignore rules are exactly what this is asking for.
    // Prompting is still disabled so a misconfigured checkout fails rather than
    // hanging a run.
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true' },
    // The default is 1 MiB, which is roughly 30 000 paths — a real monorepo
    // exceeds it, and the failure would be a truncated file list rather than an
    // error, i.e. a snapshot silently missing files.
    maxBuffer: 256 * 1024 * 1024,
  });
  return stdout;
};

/**
 * `git-tracked` — the file list came from git: tracked files plus untracked
 * ones the checkout's ignore rules do not exclude.
 *
 * `whole-directory` — every file under `sourcePath` was copied, because it is
 * not a git work tree root (a plain fixture directory, a subdirectory of a
 * repository, an export) or because `git` could not be run at all.
 */
export type RepoSelectionMode = 'git-tracked' | 'whole-directory';

export interface LocalPathRepoSourceConfig {
  /** Absolute or relative path to the source directory to check out. Never mutated. */
  readonly sourcePath: string;
  /** Base directory the temp working copy is created under; defaults to `os.tmpdir()`. */
  readonly workDir?: string;
}

export class LocalPathRepoSource implements RepoSource {
  readonly kind = 'local-path' as const;

  private _rootPath: string | undefined;

  private _skippedSymlinks: readonly RepoRelativePath[] = [];

  private _excludedByIgnoreRules: readonly string[] = [];

  private _selectionMode: RepoSelectionMode | undefined;

  private _blockedPaths: readonly BlockedPathExclusion[] = [];

  constructor(
    private readonly config: LocalPathRepoSourceConfig,
    private readonly gitFileLister: GitFileLister = defaultGitFileLister,
  ) {}

  /**
   * Repository-relative paths left out of the working copy because they are
   * symlinks. Empty for almost every checkout, and never empty quietly — a
   * caller that ingests a tree is expected to say what was dropped, because a
   * snapshot silently missing files is the absence-rendered-as-completeness
   * this platform exists to report.
   *
   * Read after `prepare()`.
   */
  get skippedSymlinks(): readonly RepoRelativePath[] {
    return this._skippedSymlinks;
  }

  /**
   * What the checkout's own ignore rules kept out, collapsed to the shallowest
   * path that covers each exclusion — `node_modules/`, not its 15 068 files.
   * Always empty under `whole-directory` selection, which excludes nothing.
   *
   * This is the same obligation as `skippedSymlinks` and a far larger hole: an
   * ignore rule can drop a directory, and a reader who is told "the repository"
   * needs to be able to see that generated code, vendored dependencies or a
   * committed-elsewhere build output were not part of what was assessed.
   *
   * Read after `prepare()`.
   */
  get excludedByIgnoreRules(): readonly string[] {
    return this._excludedByIgnoreRules;
  }

  /**
   * Which rule produced the working copy. Worth reading before trusting a file
   * count: `whole-directory` means the ignore rules were never consulted, so
   * `node_modules`, virtualenvs and provider caches are in the snapshot and
   * anything counting "files in the repository" is counting them too.
   *
   * Read after `prepare()`.
   */
  /**
   * Credential-bearing and agent-directed files removed from the working copy
   * by `pruneBlockedPaths`, with the rule that decided each.
   *
   * Removed, not merely hidden from `listFiles()`/`readFile()`: the model is
   * handed a `Bash` tool on purpose (docs/adr/0053), and `cat .env` never goes
   * through a `RepoSource`. It is also the one exclusion here that `git`
   * cannot make for us — a `.env` the checkout ignores is already gone under
   * `git-tracked`, but `whole-directory` copies it, and #344's leak was
   * exactly that file.
   *
   * Read after `prepare()`.
   */
  get blockedPaths(): readonly BlockedPathExclusion[] {
    return this._blockedPaths;
  }

  get selectionMode(): RepoSelectionMode {
    if (this._selectionMode === undefined) {
      throw new Error('LocalPathRepoSource.selectionMode read before prepare() resolved.');
    }
    return this._selectionMode;
  }

  get rootPath(): string {
    if (this._rootPath === undefined) {
      throw new Error('LocalPathRepoSource.rootPath read before prepare() resolved.');
    }
    return this._rootPath;
  }

  async prepare(): Promise<void> {
    if (this._rootPath !== undefined) {
      return;
    }
    const dest = await createTempWorkDir('repo-source-local-', this.config.workDir);
    try {
      const sourcePath = resolvePath(this.config.sourcePath);
      // A directory is not a repository. Copying it wholesale meant a developer
      // checkout arrived with `node_modules`, `.venv`, `.git` and every
      // provider cache in it — measured at 21 657 files to obtain the 1 338
      // this repository actually contains, and 39 GB for a larger one. The cost
      // scaled with what the developer happened to have on disk rather than
      // with the product being assessed (#344).
      //
      // git already knows the answer, and the exclusion rule is then the
      // checkout's own rather than a denylist of names this file would have to
      // keep guessing at. `--cached --others --exclude-standard` is the
      // developer's working tree as they have it: committed files including
      // uncommitted edits, plus files they have created and not yet added,
      // minus whatever their ignore rules exclude.
      if (await this.#isGitWorkTreeRoot(sourcePath)) {
        await this.#copyRepository(sourcePath, dest);
        this._selectionMode = 'git-tracked';
      } else {
        await this.#copyWholeDirectory(sourcePath, dest);
        this._selectionMode = 'whole-directory';
      }
      // Before the tree goes read-only, because a read-only directory will not
      // let its entries be unlinked. Under `git-tracked` this usually removes
      // nothing — an ignored `.env` was never selected — and under
      // `whole-directory` it is the only thing standing between a copied
      // credential file and a `cat` (#344).
      this._blockedPaths = await pruneBlockedPaths(dest);
      // Validates the destination with the default that refuses. Not redundant
      // in either mode: this is what catches a symlink the selection let
      // through, and it is the check every other source relies on.
      await makeTreeReadOnly(dest);
      this._rootPath = dest;
    } catch (error) {
      await disposeWorkingCopy(dest);
      throw error;
    }
  }

  /**
   * True only when `sourcePath` is the *root* of a work tree. A subdirectory of
   * one answers with its enclosing repository's toplevel, and treating that as
   * a match would select the parent repository's whole file list for a
   * directory that is a fraction of it — `testdata/fixture-repo` is exactly
   * that shape.
   *
   * Any failure means "not a git work tree" — no repository, a bare repo, or no
   * `git` binary at all. The fallback is the previous whole-directory copy,
   * which is correct but expensive, so `selectionMode` reports which ran.
   */
  async #isGitWorkTreeRoot(sourcePath: string): Promise<boolean> {
    try {
      const toplevel = (await this.gitFileLister(['rev-parse', '--show-toplevel'], sourcePath)).trim();
      if (toplevel === '') {
        return false;
      }
      return (await realpath(toplevel)) === (await realpath(sourcePath));
    } catch {
      return false;
    }
  }

  async #copyRepository(sourcePath: string, dest: string): Promise<void> {
    const selected = splitNulPaths(
      await this.gitFileLister(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], sourcePath),
    );
    // `--directory` collapses a wholly-ignored directory to one entry, which is
    // both the readable report and the only affordable one: enumerating every
    // ignored file would walk the tree this whole change exists to avoid.
    const excluded = splitNulPaths(
      await this.gitFileLister(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory'], sourcePath),
    );

    const skippedSymlinks: RepoRelativePath[] = [];
    const files: string[] = [];
    for (const relPath of selected) {
      // git emits repository-relative paths and never `..`, but the working
      // copy's boundary is not something to take on trust from a subprocess.
      if (relPath.startsWith('/') || relPath.split('/').includes('..')) {
        throw new UnsafeRepoEntryError(relPath, 'path-escapes-repository-root');
      }
      const entryStat = await lstat(join(sourcePath, relPath));
      if (entryStat.isSymbolicLink()) {
        skippedSymlinks.push(relPath);
        continue;
      }
      if (!entryStat.isFile()) {
        throw new UnsafeRepoEntryError(relPath, 'non-regular-file');
      }
      if (entryStat.nlink > 1) {
        throw new UnsafeRepoEntryError(relPath, 'hard-link');
      }
      files.push(relPath);
    }

    // Directories first, deduplicated, so the copies below never race to create
    // the same parent.
    const parents = new Set(files.map((relPath) => dirname(relPath)).filter((dir) => dir !== '.'));
    for (const dir of [...parents].sort()) {
      await mkdir(join(dest, dir), { recursive: true });
    }
    await mapWithConcurrency(files, COPY_CONCURRENCY, async (relPath) => {
      await cp(join(sourcePath, relPath), join(dest, relPath), { dereference: false, errorOnExist: false });
    });

    this._skippedSymlinks = skippedSymlinks;
    this._excludedByIgnoreRules = excluded;
  }

  /**
   * The pre-#344 behaviour, kept for every source that is not a git work tree
   * root. Symlinks are skipped here and refused everywhere else, and #337 is
   * why: one `app-store/.venv/bin/python` voided the snapshot for an entire
   * repository, and so does every `node_modules/.bin/*` entry in any checkout
   * someone has installed dependencies in.
   *
   * Skipping is not a weaker rule than refusing. The escape being guarded
   * against is *following* a link out of the snapshot, and an entry that is
   * never copied is never followed. What skipping costs is completeness, which
   * is why the paths are kept and exposed rather than dropped.
   */
  async #copyWholeDirectory(sourcePath: string, dest: string): Promise<void> {
    const validation = await validateRepoTree(sourcePath, { symlinks: 'skip' });
    await cp(sourcePath, dest, {
      recursive: true,
      filter: async (src) => !(await lstat(src)).isSymbolicLink(),
    });
    this._skippedSymlinks = validation.skippedSymlinks;
    this._excludedByIgnoreRules = [];
  }

  async listFiles(): Promise<readonly RepoRelativePath[]> {
    return listRepoFiles(this.rootPath);
  }

  async readFile(relPath: RepoRelativePath): Promise<string> {
    return readRepoFile(this.rootPath, relPath);
  }

  /**
   * Always rejects with `ReadOnlyError` — including before `prepare()` has
   * resolved. Reads `this._rootPath` directly rather than the `rootPath`
   * getter, which throws synchronously when unprepared; a write attempt
   * must reject the same way regardless of lifecycle state, never throw.
   */
  writeFile(relPath: RepoRelativePath, _contents: string): Promise<never> {
    return refuseWrite(this.kind, this._rootPath ?? '<not prepared>', relPath);
  }

  async dispose(): Promise<void> {
    await disposeWorkingCopy(this._rootPath);
    this._rootPath = undefined;
    this._skippedSymlinks = [];
    this._excludedByIgnoreRules = [];
    this._blockedPaths = [];
    this._selectionMode = undefined;
  }
}

/** Splits `git ls-files -z` output. NUL-separated because a path may legally contain a newline. */
function splitNulPaths(stdout: string): readonly string[] {
  return stdout.split('\0').filter((entry) => entry !== '');
}

async function mapWithConcurrency<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let index = next++; index < items.length; index = next++) {
      const item = items[index];
      if (item !== undefined) {
        await run(item);
      }
    }
  });
  await Promise.all(workers);
}
