import { describe, expect, it } from 'vitest';
import { NotImplementedInThisMilestone } from './errors.js';
import { LocalPathRepoSource } from './local-path.js';
import { createRepoSource, REPO_SOURCE_KINDS } from './registry.js';
import { ShallowCloneRepoSource } from './shallow-clone.js';
import { SnapshotRepoSource } from './snapshot.js';

describe('REPO_SOURCE_KINDS', () => {
  it('lists every registered source kind', () => {
    expect(REPO_SOURCE_KINDS).toEqual(['local-path', 'shallow-clone', 'snapshot', 'github-app']);
  });
});

describe('createRepoSource', () => {
  it('local-path returns a LocalPathRepoSource', () => {
    const source = createRepoSource({ kind: 'local-path', sourcePath: '/tmp/does-not-need-to-exist-yet' });
    expect(source).toBeInstanceOf(LocalPathRepoSource);
    expect(source.kind).toBe('local-path');
  });

  it('shallow-clone returns a ShallowCloneRepoSource', () => {
    const source = createRepoSource({ kind: 'shallow-clone', url: 'https://example.invalid/repo.git' });
    expect(source).toBeInstanceOf(ShallowCloneRepoSource);
    expect(source.kind).toBe('shallow-clone');
  });

  it('shallow-clone accepts an injected GitRunner for tests', () => {
    let called = false;
    const source = createRepoSource({ kind: 'shallow-clone', url: 'https://example.invalid/repo.git' }, (args) => {
      called = true;
      return Promise.resolve({ stdout: args.join(' '), stderr: '' });
    });
    expect(source).toBeInstanceOf(ShallowCloneRepoSource);
    expect(called).toBe(false); // constructing does not clone
  });

  it('snapshot returns a SnapshotRepoSource without downloading during construction', () => {
    const source = createRepoSource({ kind: 'snapshot', runId: 'run-123', token: 'snapshot-token' });
    expect(source).toBeInstanceOf(SnapshotRepoSource);
    expect(source.kind).toBe('snapshot');
  });

  it('github-app throws NotImplementedInThisMilestone — it is a seam, not a working implementation', () => {
    expect(() => createRepoSource({ kind: 'github-app', installationId: 'inst-1', repoFullName: 'acme/widgets' })).toThrow(NotImplementedInThisMilestone);
  });
});
