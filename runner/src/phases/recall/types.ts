/**
 * Shared types for phase 1.8 — independent recall estimation (PRD §6.4.1,
 * FR-1.8). See `runner/src/phases/recall/index.ts` for the module doc
 * explaining why this phase never touches the model at all.
 */
import type { Sandbox } from '../../sandbox/types.js';
import type { RepoSource } from '../../repo/types.js';
import type { CapabilityMap } from '../../schemas/index.js';

/**
 * The four independent-discovery mechanisms FR-1.8.1/FR-1.8.2 name, plus
 * `graphql` split out from `openapi` since they're different schema formats
 * with different enumeration code, plus `mobile_nav` (FR-M7) — without which
 * an app's screens are enumerated by nothing, so they are neither `mapped` nor
 * a `miss` and leave the recall calculation entirely.
 */
export type MissSource = 'route_table' | 'crawl' | 'openapi' | 'graphql' | 'cli_help' | 'mobile_nav';

/** Priority order used when the same real-world entry point is independently rediscovered by more than one source (`match.ts`'s `dedupeEnumeratedItems`) — the most direct/authoritative source names the miss. */
export const SOURCE_PRIORITY: readonly MissSource[] = [
  'route_table',
  // Beside `route_table` because it is the same kind of evidence: a declaration
  // in the repository's own source, read statically. Below it only because a
  // web route and a mobile screen practically never collide, so the ordering
  // between the two is close to unobservable.
  'mobile_nav',
  'openapi',
  'graphql',
  'cli_help',
  'crawl',
];

/**
 * One entry point a source discovered, before it is checked against the
 * Capability Map. Never part of the phase's public output on its own —
 * `matchKeys`/`dedupeKeys` are internal details `match.ts` uses to
 * diff/dedupe and are dropped before a `ComprehensionMiss` is built.
 */
export interface EnumeratedItem {
  /** Human-readable canonical form, e.g. `"GET /tasks/:param"`, `"cli:list active"`, `"graphql:mutation:createTask"`. */
  readonly identifier: string;
  readonly source: MissSource;
  /** Names something real: a file path (optionally `:<line>`), a URL crawled, an OpenAPI operationId, a `--help` line — never invented. */
  readonly evidence: string;
  /**
   * Every normalized form this item could plausibly be known by in the
   * Capability Map — used only for `isMapped`/`buildMappedKeys` matching
   * against `entry_points`, which may legitimately omit a method (a
   * wildcard). Deliberately broader than `dedupeKeys` — it's what lets a
   * method-less Capability Map entry match a specific `GET /tasks`
   * discovery, but for exactly that reason it must never be used to decide
   * whether two *discovered* items are "the same" (see `dedupeKeys`).
   */
  readonly matchKeys: readonly [string, ...string[]];
  /**
   * The narrower key set `dedupeEnumeratedItems` unions on to decide two
   * independent sources found the *same real entry point* — method+path
   * when a method is known (never the bare path alone), so "GET /tasks"
   * and "POST /tasks" never collapse into one just because they share a
   * path. Two items merge only when a `dedupeKeys` entry collides, never
   * merely a `matchKeys` entry.
   */
  readonly dedupeKeys: readonly [string, ...string[]];
}

/**
 * One capability the platform found by mechanism but the comprehension
 * agent's map has no matching entry for (FR-1.8.3) — "recorded as
 * comprehension misses ... named individually, not summarized." This is
 * the *only* shape a miss is ever reported in; there is deliberately no
 * companion "missCount"-only field anywhere in this module (this task's
 * AC1) — `misses.length` is the count.
 */
export interface ComprehensionMiss {
  readonly identifier: string;
  readonly source: MissSource;
  readonly evidence: string;
}

/** Why one independent-discovery source produced nothing (or less than it otherwise would have) — AC5: a source failing never fails the phase. */
export interface DegradedSource {
  readonly source: MissSource;
  readonly reason: string;
}

