/**
 * The repository-exploration tools the Gemini agent runtime has to provide
 * itself.
 *
 * Under `@anthropic-ai/claude-agent-sdk` these came for free: `query()`
 * spawned a Claude Code subprocess that already owned `Read`, `Glob`,
 * `Grep`, and `Bash`, and the runner's job was only to *remove* the
 * dangerous ones (`buildDisallowedTools`) and gate the rest
 * (`evaluateToolCall`). `@google/genai` has no built-in tools at all — it
 * does function calling and nothing more — so every tool the comprehension
 * and testing prompts assume exists has to be implemented here.
 *
 * Scope is deliberately the read-only four. The write tools
 * (`WRITE_TOOL_NAMES` in `../client.ts`) are not implemented at all, which
 * is a stronger guarantee than the SDK's `disallowedTools` gave us: under
 * the SDK those tools existed and were filtered out of the model's list,
 * whereas here there is no code path that could write to the mounted
 * repository even if the policy layer were bypassed.
 *
 * Every tool still runs through `evaluateToolCall` in `client.ts` before
 * dispatch — this module implements behavior, never policy.
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import { glob } from 'node:fs/promises';
import { isAbsolute, relative, resolve as resolvePath } from 'node:path';
import { findBlockingRule, isBlockedPath } from '../../repo/blocked-paths.js';
import { LocalProcessSandbox } from '../../sandbox/local-process.js';
import type { AgentTool } from '../agent-tool.js';

// The tool interface itself is provider-neutral and lives in
// `../agent-tool.ts`, so `sdk/client.ts` can carry per-run tools without
// depending on this module. Re-exported here under the historical name so
// call sites reading "builtin tool" still resolve.
export type { AgentTool as BuiltinTool, ToolContext, ToolResult, ToolImage } from '../agent-tool.js';
export { asToolResult } from '../agent-tool.js';

/** Used when a caller supplies no sandbox — every pre-seam call site's behaviour. */
const defaultSandbox = new LocalProcessSandbox();

export const DEFAULT_BASH_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_OUTPUT_CHARS = 30_000;

/**
 * Truncates in the middle rather than the tail. A tail truncation on a long
 * `Bash` output throws away the exit status line and the error the model
 * needs; keeping both ends preserves the shape of what happened.
 */
export function truncate(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  const half = Math.floor((limit - 80) / 2);
  const omitted = text.length - half * 2;
  return `${text.slice(0, half)}\n\n... [${String(omitted)} characters omitted] ...\n\n${text.slice(-half)}`;
}

function requireString(input: Record<string, unknown>, field: string): string {
  const value = input[field];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`${field} is required and must be a non-empty string.`);
  }
  return value;
}

