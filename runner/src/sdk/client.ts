/**
 * The runner's provider-neutral session contract: what a run is permitted to
 * do, what it costs, and what shape its answer must take.
 *
 * This module used to also assemble `@anthropic-ai/claude-agent-sdk`'s
 * `Options` object and call its `query()`. That half is gone with the
 * dependency; `sdk/gemini/client.ts` is now the only runtime that executes a
 * session, and it consumes `RunnerQueryConfig` directly. What remains is
 * everything that was never Claude-specific to begin with:
 *
 *   - `RunnerQueryConfig` — the typed, explicit description of one session:
 *     budget, turn ceiling, system-prompt append, structured-output schema,
 *     target-facing tools, and the mounted repository the run may not write
 *     to. Assembled by the phases, consumed by whichever runtime runs.
 *   - The tool policy — `buildDisallowedTools`, `evaluateToolCall`,
 *     `detectMutatingHttpCommand` — which decides, per tool call, whether it
 *     would mutate the repository under test or issue a mutating HTTP request
 *     against a target that must not be written to (PRD FR-7.6, constraint
 *     N1: the platform never files issues, opens PRs, or writes to a customer
 *     repo).
 *   - `AuditLog` — the append-only, JSON-lines record of every decision that
 *     policy made, allowed or denied.
 *
 * The hook and `canUseTool` adapters that wired the policy into the Claude
 * subprocess are gone; `sdk/gemini/client.ts` calls `evaluateToolCall`
 * in-process instead. The decision function is the same one, so the two
 * providers could never have disagreed about what a run is permitted to do,
 * and there is now only one caller of it.
 *
 * `resolveSkillsRuntime` went with them. It pinned skill discovery to this
 * repository's vendored `skills/` bundle by pointing the Claude Code
 * subprocess's `CLAUDE_CONFIG_DIR` at the repo root and allowing only the
 * `'user'` setting source, so that `cwd` — the read-only mounted customer
 * repository — could never contribute a `.claude/` or `CLAUDE.md` (hard
 * invariants 4 and 5). There is no subprocess and no setting-source cascade
 * to pin any more: the Gemini runtime has no skill-discovery mechanism at
 * all, so the invariant is now satisfied structurally rather than by
 * configuration. `skills.ts`'s `loadBundle` still reads the vendored bundle
 * and never the operator's home-directory Claude tree, and still stamps
 * `bundle_version` on every fixture.
 */
import type { Sandbox } from '../sandbox/types.js';
import { isAbsolute, relative, resolve as resolvePath } from 'node:path';
import type { AgentTool } from './agent-tool.js';
import type { Query } from './protocol.js';

// ---------------------------------------------------------------------------
// Audit log (PreToolUse deny + audit — PRD §8.4)
// ---------------------------------------------------------------------------

export type AuditDecision = 'allow' | 'deny';

/** One structured audit-log entry, JSON-lines serializable, for every tool call this client's hooks see. */
export interface AuditLogEntry {
  readonly timestamp: string;
  readonly source: 'PreToolUse' | 'canUseTool';
  readonly tool_name: string;
  readonly tool_use_id: string;
  readonly session_id: string | null;
  readonly decision: AuditDecision;
  readonly reason: string;
  readonly resolved_path: string | null;
}

export type AuditLogEntryInput = Omit<AuditLogEntry, 'timestamp'> & { readonly timestamp?: string };

/**
 * Append-only, in-process audit log of every PreToolUse/canUseTool
 * decision. `entries` is what a unit test asserts against; `toJsonLines()`
 * is the structured, transport-ready form a later task ships to the
 * control plane's run transcript.
 */
export class AuditLog {
  private readonly _entries: AuditLogEntry[] = [];

  constructor(private readonly clock: () => string = () => new Date().toISOString()) {}

  append(entry: AuditLogEntryInput): AuditLogEntry {
    const recorded: AuditLogEntry = { ...entry, timestamp: entry.timestamp ?? this.clock() };
    this._entries.push(recorded);
    return recorded;
  }

  get entries(): readonly AuditLogEntry[] {
    return this._entries;
  }

  /** Newline-delimited JSON — one structured entry per line, in append order. */
  toJsonLines(): string {
    return this._entries.map((entry) => JSON.stringify(entry)).join('\n');
  }
}

// ---------------------------------------------------------------------------
// Tool policy — disallowedTools + bash deny-list
// ---------------------------------------------------------------------------

/** Built-in tools that mutate files; always removed from the model's tool list entirely. */
export const WRITE_TOOL_NAMES = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'] as const;

