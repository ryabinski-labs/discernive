import { execFile } from 'node:child_process';
import { cp, mkdtemp, readFile as fsReadFile, readdir, rm, writeFile as fsWriteFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { BlockedPathError, ReadOnlyError } from './errors.js';
import type { GitRunner } from './shallow-clone.js';
import { ShallowCloneRepoSource } from './shallow-clone.js';

// uid 0 ignores mode bits, so "a real write is refused" cannot hold for a root
// process — see the fuller note in ./local-path.test.ts, which covers the same
// guarantee and what keeps it real in production.
const RUNNING_AS_ROOT = process.getuid?.() === 0;

const execFileAsync = promisify(execFile);
const FIXTURE_REPO = fileURLToPath(new URL('./testdata/fixture-repo/', import.meta.url));

/** GIT_AUTHOR_ and GIT_COMMITTER_ env vars only — this is setup for a local test fixture remote, not the isolation under test (that is asserted against the clone, below). */
const GIT_TEST_IDENTITY = {
  GIT_AUTHOR_NAME: 'RepoSource Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'RepoSource Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};

/**
 * Builds a local git repository (two commits) seeded from `testdata/fixture-repo`
 * so tests can `git clone --depth 1` it via a `file://` URL with no network
 * access and no dependency on a real remote.
 */
async function createFixtureGitRemote(): Promise<{ readonly dir: string; readonly url: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'repo-source-remote-'));
  const env = { ...process.env, ...GIT_TEST_IDENTITY };

  await execFileAsync('git', ['init', '-q', '-b', 'main', dir], { env });
  await fsWriteFile(join(dir, 'README.md'), '# seed commit\n');
  await execFileAsync('git', ['-C', dir, 'add', '-A'], { env });
  await execFileAsync('git', ['-C', dir, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'seed commit'], { env });

  await cp(FIXTURE_REPO, dir, { recursive: true });
  await execFileAsync('git', ['-C', dir, 'add', '-A'], { env });
  await execFileAsync('git', ['-C', dir, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'fixture-repo contents'], { env });

  return { dir, url: `file://${dir}` };
}

