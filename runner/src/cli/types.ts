/** Definition of a single `--flag` a command accepts. */
export interface FlagSpec {
  /** Long name, without dashes, e.g. `"project"` for `--project`. */
  readonly name: string;
  /** Single-character alias, without the dash, e.g. `"p"` for `-p`. */
  readonly alias?: string;
  /** Shown next to the flag in `--help` output. */
  readonly description: string;
  /** Whether the command fails with a `UsageError` if this flag is absent. */
  readonly required?: boolean;
  /** True for flags that don't take a value, e.g. `--verbose`. */
  readonly isBoolean?: boolean;
  /** Placeholder shown in help text, e.g. `<path>`. Ignored for boolean flags. */
  readonly valuePlaceholder?: string;
  /** Applied when the flag is a value flag and the user didn't pass one. */
  readonly defaultValue?: string;
}

/** Definition of a command's single positional argument, e.g. `replay <fixture>`. */
export interface PositionalSpec {
  readonly name: string;
  readonly description: string;
  readonly required: boolean;
}

/** Flags and positionals parsed out of argv for one command invocation. */
export interface ParsedCommand {
  readonly values: Readonly<Record<string, string | boolean>>;
  readonly positionals: readonly string[];
}

/** A top-level CLI subcommand: `run`, `record`, `replay`. */
export interface CommandSpec {
  readonly name: string;
  readonly summary: string;
  readonly flags: readonly FlagSpec[];
  readonly positional?: PositionalSpec;
  readonly handler: (parsed: ParsedCommand) => Promise<number>;
}
