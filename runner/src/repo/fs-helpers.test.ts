import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BlockedPathError, UnsafeRepoEntryError } from './errors.js';
import { listRepoFiles, listRepoFilesWithExclusions, pruneBlockedPaths, readRepoFile, validateRepoTree } from './fs-helpers.js';

/**
 * #337 gave `./local-path.ts` a way to skip symlinks instead of refusing the
 * tree that holds one. Every other `RepoSource` still refuses, through the
 * default — and nothing asserted that before, which is what would let a later
 * edit weaken all of them at once and pass.
 */
describe('validateRepoTree', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function tree(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'validate-repo-tree-'));
    dirs.push(dir);
    return dir;
  }

  it('refuses a symlink by default, naming the entry', async () => {
    const root = await tree();
    const outside = await tree();
    await writeFile(join(outside, 'secret.txt'), 'not source content');
    await symlink(join(outside, 'secret.txt'), join(root, 'nested-escape.txt'));

    await expect(validateRepoTree(root)).rejects.toBeInstanceOf(UnsafeRepoEntryError);
    await expect(validateRepoTree(root)).rejects.toThrow('nested-escape.txt');
  });

  it('skips one only when asked, and reports its repository-relative path', async () => {
    const root = await tree();
    const outside = await tree();
    await writeFile(join(root, 'keep.txt'), 'kept');
    await symlink(join(outside), join(root, 'linked'));

    await expect(validateRepoTree(root, { symlinks: 'skip' })).resolves.toEqual({
      skippedSymlinks: ['linked'],
    });
  });

  it('still refuses a hard link when symlinks are being skipped', async () => {
    // The two are refused for different reasons, and only one of them was
    // relaxed: a hard link shares an inode with a file outside the snapshot, so
    // the copy carries the outside file itself rather than a pointer to it.
    const root = await tree();
    const outside = await tree();
    const shared = join(outside, 'shared.txt');
    await writeFile(shared, 'not source content');
    await link(shared, join(root, 'shared.txt'));

    await expect(validateRepoTree(root, { symlinks: 'skip' })).rejects.toBeInstanceOf(UnsafeRepoEntryError);
  });

  it('reports an empty skip list for a clean tree, so an empty list means something', async () => {
    const root = await tree();
    await writeFile(join(root, 'README.md'), '# clean');

    await expect(validateRepoTree(root, { symlinks: 'skip' })).resolves.toEqual({ skippedSymlinks: [] });
    await expect(validateRepoTree(root)).resolves.toEqual({ skippedSymlinks: [] });
  });
});

/**
 * The listing side of the blocked-path rules. `readRepoFile` already refused a
 * blocked path loudly; the walk dropped one silently, which is the shape of
 * absence this platform exists to report — so it now returns what it left out.
 */
describe('listRepoFilesWithExclusions', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function repoWith(files: Record<string, string>): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'list-repo-files-'));
    dirs.push(root);
    for (const [relPath, contents] of Object.entries(files)) {
      const slash = relPath.lastIndexOf('/');
      if (slash !== -1) {
        await mkdir(join(root, relPath.slice(0, slash)), { recursive: true });
      }
      await writeFile(join(root, relPath), contents);
    }
    return root;
  }

  it('leaves a credential file out of the listing and says so, naming the rule', async () => {
    const root = await repoWith({
      'README.md': '# product',
      '.env': 'GITHUB_PAT=ghp_live_token',
      '.env.example': 'GITHUB_PAT=',
      'src/index.ts': 'export {};',
    });

    const listing = await listRepoFilesWithExclusions(root);

    expect(listing.files).toEqual(['.env.example', 'README.md', 'src/index.ts']);
    expect(listing.blocked).toEqual([{ path: '.env', rule: 'no-dotenv-values' }]);
  });

  it('reports a blocked directory once, as the directory it refused to descend into', async () => {
    const root = await repoWith({
      'README.md': '# product',
      '.claude/settings.json': '{}',
      '.claude/agents/qa.md': 'instructions',
    });

    const listing = await listRepoFilesWithExclusions(root);

    expect(listing.files).toEqual(['README.md']);
    expect(listing.blocked).toEqual([{ path: '.claude', rule: 'no-dot-claude-dir' }]);
  });

  it('reports an empty exclusion list for a clean tree, so a non-empty one means something', async () => {
    const root = await repoWith({ 'README.md': '# product' });

    await expect(listRepoFilesWithExclusions(root)).resolves.toEqual({ files: ['README.md'], blocked: [] });
  });

  it('listRepoFiles returns the same files, for the callers that only want them', async () => {
    const root = await repoWith({ 'README.md': '# product', '.env': 'TOKEN=live' });

    await expect(listRepoFiles(root)).resolves.toEqual(['README.md']);
  });
});

