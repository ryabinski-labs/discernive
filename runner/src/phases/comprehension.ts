/**
 * Phase 1 — repository comprehension → Capability Map (PRD §7.1, FR-1.*).
 *
 * Drives one `query()` session, guided by the vendored `product-manager`
 * skill, over the read-only repository under test and produces a
 * schema-valid Capability Map (`runner/src/schemas/capability_map.schema.json`)
 * via `outputFormat: { type: 'json_schema' }` (docs/CONVENTIONS.md hard
 * invariant 2). This module is the *only* place phase 1's own code touches
 * the repository — always through the injected `RepoSource`, never a raw
 * `fs` call — so `.claude/**`/`CLAUDE.md` exclusion (hard invariant 4) holds
 * for this phase's own reads regardless of what the live model's sandboxed
 * tools do on disk.
 *
 * Two things make this phase different from a bare `query()` call:
 *
 * 1. **Checkpoint protocol.** The system prompt asks the model to emit one
 *    `CAPABILITY_FOUND: <json>` line per capability as it finds it, and one
 *    `AMBIGUITY: <text>` line per thing it could not resolve confidently —
 *    *before* its final structured answer. Free-text lines, not another
 *    `outputFormat` call, because the SDK only enforces schema conformance
 *    on the session's single structured result; a mid-session tool-use
 *    payload the model chooses to emit isn't schema-checked and doesn't need
 *    to be, since it's a recovery signal, not the phase's real wire output.
 *    Ambiguities always end up in `comprehension_notes` — never guessed into
 *    a capability (this task's spec, PRD FR-1.2).
 * 2. **Timebox.** A 10-minute default wall-clock deadline
 *    (`DEFAULT_TIMEOUT_MS`) races the message stream. Exceeding it degrades
 *    the phase — returns normally with `status: 'degraded'`, the
 *    checkpointed capabilities found so far, and a recorded reason — rather
 *    than throwing, so the run pipeline continues (PRD FR-8.2's "degrade
 *    gracefully" pattern, applied to wall-clock time instead of budget).
 */
import type { Sandbox } from '../sandbox/types.js';
import type { Query, SDKMessage } from '../sdk/protocol.js';
import { extractStructuredOutputs } from '../record/structured-output.js';
import { loadSystemPrompt, SYSTEM_PROMPT_DIR } from '../prompts/system.js';
import type { AuditLog, SdkClient } from '../sdk/client.js';
import { withTransientRetry, type TransientRetryConfig } from '../sdk/retry.js';
import type { RepoRelativePath, RepoSource } from '../repo/types.js';
import type { Capability, CapabilityMap } from '../schemas/index.js';
import { normalizeOrigin, PROTOCOL_HTTP, PROTOCOL_NON_HTTP } from './capability-origin.js';
import { CAPABILITY_MAP_SCHEMA, validateCapabilityMap } from './capability-map-validator.js';
import { reconcileWithCheckpoints } from './comprehension-reconcile.js';

// ---------------------------------------------------------------------------
// Config / result types
// ---------------------------------------------------------------------------

/** Wall-clock ceiling for the whole phase — this task's spec: "A 10-minute timebox degrades the phase rather than failing the run." */
export const DEFAULT_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_MAX_BUDGET_USD = 3;
export const DEFAULT_MAX_TURNS = 80;
/** How much of the repository's own text this phase reads itself, to seed the prompt with real content up front rather than relying only on the live session's own tool calls. */
export const DEFAULT_DIGEST_FILE_CAP = 80;
/**
 * Raised from 40_000. At the old ceiling a real product could not fit its own
 * route tables and its pages in the same digest — example-math's tier-1 and
 * tier-2 files alone exceed 40 KB — so the ranking below would have fixed
 * which files were starved without fixing that they were starved. The extra
 * ~80 KB is roughly 20k tokens on one comprehension call, cents against a run
 * that costs dollars, and it buys the phase the difference between reading a
 * product's interface and guessing at it.
 */
export const DEFAULT_DIGEST_BYTE_CAP = 120_000;
/**
 * Per-file ceiling, so no single file can take the digest with it. This is the
 * other half of the example-math failure: `.github/workflows/deploy.yml` is 18.5 KB
 * and took 46% of the whole budget on its own. A file longer than this is read
 * head-first and marked truncated — the top of a route table or a page component
 * is where its entry points are.
 */
export const DEFAULT_DIGEST_FILE_BYTE_CAP = 6_000;

