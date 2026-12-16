/**
 * `shallow-clone` `RepoSource` — `git clone --depth 1` from a URL (a real
 * remote, or a local `file://` remote in tests) into a read-only working
 * copy.
 *
 * Two deliberate isolation choices beyond `--depth 1`:
 *  - `-c credential.helper=` on the clone invocation itself, plus
 *    `GIT_CONFIG_NOSYSTEM`/`GIT_CONFIG_GLOBAL=/dev/null` in the child's
 *    env, so the clone never reads *or writes* any credential store — no
 *    `.git-credentials` file, no `[credential]` section in the resulting
 *    `.git/config`, and no ambient credential helper configured on the
 *    host/CI runner is consulted. A future authenticated implementation
 *    (GitHub App installation tokens, PRD §8.5) must pass a token through
 *    the URL or an in-memory askpass for a single invocation, never through
 *    a persisted credential store.
 *  - `GIT_TERMINAL_PROMPT=0` / `GIT_ASKPASS=true` so a private/unreachable
 *    remote fails fast instead of hanging on an interactive prompt.
 */
import { execFile } from 'node:child_process';
import { resolve as resolvePath } from 'node:path';
import { promisify } from 'node:util';
import { createTempWorkDir, disposeWorkingCopy, listRepoFiles, makeTreeReadOnly, pruneBlockedPaths, readRepoFile, refuseWrite } from './fs-helpers.js';
import type { BlockedPathExclusion } from './fs-helpers.js';
import type { RepoRelativePath, RepoSource } from './types.js';

const execFileAsync = promisify(execFile);

/** Injectable so tests can assert the exact argv without depending on a real `git` binary being present. Defaults to a real `git` invocation. */
export type GitRunner = (args: readonly string[], options: { readonly cwd?: string; readonly env: NodeJS.ProcessEnv }) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export const defaultGitRunner: GitRunner = async (args, options) => {
  const result = await execFileAsync('git', args as string[], { cwd: options.cwd, env: options.env });
  return { stdout: result.stdout, stderr: result.stderr };
};

export interface ShallowCloneRepoSourceConfig {
  /** Any `git clone`-able URL: `https://...`, `ssh://...`, or `file://...` (used by this module's own tests). */
  readonly url: string;
  /** Branch/tag to clone; omit for the remote's default branch. */
  readonly ref?: string;
  /** Base directory the temp working copy is created under; defaults to `os.tmpdir()`. */
  readonly workDir?: string;
  /** Extra env vars layered on top of the isolated default clone env (see module doc) — never used to smuggle a persisted credential. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function buildIsolatedGitEnv(overrides: Readonly<Record<string, string | undefined>> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    // Never prompt; never consult (or write) the ambient user/system git config's credential store.
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: 'true',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

export class ShallowCloneRepoSource implements RepoSource {
  readonly kind = 'shallow-clone' as const;

  private _rootPath: string | undefined;

  private _blockedPaths: readonly BlockedPathExclusion[] = [];

  constructor(
    private readonly config: ShallowCloneRepoSourceConfig,
    private readonly gitRunner: GitRunner = defaultGitRunner,
  ) {}

  get rootPath(): string {
    if (this._rootPath === undefined) {
      throw new Error('ShallowCloneRepoSource.rootPath read before prepare() resolved.');
    }
    return this._rootPath;
  }

  /**
   * Credential-bearing and agent-directed files removed from the working copy
   * by `pruneBlockedPaths`, with the rule that decided each. Removed rather
   * than merely hidden, because the model is handed a `Bash` tool and `cat
   * .env` never goes through `readFile` — see `blocked-paths.ts`.
   *
   * Read after `prepare()`.
   */
  get blockedPaths(): readonly BlockedPathExclusion[] {
    return this._blockedPaths;
  }


  async prepare(): Promise<void> {
    if (this._rootPath !== undefined) {
      return;
    }
    const dest = await createTempWorkDir('repo-source-clone-');
    const workDir = this.config.workDir !== undefined ? resolvePath(this.config.workDir) : undefined;

    const args = ['-c', 'credential.helper=', 'clone', '--depth', '1', '--no-tags', '--single-branch'];
    if (this.config.ref !== undefined) {
      args.push('--branch', this.config.ref);
    }
    args.push(this.config.url, dest);

    try {
      await this.gitRunner(args, { cwd: workDir, env: buildIsolatedGitEnv(this.config.env) });
      // Before the tree goes read-only: a read-only directory will not let its
      // entries be unlinked. A committed `.env` or `*.pem` arrives in a clone
      // like any other tracked file.
      this._blockedPaths = await pruneBlockedPaths(dest);
      await makeTreeReadOnly(dest);
      this._rootPath = dest;
    } catch (error) {
      await disposeWorkingCopy(dest);
      throw error;
    }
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
    this._blockedPaths = [];
  }
}