function toAbsolute(candidate: string, cwd: string): string {
  return isAbsolute(candidate) ? resolvePath(candidate) : resolvePath(cwd, candidate);
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

async function canonicalRoot(cwd: string): Promise<string> {
  try {
    return await realpath(resolvePath(cwd));
  } catch {
    return resolvePath(cwd);
  }
}

function blockedPathMessage(relPath: string): string | undefined {
  const rule = findBlockingRule(relPath);
  return rule === undefined ? undefined : `${rule.name}: ${rule.description}`;
}

async function resolveRepoFile(
  candidate: string,
  cwd: string,
): Promise<{ readonly abs: string; readonly realRoot: string; readonly rel: string }> {
  const lexicalRoot = resolvePath(cwd);
  const abs = toAbsolute(candidate, lexicalRoot);
  if (!isInside(lexicalRoot, abs)) {
    throw new Error(`Refused: "${candidate}" is outside the repository under test.`);
  }
  const realRoot = await canonicalRoot(lexicalRoot);
  let realAbs: string;
  try {
    realAbs = await realpath(abs);
  } catch {
    throw new Error(`Cannot read "${candidate}": file does not exist or is inaccessible.`);
  }
  if (!isInside(realRoot, realAbs)) {
    throw new Error(`Refused: "${candidate}" resolves outside the repository under test.`);
  }
  const rel = relative(realRoot, realAbs);
  const blocked = blockedPathMessage(rel) ?? blockedPathMessage(relative(lexicalRoot, abs));
  if (blocked !== undefined) {
    throw new Error(`Refused: "${candidate}" is a blocked path (${blocked}).`);
  }
  return { abs: realAbs, realRoot, rel };
}

async function resolveRepoDir(
  candidate: string,
  cwd: string,
): Promise<{ readonly root: string; readonly realRoot: string }> {
  const lexicalRoot = resolvePath(cwd);
  const realRoot = await canonicalRoot(lexicalRoot);
  const abs = candidate === '' ? lexicalRoot : toAbsolute(candidate, lexicalRoot);
  if (!isInside(lexicalRoot, abs)) {
    throw new Error(`Refused: "${candidate}" is outside the repository under test.`);
  }
  let resolved = abs;
  try {
    resolved = await realpath(abs);
  } catch {
    // A nonexistent search root simply has no matches; keep the lexical path
    // so glob/grep preserve that behavior.
  }
  if (!isInside(realRoot, resolved)) {
    throw new Error(`Refused: "${candidate}" resolves outside the repository under test.`);
  }
  return { root: resolved, realRoot };
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

const readTool: AgentTool = {
  name: 'Read',
  description:
    'Reads a file from the filesystem and returns its contents with 1-indexed line numbers. ' +
    'Use this to inspect source files, configuration, and documentation in the repository under test.',
  parameters: {
    type: 'object',
    properties: {
      file_path: { type: 'string', description: 'Absolute path, or a path relative to the repository root.' },
      offset: { type: 'integer', description: 'First line to return, 1-indexed. Defaults to 1.' },
      limit: { type: 'integer', description: 'How many lines to return. Defaults to 2000.' },
    },
    required: ['file_path'],
  },
  async run(input, context) {
    const { abs } = await resolveRepoFile(requireString(input, 'file_path'), context.cwd);
    const info = await stat(abs);
    if (info.isDirectory()) {
      throw new Error(`${abs} is a directory, not a file. Use Glob to list its contents.`);
    }
    const offset = typeof input.offset === 'number' && input.offset > 0 ? Math.floor(input.offset) : 1;
    const limit = typeof input.limit === 'number' && input.limit > 0 ? Math.floor(input.limit) : 2000;

    const lines = (await readFile(abs, 'utf8')).split('\n');
    const selected = lines.slice(offset - 1, offset - 1 + limit);
    if (selected.length === 0) {
      return `${abs} has ${String(lines.length)} lines; offset ${String(offset)} is past the end.`;
    }
    const numbered = selected.map((line, index) => `${String(offset + index)}\t${line}`).join('\n');
    return truncate(numbered, context.maxOutputChars);
  },
};

// ---------------------------------------------------------------------------
// Glob
// ---------------------------------------------------------------------------

/**
 * Directories never worth walking. Excluded at the source rather than
 * filtered afterwards: on a real customer repository `node_modules` alone
 * can be more entries than the rest of the tree combined, and a `Glob` that
 * spends its output budget listing vendored dependencies tells the
 * comprehension phase nothing about the product.
 */
const IGNORED_DIRS = ['node_modules', '.git', 'dist', 'build', '.next', 'vendor', '__pycache__', '.venv'];

const globTool: AgentTool = {
  name: 'Glob',
  description:
    'Finds files matching a glob pattern (for example "**/*.ts" or "src/**/routes*"). ' +
    'Returns matching paths relative to the repository root. Dependency and build directories are excluded.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Glob pattern, evaluated from the search root.' },
      path: { type: 'string', description: 'Directory to search from. Defaults to the repository root.' },
    },
    required: ['pattern'],
  },
  async run(input, context) {
    const pattern = requireString(input, 'pattern');
    const requestedRoot = typeof input.path === 'string' && input.path !== '' ? input.path : '';
    const { root, realRoot } = await resolveRepoDir(requestedRoot, context.cwd);

    const matches: string[] = [];
    for await (const entry of glob(pattern, { cwd: root, exclude: (name) => IGNORED_DIRS.includes(name) })) {
      const relPath = typeof entry === 'string' ? entry : String(entry);
      const absPath = resolvePath(root, relPath);
      if (!isInside(root, absPath) || isBlockedPath(relative(realRoot, absPath))) {
        continue;
      }
      matches.push(relPath);
      // A pattern like `**/*` on a large repository can enumerate for a long
      // time. Stop at a bound rather than letting one tool call consume the
      // phase's entire timebox.
      if (matches.length >= 1000) {
        matches.push('... [stopped at 1000 matches; narrow the pattern]');
        break;
      }
    }
    if (matches.length === 0) {
      return `No files match "${pattern}" under ${root}.`;
    }
    return truncate(matches.sort().join('\n'), context.maxOutputChars);
  },
};

// ---------------------------------------------------------------------------
// Grep
// ---------------------------------------------------------------------------