export interface ComprehensionPhaseConfig {
  /** Resolves the repository under test — the only source this phase's own code reads from (never raw `fs`). Must already be `prepare()`d, or this call prepares it. */
  readonly repoSource: RepoSource;
  /** Injected so no test makes a live model call (docs/CONVENTIONS.md "Testing"). */
  readonly sdkClient: SdkClient;
  readonly auditLog: AuditLog;
  readonly maxBudgetUsd?: number;
  readonly maxTurns?: number;
  /** Overrides `DEFAULT_TIMEOUT_MS` — tests use a small value instead of waiting 10 real minutes. */
  readonly timeoutMs?: number;
  /** Clock injection for deterministic `provenance_at` timestamps in tests. */
  readonly now?: () => Date;
  /** Provider-neutral model credential — see `RunnerQueryConfig.apiKey`. */
  readonly apiKey?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The run's sandbox — see `pipeline.ts`'s `PipelineConfig.sandbox` (ADR 0038). */
  readonly sandbox?: Sandbox;
  readonly systemPromptDir?: string;
  readonly digestFileCap?: number;
  readonly digestByteCap?: number;
  /** Overrides `DEFAULT_DIGEST_FILE_BYTE_CAP` — how much of any one file the digest may take. */
  readonly digestFileByteCap?: number;
  /**
   * Bounds how often a transient upstream failure may cost this phase its
   * whole session. Omitted keeps `withTransientRetry`'s defaults; the pipeline
   * supplies the run's budget guard and the event hook so a discarded attempt
   * is both paid for and visible.
   */
  readonly retry?: TransientRetryConfig;
}

export type ComprehensionPhaseStatus = 'completed' | 'degraded';

export interface ComprehensionPhaseResult {
  readonly status: ComprehensionPhaseStatus;
  /** Always schema-valid against `capability_map.schema.json` — for a degraded run this is a partial map assembled from checkpoints, never a half-shaped object. */
  readonly capability_map: CapabilityMap;
  /** Ambiguities the model flagged rather than guessed (PRD FR-1.2). Always an array, never null/undefined, even when empty — this task's AC5. */
  readonly comprehension_notes: string[];
  /** Present iff `status === 'degraded'`; names why (timebox, missing structured output, schema-invalid output). */
  readonly degraded_reason: string | null;
  readonly elapsed_ms: number;
  readonly ran_at: string;
  readonly message_count: number;
  /**
   * Exactly which files the platform pre-read into the prompt, in the order it
   * read them. Reported because the digest decides what this phase can see, and
   * until now it was invisible: a run could report 83 missed entry points while
   * nothing anywhere said the model had been handed six CI workflows and a
   * truncated `go.mod`. A short list here is itself the finding.
   */
  readonly digest_files_read: readonly string[];
}

// ---------------------------------------------------------------------------
// Repo digest — this phase's own reads, always through RepoSource
// ---------------------------------------------------------------------------

/**
 * PRD §7.1's reading list, in descending order of how much a file tells you
 * about *what the product does*. The rank is load-bearing, not cosmetic: the
 * byte budget is spent tier by tier, so a route table is read before a CI
 * workflow rather than after it.
 *
 * Before this was ranked it was one flat list consumed in `listRepoFiles()`
 * order, which is `Array.prototype.sort()` — lexicographic. `.github/` sorts
 * to the front of essentially every repository, so deployment config got first
 * claim on the budget everywhere. On the example-math production target the
 * entire 40 KB digest was `.env.example`, five GitHub Actions workflows and a
 * truncated `go.mod`: seven files, not one route handler, not one page. The
 * comprehension phase then had to discover a 48-capability product from CI
 * YAML plus its own unaided Glob/Grep, which is why two runs of the same
 * commit mapped 48 and 69 capabilities and scored 0% and 65% recall.
 *
 * The tiers also close a blind spot the flat list had regardless of ordering:
 * nothing in it could match a web interface. `routes?/` does not match
 * `router/`, so a SPA's route table was invisible; there was no `pages/`,
 * `views/` or `screens/` pattern, so page components were invisible; and
 * `commands?/` does not match `cmd/`, so a Go binary's entry points were too.
 * See docs/adr/0028-the-digest-decides-what-comprehension-can-see.md.
 */