/**
 * Coarse, first-layer defense-in-depth: Claude Code's own tool-name
 * allow/deny matching. `Bash` is free-form shell text, so this cannot be
 * exhaustive — the `PreToolUse` hook and `canUseTool` below are the actual
 * enforcement (path-resolved, not string-matched). Kept here anyway because
 * a name-matched deny is cheaper than a hook round-trip and denies the
 * model's tool call before it is ever attempted.
 *
 * `gh issue:*`, `gh pr:*`, `gh api:*`, `gh repo:*` and `glab:*` are here for
 * constraint N1 — the platform never files issues, opens PRs, or writes to
 * a customer repo — which matters concretely because `gh` on the build
 * machine is authenticated as the operator's own GitHub account, not a
 * sandboxed identity. `gh api:*` is denied wholesale at this coarse,
 * name-matched layer (it cannot distinguish a read `GET` from a write
 * `POST`/`PATCH`/`DELETE` here); `evaluateToolCall` below is the layer that
 * allows a read-only `gh api` GET back through.
 */
export function buildDisallowedTools(mountedRepoPath: string): string[] {
  const repo = resolvePath(mountedRepoPath);
  return [
    ...WRITE_TOOL_NAMES,
    'Bash(git commit:*)',
    'Bash(git commit --amend:*)',
    'Bash(git push:*)',
    'Bash(git push --force:*)',
    'Bash(rm -rf:*)',
    'Bash(rm -rf *:*)',
    'Bash(gh issue:*)',
    'Bash(gh pr:*)',
    'Bash(gh api:*)',
    'Bash(gh repo:*)',
    'Bash(glab:*)',
    `Bash(*>${repo}*)`,
    `Bash(*>>${repo}*)`,
  ];
}

// ---------------------------------------------------------------------------
// PreToolUse / canUseTool decision — path resolution + write detection
// ---------------------------------------------------------------------------

export interface ToolDecision {
  readonly decision: AuditDecision;
  readonly reason: string;
  readonly resolvedPath: string | null;
}

const FILE_PATH_TOOLS = new Set<string>(WRITE_TOOL_NAMES);

/**
 * Per-tool name of the input field carrying the target path. Every
 * `FILE_PATH_TOOLS` member uses `file_path` per the SDK's own
 * `sdk-tools.d.ts` except `NotebookEdit`, whose `NotebookEditInput` uses
 * `notebook_path` — hardcoding `file_path` for all of them silently allows
 * a `NotebookEdit` write inside the mounted repo and logs a factually wrong
 * "outside the repo" reason.
 */
const TARGET_PATH_FIELD: Readonly<Record<string, string>> = {
  NotebookEdit: 'notebook_path',
};

function targetPathField(toolName: string): string {
  return TARGET_PATH_FIELD[toolName] ?? 'file_path';
}

const GIT_COMMIT_RE = /\bgit\s+commit\b/;
const GIT_PUSH_RE = /\bgit\s+push\b/;
function isRecursiveForceDelete(command: string): boolean {
  for (const segment of command.split(/[;&|()\n]+/)) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index] ?? '';
      const base = token.includes('/') ? token.slice(token.lastIndexOf('/') + 1) : token;
      if (base !== 'rm') continue;
      let recursive = false;
      let force = false;
      for (const flag of tokens.slice(index + 1)) {
        if (flag === '--recursive') recursive = true;
        else if (flag === '--force') force = true;
        else if (/^-[A-Za-z]+$/.test(flag)) {
          if (flag.includes('r') || flag.includes('R')) recursive = true;
          if (flag.includes('f')) force = true;
        }
      }
      if (recursive && force) return true;
    }
  }
  return false;
}
// N1 — the platform never files issues, opens PRs, or writes to a customer
// repo. `gh` on the build machine is authenticated as the operator's real
// GitHub account, so `gh issue create`/`gh pr create`/`gh repo <write>` and
// GitLab's `glab` equivalent are denied unconditionally, regardless of
// target — the same treatment as `git commit`/`git push` above.
const GH_ISSUE_RE = /\bgh\s+issue\b/;
const GH_PR_RE = /\bgh\s+pr\b/;
const GH_REPO_RE = /\bgh\s+repo\b/;
const GLAB_RE = /\bglab\b/;
// `gh api` is different: a read-only GET (e.g. `gh api repos/o/r` to look
// up metadata) is legitimate and used elsewhere in a run, so only a
// non-GET call — one that passes -X/--method with something other than
// GET — is denied here. `gh api`'s own default verb (no -X/--method at
// all) is GET, so an unqualified `gh api <path>` is allowed too.
const GH_API_RE = /\bgh\s+api\b/;
const GH_API_METHOD_RE = /(?:-X|--method)(?:=|\s+)(\S+)/i;
// Global so every `>`/`>>` redirect in a command is inspected, not just the
// first — a decoy leading redirect (`ls > /dev/null; echo payload > pwn.txt`)
// must not hide a later real write into the mounted repo. Relative targets
// are also invisible to the layer-1 disallowedTools Bash glob deny-list
// (which only matches a literal absolute-repo-path substring), so this is
// the only real defense for that case, not a backstop.
const REDIRECT_RE = />>?\s*([^\s;&|]+)/g;

