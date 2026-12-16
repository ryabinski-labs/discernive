/**
 * Shared CLI error types. Handlers throw these instead of letting Node's
 * default stack-trace output reach the terminal — every failure the CLI can
 * anticipate gets a clear, human-readable message and a stable exit code.
 */

/** Argv the user typed doesn't match a command's contract (bad/missing flags). */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

/** The flags/positionals/env were valid, but the feature isn't wired up yet. */
export class NotImplementedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotImplementedError';
  }
}

/** Typed env config or a fixture file failed validation. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}