const DIGEST_TIERS: readonly (readonly RegExp[])[] = [
  // 1. What the product says about itself, in its own words or its own machine-readable contract.
  [
    /(^|\/)readme(\.[^/]+)?$/i,
    /(^|\/)\.well-known\/[^/]*capabilit[^/]*\.json$/i,
    /(^|\/)product-capabilities\.json$/i,
    /openapi\.(ya?ml|json)$/i,
    /schema\.graphql$/i,
  ],
  // 2. Where the product can be entered — the route tables, on every surface it has.
  [
    /(^|\/)routers?\//i,
    /(^|\/)routes?\//i,
    /(^|\/)cmd\//i,
    /(^|\/)commands?\//i,
    /(^|\/)cli\//i,
    /(^|\/)index\.html$/i,
  ],
  // 3. The interface itself. Absent from the pattern list entirely until now.
  [/(^|\/)pages?\//i, /(^|\/)views?\//i, /(^|\/)screens?\//i, /(^|\/)app\/(?:[^/]+\/)*(?:page|layout|route)\.[cm]?[jt]sx?$/i],
  // 4. What the entry points actually do.
  [/(^|\/)controllers?\//i, /(^|\/)handlers?\//i],
  // 5. Shape: dependencies, configuration surface, persisted model.
  [/(^|\/)package\.json$/, /(^|\/)go\.mod$/, /(^|\/)cargo\.toml$/, /(^|\/)\.env\.example$/, /(^|\/)migrations?\//i],
  // 6. Prose. Often the best description of intent, but long, and a repository can carry a lot of it.
  [/^docs\//i],
  // 7. Deployment config. Real signal about surfaces and env, but it describes
  //    how the product ships rather than what it does, so it must never outbid
  //    a route table. Last on purpose.
  [/\.(ya?ml)$/i],
];

/**
 * Never digested, at any tier. A test describes the product's *checks*, and in
 * a well-tested repository it outnumbers the source it covers — 10 of the 24
 * files under example-math's `backend/internal/routes/` are tests. Reading them
 * costs budget that the thing under test needs. The comprehension session can
 * still open any of them with its own tools; this only governs what the
 * platform pre-reads.
 */
const DIGEST_EXCLUSIONS: readonly RegExp[] = [
  /(^|\/)[^/]*_test\.go$/i,
  /\.(test|spec)\.[cm]?[jt]sx?$/i,
  /(^|\/)tests?\//i,
  /(^|\/)__tests__\//i,
  /(^|\/)testdata\//i,
];

/**
 * Ranks a repository's files for digest reading: tier order first, then
 * lexicographic within a tier so the result stays deterministic. A file
 * matching more than one tier takes its best (lowest) one.
 */
export function rankDigestCandidates(allFiles: readonly RepoRelativePath[]): RepoRelativePath[] {
  const ranked: { readonly file: RepoRelativePath; readonly tier: number }[] = [];
  for (const file of allFiles) {
    if (DIGEST_EXCLUSIONS.some((pattern) => pattern.test(file))) {
      continue;
    }
    const tier = DIGEST_TIERS.findIndex((patterns) => patterns.some((pattern) => pattern.test(file)));
    if (tier !== -1) {
      ranked.push({ file, tier });
    }
  }
  return ranked.sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : a.file.localeCompare(b.file))).map((entry) => entry.file);
}

export interface RepoDigest {
  readonly text: string;
  readonly filesRead: readonly RepoRelativePath[];
  readonly allFiles: readonly RepoRelativePath[];
}

/**
 * Builds a bounded text digest of the repository by reading a capped set of
 * likely-relevant files through `repoSource` — the *only* file access this
 * phase's own code performs (AC3: a repo-source spy must see nothing under
 * `.claude/` or `CLAUDE.md`, which holds automatically here because
 * `RepoSource.listFiles()`/`readFile()` already exclude them — see
 * `runner/src/repo/blocked-paths.ts`).
 */
export async function buildRepoDigest(
  repoSource: RepoSource,
  opts: { readonly fileCap: number; readonly byteCap: number; readonly fileByteCap?: number },
): Promise<RepoDigest> {
  const allFiles = await repoSource.listFiles();
  const candidates = rankDigestCandidates(allFiles).slice(0, opts.fileCap);
  const fileByteCap = opts.fileByteCap ?? DEFAULT_DIGEST_FILE_BYTE_CAP;

  const sections: string[] = [];
  const filesRead: RepoRelativePath[] = [];
  let used = 0;
  for (const file of candidates) {
    if (used >= opts.byteCap) {
      break;
    }
    const content = await repoSource.readFile(file);
    // Bounded twice: by what is left of the whole digest, and by this file's
    // own share of it. The per-file bound is what stops one long file ending
    // the loop for everything ranked below it.
    const limit = Math.min(opts.byteCap - used, fileByteCap);
    const snippet = content.length > limit ? `${content.slice(0, limit)}\n…(truncated)` : content;
    used += snippet.length;
    filesRead.push(file);
    sections.push(`## ${file}\n${snippet}`);
  }

  return { text: sections.join('\n\n'), filesRead, allFiles };
}

// ---------------------------------------------------------------------------
// Prompt assembly
// ---------------------------------------------------------------------------

const CHECKPOINT_PROTOCOL = `## Checkpoint protocol (platform requirement, not part of the product-manager skill)

Before your final structured answer, as you identify each capability, emit
one line of exactly this form:

CAPABILITY_FOUND: {"capability_key":"...","name":"...","surface":"web|api|cli|mobile|background","criticality":"critical|high|medium|low","intended_behavior":"...","acceptance_criteria":["..."],"entry_points":["..."],"doc_references":["..."],"origin":"https://...","protocol":"http|non_http","requires_session":"yes|no|unknown"}

One JSON object per line, no other text on that line. This lets the platform
recover the capabilities you had already found if the run is interrupted by
its timebox before you finish. It does not replace your final structured
output — emit both.

Whenever the repository is ambiguous, contradictory, or you cannot confirm a
capability confidently, do not guess. Emit a line of the form:

AMBIGUITY: <one sentence describing what's unclear and why>

Every capability's provenance — its entry_points and/or doc_references —
must name something you actually read: a file path (optionally with a
":<line>" suffix), a route, or a doc section reference. Never invent a path.

entry_points is mandatory and must hold at least one entry on every single
capability, including background jobs and scheduled work — give those the
source location that starts them (e.g. "backend/cmd/scheduler/main.go").
State where the capability is reached: an HTTP method and path
("GET /app/export"), a CLI command, a GraphQL operation name, or a source
location. It is the only field the platform can match your map against when
it independently re-discovers this product's surface, and capability_key is
not a substitute — that field's middle segment is a plain group name
("auth", "seats"), never a route. A capability you list without an entry
point is not counted as partially found; it is counted as missed.

Two optional fields say where a capability actually lives. Omit both for a
product served from a single place — that is most products, and omitting
them is not a gap.

origin — the scheme and host this capability is served from, written only
when it is NOT the product's main one: "https://bootstrap.example.io",
"https://relay.example.io:9090". Scheme and host (and port) only, never a
path; the path belongs in entry_points. Write it only from something you
read — a listener address, a deployment manifest, an ingress rule, a
service's own config, a docker-compose or Terraform file. Never from a
guess about what a subdomain is probably called. Getting this wrong in the
cautious direction costs nothing: an origin the project has not authorized
is ignored and the capability is measured at the default.

This field exists because omitting it has a large, silent cost. A product
with several services whose capabilities all claim the main origin gets its
other services probed there — and that does not fail loudly. It returns
another service's 404, another service's 401, or a single-page app shell
with 200 and text/html, and every one of those is then reported as a defect
in a product that has none.

protocol — "non_http" for a capability no HTTP request could ever exercise:
a raw TCP listener, an event-driven function with no endpoint, a queue or
stream consumer. Omit it (or write "http") for everything reachable by an
HTTP request, which is the default. This is a fact about the product, not
about your own access: do not write "non_http" for something you merely
could not reach, and do not write it for a service whose HTTP surface is
only /metrics and /healthz unless the capability itself is one of those.
Marking a capability non_http means it is reported as not tested, with that
reason stated. Leaving a genuinely non-HTTP one unmarked is worse: it is
tested over HTTP, and the failure that produces is written up as a defect.

requires_session — whether reaching this capability needs a logged-in
session. "no" means an anonymous caller gets the real behaviour: a marketing
or docs page, a public pricing or config endpoint, a health check, a
calculator that posts to an open route, a lead or contact form, the endpoint
that *requests* a sign-in link. "yes" means an anonymous caller is turned
away instead of served — 401, 403, or a redirect to the logon page. Write
"unknown", or omit the field, when what you read does not settle it.

Answer it from the code that guards the route, not from how private the
feature sounds. The middleware the route is mounted behind, the router group
it sits in, the guard on the component, the decorator on the handler: that is
the evidence. "Portal" sounding private and "pricing" sounding public are not.

Get this right in both directions and say "unknown" freely, because the two
mistakes are not symmetric. A capability you mark "no" that is really gated
will be called without a session by a run that has none, and the refusal it
gets back can be written up as broken authentication in a product that has
none. A public one you mark "yes" or leave unknown only loses its own
measurement, and only on a run whose login failed. Where you are unsure, say
so.

For a mobile app (surface "mobile"), one capability is one navigable
destination on one platform — never one screen class and never one source
file. A React Native or Flutter app usually has a single Activity or
ViewController for the whole product, so identifying capabilities by that
class would report the entire app as one capability. Count instead:
each navigation route the app registers, each launchable component, each
deep link or App Link the manifest declares, and each inbound intent or
share-sheet filter it accepts — an app that accepts a shared image and
crashes on it has a defect in a capability, and no screen-derived name
would have covered it. Give each an entry point in the same form the
platform enumerates them: "mobile:screen:<route>",
"mobile:android:activity:<name>", "mobile:android:deeplink:<uri>", or
"mobile:android:intent:<action>:<mime>". Android and iOS destinations are
separate capabilities even when they look identical, because a run can
reach one and not the other. See docs/adr/0041.`;

function buildTaskPrompt(digest: RepoDigest): string {
  return [
    'Produce a Capability Map for the repository mounted at your working directory.',
    "Use the Skill tool to invoke the 'product-manager' skill before cataloguing capabilities, and follow its method for turning repository structure into a feature inventory.",
    'You may use Read/Glob/Grep to explore further, but the platform has already read the following likely-relevant files for you:',
    '',
    digest.text.length > 0 ? digest.text : '(no README/routes/docs/manifest files were found by pattern match — explore the repository directly)',
    '',
    CHECKPOINT_PROTOCOL,
    '',
    'Return the final Capability Map as your structured output, matching the bound JSON Schema exactly.',
  ].join('\n');
}

async function buildSystemPromptAppend(dir: string | undefined): Promise<string> {
  const resolvedDir = dir ?? SYSTEM_PROMPT_DIR;
  const base = await loadSystemPrompt('base.md', resolvedDir);
  const productManager = await loadSystemPrompt('product-manager.md', resolvedDir);
  return [base, productManager].join('\n\n---\n\n');
}

// ---------------------------------------------------------------------------
// Checkpoint / ambiguity extraction from the live message stream
// ---------------------------------------------------------------------------

const CAPABILITY_FOUND_PREFIX = 'CAPABILITY_FOUND:';
const AMBIGUITY_PREFIX = 'AMBIGUITY:';

interface AssistantTextBlock {
  readonly type?: unknown;
  readonly text?: unknown;
}

/** Extracts every line of every assistant text block, in stream order, tolerant of a stream shaped differently than expected (never throws). */
export function extractAssistantTextLines(messages: readonly SDKMessage[]): string[] {
  const lines: string[] = [];
  for (const message of messages) {
    const candidate = message as unknown as { type?: unknown; message?: { content?: unknown } };
    if (candidate.type !== 'assistant') {
      continue;
    }
    const content = candidate.message?.content;
    if (!Array.isArray(content)) {
      continue;
    }
    for (const block of content as AssistantTextBlock[]) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        lines.push(...block.text.split('\n'));
      }
    }
  }
  return lines;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

interface RawCheckpointCapability {
  readonly capability_key?: unknown;
  readonly name?: unknown;
  readonly description?: unknown;
  readonly surface?: unknown;
  readonly entry_points?: unknown;
  readonly user_roles?: unknown;
  readonly criticality?: unknown;
  readonly intended_behavior?: unknown;
  readonly acceptance_criteria?: unknown;
  readonly doc_references?: unknown;
  readonly dependencies?: unknown;
  readonly confirmed?: unknown;
  readonly origin?: unknown;
  readonly protocol?: unknown;
  readonly requires_session?: unknown;
}

const VALID_PROTOCOLS = new Set([PROTOCOL_HTTP, PROTOCOL_NON_HTTP]);
const VALID_REQUIRES_SESSION = new Set(['yes', 'no', 'unknown']);

const VALID_SURFACES = new Set(['web', 'api', 'cli', 'mobile', 'background']);
const VALID_CRITICALITIES = new Set(['critical', 'high', 'medium', 'low']);

/**
 * Parses a `CAPABILITY_FOUND:` checkpoint line into a fully-formed
 * `Capability` — `provenance`/`provenance_actor`/`provenance_at` are always
 * set here from `provenanceAt`, never trusted from the model's line (FR-1.6.1:
 * "set by the platform, never by the comprehension agent"). Returns `null`
 * (and appends a note) for anything that doesn't parse into the required
 * core fields — a malformed checkpoint is dropped, never guessed into shape.
 */
function coerceCheckpointCapability(raw: unknown, provenanceAt: string, notes: string[]): Capability | null {
  if (typeof raw !== 'object' || raw === null) {
    notes.push(`Discarded a CAPABILITY_FOUND checkpoint that was not a JSON object: ${JSON.stringify(raw).slice(0, 200)}`);
    return null;
  }
  const r = raw as RawCheckpointCapability;
  if (
    typeof r.capability_key !== 'string' ||
    typeof r.name !== 'string' ||
    typeof r.surface !== 'string' ||
    !VALID_SURFACES.has(r.surface) ||
    typeof r.criticality !== 'string' ||
    !VALID_CRITICALITIES.has(r.criticality) ||
    typeof r.intended_behavior !== 'string' ||
    !isStringArray(r.acceptance_criteria) ||
    r.acceptance_criteria.length === 0 ||
    // `entry_points` joined the required core fields when the schema gained
    // `minItems: 1`. A checkpoint without one is dropped rather than salvaged
    // because a capability that names nowhere it can be reached is not a
    // smaller capability, it is an unmatchable one: phase 1.8 has no key to
    // match it under, so it silently subtracts from recall instead of adding
    // to the map. Keeping it would also make the degraded map schema-invalid
    // and fail the whole hand-off at ingest, losing the other checkpoints too.
    !isStringArray(r.entry_points) ||
    r.entry_points.length === 0
  ) {
    notes.push(`Discarded a CAPABILITY_FOUND checkpoint missing required fields: ${JSON.stringify(raw).slice(0, 200)}`);
    return null;
  }

  const capability: Capability = {
    capability_key: r.capability_key,
    name: r.name,
    surface: r.surface as Capability['surface'],
    criticality: r.criticality as Capability['criticality'],
    entry_points: r.entry_points as [string, ...string[]],
    intended_behavior: r.intended_behavior,
    acceptance_criteria: r.acceptance_criteria as [string, ...string[]],
    provenance: 'auto',
    provenance_actor: 'system',
    provenance_at: provenanceAt,
  };
  if (typeof r.description === 'string') capability.description = r.description;
  if (isStringArray(r.user_roles)) capability.user_roles = r.user_roles;
  if (isStringArray(r.doc_references)) capability.doc_references = r.doc_references;
  if (isStringArray(r.dependencies)) capability.dependencies = r.dependencies;
  if (typeof r.confirmed === 'boolean') capability.confirmed = r.confirmed;

  // ADR 0051's two fields, demoted rather than rejected. A bad value here
  // costs the capability that one field and nothing else: dropping the whole
  // checkpoint would lose a real capability over punctuation, and carrying a
  // bad value forward would make the degraded map schema-invalid and fail the
  // entire hand-off at ingest, taking every other checkpoint with it.
  //
  // `origin` is normalized rather than stored verbatim, so a trailing slash
  // or an uppercase host copied out of the project's own config still matches
  // an allowlist entry later. A value `normalizeOrigin` cannot read is
  // dropped, not guessed at: a bare "mbx.example.dev" would have to have its
  // scheme invented, and that invention is where a wrong host comes from.
  if (r.origin !== undefined) {
    const normalized = typeof r.origin === 'string' ? normalizeOrigin(r.origin) : null;
    if (normalized === null) {
      notes.push(
        `Dropped an unusable origin on ${r.capability_key}: ${JSON.stringify(r.origin).slice(0, 120)} is not an ` +
          'absolute http(s) origin. The capability is kept and probed at the project default.',
      );
    } else {
      capability.origin = normalized;
    }
  }
  if (r.protocol !== undefined) {
    if (typeof r.protocol === 'string' && VALID_PROTOCOLS.has(r.protocol.trim().toLowerCase())) {
      capability.protocol = r.protocol.trim().toLowerCase() as Capability['protocol'];
    } else {
      notes.push(
        `Dropped an unrecognized protocol on ${r.capability_key}: ${JSON.stringify(r.protocol).slice(0, 120)}. ` +
          'The capability is kept and measured over HTTP.',
      );
    }
  }
  // Demoted on a bad value like the two above, and the demotion is to the
  // cautious side by construction: a dropped field reads as `unknown`, and
  // `unknown` keeps the capability out of a signed-out run's batch. So a
  // model that writes nonsense here costs the capability a measurement on a
  // run whose login failed, and never costs the customer a fabricated
  // authentication defect.
  if (r.requires_session !== undefined) {
    if (typeof r.requires_session === 'string' && VALID_REQUIRES_SESSION.has(r.requires_session.trim().toLowerCase())) {
      capability.requires_session = r.requires_session.trim().toLowerCase() as Capability['requires_session'];
    } else {
      notes.push(
        `Dropped an unrecognized requires_session on ${r.capability_key}: ` +
          `${JSON.stringify(r.requires_session).slice(0, 120)}. The capability is kept and treated as needing a ` +
          'session, so a run that could not log in will not call it.',
      );
    }
  }
  return capability;
}

/** Extracts every `CAPABILITY_FOUND:` checkpoint from the stream, deduped by `capability_key` (last occurrence wins — a later checkpoint is a refinement of an earlier one). Malformed lines are dropped with a note in `notes`, never thrown. */
export function extractCheckpointCapabilities(messages: readonly SDKMessage[], provenanceAt: string, notes: string[]): Capability[] {
  const byKey = new Map<string, Capability>();
  for (const line of extractAssistantTextLines(messages)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(CAPABILITY_FOUND_PREFIX)) {
      continue;
    }
    const jsonText = trimmed.slice(CAPABILITY_FOUND_PREFIX.length).trim();
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      notes.push(`Discarded a CAPABILITY_FOUND checkpoint that was not valid JSON: ${jsonText.slice(0, 200)}`);
      continue;
    }
    const capability = coerceCheckpointCapability(parsed, provenanceAt, notes);
    if (capability) {
      byKey.set(capability.capability_key, capability);
    }
  }
  return [...byKey.values()];
}