// A non-destructive-only run (every production target — `env/mode-b.ts`
// refuses to provision one without this policy) restricts the recording
// `http_request` tool to NON_DESTRUCTIVE_METHODS and withholds the browser's
// click/fill tools entirely. Bash is the one remaining way to reach the
// target, and a shell command is free-form text, so this is where that policy
// is either kept or quietly broken: `curl -X POST https://target/orders` is
// invisible to both of those layers.
//
// Name-matched and therefore not exhaustive — a model that writes a Python
// script still gets out. It is the same defense-in-depth tier as the
// git/gh rules above, not a sandbox: the enforceable guarantee is that the
// three tools the phase actually offers cannot mutate, and this closes the
// obvious shell route around them.
const CURL_RE = /\bcurl\b/;
const WGET_RE = /\bwget\b/;
const NON_MUTATING_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
// curl/wget's explicit verb flag.
const HTTP_METHOD_FLAG_RE = /(?:-X|--request|--method)(?:=|\s+)['"]?([A-Za-z]+)/;
// curl infers POST/PUT from a body or upload flag with no -X at all, so the
// flags themselves are the signal. `--data-urlencode`, `--data-binary` and
// friends are all covered by the `--data` prefix.
const CURL_BODY_FLAG_RE = /(?:^|\s)(?:-d|--data(?:-[a-z]+)?|-F|--form|-T|--upload-file)(?:=|\s|$)/;
const WGET_BODY_FLAG_RE = /(?:^|\s)--(?:post-data|post-file|body-data|body-file)(?:=|\s|$)/;
// httpie's positional verb: `http POST https://target/orders`.
const HTTPIE_METHOD_RE = /\b(?:http|https|httpie)\s+(?:-\S+\s+)*(POST|PUT|PATCH|DELETE)\b/i;

/**
 * Detects a shell command that would issue a mutating HTTP request, for the
 * non-destructive-only policy. Returns the offending verb/flag for the deny
 * reason, or null when the command carries no mutation signal.
 */
export function detectMutatingHttpCommand(command: string): string | null {
  const isCurl = CURL_RE.test(command);
  const isWget = WGET_RE.test(command);

  if (isCurl || isWget) {
    const methodMatch = command.match(HTTP_METHOD_FLAG_RE);
    const method = methodMatch?.[1]?.toUpperCase();
    if (method !== undefined && !NON_MUTATING_METHODS.has(method)) {
      return method;
    }
    if (isCurl && CURL_BODY_FLAG_RE.test(command)) {
      return 'a request body/upload flag (implies POST/PUT)';
    }
    if (isWget && WGET_BODY_FLAG_RE.test(command)) {
      return 'a request body flag (implies POST)';
    }
  }

  const httpieMatch = command.match(HTTPIE_METHOD_RE);
  if (httpieMatch?.[1] !== undefined) {
    return httpieMatch[1].toUpperCase();
  }

  return null;
}

function toAbsolutePath(candidate: string, cwd: string): string {
  return isAbsolute(candidate) ? resolvePath(candidate) : resolvePath(cwd, candidate);
}

function isInsideRepo(candidate: string, mountedRepoPath: string): boolean {
  const rel = relative(mountedRepoPath, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Pure decision function shared by the `PreToolUse` hook and `canUseTool`:
 * resolves the tool call's target path (a `file_path` for the file-editing
 * tools, or a `>`/`>>` redirection target for `Bash`) and denies it only
 * when that resolved path is inside the mounted repository under test —
 * the same repository the model's own tools are removed from at the
 * `disallowedTools` layer, so this mainly catches `Bash`-based attempts to
 * route around that removal, plus `git commit`/`git push`/`rm -rf`, which
 * are denied unconditionally regardless of target. `gh issue`/`gh
 * pr`/`gh repo`/`glab` are denied unconditionally too, and `gh api` is
 * denied whenever it is used for anything other than a GET, per constraint
 * N1 — the platform never files issues, opens PRs, or writes to a customer
 * repo.
 */
export function evaluateToolCall(
  toolName: string,
  toolInput: Record<string, unknown>,
  context: { readonly mountedRepoPath: string; readonly cwd: string; readonly nonDestructiveOnly?: boolean },
): ToolDecision {
  const mountedRepoPath = resolvePath(context.mountedRepoPath);

  if (FILE_PATH_TOOLS.has(toolName)) {
    const field = targetPathField(toolName);
    const filePath = typeof toolInput[field] === 'string' ? toolInput[field] : undefined;
    const resolved = filePath !== undefined ? toAbsolutePath(filePath, context.cwd) : null;
    if (resolved !== null && isInsideRepo(resolved, mountedRepoPath)) {
      return {
        decision: 'deny',
        reason: `${toolName} would write to "${resolved}", inside the read-only mounted repository under test.`,
        resolvedPath: resolved,
      };
    }
    return { decision: 'allow', reason: `${toolName} target is outside the mounted repository under test.`, resolvedPath: resolved };
  }

  if (toolName === 'Bash') {
    const command = typeof toolInput.command === 'string' ? toolInput.command : '';

    if (GIT_COMMIT_RE.test(command) || GIT_PUSH_RE.test(command)) {
      return {
        decision: 'deny',
        reason: `Bash command "${command}" attempts a git commit/push; the runner never mutates the repository under test.`,
        resolvedPath: null,
      };
    }
    if (isRecursiveForceDelete(command)) {
      return { decision: 'deny', reason: `Bash command "${command}" attempts a recursive forced delete (rm -rf); denied unconditionally.`, resolvedPath: null };
    }

    if (context.nonDestructiveOnly === true) {
      const mutation = detectMutatingHttpCommand(command);
      if (mutation !== null) {
        return {
          decision: 'deny',
          reason:
            `Bash command "${command}" would issue a mutating HTTP request (${mutation}) under a non-destructive-only action policy. ` +
            'Use the http_request tool, which is restricted to GET/HEAD/OPTIONS for this target and is the only path that produces an evidence_id.',
          resolvedPath: null,
        };
      }
    }

    if (GH_ISSUE_RE.test(command) || GH_PR_RE.test(command) || GH_REPO_RE.test(command) || GLAB_RE.test(command)) {
      return {
        decision: 'deny',
        reason: `Bash command "${command}" attempts to file an issue, open a pull request, or write to a repository via gh/glab; denied unconditionally per N1 (the platform never files issues, opens PRs, or writes to a customer repo).`,
        resolvedPath: null,
      };
    }

    if (GH_API_RE.test(command)) {
      const methodMatch = command.match(GH_API_METHOD_RE);
      const method = methodMatch?.[1]?.toUpperCase();
      if (method !== undefined && method !== 'GET') {
        return {
          decision: 'deny',
          reason: `Bash command "${command}" calls "gh api" with a non-GET method ("${method}"); denied unconditionally per N1 (the platform never files issues, opens PRs, or writes to a customer repo).`,
          resolvedPath: null,
        };
      }
    }

    for (const redirectMatch of command.matchAll(REDIRECT_RE)) {
      const rawTarget = redirectMatch[1];
      if (rawTarget === undefined) {
        continue;
      }
      const target = toAbsolutePath(rawTarget, context.cwd);
      if (isInsideRepo(target, mountedRepoPath)) {
        return {
          decision: 'deny',
          reason: `Bash command "${command}" redirects into "${target}", inside the read-only mounted repository under test.`,
          resolvedPath: target,
        };
      }
    }
  }

  return { decision: 'allow', reason: 'No repo-mutating write operation detected.', resolvedPath: null };
}


// ---------------------------------------------------------------------------
// Tool policy context
// ---------------------------------------------------------------------------

/**
 * The context `evaluateToolCall` needs to decide one tool call, plus the log
 * the decision is appended to.
 *
 * This used to be the config for two adapters — a `PreToolUse` hook and a
 * `canUseTool` callback — that wired the same decision into the Claude Code
 * subprocess twice, belt-and-braces, because a subprocess could reach a tool
 * by more than one path. The Gemini runtime executes every tool in-process
 * through `sdk/gemini/target-tools.ts` and `sdk/gemini/builtin-tools.ts`, so
 * there is exactly one call path and exactly one gate on it. Losing the
 * second, independent gate is a real reduction in defence depth; what
 * replaces it is that the surface it was defending is no longer there.
 */
export interface ToolPolicyConfig {
  readonly mountedRepoPath: string;
  readonly auditLog: AuditLog;
  readonly cwd?: string;
  /**
   * Denies shell commands that would issue a mutating HTTP request. Set for
   * every production target — see `detectMutatingHttpCommand`.
   */
  readonly nonDestructiveOnly?: boolean;
}

// ---------------------------------------------------------------------------
// Session config + client
// ---------------------------------------------------------------------------

/** Everything a runtime needs to execute one session. */
export interface RunnerQueryConfig {
  /** Absolute path to the customer repository as mounted read-only inside the sandbox (PRD AR-4). */
  readonly mountedRepoPath: string;
  /** Working directory for the session; defaults to `mountedRepoPath`. */
  readonly cwd?: string;
  /** Per-phase cost ceiling in USD (PRD FR-8.2). */
  readonly maxBudgetUsd: number;
  /** Per-phase loop ceiling. */
  readonly maxTurns: number;
  /** Appended to the runtime's own system prompt — the untrusted-input framing + no-mutation directive from `runner/src/prompts/system/*.md`. */
  readonly systemPromptAppend: string;
  /** JSON Schema the session's structured answer is validated against — omit for a call that produces no structured tool (hard invariant 2). */
  readonly structuredOutputSchema?: Record<string, unknown>;
  /** Held only by the runner process, never the sandbox (hard invariant 8 / AR-8). */
  readonly apiKey?: string;
  /**
   * What this call needs from a model, named by kind rather than by model id
   * — see `sdk/gemini/client.ts`'s `ModelTier`. A phase knows whether its
   * work is reasoning-depth-bound or tool-volume-bound; it does not know
   * which model is currently the right price/depth trade, and hard-coding
   * one in a phase would put a provider's model id in provider-neutral code.
   * Absent means the runtime's default tier, which is deliberately the
   * expensive one: a phase that under-measures because it silently got a
   * smaller model produces a result that looks like a smaller product.
   */
  readonly modelTier?: 'deep' | 'fast';
  /** Base environment the session's shell tool runs under — explicit, not read from `process.env` implicitly, so session assembly stays deterministic and testable. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The run's sandbox — every execution of repository-supplied code goes through it (ADR 0038). Absent means `LocalProcessSandbox`, which isolates nothing. */
  readonly sandbox?: Sandbox;
  /** Audit log every tool-policy decision for this call is appended to. */
  readonly auditLog: AuditLog;
  /**
   * Applies the non-destructive-only action policy to this session's shell
   * tool, matching the restriction `http-capture.ts`/`browser.ts` already
   * apply to their own tools. Set for every production target.
   */
  readonly nonDestructiveOnly?: boolean;
  /**
   * Target-facing tools exposed to the session — the recording HTTP tool
   * (`../tools/http-capture.ts`) and the browser tool (`../tools/browser.ts`)
   * when a target is provisioned. Passed through rather than built here so
   * this module keeps knowing nothing about the target environment.
   */
  readonly extraTools?: readonly AgentTool[];
}

/**
 * Which execution mode a concrete `SdkClient` actually dispatches through —
 * `'live'` for `sdk/gemini/client.ts`'s `createGeminiSdkClient` (a real model
 * call, or a test's stub standing in for one — the code path is the live path
 * regardless of what the injected session does), `'replay'` for
 * `record/fixture-sdk-client.ts`'s `createFixtureSdkClient` (recorded
 * fixtures, never the network). `pipeline.ts` reads this off the `SdkClient`
 * it was actually configured with to stamp the hand-off's `run_mode` — a
 * structural fact about which client ran, not a separately-set config flag
 * that could disagree with it.
 */
export type SdkClientMode = 'live' | 'replay';

export interface SdkClient {
  /** Which execution mode this client dispatches through — see `SdkClientMode`. */
  readonly mode: SdkClientMode;
  /** Starts one session and returns it as a `Query` — an async generator of `SDKMessage`. */
  run(prompt: string, config: RunnerQueryConfig): Query;
}

/**
 * Builds an `SdkClient` from a function that starts one session per call.
 *
 * The runner has exactly two real clients — the Gemini runtime and the
 * fixture replayer — and this is neither. It is the injection point that
 * `createSdkClient({ query })` used to provide before the Claude SDK was
 * dropped: the way a test drives real phase and pipeline code against a
 * scripted message stream without a model, which is what makes
 * docs/CONVENTIONS.md's "No test makes a live model call" enforceable rather
 * than aspirational. It is exported from production code for that reason and
 * has no production caller.
 */
export function createSdkClientFrom(
  run: (prompt: string, config: RunnerQueryConfig) => Query,
  mode: SdkClientMode = 'live',
): SdkClient {
  return { mode, run };
}
