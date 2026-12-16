/**
 * Error types for `runner/src/repo/` — the read-only `RepoSource` seam.
 *
 * These are distinct from `runner/src/errors.ts` (CLI-facing errors): a
 * `RepoSource` is a library seam consumed by phase code and its own tests,
 * not a CLI command, so its errors carry structured fields (`path`, `rule`)
 * a caller can act on rather than only a human-readable message.
 */

/**
 * Thrown by `readFile`/any listing helper when a repo-relative path matches
 * a blocked-path rule — see `blocked-paths.ts`. Names the rule that matched
 * so a caller (and a test) can assert *why* a path was refused, not just
 * that it was.
 *
 * Prefer `BlockedPathError.fromRule`, which puts the matched rule's own
 * `description` in the message. The rules no longer share one reason: a
 * `.claude/` refusal is about instructions being obeyed and a `.env` refusal
 * is about values being repeated, and a message that states the wrong one
 * teaches a reader the wrong thing about their own repository.
 */
export class BlockedPathError extends Error {
  constructor(
    public readonly path: string,
    public readonly rule: string,
    message?: string,
  ) {
    super(message ?? `Refused to read "${path}": blocked by rule "${rule}" — see runner/src/repo/blocked-paths.ts.`);
    this.name = 'BlockedPathError';
  }

  /**
   * Structurally typed rather than importing `BlockedPathRule`, so the error
   * module stays a leaf that `blocked-paths.ts` never has to depend back on.
   */
  static fromRule(path: string, rule: { readonly name: string; readonly description: string }): BlockedPathError {
    return new BlockedPathError(path, rule.name, `Refused to read "${path}": blocked by rule "${rule.name}" — ${rule.description}`);
  }
}

/** Thrown by every `RepoSource.writeFile` — the checked-out working copy is read-only, full stop. */
export class ReadOnlyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReadOnlyError';
  }
}

/** Thrown when a repository snapshot contains an entry that can escape or blur its file boundary. */
export class UnsafeRepoEntryError extends Error {
  constructor(
    public readonly path: string,
    public readonly entryType: string,
  ) {
    super(
      `Refused repository entry "${path}": ${entryType} entries are not permitted in a repository snapshot. ` +
        'Snapshots must contain only directories and singly linked regular files.',
    );
    this.name = 'UnsafeRepoEntryError';
  }
}

/**
 * Thrown by the `github-app` `RepoSource` seam. The GitHub App is a
 * documented future implementation (PRD M2/M5), not built in this
 * milestone — see docs/CONVENTIONS.md: "Mode A and the GitHub App are
 * future implementations, not rewrites." This error exists so the registry
 * can name `github-app` as a known kind without pretending it works.
 */
export class NotImplementedInThisMilestone extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotImplementedInThisMilestone';
  }
}
