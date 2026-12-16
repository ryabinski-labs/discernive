/**
 * The `RepoSource` registry: the single place that maps a `kind` to an
 * implementation. `github-app` remains a documented future seam; the other
 * entries are usable sources.
 * exactly. `github-app` is registered but throws
 * `NotImplementedInThisMilestone` (see `github-app.ts`); it is listed so
 * config validation can recognize the kind name as a valid *future* choice
 * without the registry pretending it works today.
 */
import { GithubAppRepoSource } from './github-app.js';
import { LocalPathRepoSource } from './local-path.js';
import type { LocalPathRepoSourceConfig } from './local-path.js';
import { ShallowCloneRepoSource } from './shallow-clone.js';
import type { GitRunner, ShallowCloneRepoSourceConfig } from './shallow-clone.js';
import { SnapshotRepoSource } from './snapshot.js';
import type { SnapshotRepoSourceConfig } from './snapshot.js';
import type { RepoSource, RepoSourceKind } from './types.js';

/** The complete, ordered list of known `RepoSource` kinds — nothing else may appear in the registry. */
export const REPO_SOURCE_KINDS: readonly RepoSourceKind[] = ['local-path', 'shallow-clone', 'snapshot', 'github-app'];

export type RepoSourceConfig =
  | ({ readonly kind: 'local-path' } & LocalPathRepoSourceConfig)
  | ({ readonly kind: 'shallow-clone' } & ShallowCloneRepoSourceConfig)
  | ({ readonly kind: 'snapshot' } & SnapshotRepoSourceConfig)
  | ({ readonly kind: 'github-app'; readonly installationId: string; readonly repoFullName: string });

/**
 * Constructs the `RepoSource` for `config.kind`. `gitRunner` is only used
 * for `'shallow-clone'`, and only in tests — production callers omit it
 * and get the real `git` binary.
 */
export function createRepoSource(config: RepoSourceConfig, gitRunner?: GitRunner): RepoSource {
  switch (config.kind) {
    case 'local-path':
      return new LocalPathRepoSource(config);
    case 'shallow-clone':
      return gitRunner !== undefined ? new ShallowCloneRepoSource(config, gitRunner) : new ShallowCloneRepoSource(config);
    case 'snapshot':
      return new SnapshotRepoSource({ ...config, stripTopLevelDirectory: true });
    case 'github-app':
      return new GithubAppRepoSource(config);
  }
}
