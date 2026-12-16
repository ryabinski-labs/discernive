/**
 * `RepoSource` — the seam docs/CONVENTIONS.md names alongside
 * `EnvironmentProvider`, `Transport`, `Mailer`, `ObjectStore`, `Queue`: one
 * interface, multiple implementations, future ones (the GitHub App) are new
 * implementations of this same interface, never a rewrite of it.
 *
 * A `RepoSource` resolves a customer repository to a local, read-only
 * working copy (PRD AR-4: "Customer repo mounted read-only") and is the
 * *only* way phase code lists or reads its files. Every implementation
 * applies the same exclusions to both — agent-directed content and
 * credential-bearing files, see `blocked-paths.ts` — and refuses every write
 * with `ReadOnlyError`.
 */

/** Repo-relative, POSIX-separated file path (never a directory) — e.g. `"src/index.ts"`. */
export type RepoRelativePath = string;

export type RepoSourceKind = 'local-path' | 'shallow-clone' | 'snapshot' | 'github-app';

export interface RepoSource {
  readonly kind: RepoSourceKind;

  /**
   * Absolute path to the checked-out working copy on local disk. Throws if
   * called before `prepare()` resolves.
   */
  readonly rootPath: string;

  /**
   * Resolves the source into a local, read-only working copy. Idempotent —
   * a second call while already prepared is a no-op.
   */
  prepare(): Promise<void>;

  /**
   * Every file (not directory) under the working copy, as repo-relative
   * POSIX paths, excluding `.git/**` and every path `blocked-paths.ts`
   * blocks. `listRepoFilesWithExclusions` returns the same listing plus the
   * paths it left out, for a caller that has to say what was withheld.
   */
  listFiles(): Promise<readonly RepoRelativePath[]>;

  /**
   * Reads one file's contents as UTF-8 text. Throws `BlockedPathError`
   * (naming the rule and stating its reason) for any path
   * `blocked-paths.ts` excludes, regardless of whether the file actually
   * exists.
   */
  readFile(relPath: RepoRelativePath): Promise<string>;

  /** Always throws `ReadOnlyError` — a `RepoSource` never mutates the repository under test. */
  writeFile(relPath: RepoRelativePath, contents: string): Promise<never>;

  /** Releases the working copy (removes its temp directory). Idempotent. */
  dispose(): Promise<void>;
}
