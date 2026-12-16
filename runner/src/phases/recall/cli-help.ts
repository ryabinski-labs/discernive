/**
 * `cli_help` source (FR-1.8.2) — runs `<cli> --help` and recursively
 * `<cli> <subcommand...> --help`, parsing each output's "Commands:" /
 * "Available Commands:" section (covers Commander.js, yargs and Cobra's
 * default help renderers) to enumerate every subcommand, including nested
 * ones (`list active`, not just `list`).
 *
 * All process execution goes through the injectable `CliRunner` (mirrors
 * `repo/shallow-clone.ts`'s `GitRunner` seam) so no test spawns a real
 * process; `defaultCliRunner` is the only place that does.
 */
import { resolve, sep } from 'node:path';
import { LocalProcessSandbox } from '../../sandbox/local-process.js';
import type { RepoSource } from '../../repo/types.js';
import { makeCliItem } from './match.js';
import type { CliConfig, CliRunner, EnumeratedItem } from './types.js';
import type { Sandbox } from '../../sandbox/types.js';

export const DEFAULT_MAX_DEPTH = 3;
export const DEFAULT_MAX_COMMANDS = 100;


/**
 * Real process execution — rejects on a non-zero exit or spawn failure
 * (ENOENT for a missing interpreter/binary, etc.), same as
 * `repo/shallow-clone.ts`'s `defaultGitRunner`, so `descend`'s try/catch is
 * the single place a real failure is observed and turned into a recorded
 * degradation rather than silently returning "no subcommands found".
 */
/** Used when a caller supplies no sandbox — the pre-seam behaviour. */
const defaultSandbox = new LocalProcessSandbox();

export const defaultCliRunner: CliRunner = async (args, options) => {
  // Through the run's sandbox (ADR 0038): the executable here is resolved
  // from the repository's own `package.json` `bin` (#224), so this is
  // repo-controlled code, and it is the earliest point at which any of it
  // runs. `--help` needs no credential, so no session environment is passed
  // -- the base allowlist only.
  const result = await (options.sandbox ?? defaultSandbox).exec(args, {
    cwd: options.cwd ?? process.cwd(),
    timeoutMs: 10_000,
  });
  if (result.spawnError !== undefined) {
    throw result.spawnError;
  }
  if (result.timedOut) {
    throw new Error(`${args.join(' ')} did not finish within 10000ms and was terminated`);
  }
  // A non-zero exit is a failure here, unlike `tools/cli-capture.ts` where it
  // is a result: a CLI whose `--help` fails enumerated nothing, and `descend`
  // turns the throw into a recorded degradation rather than a silent "no
  // subcommands found".
  if (result.exitCode !== 0) {
    throw new Error(`${args.join(' ')} exited with code ${String(result.exitCode)}`);
  }
  return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
};

const COMMANDS_HEADER_RE = /^(commands|available commands):?\s*$/i;

/**
 * Parses one `--help` output's "Commands:" section into subcommand names.
 * A candidate line is an indented (or bare) line whose first token, after
 * stripping bracket/angle-bracket placeholders, looks like a bare
 * identifier — `"  add [options] <item>   Add a new item"` yields `"add"`.
 * Stops at the first blank line (or a new all-caps-ish header) after the
 * section starts.
 */
export function parseHelpSubcommands(helpText: string): string[] {
  const lines = helpText.split('\n');
  const names: string[] = [];
  let inSection = false;
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    if (COMMANDS_HEADER_RE.test(line.trim())) {
      inSection = true;
      continue;
    }
    if (!inSection) continue;
    if (line.trim().length === 0) {
      break;
    }
    if (/^[A-Za-z][A-Za-z ]*:$/.test(line.trim())) {
      break; // a new section header ("Options:", "Flags:", ...)
    }
    const token = line.trim().split(/\s{2,}|\t/)[0]?.trim().split(/\s+/)[0];
    if (token && /^[a-z][a-z0-9-]*$/i.test(token)) {
      names.push(token);
    }
  }
  return names;
}

interface DescendResult {
  readonly items: EnumeratedItem[];
  readonly failures: string[];
}

