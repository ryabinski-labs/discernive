import { describe, expect, it } from 'vitest';
import * as repo from './index.js';

describe('runner/src/repo public surface', () => {
  it('exports every RepoSource implementation, the registry and the error types', () => {
    expect(repo.LocalPathRepoSource).toBeDefined();
    expect(repo.ShallowCloneRepoSource).toBeDefined();
    expect(repo.SnapshotRepoSource).toBeDefined();
    expect(repo.GithubAppRepoSource).toBeDefined();
    expect(repo.createRepoSource).toBeDefined();
    expect(repo.REPO_SOURCE_KINDS).toEqual(['local-path', 'shallow-clone', 'snapshot', 'github-app']);
    expect(repo.BlockedPathError).toBeDefined();
    expect(repo.ReadOnlyError).toBeDefined();
    expect(repo.UnsafeRepoEntryError).toBeDefined();
    expect(repo.NotImplementedInThisMilestone).toBeDefined();
    expect(repo.isBlockedPath('.claude/x')).toBe(true);
    expect(repo.isBlockedPath('CLAUDE.md')).toBe(true);
  });
});