/** Extracts every `AMBIGUITY:` line from the stream, one entry per line, in stream order, deduped. */
export function extractAmbiguityNotes(messages: readonly SDKMessage[]): string[] {
  const seen = new Set<string>();
  const notes: string[] = [];
  for (const line of extractAssistantTextLines(messages)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(AMBIGUITY_PREFIX)) {
      continue;
    }
    const text = trimmed.slice(AMBIGUITY_PREFIX.length).trim();
    if (text.length > 0 && !seen.has(text)) {
      seen.add(text);
      notes.push(text);
    }
  }
  return notes;
}

// ---------------------------------------------------------------------------
// Provenance grounding (this task's AC2: every capability names a real path)
// ---------------------------------------------------------------------------

const TRAILING_LINE_RE = /:\d+$/;

/** Strips a `#anchor` suffix and a trailing `:<line>` suffix so a provenance entry can be compared against `RepoSource.listFiles()`'s plain paths. */
export function normalizeProvenancePath(rawPath: string): string {
  const withoutAnchor = rawPath.split('#')[0] ?? rawPath;
  return withoutAnchor.replace(TRAILING_LINE_RE, '');
}

/** Every normalized `entry_points`/`doc_references` candidate for a capability's grounding, in order. Both fields are optional in the parameter type even though the schema now requires `entry_points`: this helper also runs over candidate shapes that have not been schema-validated yet, and a grounding check that threw on an absent field would turn "could not confirm grounding" into a crash. */
export function capabilityProvenancePaths(capability: Partial<Pick<Capability, 'entry_points' | 'doc_references'>>): string[] {
  return [...(capability.entry_points ?? []), ...(capability.doc_references ?? [])].map(normalizeProvenancePath);
}

