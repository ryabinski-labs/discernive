/**
 * `github-app` `RepoSource` — a documented seam, not an implementation.
 *
 * The GitHub App integration (installation-token auth, `contents: read` +
 * `metadata: read` scopes, PRD §8.5) is Mode A / M2+ work. Per
 * docs/CONVENTIONS.md, "Mode A and the GitHub App are future
 * implementations, not rewrites" of this same `RepoSource` interface — so
 * this file exists to reserve the `'github-app'` registry entry and the
 * shape a real implementation will fill in, and to fail loudly rather than
 * silently if something wires it up early.
 */
import { NotImplementedInThisMilestone } from './errors.js';
import type { RepoSource, RepoSourceKind } from './types.js';

export interface GithubAppRepoSourceConfig {
  readonly installationId: string;
  readonly repoFullName: string;
}

const NOT_IMPLEMENTED_MESSAGE =
  'github-app RepoSource is not implemented in this milestone. The GitHub App is documented future work (PRD M2 Mode A / M5 SaaS); local-path and shallow-clone are the only RepoSource implementations this milestone builds (docs/CONVENTIONS.md: "Mode A and the GitHub App are future implementations, not rewrites").';

function notImplemented(): never {
  throw new NotImplementedInThisMilestone(NOT_IMPLEMENTED_MESSAGE);
}

/**
 * Every member throws `NotImplementedInThisMilestone`, starting with the
 * constructor — there is no way to obtain a half-working instance of this
 * seam.
 */
export class GithubAppRepoSource implements RepoSource {
  readonly kind: RepoSourceKind = 'github-app';

  constructor(_config: GithubAppRepoSourceConfig) {
    notImplemented();
  }

  get rootPath(): string {
    return notImplemented();
  }

  prepare(): Promise<void> {
    return notImplemented();
  }

  listFiles(): Promise<readonly string[]> {
    return notImplemented();
  }

  readFile(_relPath: string): Promise<string> {
    return notImplemented();
  }

  writeFile(_relPath: string, _contents: string): Promise<never> {
    return notImplemented();
  }

  dispose(): Promise<void> {
    return notImplemented();
  }
}