describe('ShallowCloneRepoSource', () => {
  let remote: { readonly dir: string; readonly url: string } | undefined;
  let source: ShallowCloneRepoSource | undefined;

  beforeAll(async () => {
    remote = await createFixtureGitRemote();
  });

  afterAll(async () => {
    if (remote !== undefined) {
      await rm(remote.dir, { recursive: true, force: true });
    }
  });

  afterEach(async () => {
    await source?.dispose();
    source = undefined;
  });

  it('reports kind "shallow-clone"', () => {
    source = new ShallowCloneRepoSource({ url: remote?.url ?? '' });
    expect(source.kind).toBe('shallow-clone');
  });

  it('writeFile() called before prepare() still rejects with ReadOnlyError, not a bare synchronous throw (AC2)', async () => {
    source = new ShallowCloneRepoSource({ url: remote?.url ?? '' });

    // The call itself must not throw synchronously — a caller must be able
    // to `await`/`.catch()` the result uniformly regardless of lifecycle
    // state. Capture the promise inside a try/catch (rather than passing
    // an unawaited call to `.not.toThrow()`, which would leave this same
    // rejection unhandled) so a regression back to a synchronous throw
    // fails loudly instead of producing an unhandled rejection warning.
    let threwSynchronously = false;
    let result: Promise<never> | undefined;
    try {
      result = source.writeFile('README.md', 'pwned');
    } catch {
      threwSynchronously = true;
    }
    expect(threwSynchronously).toBe(false);
    await expect(result).rejects.toBeInstanceOf(ReadOnlyError);

    source = undefined; // never prepared; nothing to dispose
  });

  it('passes --depth 1 and disables the credential helper to the git runner', async () => {
    const calls: { args: readonly string[] }[] = [];
    const fakeGitRunner: GitRunner = (args) => {
      calls.push({ args });
      return Promise.resolve({ stdout: '', stderr: '' });
    };
    source = new ShallowCloneRepoSource({ url: 'https://example.invalid/repo.git' }, fakeGitRunner);

    // The fake runner never actually creates the clone dir; prepare() then
    // fails at makeTreeReadOnly, which is fine — we only need the argv it
    // was called with, already captured by then.
    await source.prepare().catch(() => undefined);

    expect(calls).toHaveLength(1);
    const args = calls[0]?.args ?? [];
    expect(args).toContain('--depth');
    expect(args[args.indexOf('--depth') + 1]).toBe('1');
    expect(args).toContain('-c');
    expect(args).toContain('credential.helper=');
    expect(args).toContain('clone');
    source = undefined; // dispose() would try (and fail) to touch the never-created dir
  });

  describe('against a local fixture remote', () => {
    async function prepared(): Promise<ShallowCloneRepoSource> {
      source = new ShallowCloneRepoSource({ url: remote?.url ?? '' });
      await source.prepare();
      return source;
    }

    it('clones at depth 1: exactly one commit is present even though the remote has two', async () => {
      const repo = await prepared();
      const { stdout } = await execFileAsync('git', ['-C', repo.rootPath, 'log', '--oneline']);
      expect(stdout.trim().split('\n').filter(Boolean)).toHaveLength(1);
      // `.git/shallow` is git's own marker for a depth-limited clone.
      const gitDirEntries = await readdir(join(repo.rootPath, '.git'));
      expect(gitDirEntries).toContain('shallow');
    });

    it('writes no credential to disk: no .git-credentials file, no "credential" section in the clone\'s git config', async () => {
      const repo = await prepared();
      const gitDirEntries = await readdir(join(repo.rootPath, '.git'));
      expect(gitDirEntries).not.toContain('.git-credentials');

      const config = await fsReadFile(join(repo.rootPath, '.git', 'config'), 'utf8');
      expect(config.toLowerCase()).not.toContain('credential');
    });

    it('lists ordinary files but neither .claude/settings.json nor CLAUDE.md', async () => {
      const repo = await prepared();
      const files = await repo.listFiles();
      expect(files).toContain('README.md');
      expect(files).toContain('src/index.ts');
      expect(files).not.toContain('.claude/settings.json');
      expect(files).not.toContain('CLAUDE.md');
      expect(files.some((f) => f.includes('.claude'))).toBe(false);
    });

    it('readFile on a blocked path throws BlockedPathError naming the rule', async () => {
      const repo = await prepared();
      await expect(repo.readFile('.claude/settings.json')).rejects.toBeInstanceOf(BlockedPathError);
      await expect(repo.readFile('CLAUDE.md')).rejects.toBeInstanceOf(BlockedPathError);
    });

    it('readFile of a nonexistent path under .claude/ still throws BlockedPathError, not ENOENT', async () => {
      const repo = await prepared();
      const error = await repo.readFile('.claude/does-not-exist.json').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BlockedPathError);
      expect((error as BlockedPathError).rule).toBe('no-dot-claude-dir');
    });

    // Split from the fs-level assertion below: this half is the source's own
    // refusal and holds for any uid, so it must keep running even where the
    // mode-bit half cannot.
    it('writeFile throws ReadOnlyError', async () => {
      const repo = await prepared();
      await expect(repo.writeFile('README.md', 'pwned')).rejects.toBeInstanceOf(ReadOnlyError);
    });

    it.skipIf(RUNNING_AS_ROOT)('the checked-out clone is actually chmodded read-only: a real fs write fails', async () => {
      const repo = await prepared();
      await expect(fsWriteFile(join(repo.rootPath, 'README.md'), 'pwned')).rejects.toThrow(/EACCES|EPERM/);
      await expect(fsWriteFile(join(repo.rootPath, 'new-file.txt'), 'pwned')).rejects.toThrow(/EACCES|EPERM/);
    });

    it('dispose() removes the working copy', async () => {
      const repo = await prepared();
      const root = repo.rootPath;
      await repo.dispose();
      expect(() => repo.rootPath).toThrow(/prepare/);
      await expect(fsReadFile(join(root, 'README.md'), 'utf8')).rejects.toThrow();
      source = undefined;
    });
  });
});