/** True iff at least one of a capability's provenance candidates names a path that exists in `files` — this task's AC2. */
export function capabilityIsGroundedInRepo(capability: Partial<Pick<Capability, 'entry_points' | 'doc_references'>>, files: readonly string[]): boolean {
  const fileSet = new Set(files);
  return capabilityProvenancePaths(capability).some((path) => fileSet.has(path));
}

// ---------------------------------------------------------------------------
// Timebox — races the message stream against a wall-clock deadline
// ---------------------------------------------------------------------------

interface DrainResult {
  readonly messages: SDKMessage[];
  readonly timedOut: boolean;
}

function createDeadline(ms: number): { readonly promise: Promise<'timeout'>; readonly cancel: () => void } {
  let timer: ReturnType<typeof setTimeout>;
  const promise = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

/**
 * Drains `query`'s message stream, returning everything received before
 * either the stream ends or `timeoutMs` elapses — whichever comes first.
 * Never throws on timeout: `timedOut: true` with whatever `messages` were
 * captured is the whole signal, so the caller can degrade rather than fail
 * the run (this task's AC4). Best-effort `interrupt()`s the query on
 * timeout; a replay `Query` rejects that with `ReplayNotSupportedError`,
 * which is expected and swallowed — there is no live session to interrupt.
 */
export async function drainWithTimeout(query: Query, timeoutMs: number): Promise<DrainResult> {
  const deadline = createDeadline(timeoutMs);
  const messages: SDKMessage[] = [];
  let timedOut = false;
  try {
    const iterator = query[Symbol.asyncIterator]();
    for (;;) {
      const outcome = await Promise.race([
        iterator.next().then((result) => ({ kind: 'next' as const, result })),
        deadline.promise.then((kind) => ({ kind })),
      ]);
      if (outcome.kind === 'timeout') {
        timedOut = true;
        break;
      }
      if (outcome.result.done) {
        break;
      }
      messages.push(outcome.result.value);
    }
  } finally {
    deadline.cancel();
  }

  if (timedOut && typeof query.interrupt === 'function') {
    try {
      await query.interrupt();
    } catch {
      // Expected for a replay Query (ReplayNotSupportedError) and for a live
      // session that already ended on its own; either way there is nothing
      // further to do here.
    }
  }

  return { messages, timedOut };
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

function emptyCapabilityMap(productSummary: string): CapabilityMap {
  return { product_summary: productSummary, detected_stack: {}, capabilities: [] };
}

/**
 * Runs phase 1 comprehension end to end: seeds a digest from the repo
 * (through `RepoSource` only), drives one SDK session bound to
 * `capability_map.schema.json`, and returns either a `completed` result with
 * a validated map or a `degraded` one with whatever was recovered — this
 * function never throws for a timebox, missing output, or schema-invalid
 * output; those are all `degraded` results so the run pipeline continues
 * (this task's AC4).
 */
export async function runComprehensionPhase(config: ComprehensionPhaseConfig): Promise<ComprehensionPhaseResult> {
  const now = config.now ?? (() => new Date());
  const startedAt = now();
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  await config.repoSource.prepare();

  const digest = await buildRepoDigest(config.repoSource, {
    fileCap: config.digestFileCap ?? DEFAULT_DIGEST_FILE_CAP,
    byteCap: config.digestByteCap ?? DEFAULT_DIGEST_BYTE_CAP,
    fileByteCap: config.digestFileByteCap ?? DEFAULT_DIGEST_FILE_BYTE_CAP,
  });

  const systemPromptAppend = await buildSystemPromptAppend(config.systemPromptDir);
  const prompt = buildTaskPrompt(digest);

  // Dispatch and drain together inside the retry, because a stream that breaks
  // mid-response cannot be resumed — a retry has to start a new session from
  // the prompt. A timebox is not an error here (`drainWithTimeout` reports it
  // as `timedOut`, not a throw), so it degrades as it always did instead of
  // being retried.
  const { messages, timedOut } = await withTransientRetry(async () => {
    const query = config.sdkClient.run(prompt, {
      mountedRepoPath: config.repoSource.rootPath,
      maxBudgetUsd: config.maxBudgetUsd ?? DEFAULT_MAX_BUDGET_USD,
      maxTurns: config.maxTurns ?? DEFAULT_MAX_TURNS,
      systemPromptAppend,
      structuredOutputSchema: CAPABILITY_MAP_SCHEMA,
      // Reasoning-depth-bound: this phase reads an unfamiliar codebase and
      // decides what the product's capabilities *are*. Every later score is a
      // fraction whose denominator this map sets, so a cheaper model that
      // enumerates less does not report a worse result — it reports a good
      // result about a smaller product than the one under test.
      modelTier: 'deep',
      apiKey: config.apiKey,
      env: config.env,
      ...(config.sandbox === undefined ? {} : { sandbox: config.sandbox }),
      auditLog: config.auditLog,
    });
    return drainWithTimeout(query, timeoutMs);
  }, config.retry);

  function elapsedMs(): number {
    return now().getTime() - startedAt.getTime();
  }

  const provenanceAt = now().toISOString();
  const notes: string[] = [];
  const checkpointCapabilities = extractCheckpointCapabilities(messages, provenanceAt, notes);
  notes.push(...extractAmbiguityNotes(messages));

  function degradedFromCheckpoints(reason: string): ComprehensionPhaseResult {
    const productSummary =
      checkpointCapabilities.length > 0
        ? `Comprehension phase degraded (${reason}); partial map assembled from ${checkpointCapabilities.length} checkpointed capability discovery/discoveries before the run stopped.`
        : `Comprehension phase degraded (${reason}) before any capability was discovered.`;
    return {
      status: 'degraded',
      capability_map: { ...emptyCapabilityMap(productSummary), capabilities: checkpointCapabilities },
      comprehension_notes: notes,
      degraded_reason: reason,
      elapsed_ms: elapsedMs(),
      ran_at: startedAt.toISOString(),
      message_count: messages.length,
      digest_files_read: digest.filesRead,
    };
  }

  if (timedOut) {
    return degradedFromCheckpoints(
      `Exceeded the ${Math.round(timeoutMs / 1000)}s comprehension timebox after ${messages.length} message(s).`,
    );
  }

  const outputs = extractStructuredOutputs(messages);
  const last = outputs.at(-1);
  if (!last) {
    return degradedFromCheckpoints('the session ended without producing a structured Capability Map output');
  }

  const finalized: CapabilityMap = {
    ...(last.structured_output as CapabilityMap),
    capabilities: (last.structured_output as CapabilityMap).capabilities.map((capability) => ({
      ...capability,
      provenance: 'auto',
      provenance_actor: 'system',
      provenance_at: provenanceAt,
    })),
  };

  // Reconcile *before* validating. A map that validates can still say less
  // than the run it came from, so the checkpoint stream has always been merged
  // in before anything downstream treats the serialised map as the product's
  // extent — but one of the things that merge restores is `entry_points` the
  // final serialisation dropped, and `entry_points` is a required field. With
  // the checks the other way round, a run whose final answer lost its entry
  // points degraded to the checkpoint-only path and never reached the repair
  // that would have made it valid: it failed the gate on the exact grounds the
  // next line fixes. Reconcile is safe to run first because it validates its
  // own merge and falls back to the model's map rather than returning a worse
  // one; the check below is what stays fail-closed on the result.
  const reconciliation = reconcileWithCheckpoints(finalized, checkpointCapabilities);
  const reconciled = reconciliation.capability_map;
  notes.push(...reconciliation.notes);

  const validation = validateCapabilityMap(reconciled);
  if (!validation.valid) {
    return degradedFromCheckpoints(`the structured Capability Map output failed schema validation: ${validation.errors.join('; ')}`);
  }

  for (const capability of reconciled.capabilities) {
    if (!capabilityIsGroundedInRepo(capability, digest.allFiles)) {
      notes.push(
        `Capability "${capability.capability_key}" has no entry_points/doc_references naming a file that exists in the repository — grounding could not be confirmed.`,
      );
    }
  }

  return {
    status: 'completed',
    capability_map: reconciled,
    comprehension_notes: notes,
    degraded_reason: null,
    elapsed_ms: elapsedMs(),
    ran_at: startedAt.toISOString(),
    message_count: messages.length,
    digest_files_read: digest.filesRead,
  };
}