/**
 * Phase 1.8's sole output. Deliberately `{ enumerated, mapped, misses }` —
 * both counts plus the fully individually-named miss list, and nothing
 * that looks like a precomputed ratio (no `recall`, `recall_estimate`,
 * `recall_percent`, ... field anywhere here). PRD §6.4.1's
 * `Recall_est = mapped / (mapped + unmapped_discovered)` is arithmetic the
 * Go control plane owns (docs/CONVENTIONS.md hard invariant 1 — "Scoring
 * arithmetic is Go-only") — `enumerated === mapped + misses.length` always
 * holds here, so `backend/internal/scoring` recomputes the ratio from
 * exactly these two counts (see that package's `Score()`, which already
 * takes `mapped` capabilities and a miss list and derives
 * `RecallEstimatePercent` itself; this task's AC4 test pins that the
 * runner never does that division itself).
 */
export interface RecallPhaseResult {
  /** Count of unique independently-discovered entry points, deduplicated across all five sources by `match.ts`'s normalization. */
  readonly enumerated: number;
  /** Count of those that matched an `entry_points` entry somewhere in the Capability Map (or, for pre-`aa44f5b` maps whose capability_key middle segment is still a path, that legacy segment — see `match.ts`'s `buildMappedKeys`). Always `enumerated - misses.length`. */
  readonly mapped: number;
  /** Every unmatched entry point, individually — FR-1.8.3. */
  readonly misses: readonly ComprehensionMiss[];
  /** Per-source degradation reasons (AC5) — present even for a fully successful run, as an empty array, never omitted. */
  readonly degraded_sources: readonly DegradedSource[];
  readonly ran_at: string;
  readonly elapsed_ms: number;
}

// ---------------------------------------------------------------------------
// Per-source config — each source is independently optional; a source with
// no config simply degrades with a reason rather than failing the phase.
// ---------------------------------------------------------------------------

/** `typeof fetch` — mirrors `runner/src/env/readiness.ts`'s `FetchFn` so the crawl source and Mode B provisioning share the exact same injectable shape without importing across seams. */
export type FetchFn = typeof fetch;

export interface CrawlConfig {
  /** Mode B's provisioned base URL (`ProvisionedTargetEnv.baseUrl`). Omit to skip the crawl source — it degrades with reason `'no base URL supplied'`, not a phase failure. */
  readonly baseUrl?: string;
  readonly fetchFn?: FetchFn;
  readonly maxPages?: number;
  readonly maxDepth?: number;
}

/** Runs one CLI invocation and captures its output — injectable so no test spawns a real process; mirrors `repo/shallow-clone.ts`'s `GitRunner` seam. */
export type CliRunner = (
  args: readonly string[],
  options: { readonly cwd?: string; readonly sandbox?: Sandbox },
) => Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>;

export interface CliConfig {
  /** Executable to invoke, e.g. `process.execPath` (node) or an absolute path to a compiled binary. Omit to auto-detect from the repo's `package.json` `bin` field. */
  readonly command?: string;
  /** Args prepended before the discovered subcommand path and trailing `--help`, e.g. `['/abs/path/to/cli.js']` when `command` is a node interpreter. */
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly runner?: CliRunner;
  /**
   * The run's sandbox (ADR 0038). Passed to every `CliRunner` invocation:
   * `--help` enumeration runs the repository's own executable, and it is the
   * earliest repo-controlled code in a run. Absent means `defaultCliRunner`
   * falls back to its own `LocalProcessSandbox`, which isolates nothing.
   */
  readonly sandbox?: Sandbox;
  readonly maxDepth?: number;
  readonly maxCommands?: number;
}

export interface RecallPhaseConfig {
  /** Already-`prepare()`d (or preparable) source for the repository under test — the only way route-table/openapi/graphql enumeration reads its files. */
  readonly repoSource: RepoSource;
  readonly capabilityMap: CapabilityMap;
  readonly crawl?: CrawlConfig;
  readonly cli?: CliConfig;
  /** Clock injection for deterministic `ran_at` in tests. */
  readonly now?: () => Date;
  /** Values to scrub from evidence before the result is returned (hard invariant 8) — same contract as `redact/redact.ts`'s `knownSecrets`. */
  readonly knownSecrets?: readonly string[];
}