async function descend(
  runner: CliRunner,
  baseArgs: readonly string[],
  execOptions: { readonly cwd?: string; readonly sandbox?: Sandbox },
  commandPath: readonly string[],
  depth: number,
  maxDepth: number,
  budget: { remaining: number },
): Promise<DescendResult> {
  const items: EnumeratedItem[] = [];
  const failures: string[] = [];
  if (depth > maxDepth || budget.remaining <= 0) {
    return { items, failures };
  }

  let stdout: string;
  try {
    const result = await runner([...baseArgs, ...commandPath, '--help'], execOptions);
    stdout = result.stdout.length > 0 ? result.stdout : result.stderr;
  } catch (err) {
    failures.push(`${commandPath.join(' ') || '(root)'}: ${err instanceof Error ? err.message : String(err)}`);
    return { items, failures };
  }

  const subcommands = parseHelpSubcommands(stdout);
  for (const name of subcommands) {
    if (budget.remaining <= 0) break;
    const nextPath = [...commandPath, name];
    const evidence = `cli_help: "${[...baseArgs.slice(1), ...commandPath, '--help'].join(' ')}" Commands section lists "${name}"`;
    items.push(makeCliItem('cli_help', nextPath, evidence));
    budget.remaining -= 1;
    const nested = await descend(runner, baseArgs, execOptions, nextPath, depth + 1, maxDepth, budget);
    items.push(...nested.items);
    failures.push(...nested.failures);
  }
  return { items, failures };
}

/** Reads `package.json`'s `bin` field via `repoSource` and resolves it to `{command: process.execPath, args: [absPathToScript]}`. Returns `null` if no `bin` entry is found. */
export async function detectCliFromPackageJson(repoSource: RepoSource): Promise<{ command: string; args: string[] } | null> {
  const files = await repoSource.listFiles();
  const pkgFile = files.find((f) => f === 'package.json');
  if (!pkgFile) return null;
  let pkg: unknown;
  try {
    pkg = JSON.parse(await repoSource.readFile(pkgFile));
  } catch {
    return null;
  }
  if (typeof pkg !== 'object' || pkg === null || !('bin' in pkg)) return null;
  const bin = (pkg as { bin?: unknown }).bin;
  let relScript: string | undefined;
  if (typeof bin === 'string') {
    relScript = bin;
  } else if (typeof bin === 'object' && bin !== null) {
    const first = Object.values(bin as Record<string, unknown>)[0];
    if (typeof first === 'string') relScript = first;
  }
  if (!relScript) return null;
  const root = resolve(repoSource.rootPath);
  const absScript = resolve(root, relScript);
  // The repository under test is untrusted code, and `bin` is a string it
  // controls. Without this check a `bin` of "../../../../tmp/pwned.js"
  // resolves outside the mounted checkout and this function hands back an
  // entry point that runs it — `recall` invokes it with `--help`, and
  // `../../tools/cli-capture.ts` invokes it repeatedly with model-chosen
  // arguments for the whole testing phase. Containment is checked here rather
  // than at each call site so both get it, and so a new caller cannot forget.
  //
  // `resolve` normalises the traversal before the comparison; comparing the
  // unresolved string would pass any path containing `..`. The separator is
  // required so a sibling directory whose name merely starts with the root's
  // (`/repo-evil` beside `/repo`) is not read as inside it.
  if (absScript !== root && !absScript.startsWith(`${root}${sep}`)) {
    return null;
  }
  return { command: process.execPath, args: [absScript] };
}

/**
 * Enumerates a CLI's subcommand surface via `--help`, recursively. Throws
 * (for `index.ts` to turn into a `DegradedSource`) when no entry point can
 * be resolved at all, or the very first `--help` invocation fails; a
 * failure partway through recursion is recorded in `failures` and simply
 * stops descending that branch, since everything already found up to that
 * point is still real, verified surface.
 */
export async function enumerateCliHelp(repoSource: RepoSource, config: CliConfig = {}): Promise<EnumeratedItem[]> {
  const runner = config.runner ?? defaultCliRunner;
  const maxDepth = config.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxCommands = config.maxCommands ?? DEFAULT_MAX_COMMANDS;

  let command = config.command;
  let args = config.args ? [...config.args] : undefined;
  if (!command) {
    const detected = await detectCliFromPackageJson(repoSource);
    if (!detected) {
      throw new Error('no CLI entry point configured and none could be auto-detected from package.json "bin"');
    }
    command = detected.command;
    args = detected.args;
  }
  const baseArgs = [command, ...(args ?? [])];

  const budget = { remaining: maxCommands };
  const { items, failures } = await descend(
    runner,
    baseArgs,
    { cwd: config.cwd, ...(config.sandbox === undefined ? {} : { sandbox: config.sandbox }) },
    [],
    0,
    maxDepth,
    budget,
  );
  if (items.length === 0 && failures.length > 0) {
    throw new Error(`cli --help invocation failed: ${failures[0]}`);
  }
  return items;
}
