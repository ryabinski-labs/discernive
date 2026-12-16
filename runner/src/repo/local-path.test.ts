import { execFile } from 'node:child_process';
import { link, mkdir, mkdtemp, readdir, rm, symlink, writeFile as fsWriteFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { BlockedPathError, ReadOnlyError, UnsafeRepoEntryError } from './errors.js';
import { LocalPathRepoSource } from './local-path.js';

const execFileAsync = promisify(execFile);

/** GIT_AUTHOR_/GIT_COMMITTER_ only — setup for a local fixture checkout, not the behaviour under test. */
const GIT_TEST_IDENTITY = {
  GIT_AUTHOR_NAME: 'RepoSource Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'RepoSource Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};

/**
 * A developer's checkout in the shape that made #344 expensive: one committed
 * file, an ignored dependency directory, an ignored secret, an untracked file
 * they have not added yet, and an uncommitted edit to a tracked file.
 */
async function createGitCheckout(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'repo-source-git-checkout-'));
  const env = { ...process.env, ...GIT_TEST_IDENTITY };

  await fsWriteFile(join(dir, '.gitignore'), 'node_modules/\nsecret.env\n');
  await fsWriteFile(join(dir, 'README.md'), '# committed\n');
  await mkdir(join(dir, 'src'), { recursive: true });
  await fsWriteFile(join(dir, 'src', 'index.ts'), 'export const committed = true;\n');

  await execFileAsync('git', ['init', '-q', '-b', 'main', dir], { env });
  await execFileAsync('git', ['-C', dir, 'add', '-A'], { env });
  await execFileAsync('git', ['-C', dir, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'seed'], { env });

  // Everything below lands *after* the commit, which is the point: this is a
  // working tree, not a ref.
  await mkdir(join(dir, 'node_modules', 'left-pad'), { recursive: true });
  await fsWriteFile(join(dir, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;\n');
  await fsWriteFile(join(dir, 'secret.env'), 'TOKEN=nope\n');
  await fsWriteFile(join(dir, 'src', 'untracked.ts'), 'export const brandNew = true;\n');
  await fsWriteFile(join(dir, 'README.md'), '# committed, then edited\n');

  return dir;
}

const FIXTURE_REPO = fileURLToPath(new URL('./testdata/fixture-repo/', import.meta.url));

// The working copy is made read-only with mode bits, and uid 0 ignores mode
// bits: root may write a 0444 file. So the assertion that a real fs write is
// refused is only meaningful for a non-root process, and CI's self-hosted pool
// runs each job as root inside a container — where this test failed with
// "promise resolved undefined instead of rejecting", reporting the kernel's
// behaviour rather than a defect in the code under test.
//
// Skipping it there does not quietly drop the guarantee. What makes the guard
// real in production is that nothing execs the runner as root:
// runner/Dockerfile and backend/cmd/dispatcher/Dockerfile both end on
// `USER node`, asserted by tests/runner_scaffold.bats and
// tests/production_deployment_artifacts.bats. Those run on every CI job,
// including as root.
const RUNNING_AS_ROOT = process.getuid?.() === 0;

describe('LocalPathRepoSource', () => {
  let source: LocalPathRepoSource | undefined;

  afterEach(async () => {
    await source?.dispose();
    source = undefined;
  });

  it('reports kind "local-path"', () => {
    source = new LocalPathRepoSource({ sourcePath: FIXTURE_REPO });
    expect(source.kind).toBe('local-path');
  });

  it('rootPath throws before prepare() resolves', () => {
    source = new LocalPathRepoSource({ sourcePath: FIXTURE_REPO });
    expect(() => source?.rootPath).toThrow(/prepare/);
  });

  it('writeFile() called before prepare() still rejects with ReadOnlyError, not a bare synchronous throw (AC2)', async () => {
    source = new LocalPathRepoSource({ sourcePath: FIXTURE_REPO });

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

  it('skips a symlinked entry, reports it, and never reads what it pointed at (#337)', async () => {
    // What this replaced: the same fixture asserting that `prepare()` rejects.
    // It did, and that refusal is why the documented local path could not ingest
    // any checkout with a virtualenv or an installed `node_modules` — one
    // `app-store/.venv/bin/python` voided an entire repository. The escape being
    // guarded against is *following* the link, and a skipped entry is never
    // followed, so the guarantee below is the one that mattered: the outside
    // file's content must not appear anywhere in the working copy.
    const sourceDir = await mkdtemp(join(tmpdir(), 'repo-source-unsafe-source-'));
    const outsideDir = await mkdtemp(join(tmpdir(), 'repo-source-unsafe-outside-'));
    try {
      await fsWriteFile(join(outsideDir, 'secret.txt'), 'not source content');
      await fsWriteFile(join(sourceDir, 'README.md'), '# real content');
      await symlink(join(outsideDir, 'secret.txt'), join(sourceDir, 'escape.txt'));
      source = new LocalPathRepoSource({ sourcePath: sourceDir });

      await source.prepare();

      // The rest of the repository came through.
      expect(await source.listFiles()).toEqual(['README.md']);
      expect(await source.readFile('README.md')).toBe('# real content');
      // The link did not, and did not arrive resolved either.
      await expect(source.readFile('escape.txt')).rejects.toThrow();
      expect(await readdir(source.rootPath)).toEqual(['README.md']);
      // And the drop is stated rather than silent.
      expect(source.skippedSymlinks).toEqual(['escape.txt']);
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('does not descend into a symlinked directory, however much is inside it', async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), 'repo-source-linkdir-source-'));
    const outsideDir = await mkdtemp(join(tmpdir(), 'repo-source-linkdir-outside-'));
    try {
      await fsWriteFile(join(outsideDir, 'secret.txt'), 'not source content');
      await fsWriteFile(join(sourceDir, 'app.ts'), 'export {};');
      await symlink(outsideDir, join(sourceDir, 'linked'));
      source = new LocalPathRepoSource({ sourcePath: sourceDir });

      await source.prepare();

      // One entry recorded, not the tree behind it: the walk stops at the link
      // rather than resolving it and copying whatever it addressed.
      expect(source.skippedSymlinks).toEqual(['linked']);
      expect(await source.listFiles()).toEqual(['app.ts']);
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('reports nothing skipped for the ordinary checkout that has no symlinks', async () => {
    // So a caller can tell "nothing was dropped" from "the field is always
    // empty" — an always-empty report is one that measures nothing.
    const sourceDir = await mkdtemp(join(tmpdir(), 'repo-source-clean-source-'));
    try {
      await fsWriteFile(join(sourceDir, 'README.md'), '# clean');
      source = new LocalPathRepoSource({ sourcePath: sourceDir });

      await source.prepare();

      expect(source.skippedSymlinks).toEqual([]);
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  });

  it('rejects a hard-linked repository entry', async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), 'repo-source-hard-link-source-'));
    const outsideDir = await mkdtemp(join(tmpdir(), 'repo-source-hard-link-outside-'));
    try {
      const outsideFile = join(outsideDir, 'shared.txt');
      await fsWriteFile(outsideFile, 'not source content');
      await link(outsideFile, join(sourceDir, 'shared.txt'));
      source = new LocalPathRepoSource({ sourcePath: sourceDir });

      await expect(source.prepare()).rejects.toBeInstanceOf(UnsafeRepoEntryError);
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  describe('after prepare()', () => {
    async function prepared(): Promise<LocalPathRepoSource> {
      source = new LocalPathRepoSource({ sourcePath: FIXTURE_REPO });
      await source.prepare();
      return source;
    }

    it('lists ordinary files but neither .claude/settings.json nor CLAUDE.md, at root or nested', async () => {
      const repo = await prepared();
      const files = await repo.listFiles();

      expect(files).toContain('README.md');
      expect(files).toContain('src/index.ts');

      expect(files).not.toContain('.claude/settings.json');
      expect(files).not.toContain('CLAUDE.md');
      expect(files).not.toContain('src/nested/CLAUDE.md');
      expect(files.some((f) => f.includes('.claude'))).toBe(false);
      expect(files.some((f) => f.endsWith('CLAUDE.md'))).toBe(false);
    });

    it('readFile of an ordinary file returns its contents', async () => {
      const repo = await prepared();
      const contents = await repo.readFile('README.md');
      expect(contents).toContain('fixture-repo');
    });

    it('readFile(".claude/settings.json") throws BlockedPathError naming the rule', async () => {
      const repo = await prepared();
      const error = await repo.readFile('.claude/settings.json').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BlockedPathError);
      expect((error as BlockedPathError).rule).toBe('no-dot-claude-dir');
      expect((error as Error).message).toContain('no-dot-claude-dir');
    });

    it('readFile("CLAUDE.md") throws BlockedPathError naming the rule', async () => {
      const repo = await prepared();
      const error = await repo.readFile('CLAUDE.md').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BlockedPathError);
      expect((error as BlockedPathError).rule).toBe('no-claude-md');
      expect((error as Error).message).toContain('no-claude-md');
    });

    it('readFile of a nested CLAUDE.md also throws BlockedPathError', async () => {
      const repo = await prepared();
      await expect(repo.readFile('src/nested/CLAUDE.md')).rejects.toBeInstanceOf(BlockedPathError);
    });

    it('readFile of a nonexistent path under .claude/ still throws BlockedPathError, not ENOENT — the block check runs before the file is ever looked up on disk', async () => {
      const repo = await prepared();
      const error = await repo.readFile('.claude/does-not-exist.json').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BlockedPathError);
      expect((error as BlockedPathError).rule).toBe('no-dot-claude-dir');
    });

    it('readFile refuses a path that traverses outside the working copy root, rather than silently resolving it', async () => {
      const repo = await prepared();
      await expect(repo.readFile('../../../../etc/passwd')).rejects.toThrow();
    });

    it('writeFile always throws ReadOnlyError, never touching disk', async () => {
      const repo = await prepared();
      await expect(repo.writeFile('README.md', 'pwned')).rejects.toBeInstanceOf(ReadOnlyError);
      const contents = await repo.readFile('README.md');
      expect(contents).not.toContain('pwned');
    });

    it.skipIf(RUNNING_AS_ROOT)('the checked-out working copy is actually chmodded read-only: a real fs write fails', async () => {
      const repo = await prepared();
      await expect(fsWriteFile(join(repo.rootPath, 'README.md'), 'pwned')).rejects.toThrow(/EACCES|EPERM/);
      await expect(fsWriteFile(join(repo.rootPath, 'new-file.txt'), 'pwned')).rejects.toThrow(/EACCES|EPERM/);
    });

    it('prepare() is idempotent — a second call is a no-op, same rootPath', async () => {
      const repo = await prepared();
      const firstRoot = repo.rootPath;
      await repo.prepare();
      expect(repo.rootPath).toBe(firstRoot);
    });

    it('dispose() removes the working copy and rootPath throws again after', async () => {
      const repo = await prepared();
      const root = repo.rootPath;
      await repo.dispose();
      expect(() => repo.rootPath).toThrow(/prepare/);
      await expect(fsWriteFile(join(root, 'probe.txt'), 'x')).rejects.toThrow();
      source = undefined;
    });
  });

  describe('copies the repository, not the directory (#344)', () => {
    let checkout: string | undefined;

    afterEach(async () => {
      if (checkout !== undefined) {
        await rm(checkout, { recursive: true, force: true });
        checkout = undefined;
      }
    });

    it('leaves out what the checkout ignores, and keeps what it does not', async () => {
      // The assertion is on *what is copied*, never on how long copying took —
      // a timing assertion would pass or fail on the machine rather than on the
      // rule.
      checkout = await createGitCheckout();
      source = new LocalPathRepoSource({ sourcePath: checkout });

      await source.prepare();
      const files = await source.listFiles();

      expect(source.selectionMode).toBe('git-tracked');
      // Committed content is there...
      expect(files).toContain('README.md');
      expect(files).toContain('src/index.ts');
      // ...and so is a file the developer created but has not added, because a
      // local checkout is offered precisely so uncommitted work can be assessed.
      expect(files).toContain('src/untracked.ts');
      // What their own ignore rules exclude is not.
      expect(files.some((f) => f.startsWith('node_modules/'))).toBe(false);
      expect(files).not.toContain('secret.env');
    });

    it('copies a tracked file as it is on disk, not as it was committed', async () => {
      checkout = await createGitCheckout();
      source = new LocalPathRepoSource({ sourcePath: checkout });

      await source.prepare();

      expect(await source.readFile('README.md')).toBe('# committed, then edited\n');
    });

    it('states what the ignore rules excluded, collapsed to the directory', async () => {
      // An ignore rule is a much bigger hole than a symlink, so it is reported
      // the same way — and collapsed, because enumerating every ignored file
      // would walk the tree this change exists to avoid.
      checkout = await createGitCheckout();
      source = new LocalPathRepoSource({ sourcePath: checkout });

      await source.prepare();

      expect([...source.excludedByIgnoreRules].sort()).toEqual(['node_modules/', 'secret.env']);
    });

    it('reports nothing excluded for a checkout that ignores nothing', async () => {
      // So a caller can tell "nothing was dropped" from "the field is always
      // empty" — an always-empty report is one that measures nothing.
      const dir = await mkdtemp(join(tmpdir(), 'repo-source-git-clean-'));
      checkout = dir;
      const env = { ...process.env, ...GIT_TEST_IDENTITY };
      await fsWriteFile(join(dir, 'README.md'), '# clean\n');
      await execFileAsync('git', ['init', '-q', '-b', 'main', dir], { env });
      await execFileAsync('git', ['-C', dir, 'add', '-A'], { env });
      await execFileAsync('git', ['-C', dir, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'seed'], { env });
      source = new LocalPathRepoSource({ sourcePath: dir });

      await source.prepare();

      expect(source.excludedByIgnoreRules).toEqual([]);
      expect(source.skippedSymlinks).toEqual([]);
    });

    it('does not copy .git — the history is the bulk of a real checkout and nothing can read it anyway', async () => {
      checkout = await createGitCheckout();
      source = new LocalPathRepoSource({ sourcePath: checkout });

      await source.prepare();

      expect(await readdir(source.rootPath)).not.toContain('.git');
    });

    it('skips a symlink and reports it, the same as the whole-directory path', async () => {
      checkout = await createGitCheckout();
      const outsideDir = await mkdtemp(join(tmpdir(), 'repo-source-git-outside-'));
      try {
        await fsWriteFile(join(outsideDir, 'secret.txt'), 'not source content');
        await symlink(join(outsideDir, 'secret.txt'), join(checkout, 'escape.txt'));
        source = new LocalPathRepoSource({ sourcePath: checkout });

        await source.prepare();

        // git lists the link (it is an untracked, unignored entry); the copy
        // must still not follow it.
        expect(source.skippedSymlinks).toEqual(['escape.txt']);
        expect(await source.listFiles()).not.toContain('escape.txt');
      } finally {
        await rm(outsideDir, { recursive: true, force: true });
      }
    });

    it('rejects a hard-linked entry, the same as the whole-directory path', async () => {
      checkout = await createGitCheckout();
      const outsideDir = await mkdtemp(join(tmpdir(), 'repo-source-git-hardlink-'));
      try {
        const outsideFile = join(outsideDir, 'shared.txt');
        await fsWriteFile(outsideFile, 'not source content');
        await link(outsideFile, join(checkout, 'shared.txt'));
        source = new LocalPathRepoSource({ sourcePath: checkout });

        await expect(source.prepare()).rejects.toBeInstanceOf(UnsafeRepoEntryError);
        source = undefined; // prepare() disposed its own temp dir
      } finally {
        await rm(outsideDir, { recursive: true, force: true });
      }
    });

    it('treats a subdirectory of a repository as a plain directory, not as that repository', async () => {
      // The trap: `rev-parse --show-toplevel` from a subdirectory answers with
      // the *enclosing* repository, so a naive check would select this whole
      // repository's file list for a fixture that is a handful of files.
      source = new LocalPathRepoSource({ sourcePath: FIXTURE_REPO });

      await source.prepare();

      expect(source.selectionMode).toBe('whole-directory');
      expect(await source.listFiles()).toContain('src/index.ts');
      expect(source.excludedByIgnoreRules).toEqual([]);
    });

    it('falls back to copying the whole directory when git cannot be run at all', async () => {
      // A missing git binary must not turn into an empty or partial snapshot.
      // It costs the exclusions, which is why selectionMode says so.
      checkout = await createGitCheckout();
      source = new LocalPathRepoSource({ sourcePath: checkout }, () => Promise.reject(new Error('spawn git ENOENT')));

      await source.prepare();
      const files = await source.listFiles();

      expect(source.selectionMode).toBe('whole-directory');
      expect(files).toContain('README.md');
      // Nothing was excluded, and the field does not claim otherwise.
      expect(files).toContain('node_modules/left-pad/index.js');
      expect(source.excludedByIgnoreRules).toEqual([]);
    });

    it('a gitignored secret never reaches the working copy', async () => {
      // Not only a size problem: under the whole-directory copy a gitignored
      // `.env` was copied in and `readFile('.env')` handed its contents back
      // to whatever was reading the repository. Excluding it here is the
      // checkout's own rule, which is the point — the developer already said
      // this is not part of the repository. `blocked-paths.ts` is the second,
      // independent answer for the copy that has no checkout to ask.
      checkout = await createGitCheckout();
      source = new LocalPathRepoSource({ sourcePath: checkout });

      await source.prepare();

      expect(await source.listFiles()).not.toContain('secret.env');
      await expect(source.readFile('secret.env')).rejects.toThrow();
      expect(source.excludedByIgnoreRules).toContain('secret.env');
    });

    it('selectionMode throws before prepare() resolves', () => {
      source = new LocalPathRepoSource({ sourcePath: FIXTURE_REPO });
      expect(() => source?.selectionMode).toThrow(/prepare/);
      source = undefined;
    });
  });

  /**
   * The half of #344 that the git file list does not cover. `git-tracked` mode
   * asks the checkout what belongs to the repository, and an ignored `.env` is
   * already gone. `whole-directory` mode has nothing to ask — a plain fixture
   * directory, a subdirectory of a repo, or a machine with no git — and it is
   * the mode that copied the `.env` holding a live `GITHUB_PAT`.
   */
  describe('credential-bearing files under a whole-directory copy', () => {
    let plainDir: string | undefined;

    afterEach(async () => {
      if (plainDir !== undefined) {
        await rm(plainDir, { recursive: true, force: true });
        plainDir = undefined;
      }
    });

    async function createPlainDirectory(): Promise<string> {
      // Deliberately not a git work tree, so `prepare()` takes the
      // whole-directory path.
      const dir = await mkdtemp(join(tmpdir(), 'repo-source-plain-'));
      await fsWriteFile(join(dir, 'README.md'), '# product\n');
      await fsWriteFile(join(dir, '.env'), 'GITHUB_PAT=ghp_live\n');
      await fsWriteFile(join(dir, '.env.example'), 'GITHUB_PAT=\n');
      await fsWriteFile(join(dir, '.npmrc'), '//registry.npmjs.org/:_authToken=npm_live\n');
      await mkdir(join(dir, 'config'), { recursive: true });
      await fsWriteFile(join(dir, 'config', 'server.key'), '-----BEGIN PRIVATE KEY-----\n');
      await fsWriteFile(join(dir, 'config', 'server.key.pub'), 'ssh-ed25519 AAAA\n');
      return dir;
    }

    it('removes them from the working copy entirely, not just from listFiles()', async () => {
      // The distinction this asserts: the platform hands the model a `Bash`
      // tool on purpose, and `cat .env` never goes through `readFile`. A
      // filtered listing over a file that is still on disk is not a block.
      plainDir = await createPlainDirectory();
      source = new LocalPathRepoSource({ sourcePath: plainDir });

      await source.prepare();

      expect(source.selectionMode).toBe('whole-directory');
      expect(await readdir(source.rootPath)).toEqual(expect.not.arrayContaining(['.env', '.npmrc']));
      await expect(readdir(join(source.rootPath, 'config'))).resolves.toEqual(['server.key.pub']);
    });

    it('names each removal and the rule that decided it', async () => {
      plainDir = await createPlainDirectory();
      source = new LocalPathRepoSource({ sourcePath: plainDir });

      await source.prepare();

      expect(source.blockedPaths).toEqual([
        { path: '.env', rule: 'no-dotenv-values' },
        { path: '.npmrc', rule: 'no-credential-store' },
        { path: 'config/server.key', rule: 'no-private-key-material' },
      ]);
    });

    it('keeps .env.example and the public key — a placeholder and a public key are not secrets', async () => {
      // `phases/comprehension.ts` asks for `.env.example` by name at digest
      // tier 5. A rule that took it would cost the digest its clearest
      // statement of the product's configuration surface.
      plainDir = await createPlainDirectory();
      source = new LocalPathRepoSource({ sourcePath: plainDir });

      await source.prepare();

      expect(await source.listFiles()).toEqual(['.env.example', 'README.md', 'config/server.key.pub']);
      await expect(source.readFile('.env.example')).resolves.toBe('GITHUB_PAT=\n');
    });

    it('never touches the caller\'s own directory', async () => {
      // The removal happens inside a temp copy this source created. If it ever
      // ran against `sourcePath`, a run would delete a developer's real `.env`.
      plainDir = await createPlainDirectory();
      source = new LocalPathRepoSource({ sourcePath: plainDir });

      await source.prepare();
      await source.dispose();
      source = undefined;

      expect((await readdir(plainDir)).sort()).toEqual(['.env', '.env.example', '.npmrc', 'README.md', 'config']);
    });
  });
});
