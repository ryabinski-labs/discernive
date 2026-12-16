/** Public surface of `runner/src/repo/` — see `types.ts` for the `RepoSource` contract itself. */
export {
  BLOCKED_PATH_RULES,
  CLAUDE_DIR_RULE,
  CLAUDE_MD_RULE,
  CREDENTIAL_STORE_RULE,
  DOTENV_RULE,
  findBlockingRule,
  isBlockedPath,
  normalizeRelPath,
  PRIVATE_KEY_RULE,
} from './blocked-paths.js';
export type { BlockedPathRule } from './blocked-paths.js';
export { BlockedPathError, NotImplementedInThisMilestone, ReadOnlyError, UnsafeRepoEntryError } from './errors.js';
export { listRepoFiles, listRepoFilesWithExclusions, pruneBlockedPaths } from './fs-helpers.js';
export type { BlockedPathExclusion, RepoListing } from './fs-helpers.js';
export { GithubAppRepoSource } from './github-app.js';
export type { GithubAppRepoSourceConfig } from './github-app.js';
export { LocalPathRepoSource } from './local-path.js';
export type { LocalPathRepoSourceConfig } from './local-path.js';
export { createRepoSource, REPO_SOURCE_KINDS } from './registry.js';
export type { RepoSourceConfig } from './registry.js';
export { defaultGitRunner, ShallowCloneRepoSource } from './shallow-clone.js';
export type { GitRunner, ShallowCloneRepoSourceConfig } from './shallow-clone.js';
export { SnapshotRepoSource } from './snapshot.js';
export type { SnapshotRepoSourceConfig } from './snapshot.js';
export type { RepoRelativePath, RepoSource, RepoSourceKind } from './types.js';