describe('readRepoFile', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('refuses a credential file that is really there, naming the rule and its reason', async () => {
    const root = await mkdtemp(join(tmpdir(), 'read-repo-file-'));
    dirs.push(root);
    await writeFile(join(root, '.env'), 'GITHUB_PAT=ghp_live_token');

    const error = await readRepoFile(root, '.env').catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(BlockedPathError);
    expect((error as BlockedPathError).rule).toBe('no-dotenv-values');
    // The message carries the matched rule's own reason. A `.env` refusal that
    // explained itself as a prompt-injection risk would teach a reader the
    // wrong thing about their own repository.
    expect((error as BlockedPathError).message).toContain('values that must not leave the machine');
    expect((error as BlockedPathError).message).not.toContain('prompt-injection');
  });

  it('still reads the placeholder form beside it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'read-repo-file-'));
    dirs.push(root);
    await writeFile(join(root, '.env.example'), 'GITHUB_PAT=');

    await expect(readRepoFile(root, '.env.example')).resolves.toBe('GITHUB_PAT=');
  });
});

/**
 * The enforcement layer under the listing filter. Filtering says a file is not
 * named; pruning says it is not there. Only the second survives contact with
 * the `Bash` tool the platform hands the model on purpose (docs/adr/0053).
 */
describe('pruneBlockedPaths', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function workingCopy(files: Record<string, string>): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'prune-blocked-paths-'));
    dirs.push(root);
    for (const [relPath, contents] of Object.entries(files)) {
      const slash = relPath.lastIndexOf('/');
      if (slash !== -1) {
        await mkdir(join(root, relPath.slice(0, slash)), { recursive: true });
      }
      await writeFile(join(root, relPath), contents);
    }
    return root;
  }

  it('unlinks a credential file and reports it with the rule that decided it', async () => {
    const root = await workingCopy({
      'README.md': '# product',
      '.env': 'GITHUB_PAT=ghp_live',
      'certs/api.pem': '-----BEGIN PRIVATE KEY-----',
    });

    await expect(pruneBlockedPaths(root)).resolves.toEqual([
      { path: '.env', rule: 'no-dotenv-values' },
      { path: 'certs/api.pem', rule: 'no-private-key-material' },
    ]);
    await expect(listRepoFilesWithExclusions(root)).resolves.toEqual({ files: ['README.md'], blocked: [] });
  });

  it('removes a blocked directory whole, and reports it once', async () => {
    const root = await workingCopy({
      'README.md': '# product',
      '.claude/settings.json': '{}',
      '.claude/agents/qa.md': 'instructions',
    });

    await expect(pruneBlockedPaths(root)).resolves.toEqual([{ path: '.claude', rule: 'no-dot-claude-dir' }]);
    await expect(listRepoFiles(root)).resolves.toEqual(['README.md']);
  });

  it('leaves .git alone', async () => {
    // Version-control internals are not repository content, and every other
    // walk here skips them. `shallow-clone.ts` is what keeps a credential from
    // being written into `.git/config` in the first place.
    const root = await workingCopy({ 'README.md': '# product', '.git/config': '[core]\n' });

    await expect(pruneBlockedPaths(root)).resolves.toEqual([]);
    await expect(readRepoFile(root, '.git/config')).resolves.toBe('[core]\n');
  });

  it('returns an empty list for a clean tree and changes nothing', async () => {
    const root = await workingCopy({ 'README.md': '# product', 'src/index.ts': 'export {};' });

    await expect(pruneBlockedPaths(root)).resolves.toEqual([]);
    await expect(listRepoFiles(root)).resolves.toEqual(['README.md', 'src/index.ts']);
  });

  it('is idempotent — a second run finds nothing left to remove', async () => {
    const root = await workingCopy({ 'README.md': '# product', '.env': 'TOKEN=live' });

    await pruneBlockedPaths(root);
    await expect(pruneBlockedPaths(root)).resolves.toEqual([]);
  });
});