const grepTool: AgentTool = {
  name: 'Grep',
  description:
    'Searches file contents for a regular expression and returns matching lines with their file path and line number. ' +
    'Use this to locate routes, handlers, configuration keys, and feature entry points.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'JavaScript regular expression source.' },
      path: { type: 'string', description: 'Directory to search from. Defaults to the repository root.' },
      glob: { type: 'string', description: 'Restricts the search to files matching this glob, e.g. "**/*.go".' },
      ignore_case: { type: 'boolean', description: 'Case-insensitive match. Defaults to false.' },
    },
    required: ['pattern'],
  },
  async run(input, context) {
    const pattern = requireString(input, 'pattern');
    const requestedRoot = typeof input.path === 'string' && input.path !== '' ? input.path : '';
    const { root, realRoot } = await resolveRepoDir(requestedRoot, context.cwd);
    const filePattern = typeof input.glob === 'string' && input.glob !== '' ? input.glob : '**/*';

    let regex: RegExp;
    try {
      regex = new RegExp(pattern, input.ignore_case === true ? 'i' : '');
    } catch (error) {
      throw new Error(`"${pattern}" is not a valid regular expression: ${(error as Error).message}`);
    }

    const hits: string[] = [];
    for await (const entry of glob(filePattern, { cwd: root, exclude: (name) => IGNORED_DIRS.includes(name) })) {
      const relPath = typeof entry === 'string' ? entry : String(entry);
      const absPath = resolvePath(root, relPath);
      if (!isInside(root, absPath) || isBlockedPath(relative(realRoot, absPath))) {
        continue;
      }
      let realAbsPath: string;
      try {
        realAbsPath = await realpath(absPath);
      } catch {
        continue;
      }
      if (!isInside(realRoot, realAbsPath) || isBlockedPath(relative(realRoot, realAbsPath))) {
        continue;
      }
      let info;
      try {
        info = await stat(realAbsPath);
      } catch {
        continue;
      }
      if (!info.isFile() || info.size > 2_000_000) {
        continue;
      }
      let contents: string;
      try {
        contents = await readFile(realAbsPath, 'utf8');
      } catch {
        // Binary or unreadable — skip rather than fail the whole search.
        continue;
      }
      const lines = contents.split('\n');
      for (const [index, line] of lines.entries()) {
        if (regex.test(line)) {
          hits.push(`${relPath}:${String(index + 1)}:${line.slice(0, 400)}`);
          if (hits.length >= 500) {
            hits.push('... [stopped at 500 matches; narrow the pattern or the glob]');
            return truncate(hits.join('\n'), context.maxOutputChars);
          }
        }
      }
    }
    if (hits.length === 0) {
      return `No matches for /${pattern}/ under ${root}${input.glob === undefined ? '' : ` (files: ${filePattern})`}.`;
    }
    return truncate(hits.join('\n'), context.maxOutputChars);
  },
};

// ---------------------------------------------------------------------------
// Bash
// ---------------------------------------------------------------------------

/**
 * Runs a shell command and returns its combined output with the exit code.
 *
 * The command reaches here only after `evaluateToolCall` has allowed it —
 * that is where `git commit`/`git push`/`rm -rf`, repo-directed
 * redirections, `gh`/`glab` writes, and (for a non-destructive-only target)
 * mutating `curl`/`wget` are denied. This function's own contribution to
 * safety is narrow and worth naming: it never runs through a login shell,
 * so nothing from the operator's profile is sourced, and it enforces a
 * wall-clock timeout so a hung command cannot consume the phase's timebox.
 */
const bashTool: AgentTool = {
  name: 'Bash',
  description:
    'Runs a shell command in the repository under test and returns its combined stdout and stderr plus the exit code. ' +
    'The repository is mounted read-only: commands that would write to it, commit, push, or issue mutating HTTP requests are refused.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The shell command to run.' },
      timeout_ms: { type: 'integer', description: 'Wall-clock timeout in milliseconds. Capped by the runtime default.' },
    },
    required: ['command'],
  },
  async run(input, context) {
    const command = requireString(input, 'command');
    const timeoutMs = Math.min(
      typeof input.timeout_ms === 'number' && input.timeout_ms > 0 ? input.timeout_ms : context.bashTimeoutMs,
      context.bashTimeoutMs,
    );

    // Every execution of repository-supplied code goes through the run's
    // sandbox (ADR 0038). `sh -c`, not the operator's login shell: no
    // profile, no aliases, no inherited shell functions. And an explicitly
    // built environment, not the runner's own -- the comment here used to
    // claim the model credential was not in the runner's environment ("hard
    // invariant 8 -- the key is held by the runner, never handed to the
    // sandbox"), which was the intent and not the behaviour. See
    // `sandbox/child-env.ts`.
    const sandbox = context.sandbox ?? defaultSandbox;
    const result = await sandbox.exec(['sh', '-c', command], {
      cwd: context.cwd,
      timeoutMs,
      // Collected soft rather than sliced exactly: `truncate` below keeps
      // both ends, and an exact slice during collection would throw away the
      // tail it is trying to preserve -- including the exit-status line.
      maxBytes: context.maxOutputChars,
      captureMode: 'soft',
      ...(context.env === undefined ? {} : { env: context.env }),
    });

    if (result.spawnError !== undefined) {
      return `Failed to start command: ${result.spawnError.message}`;
    }
    if (result.timedOut) {
      return truncate(`${result.combined}\n\n[timed out after ${String(timeoutMs)}ms and was killed]`, context.maxOutputChars);
    }
    return truncate(`${result.combined}\n[exit code ${String(result.exitCode)}]`, context.maxOutputChars);
  },
};

/**
 * The read-only tool set offered to every Gemini session. Exported as a map
 * so the dispatcher can resolve a function call by name in one lookup and
 * fail loudly on a name it does not know, rather than silently no-opping.
 */
export const BUILTIN_TOOLS: ReadonlyMap<string, AgentTool> = new Map(
  [readTool, globTool, grepTool, bashTool].map((tool) => [tool.name, tool]),
);

/** Relative path of `candidate` from `root`, for audit-log readability. Falls back to the absolute path when outside. */
export function displayPath(candidate: string, root: string): string {
  const rel = relative(root, candidate);
  return rel === '' || rel.startsWith('..') ? candidate : rel;
}
