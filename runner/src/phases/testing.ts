/**
 * Phase 3 — D1/D2 capability testing (functional + reliability) against a
 * provisioned target (PRD §7.3, FR-3.*).
 *
 * Drives one `query()` session, guided by the vendored `qa-agent` skill
 * (`runner/src/prompts/system/qa-agent.md`), over every capability in the
 * Capability Map produced by Phase 1, exercised against the `TargetEnv`
 * `EnvironmentProvider.provision()` resolved (Mode B — a deployed URL — for
 * this milestone; `samples/target-api` is the first archetype this phase is
 * exercised against). Findings and DimensionResults leave the model only
 * through `outputFormat: { type: 'json_schema' }` bound to
 * `TESTING_OUTPUT_SCHEMA` (docs/CONVENTIONS.md hard invariant 2), which
 * embeds the real, unmodified `finding.schema.json` and
 * `dimension_result.schema.json` — see `testing-output-schema.ts`.
 *
 * Four things this module guarantees, none of them by post-hoc heuristics:
 *
 * 1. **Evidence is mandatory (FR-3.2).** Every `Finding` the model emits —
 *    whether from the final structured output or a mid-session
 *    `FINDING_FOUND:` checkpoint — is validated against the real
 *    `finding.schema.json` via `validateFinding` before it is admitted
 *    anywhere in the result. `evidence` has `minItems: 1` and
 *    `recommendation` is required *in that schema*, so a finding missing
 *    either is rejected at the schema layer and dropped, never downgraded
 *    (acceptance criterion 1).
 * 2. **Only functional/reliability are emitted (this run's scope).** The
 *    shared schema carries all seven PRD dimensions for forward
 *    compatibility with later phases, so a schema-valid finding or
 *    dimension_result naming any other dimension is still rejected here —
 *    `ALLOWED_DIMENSIONS` is enforced in code, on top of the schema
 *    (acceptance criterion 2).
 * 3. **Unreproducible is not a bug (FR-3.3).** A validated `Finding` with
 *    `source: "unconfirmed"` is routed to `unconfirmed_observations`, never
 *    `findings` — the list downstream scoring reads. The qa-agent system
 *    prompt (`qa-agent.md`) and this phase's own task prompt both instruct
 *    the model to attempt reproduction up to three times before choosing
 *    between `"reproduced"` and `"unconfirmed"` (acceptance criterion 3).
 * 4. **Full coverage, always (FR-8.2 "never silently skipped").** For every
 *    `(capability_key, dimension)` pair this run scores
 *    (`functional`/`reliability` × every capability in the map), the result
 *    carries exactly one `DimensionResult` — from the model's validated
 *    output if it produced one, from a `BLOCKED:` checkpoint if the model
 *    flagged the capability as unexercisable, or backfilled here as
 *    `confidence: "blocked"` with a machine-readable `blocked_reason` if
 *    neither happened. A capability that cannot be exercised is therefore
 *    never silently absent from the hand-off, and never carries a passing
 *    result it didn't earn (acceptance criterion 4). If the target
 *    environment itself failed to provision, no session is run at all —
 *    `blockAllCapabilities` (`../env/blocked.js`) blocks everything up
 *    front, exactly as Phase 2's own degrade path does.
 */
import type { Sandbox } from '../sandbox/types.js';
import type { Query, SDKMessage, SDKResultMessage } from '../sdk/protocol.js';
import { drainWithTimeout, extractAssistantTextLines } from './comprehension.js';
import { loadSystemPrompt, SYSTEM_PROMPT_DIR } from '../prompts/system.js';
import type { AuditLog, SdkClient } from '../sdk/client.js';
import { withTransientRetry, type TransientRetryConfig } from '../sdk/retry.js';
import { createBrowserTools, createHttpRequestTool } from '../sdk/gemini/target-tools.js';
import type { AgentTool } from '../sdk/agent-tool.js';
import type { SessionAuthorization } from '../tools/http-capture.js';
import type { BrowserToolConfig, RetainedBrowser } from '../tools/browser.js';
import { TargetSessionStore } from '../tools/target-session.js';
import type { StoredCookie, StoredOriginState } from '../tools/target-session.js';
import type { EvidenceRecorder } from '../evidence/recorder.js';
import type { RepoSource } from '../repo/types.js';
import type { Capability, CapabilityMap, DimensionResult, Finding } from '../schemas/index.js';
import type { TargetEnv } from '../env/types.js';
import { blockAllCapabilities, formatBlockedReason, SCORED_DIMENSIONS } from '../env/blocked.js';
import { deferredCapabilityReached, identityOutOfReachReason, partitionByIdentityReach, sessionUnavailableReason } from './identity-reach.js';
import { classifyProtocol, resolveCapabilityOrigin } from './capability-origin.js';
import type { ReachWitness } from './identity-reach.js';
import { verbFamily } from './capability-vocabulary.js';
import { createRunCommandTool } from '../tools/cli-capture.js';
import { createAwaitEmailTool } from '../tools/mail-capture.js';
import type { MailboxReader } from '../env/mailbox.js';
import type { CommandRunner } from '../tools/cli-capture.js';
import { NO_MOBILE_RUNTIME, type MobileRuntime } from '../mobile/types.js';
import { startMobileSession, type MobileSession } from '../mobile/session.js';
import type { BringUpReport } from '../mobile/bringup-clock.js';
import type { MobilePlatform } from '../mobile/detect.js';
import { createCaptureDocTool } from '../tools/doc-capture.js';
import { extractStructuredOutputs } from '../record/structured-output.js';
import { FINDING_SCHEMA, TESTING_OUTPUT_SCHEMA, validateDimensionResult, validateFinding } from './testing-output-schema.js';

// ---------------------------------------------------------------------------
// Config / result types
// ---------------------------------------------------------------------------

/** Wall-clock ceiling for the whole phase — D1+D2 over every capability in one session, so this is generously longer than comprehension's 10 minutes. */
export const DEFAULT_TIMEOUT_MS = 20 * 60_000;
export const DEFAULT_MAX_BUDGET_USD = 8;
export const DEFAULT_MAX_TURNS = 200;

/** The only dimensions this phase emits — D1 (functional) and D2 (reliability). Re-exported from `../env/blocked.js` so there is exactly one definition of this run's scored-dimension set. */
export const ALLOWED_DIMENSIONS: ReadonlySet<string> = new Set(SCORED_DIMENSIONS);

export interface TestingPhaseConfig {
  /** The Capability Map Phase 1 produced — every capability here gets full dimension_results coverage (acceptance criterion 4), whether or not the model exercised it. */
  readonly capabilityMap: CapabilityMap;
  /** Resolved by an `EnvironmentProvider.provision()` call upstream of this phase. A `provisioning_failed` value skips the live session entirely — see module doc point 4. */
  readonly targetEnv: TargetEnv;
  /**
   * The live session provisioning established, when the run is credentialed.
   *
   * Travels alongside `targetEnv` rather than inside it because it holds a
   * bearer token and `targetEnv` is serialized into the hand-off.
   */
  readonly session?: SessionAuthorization;
  /**
   * The identity a no-login product's own client minted at provisioning time
   * (ADR 0044), as origin storage to seed this batch's browser with.
   *
   * Travels alongside `targetEnv` for the same reason `session` does — for an
   * E2E-encrypted product this is a private key, and `targetEnv` is serialized
   * into the hand-off and the report.
   *
   * Seeded per batch because the browser does not survive one: this phase
   * closes Chromium in its `finally` (see below), so an identity minted in
   * batch 1 is gone before batch 2 launches. Without re-seeding, every batch
   * would register as a different user and nothing about continuity — a
   * delivered message, a claimed prekey — could be tested at all.
   */
  readonly identityState?: readonly StoredOriginState[];
  /**
   * The browser a no-login product's identity lives in, when it could not be
   * carried out of one — see `EnvironmentProvider.identityBrowser`.
   *
   * When present, this phase does not launch Chromium at all: it renders in
   * the borrowed context, which already holds the identity in the storage the
   * snapshot above could not reach. That also makes the note on
   * `identityState` above conditional — batches stop being independent
   * browsers, because for this run shape their independence is the bug.
   *
   * This phase never closes it. The context outlives every batch by design,
   * and closing it here would destroy the identity partway through the run;
   * `EnvironmentProvider.teardown()` owns the end of its life.
   */
  readonly identityBrowser?: RetainedBrowser;
  /**
   * The cookie jar the run has accumulated so far — every earlier batch's
   * session, handed forward.
   *
   * Travels alongside `targetEnv` for the third time on this interface, and
   * for the same reason `session` and `identityState` do: a session cookie is
   * a live credential and `targetEnv` is serialized into the hand-off.
   *
   * Batches used to be independent here in a way that cost the run its login.
   * Each one built its own store, so a cookie-session product was signed in
   * again from scratch every batch — turns spent re-authenticating at best,
   * and at worst a login the model could only perform through a page this
   * batch was not offered. Absent on the first batch, and absent for the whole
   * run against a product that sets no cookies.
   */
  readonly sessionCookies?: readonly StoredCookie[];
  /**
   * The origins' `localStorage` the previous batch finished holding.
   *
   * The other half of the same session. `sessionCookies` above carries a
   * product that keeps its session in a cookie; this carries one that keeps it
   * in storage — the access token a magic-link SPA re-reads on load, and
   * whatever the application derived from it since. Absent on the first batch
   * and against a product that writes no storage.
   */
  readonly sessionOriginState?: readonly StoredOriginState[];
  /** Mounted read-only so a finding's `location`/`recommendation` can name a real file — the model never mutates it (this phase's own code never reads from it directly either, matching `comprehension.ts`). */
  readonly repoSource: RepoSource;
  /** Injected process runner for `run_command` — so no test spawns a real process. Defaults to real execution. */
  readonly commandRunner?: CommandRunner;
  /** Injected so no test makes a live model call (docs/CONVENTIONS.md "Testing"). */
  readonly sdkClient: SdkClient;
  readonly auditLog: AuditLog;
  readonly maxBudgetUsd?: number;
  readonly maxTurns?: number;
  /** Overrides `DEFAULT_TIMEOUT_MS` — tests use a small value instead of waiting 20 real minutes. */
  readonly timeoutMs?: number;
  /**
   * NFR-M3's aggregate bring-up ceiling, passed straight through to
   * `startMobileSession`. Advisory there: it changes what the run reports and
   * never what it measures. Omit for `bringup-clock.ts`'s stated default.
   */
  readonly bringUpCeilingMs?: number;
  readonly now?: () => Date;
  /** Provider-neutral model credential — see `RunnerQueryConfig.apiKey`. */
  readonly apiKey?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The run's sandbox — see `pipeline.ts`'s `PipelineConfig.sandbox` (ADR 0038). */
  readonly sandbox?: Sandbox;
  /** Names (never values) of credentials injected into this process — see pipeline.ts's `credentialNames`. */
  readonly credentialNames?: readonly string[];
  readonly systemPromptDir?: string;
  /** See `ComprehensionPhaseConfig.retry` — same bound, same budget guard, wired per batch. */
  readonly retry?: TransientRetryConfig;
  /**
   * Collects the exchanges the recording HTTP tool captures. Absent means no
   * capture tool is exposed and the session behaves exactly as it did before —
   * which is what keeps every existing test and the replay fixtures valid.
   */
  readonly recorder?: EvidenceRecorder;
  /** Injected so no test makes a real network call through the capture tool. */
  readonly fetchImpl?: typeof fetch;
  /**
   * The literal credential values injected into this run, for masking the DOM
   * nodes that display them before a screenshot is encoded (see
   * `../tools/browser.ts`). The recorder already holds these for text
   * redaction, but does not expose them — and it should not, since handing out
   * a secret list is exactly the thing it exists to avoid.
   */
  readonly knownSecrets?: readonly string[];
  /** Injected so no test launches a real Chromium. See `../tools/browser.ts`. */
  readonly launchBrowser?: BrowserToolConfig['launch'];
  /**
   * The inbox the target's outbound mail lands in, when the run has one.
   *
   * The same `MailboxReader` provisioning already uses to complete a
   * passwordless login (`../env/mode-b.ts`); what differs is who drives it.
   * There the runner performs a login flow it wrote itself, which makes the
   * capabilities *behind* the login reachable. Here the model drives the
   * product's own flow, which is what makes the login itself testable — and
   * without it every emailed-link capability came back blocked for a reason
   * that described this runner rather than the product.
   */
  readonly mailbox?: MailboxReader;
  /** The address `mailbox` is read for. Bound here rather than chosen per call — see `../tools/mail-capture.ts`. */
  readonly mailboxAddress?: string;
  /** The query parameter the product's login link carries its token in, when it is not `token`. */
  readonly mailTokenParam?: string;
  /**
   * The run's mobile device runtime, when it has one.
   *
   * Absent is the normal case today and it is not a silent one: a batch
   * carrying a `mobile` capability with no runtime here degrades the phase and
   * blocks every one of them (`../mobile/types.ts`). Issue #247 is what
   * supplies a real value.
   */
  readonly mobile?: MobileRuntime;
  /**
   * Brings a real device up for a batch that names a mobile surface.
   *
   * Injectable, and defaulted to the real one for the same reason
   * `createBrowserTools`'s launcher is: a seam that is off in production is not
   * a seam, it is dead code with tests. Pass `null` to disable it — which is
   * what a unit test wants, and what `config.mobile` then decides for.
   *
   * Defaulting this *on* changes what a run does on a repository shipping an
   * app, and the change is the point: those capabilities are blocked today
   * either way, so the only difference is that the platform now tries, and
   * says precisely why it could not when it fails. Detection is a static file
   * read, so a product with no app pays one listing for this.
   */
  readonly startMobile?: typeof startMobileSession | null;
  /**
   * FR-M3 — an app binary the operator handed over, installed instead of one
   * built from the repository. Absent for every ordinary run, and absent is
   * not the same as empty: `startMobileSession` branches on `!== undefined`,
   * so an empty string would skip the build and then refuse the artifact,
   * reporting "the supplied artifact was refused" for a run that supplied
   * none. Threaded through as an optional property for that reason rather
   * than defaulted to ''.
   *
   * Everything installed from it is labelled `supplied` and carries
   * SUPPLIED_PROVENANCE, because a binary handed over is traceable to a file
   * and not to this commit — which is the whole reason FR-M3 is a secondary
   * input rather than the primary one.
   */
  readonly suppliedArtifactPath?: string;
  /** Unique per run; pins this run's simulator so two runs on one host never address each other's. */
  readonly runId?: string;
}

export type TestingPhaseStatus = 'completed' | 'degraded';

/** One `Finding`/`DimensionResult` candidate this phase rejected before it ever reached `findings`/`unconfirmed_observations`/`dimension_results` — transparency for why, never silent. */
export interface DroppedItem {
  readonly kind: 'finding' | 'dimension_result';
  /** Why it was rejected — an ajv schema-validation error list, or "dimension "X" is outside this phase's emitted set (functional, reliability)." */
  readonly reason: string;
  /** Truncated JSON of the raw candidate, for audit — never trusted as a validated shape. */
  readonly raw_excerpt: string;
}

export interface TestingPhaseResult {
  readonly status: TestingPhaseStatus;
  /** Scored findings — schema-valid, evidenced, `source !== "unconfirmed"`. What downstream scoring reads (FR-3.2). */
  readonly findings: Finding[];
  /** Schema-valid findings with `source: "unconfirmed"` (FR-3.3) — excluded from scoring, reported separately. Never present in `findings`. */
  readonly unconfirmed_observations: Finding[];
  /** Exactly one entry per `(capability_key, dimension)` pair this run scores — every capability in `capabilityMap.capabilities`, `functional` and `reliability`, none skipped (acceptance criterion 4). */
  readonly dimension_results: DimensionResult[];
  /** Every finding/dimension_result candidate rejected before admission, and why — acceptance criterion 1's "dropped, not downgraded" made visible. */
  readonly dropped: DroppedItem[];
  /** Free-text `NOTE:` checkpoints the model emitted (e.g. "Stripe not detected; payment testing out of scope for D1/D2"), plus provisioning/degrade context. Always an array, never null. */
  readonly testing_notes: string[];
  readonly degraded_reason: string | null;
  /**
   * The cookie jar this batch ends holding — what the run is signed in as when
   * it hands over.
   *
   * Returned rather than left to die with the batch's store, so the pipeline
   * can hand it to the next batch and to the assessment phase. Empty on every
   * path that never built a store (provisioning failed, the production-policy
   * gate) and against any product whose session is not a cookie; a caller that
   * carries an empty jar forward has carried nothing, which is the correct
   * outcome rather than a case to special-case.
   */
  readonly session_cookies: readonly StoredCookie[];
  /**
   * And the origins' `localStorage`, on the same terms and for the same
   * reason.
   *
   * `tools/browser.ts` syncs the context's storage back into this phase's
   * store on teardown for every run, not only for a product that minted its
   * own identity — so by the time this is read the store holds what the
   * signed-in application actually wrote. Returning only the jar above left
   * that behind at the phase boundary: a product whose access token lives in
   * storage handed the assessment phase its cookies and none of its session,
   * and the assessment phase measured a login screen.
   */
  readonly session_origin_state: readonly StoredOriginState[];
  readonly elapsed_ms: number;
  readonly ran_at: string;
  readonly message_count: number;
  /**
   * NFR-M3 — what this batch's mobile bring-up cost against its stated
   * ceiling. Absent on every batch with no mobile capability, and on one whose
   * session stopped before a build or a boot was attempted.
   *
   * Carried as a field and not only as a note because the note says it in
   * prose and the report needs the number: "reports the overrun" is a
   * measurement reaching the hand-off, and a run whose only record of it is a
   * sentence in `testing_notes` has published the same absence-as-completeness
   * this platform exists to catch.
   */
  readonly mobile_bringup?: BringUpReport;
}

// ---------------------------------------------------------------------------
// Prompt assembly
// ---------------------------------------------------------------------------

/** Compact, deterministic per-capability digest the task prompt embeds — same field set a real qa-agent run needs to plan scenarios: what the capability is, its acceptance criteria, and where it lives in the repo. */
function describeCapability(capability: Capability, offDefaultOrigin?: string): string {
  const lines = [
    `- ${capability.capability_key} (${capability.criticality}): ${capability.name}`,
    `  Intended behavior: ${capability.intended_behavior}`,
    `  Acceptance criteria: ${capability.acceptance_criteria.join(' | ')}`,
  ];
  if (capability.entry_points && capability.entry_points.length > 0) {
    lines.push(`  Entry points: ${capability.entry_points.join(', ')}`);
  }
  // Only when it is not where the producer would otherwise aim. Restating the
  // default on every capability would bury the handful that differ, which are
  // the only ones this line exists for.
  if (offDefaultOrigin !== undefined) {
    lines.push(
      `  Served from: ${offDefaultOrigin} — NOT the base or API origin. Reach this capability by absolute URL ` +
        `against this origin. Asking another origin for its paths will not error: you will get that service's ` +
        `404, its 401, or a single-page app shell with 200 and text/html, and every one of those looks like a ` +
        `defect in this capability rather than a request sent to the wrong place.`,
    );
  }
  return lines.join('\n');
}

function describeTargetEnv(targetEnv: TargetEnv): string {
  if (targetEnv.status !== 'ready') {
    // Callers never reach buildTaskPrompt with a provisioning_failed targetEnv (see runTestingPhase),
    // but this stays honest rather than silently mismatching if that ever changes.
    return 'The target environment is not ready.';
  }
  // `self_provisioned` is spelled out rather than folded into the anonymous
  // branch, because the two prompt for opposite behaviour. Anonymous means
  // nothing was supplied, so a rejection is expected and unremarkable;
  // self-provisioned means the run *holds* an identity, so a rejection on the
  // origin that identity covers is a finding. Describing the second as the
  // first told the model "no test credentials were supplied" for a run that
  // had them, which is the prompt asking for the exact false negative
  // ADR 0044 exists to remove.
  const auth =
    targetEnv.authState.kind === 'credentialed'
      ? `credentialed test account (login verified: ${targetEnv.authState.loginVerified})`
      : targetEnv.authState.kind === 'self_provisioned'
        ? `self-provisioned identity — this product has no accounts. Its client minted an identity and the ` +
          `browser carries it (${targetEnv.authState.detail ?? 'identity minted at provisioning'}). Requests you make through the browser are ` +
          `authenticated; requests you make with \`http_request\` are not, and cannot be.`
        : targetEnv.authState.kind === 'login_failed'
          ? `signed out — this project configured a login and it could not be completed ` +
            `(${targetEnv.authState.detail ?? 'no detail recorded'}). Every capability in front of you is one this ` +
            `product's own map says needs no session, so treat a refusal of the caller as a finding rather than as ` +
            `expected: it means either the map is wrong about this capability or the product gates something it ` +
            `documents as public. Capabilities that do need a session are not in this batch at all.`
          : 'anonymous — no test credentials were supplied';
  return [
    `Base URL: ${targetEnv.baseUrl}`,
    ...(targetEnv.apiBaseUrl === undefined
      ? []
      : [
          `API base URL: ${targetEnv.apiBaseUrl} — this product's HTTP API is served from a different origin ` +
            `than the web target. Reach API endpoints by absolute URL against this origin. Requesting an API ` +
            `path relative to the web base URL will return 200 with the single-page app's HTML shell rather ` +
            `than failing, so HTML where you expected JSON means the wrong origin, not a missing endpoint.`,
        ]),
    ...(targetEnv.allowedOrigins === undefined || targetEnv.allowedOrigins.length === 0
      ? []
      : [
          `Other origins this product is served from, all reachable: ${targetEnv.allowedOrigins.join(', ')}. ` +
            `A capability served from one of them says so on its own line below. This product is several ` +
            `services, so "which origin" is a real question here and getting it wrong does not fail loudly.`,
        ]),
    `Environment: ${targetEnv.targetEnvironment ?? 'non_production'}`,
    `Action policy: ${targetEnv.nonDestructiveOnly ? 'non-destructive inspection only' : 'configured test-environment actions'}`,
    `Auth state: ${auth}`,
    `Target authorization: signed by ${targetEnv.nonProductionAttestation.signedBy} at ${targetEnv.nonProductionAttestation.signedAt}.`,
  ].join('\n');
}

/**
 * The prompt half of the non-destructive-only policy. The tool layer already
 * makes a mutating request impossible (`http-capture.ts` method allowlist,
 * `browser.ts` withholding click/fill, `sdk/client.ts` denying mutating shell
 * commands), so this section is not what enforces the restriction — it exists
 * so the model spends its turns on what it *can* reach and, above all, so a
 * capability it cannot exercise comes back `BLOCKED:` rather than scored.
 *
 * That distinction is the whole value of the run. A write capability that is
 * reported as a low functional score reads as "your product is broken"; the
 * same capability reported as blocked reads as "we did not test this". Only
 * the second one is true, and a report that cannot tell them apart is worth
 * less than no report.
 */
const NON_DESTRUCTIVE_ACTION_POLICY = `## Action policy: non-destructive inspection only

This target runs under a non-destructive-only policy, enforced structurally
rather than by your cooperation:

- \`http_request\` accepts GET, HEAD and OPTIONS only. Any other method is
  refused before it is sent, not attempted and rolled back.
- The browser offers \`open\` and \`screenshot\` only — there is no click or
  fill tool for this run.
- Shell commands that would issue a mutating HTTP request (\`curl -X POST\`,
  \`wget --post-data\`, and similar) are denied. Do not look for a way around
  this; there isn't one, and attempting it spends turns you need elsewhere.

Test everything reachable this way: read paths, navigation, rendered state,
input validation surfaced on GET, error handling for bad paths and bad query
parameters, authentication and authorization boundaries on read endpoints,
response shape and status codes, and reliability behavior under repeated or
malformed reads.

**When a capability cannot be exercised under this policy — because it
requires a write, a form submission, a payment, an email, or any other state
change — emit a \`BLOCKED:\` checkpoint for it and do not emit a
dimension_result for it at all.** Never score a capability low, or file a
finding against it, because this policy prevented you from reaching it: that
reports a defect in the customer's product where the only real constraint was
ours. "Not tested" and "tested and failing" must never be conflated, and
\`BLOCKED:\` is how you say the first one.`;

const CHECKPOINT_PROTOCOL = `## Checkpoint protocol (platform requirement, not part of the qa-agent skill)

As you finish testing each capability, emit checkpoint lines *before* your
final structured answer so the platform can recover your progress if this
run is interrupted by its timebox:

- One line per confirmed defect or unconfirmed observation, of exactly this
  form (one JSON object per line, no other text on that line):
  FINDING_FOUND: {"capability_key":"...","dimension":"functional|reliability","severity":"critical|high|medium|low","title":"...","user_impact":"...","location":{"kind":"file|route|endpoint|component|doc|command","value":"..."},"expected_behavior":"...","observed_behavior":"...","evidence":[{"kind":"screenshot|log|api_response|test_output|doc|email","ref":"..."}],"cause":{"statement":"...","basis":"code_read|conjecture","evidence_ref":"..."},"recommendation":{"summary":"...","location":"..."},"source":"reproduced|unconfirmed"}
  (\`cause\` is optional — omit it rather than guessing; see "What happened
  and why it happens" below. \`evidence_ref\` is required only when basis is
  code_read.)
- One line per capability you cannot exercise at all (auth you have no
  credentials for, a dependency the target doesn't expose, a feature gated
  behind something outside this run's scope), of exactly this form:
  BLOCKED: {"capability_key":"...","reason":"..."}
- One line per general observation worth recording that isn't itself a
  finding (e.g. "Stripe not detected; payment testing out of scope for
  D1/D2."), of exactly this form:
  NOTE: <one sentence>

These checkpoints do not replace your final structured output — emit both.

## Evidence is mandatory (FR-3.2)

A finding with no evidence is dropped, not downgraded — the platform's
schema layer rejects it outright regardless of how confident you are.
Every finding needs at least one evidence item: a captured API response, a
log excerpt, test output, a HAR/network capture, or a screenshot. Every
finding also needs a recommendation naming a specific location and the fix
to apply there — "improve error handling" is rejected; "validate the
\`amount\` bound in \`handlers/invoice.go:84\` and return 422 with a
field-level message" is accepted.

## What happened and why it happens are two different claims

You establish the first by making a request and reading the response. You
establish the second by opening the code. They are not the same act, they do
not carry the same certainty, and a finding that runs them together is worth
less than one that reproduces and says nothing about the cause.

This is not hypothetical. A run of this platform against its own product
reproduced two real 500s — genuinely broken endpoints, correctly found — and
then reported that one of them "panics" and that the other needed "explicit
ID validation". Neither was true. The first returns a bare error that a
classifier maps to 500; the second never reads the id at all. The
reproductions were checkable and valuable, and they arrived wrapped in
mechanism nobody had looked at, in the same confident register, with nothing
to tell a reader which half was which.

So:

- **\`observed_behavior\` is what the response, the page or the log showed
  you.** A status code, a body, a rendering, a message. Not what the server
  did internally to produce it. "Responds with 500 and an empty body" is an
  observation; "the endpoint panics" is a claim about a stack you never saw.
- **A mechanism goes in \`cause\`, with its \`basis\`.** The repository is
  mounted and you can read it. Find the handler, capture the lines with
  \`capture_doc\`, and file \`"cause": {"statement": "...", "basis":
  "code_read", "evidence_ref": "<that evidence_id>"}\`. The ref must be in
  this finding's own evidence and must be the captured excerpt — a platform
  check rejects a code_read cause that cites anything else.
- **If you did not read the code, say so.** \`"basis": "conjecture"\` is a
  first-class answer, rendered to the reader as an inference rather than a
  fact. It costs the finding nothing. Omitting \`cause\` entirely is also
  fine — a defect that reproduces is a complete finding.
- **Your recommendation cannot outrun your cause.** "Handle the downstream
  integration failure" names a mechanism; if you have not established one,
  recommend the observable outcome instead — "return a 4xx with a
  field-level message for a missing installation, rather than a 500". And
  \`effort_estimate\` follows the same rule: an M for a fix you have not
  located is a number you made up.

## Reproduction protocol (FR-3.3 — unreproducible is not a bug)

Before filing anything as a scored defect, attempt to reproduce it up to
three times, following the exact steps you used to find it. If any attempt
reproduces the failure, file it with \`"source": "reproduced"\` and list the
steps you actually walked in \`reproduction_steps\`. If all three attempts
fail to reproduce it, file it instead with \`"source": "unconfirmed"\` and no
\`reproduction_steps\` — this is not a scored finding, it is a suspected
issue recorded for visibility. Never file something you saw once, in a
state you couldn't get back to, as \`"reproduced"\`.`;

/**
 * Tells the agent which environment variables carry the target's test
 * credentials, by name only. The values are in the process environment its
 * tools inherit; naming them here — rather than inlining them — is what
 * keeps a credential out of the prompt, the transcript, and any fixture
 * recorded from this session.
 */
function describeCredentials(credentialNames: readonly string[] | undefined): string[] {
  if (credentialNames === undefined || credentialNames.length === 0) {
    return [];
  }
  return [
    '',
    '## Test credentials',
    `The following environment variables are set in your execution environment and hold this target's test account and secrets: ${credentialNames.join(', ')}.`,
    'Read them from the environment when a capability needs authentication. Never print, echo, log, or include their values in a finding, an evidence reference, or your final output.',
  ];
}


/**
 * Unconditional, unlike every other policy block here, because every target
 * can refuse a caller and nothing about the product's shape changes the
 * answer.
 *
 * Two statuses mean "not you, not now" and say nothing whatever about the
 * capability. Example disproved two claims of run e315b7bb that were this
 * mistake twice over: a High filed against a correct 429 carrying a
 * Retry-After, and a Critical filed against a flow the run never
 * authenticated its way into. Both were written with full confidence, because
 * from inside the session a refusal and a failure look identical — the
 * request went out and nothing came back that worked.
 *
 * `tools/http-capture.ts` says the same thing at the point of the call, where
 * the Retry-After is readable, and `backend/internal/runs/turned_away.go`
 * demotes the finding anyway if one is filed. The three layers are not
 * redundant: the prompt is the only one that can turn the refusal into a
 * retry, and a capability retested after a backoff is worth more than a
 * capability correctly reported as unmeasured.
 *
 * The last bullet is the one that has to survive later editing. A policy that
 * only said "do not file findings about 401s" would suppress the finding a
 * customer most wants — their product turning away a user it signed in itself.
 */
const REFUSAL_POLICY = [
  '## A refusal is not a defect',
  '',
  'Two answers tell you about this run rather than about the product. Neither is a finding:',
  '',
  '- **429 — the target rate-limited you.** Its rate limiter is working. The response describes how fast you called, not what the capability does, and a `Retry-After` header names the moment it will answer again. Back off for that long and retry rather than moving on; you have a session and there is time in it.',
  '- **401 or 403 on a call you sent without a session.** The target refused an anonymous caller, which is correct. Re-send the call authenticated before you conclude anything.',
  '',
  'If either keeps happening, emit a `BLOCKED:` checkpoint for that capability and file no finding. A run that was refused measured nothing, and reporting it as a defect states one that does not exist in a product that was working the whole time.',
  '',
  'The mirror image of that rule is a real finding and must still be filed: a **401 or 403 on a call that did carry the session** is the product turning away an identity it issued itself, and a 429 is not an excuse for a 500.',
].join('\n');

/**
 * What a mobile D1/D2 oracle is, stated for the model.
 *
 * Included only when the batch actually holds a mobile capability *and* a
 * device was reached, because instructions describing tools the run does not
 * have are how a model ends up narrating: told to test an app and given no way
 * to touch one, it reads `MainActivity.kt` and reports what the code says it
 * would do. That is the exact failure ADR 0040 blocks after the fact; this is
 * the half that stops it happening.
 *
 * D6 is named here only to be withheld. An emulator without hardware
 * acceleration runs roughly an order of magnitude slower than the device a
 * user holds, so a latency number measured on one is a fact about the runner's
 * host — and invariant 14 / ADR 0030 says a score nothing measured is withheld
 * rather than reported.
 */
const MOBILE_TESTING_POLICY = [
  '## Testing a mobile capability',
  '',
  'A device is running this app. The only evidence that counts for a mobile capability is what the device did:',
  '',
  '- Read the screen with `device_inspect` before every action. It returns each element\'s text, identifier and bounds; take tap coordinates from the centre of those bounds rather than guessing at a layout.',
  '- D1 (functional) is satisfied when the capability\'s acceptance criteria were driven on the device and a screenshot shows the result. A capability you reasoned about from the app\'s source is not tested — say so and leave it, rather than reporting a result the device never produced.',
  '- D2 (reliability) on a device means the app\'s own worst cases: rotate mid-flow, background and foreground the app, deny a permission the capability needs, submit an empty or over-long field, tap the primary action twice quickly, and go back from the first screen of a flow. An app that crashes or loses state on any of these has a reliability defect with the device log behind it.',
  '- A crash is `device_log` plus a screenshot, not a description. Pull the log immediately — it is the one artefact that says what actually happened.',
  '- An error dialog the app shows on purpose is a result, not a tool failure. Capture it and judge whether it is the right behaviour.',
  '',
  'Do not report a performance or responsiveness judgement from this device. It is an emulator or simulator on shared hardware, and its timings describe that host rather than the product.',
].join('\n');

/**
 * Offered only when a mailbox is actually wired, for the reason every other
 * policy block here is conditional: instructions describing a tool the run
 * does not have are how a model ends up narrating a flow it could not
 * perform. Without this section — and the tool it describes — a passwordless
 * login reports `blocked` with a reason about the *runner's* missing inbox
 * access, phrased as though it were something about the product.
 */
const MAIL_TESTING_POLICY = [
  '## Testing a flow that sends email',
  '',
  'This run controls the test account\'s inbox, so a flow that emails the user is testable end to end rather than blocked halfway:',
  '',
  '- Trigger the send first (submit the form, call the endpoint), then call `await_email`. It only returns mail that arrives after its previous use, so calling it before you triggered anything just waits out its timeout.',
  '- A passwordless or magic-link login is a normal capability here, not an unreachable one. Follow the `login_url` the tool returns in the browser and check that a session actually results — an endpoint answering 200 to the *request* step proves nothing, because a well-built one answers 200 whether or not the address has an account.',
  '- The link is single-use and short-lived. If following it fails, request a new one rather than replaying the old one, and remember the request step is usually rate-limited — you do not have unlimited attempts.',
  '- Mail that never arrives is a result worth reporting, but cite the request you made as its evidence. `await_email` captures nothing when nothing arrives, so there is no evidence_id to cite for an absence.',
  '- If `await_email` reports the mailbox is unavailable, that is this platform misconfigured, not a defect in the product. Mark the capability blocked and say so; do not file a finding against the product.',
].join('\n');

/**
 * The prompt half of the identity-reach rule, and — like the non-destructive
 * policy above — not what enforces it. `partitionByIdentityReach` has already
 * removed the unreachable capabilities from this prompt before the model sees
 * it, so this section is not asking for cooperation on those. It exists for
 * what the partition cannot remove: an endpoint on the identity's own origin
 * that the model reaches for with `http_request` out of habit, gets a 401
 * from, and writes up as broken authentication.
 */
const SELF_PROVISIONED_AUTH_HEAD = `## Auth policy: this product has no accounts

There is no login here and no test account. Identity is a key this product's
own client generated and stored in the browser, and only code running on that
origin can sign with it.

- **The browser is authenticated. \`http_request\` is not.** The run seeded the
  minted identity into the browser context, so a page you open acts as a real
  established user. \`http_request\` sends bytes and cannot compute the proof
  these endpoints require — there is no header you can add and no token to
  copy. Do not look for one.
- **Exercise anything behind the identity through the browser**, not over HTTP.
  If a capability can only be reached by a direct API call, it cannot be
  authenticated by this run.
- **A rejected unsigned request is not a defect.** A 401, 403 or a signature
  error from an endpoint you called with \`http_request\` says the platform
  could not prove an identity, which is a limit of this run. Emit a
  \`BLOCKED:\` checkpoint for that capability and file no finding. Reporting it
  as a functional failure states a defect that does not exist, in a product
  whose authentication was in fact working correctly the whole time.
- **A rejection in the browser is different, and is a finding.** There the run
  holds a verified identity, so being turned away is the product failing to
  honour an identity it issued itself.`;

/**
 * The prompt for a run that cannot issue page-context requests — no browser in
 * this batch, so the identity genuinely stops at the pages nobody can open.
 * Unchanged from before `browser_request` existed, because for this run shape
 * nothing about the situation changed.
 */
const SELF_PROVISIONED_AUTH_POLICY = SELF_PROVISIONED_AUTH_HEAD;

/**
 * The prompt for a run that can.
 *
 * It contradicts one bullet of the policy above — "if a capability can only be
 * reached by a direct API call, it cannot be authenticated by this run" — so it
 * replaces that policy rather than being appended to it. A prompt holding both
 * halves of a contradiction is one the model resolves by guessing, and the
 * guess it would make here is the expensive one: declining to try, and
 * reporting a coverage gap that was not real.
 *
 * The last bullet is the one that earns its place. The reach rule is settled
 * after the batch from endpoints that actually answered
 * (`identity-reach.ts`'s `deferredCapabilityReached`), so a capability the
 * model reasons about without calling is reported as not tested however
 * confident its reasoning was. That consequence is stated because a model that
 * does not know it has no reason to spend a call on something it believes it
 * already understands.
 */
const SELF_PROVISIONED_PAGE_REQUEST_POLICY = `## Auth policy: this product has no accounts

There is no login here and no test account. Identity is a key this product's
own client generated and stored in the browser, and only code running on that
origin can sign with it.

- **\`http_request\` cannot prove this identity, and \`browser_request\` can.**
  \`http_request\` runs outside the product and sends bytes; there is no header
  you can add and no token to copy, so do not look for one.
  \`browser_request\` issues the request *from inside the page that is open*,
  which means the product's own client makes the call — its signing wrapper,
  its service worker, its cookies and its stored keys all apply. Use it for
  every endpoint behind the identity, including ones on the API's own origin.
- **Open a page of the product first.** \`browser_request\` inherits the
  identity from whichever page is open, so it refuses to run from a blank one.
  \`browser_open\` then \`browser_request\`.
- **Read the status, and treat two of them differently.** A 401 or 403 means
  the client attached no proof this platform could inherit — a limit of this
  run. Emit a \`BLOCKED:\` checkpoint for that capability and file no finding;
  reporting it as a functional failure states a defect that does not exist, in
  a product whose authentication was working correctly the whole time.
  **Almost any other status means the product answered you as an established
  caller**, so a defect visible in that response is the product's and is a
  finding — a 500 in particular is a real failure, not an auth limit. The one
  exception is 429: that is the rate limiter, covered above, and it is a
  backoff rather than a finding.
- **A request the browser refuses to send is neither.** If \`browser_request\`
  reports that the page could not complete the call at all, no verdict was
  reached. Mark the capability blocked; do not file a finding.
- **An endpoint you do not call is reported as not tested.** Coverage for these
  capabilities is decided from the endpoints that actually answered a
  \`browser_request\`, not from what you concluded about them. Reasoning about
  an endpoint without calling it produces a coverage gap, however sound the
  reasoning was.`;

/**
 * The canonical verb families whose capability *is* the destruction of the
 * session everything else in the batch is riding on.
 *
 * Read through `verbFamily` rather than matched against the key text, because
 * ADR 0032's table already folds `logout`, `sign-out` and `logout-user` into
 * `log-out` — so this is a contract the map is held to, not a guess at how a
 * model chose to spell it.
 */
const SESSION_ENDING_VERB_FAMILIES: ReadonlySet<string> = new Set(['log-out']);

/** Whether exercising this capability ends the batch's session for every capability after it. */
function endsTheSession(capability: Capability): boolean {
  const family = verbFamily(capability.capability_key);
  return family !== undefined && SESSION_ENDING_VERB_FAMILIES.has(family);
}

/**
 * Orders a batch so the capabilities that end the session are exercised last.
 *
 * Testing log-out is not optional — it is a capability like any other, and a
 * run that skipped it would be hiding a surface rather than measuring it. But
 * it is the one capability whose success costs the run everything that comes
 * after it, and nothing told the model that. example-math run `f6fab4ad`
 * (2026-08-24) is the whole argument: its best run to date, 87.69% coverage
 * and a 99.76 score, with five capabilities — `web:dashboard:view-dashboard`,
 * `web:account:view-settings`, `web:budget:view-budget`,
 * `web:outreach:list-inquiries`, `web:quotes:list-quotes` — blocked as "SPA
 * session cookie cleared during logout test". Five of that run's eight
 * coverage gaps were self-inflicted, and re-running would not have fixed
 * them: nothing in the ordering was random.
 *
 * A stable partition, not a sort — everything else keeps the order
 * comprehension produced it in, which is the order the map's own grouping
 * implies, and only the session-ending capabilities move.
 */
export function orderForSessionSafety(capabilities: readonly Capability[]): readonly Capability[] {
  const ordinary: Capability[] = [];
  const sessionEnding: Capability[] = [];
  for (const capability of capabilities) {
    (endsTheSession(capability) ? sessionEnding : ordinary).push(capability);
  }
  return sessionEnding.length === 0 ? capabilities : [...ordinary, ...sessionEnding];
}

/**
 * Stated as well as enforced. Ordering the list is what makes the right
 * behaviour the default; saying why is what stops a model from re-ordering
 * back — a batch is free to work through its capabilities in any order it
 * likes, and this is the one case where that freedom is expensive.
 */
const SESSION_ENDING_POLICY = [
  '## Session-ending capabilities',
  '',
  "One or more capabilities below end the session this batch is authenticated with — they are listed last for that reason. Test them last. Exercising a log-out before the capabilities that need a session does not make those capabilities untestable in principle, but it does make them untestable in this run, and they will be reported as coverage gaps caused by the run rather than by the product.",
  'If you have already ended the session and capabilities remain, re-establish it and continue rather than reporting the remainder as blocked.',
].join('\n');

/**
 * The capabilities the run will admit only on evidence, named for the model
 * that has to produce it.
 *
 * `partitionByIdentityReach` defers a capability whose origin the minted
 * identity does not cover, on the chance the product's own page can carry the
 * identity there. `deferredCapabilityReached` then admits it only if that
 * capability's *own* endpoints answered a page-context request — a strict rule,
 * and the right one, because a witness on a neighbouring endpoint does not
 * transfer.
 *
 * The gap this closes is that the run knew exactly which capabilities were in
 * that position and never said so. The policy told the model in general terms
 * that an uncalled endpoint counts as untested; it did not name the twenty-one
 * capabilities for which that was about to happen. Coverage then depended on
 * the model independently deciding to exercise each one, and a capability that
 * was perfectly reachable was reported as a coverage gap because nothing asked
 * for it.
 *
 * Naming them changes no admission rule. The evidence bar is identical, the
 * default is still to block, and a capability whose endpoint refuses the caller
 * is still reported unreached. What changes is that failing to try is no longer
 * silent.
 */
function describeDeferredReach(deferred: readonly Capability[], offOrigins: ReadonlyMap<string, readonly string[]>): string {
  const lines = deferred.map((capability) => {
    const origins = offOrigins.get(capability.capability_key) ?? [];
    return `- \`${capability.capability_key}\` — ${capability.name}${origins.length > 0 ? ` (on ${origins.join(', ')})` : ''}`;
  });
  return [
    '## Capabilities that must be reached through the page',
    '',
    `The following ${String(deferred.length)} capability/capabilities live on an origin the identity in this browser does not cover. They are in scope, and this run can only count them as tested if the product's own page reaches them for you.`,
    '',
    lines.join('\n'),
    '',
    "For each one: open a page of the product, then call `browser_request` against that capability's own endpoint. Its own — a call to a neighbouring endpoint on the same host does not count for it, because the endpoint that answers without a proof and the endpoint that demands one routinely sit together.",
    '',
    'A capability in this list that you do not call is reported as a coverage gap attributed to this run. That is the correct outcome when the endpoint genuinely refuses the caller, and the wrong one when nobody tried — and the report cannot tell those two apart, so trying is the only way to make the number mean anything.',
  ].join('\n');
}

function buildTaskPrompt(
  capabilities: readonly Capability[],
  targetEnv: TargetEnv,
  credentialNames?: readonly string[],
  mobileReached = false,
  mailReachable = false,
  pageRequestsPermitted = false,
  deferred: readonly Capability[] = [],
  deferredOffOrigins: ReadonlyMap<string, readonly string[]> = new Map(),
  /** Capability key -> the attested origin it is served from, for the ones not served from this surface's default. Empty for a single-origin product. */
  offDefaultOrigins: ReadonlyMap<string, string> = new Map(),
): string {
  const ordered = orderForSessionSafety(capabilities);
  const hasSessionEnding = ordered.some(endsTheSession);
  return [
    'Functionally and reliability-test every capability below against the running target, following the qa-agent skill.',
    "Use the Skill tool to invoke the 'qa-agent' skill before testing, and follow its method for functional testing, worst-case scenarios, evidence capture, and severity triage.",
    'For each capability, cover its stated acceptance criteria (D1 — functional) and at least one worst-case / failure-mode scenario (D2 — reliability): invalid input, a repeated/duplicate request, a boundary value, an unexpected error condition, or similar, per the skill\'s worst-case bias.',
    '',
    '## Target environment',
    describeTargetEnv(targetEnv),
    ...describeCredentials(credentialNames),
    ...(targetEnv.status === 'ready' && targetEnv.nonDestructiveOnly === true ? ['', NON_DESTRUCTIVE_ACTION_POLICY] : []),
    ...(targetEnv.status === 'ready' ? ['', REFUSAL_POLICY] : []),
    ...(targetEnv.status === 'ready' && targetEnv.authState.kind === 'self_provisioned'
      ? ['', pageRequestsPermitted ? SELF_PROVISIONED_PAGE_REQUEST_POLICY : SELF_PROVISIONED_AUTH_POLICY]
      : []),
    ...(mobileReached ? ['', MOBILE_TESTING_POLICY] : []),
    ...(mailReachable ? ['', MAIL_TESTING_POLICY] : []),
    ...(deferred.length > 0 ? ['', describeDeferredReach(deferred, deferredOffOrigins)] : []),
    '',
    ...(hasSessionEnding ? [SESSION_ENDING_POLICY, ''] : []),
    '## Capabilities to test',
    ordered.map((capability) => describeCapability(capability, offDefaultOrigins.get(capability.capability_key))).join('\n\n'),
    '',
    CHECKPOINT_PROTOCOL,
    '',
    'Return your final structured output listing one dimension_result for every capability below on BOTH scored dimensions — functional and reliability — and every finding — confirmed and unconfirmed — matching the bound JSON Schema exactly. A dimension you could not exercise still needs its result: emit it with `confidence: "blocked"` and a `blocked_reason` naming what stopped you. Leaving a dimension out does not record it as untested — the runner backfills the slot as blocked with a generic reason that cannot say why, so the one thing a reader needs is exactly what goes missing. Do not emit findings or dimension_results for any dimension other than functional or reliability; documentation, usability, visual, performance and security are out of scope for this run.',
  ].join('\n');
}

async function buildSystemPromptAppend(dir: string | undefined): Promise<string> {
  const resolvedDir = dir ?? SYSTEM_PROMPT_DIR;
  const base = await loadSystemPrompt('base.md', resolvedDir);
  const qaAgent = await loadSystemPrompt('qa-agent.md', resolvedDir);
  return [base, qaAgent].join('\n\n---\n\n');
}

// ---------------------------------------------------------------------------
// Checkpoint extraction from the live message stream
// ---------------------------------------------------------------------------

const FINDING_FOUND_PREFIX = 'FINDING_FOUND:';
const BLOCKED_PREFIX = 'BLOCKED:';
const NOTE_PREFIX = 'NOTE:';

interface RawBlockedCheckpoint {
  readonly capability_key: string;
  readonly reason: string;
}

function parseJsonLine(prefix: string, line: string): unknown {
  const jsonText = line.slice(prefix.length).trim();
  try {
    return JSON.parse(jsonText);
  } catch {
    return undefined;
  }
}

/** Every `FINDING_FOUND:` checkpoint, parsed as raw JSON (not yet schema-validated — see `processRawFinding`). Malformed JSON is silently skipped here; `notes` records it. */
export function extractCheckpointFindings(messages: readonly SDKMessage[], notes: string[]): unknown[] {
  const findings: unknown[] = [];
  for (const line of extractAssistantTextLines(messages)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(FINDING_FOUND_PREFIX)) {
      continue;
    }
    const parsed = parseJsonLine(FINDING_FOUND_PREFIX, trimmed);
    if (parsed === undefined) {
      notes.push(`Discarded a FINDING_FOUND checkpoint that was not valid JSON: ${trimmed.slice(FINDING_FOUND_PREFIX.length, 200)}`);
      continue;
    }
    findings.push(parsed);
  }
  return findings;
}

/** Every `BLOCKED:` checkpoint, keyed by `capability_key` (last occurrence wins). Malformed/incomplete lines are dropped with a note. */
export function extractBlockedCheckpoints(messages: readonly SDKMessage[], notes: string[]): Map<string, RawBlockedCheckpoint> {
  const byKey = new Map<string, RawBlockedCheckpoint>();
  for (const line of extractAssistantTextLines(messages)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(BLOCKED_PREFIX)) {
      continue;
    }
    const parsed = parseJsonLine(BLOCKED_PREFIX, trimmed) as { capability_key?: unknown; reason?: unknown } | undefined;
    if (typeof parsed?.capability_key !== 'string' || typeof parsed.reason !== 'string' || parsed.reason.length === 0) {
      notes.push(`Discarded a BLOCKED checkpoint missing capability_key/reason: ${trimmed.slice(BLOCKED_PREFIX.length, 200)}`);
      continue;
    }
    byKey.set(parsed.capability_key, { capability_key: parsed.capability_key, reason: parsed.reason });
  }
  return byKey;
}

/** Every `NOTE:` checkpoint, in stream order, deduped. */
export function extractTestingNotes(messages: readonly SDKMessage[]): string[] {
  const seen = new Set<string>();
  const notes: string[] = [];
  for (const line of extractAssistantTextLines(messages)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(NOTE_PREFIX)) {
      continue;
    }
    const text = trimmed.slice(NOTE_PREFIX.length).trim();
    if (text.length > 0 && !seen.has(text)) {
      seen.add(text);
      notes.push(text);
    }
  }
  return notes;
}

// ---------------------------------------------------------------------------
// Validation + admission — the schema layer, not post-hoc code
// ---------------------------------------------------------------------------

function excerpt(candidate: unknown): string {
  try {
    return JSON.stringify(candidate).slice(0, 300);
  } catch {
    return String(candidate).slice(0, 300);
  }
}

function dimensionOf(candidate: unknown): unknown {
  return typeof candidate === 'object' && candidate !== null ? (candidate as { dimension?: unknown }).dimension : undefined;
}

const REPRODUCED_TRIGGER = 'source';
const REPRODUCED_VALUE = 'reproduced';
const REPRODUCED_REQUIRES = 'reproduction_steps';

/**
 * True when `finding.schema.json` still states FR-3.3 the way this repair
 * assumes — read out of the committed schema rather than hard-coded, so
 * changing the rule there stops the repair instead of silently outliving it.
 */
function schemaStatesReproducedConditional(): boolean {
  const condition = FINDING_SCHEMA.if;
  const consequence = FINDING_SCHEMA.then;
  if (!isPlainRecord(condition) || !isPlainRecord(consequence)) return false;
  const properties = condition.properties;
  if (!isPlainRecord(properties)) return false;
  const trigger = properties[REPRODUCED_TRIGGER];
  if (!isPlainRecord(trigger) || trigger.const !== REPRODUCED_VALUE) return false;
  const required = FINDING_SCHEMA.required;
  // `source` being optional is what makes dropping it a repair rather than a
  // second validation failure.
  if (Array.isArray(required) && required.includes(REPRODUCED_TRIGGER)) return false;
  const consequenceRequired = consequence.required;
  return Array.isArray(consequenceRequired) && consequenceRequired.includes(REPRODUCED_REQUIRES);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Drops a `source: "reproduced"` claim the model did not back with
 * `reproduction_steps`, so the evidenced finding underneath it survives
 * validation instead of being thrown away whole.
 *
 * `finding.schema.json` states FR-3.3 as an `if`/`then`: a finding whose
 * optional `source` is `"reproduced"` must also carry `reproduction_steps`.
 * The prompt says so too (`prompts/system/qa-agent.md`, "Unreproducible is
 * not a bug"). Gemini's `responseJsonSchema` does not enforce conditional
 * subschemas, though — it fills `source` in from the enum it was shown and
 * never learns that the choice obliges it to write anything else. Anthropic's
 * runtime honoured the conditional, so nothing here was built to expect the
 * difference.
 *
 * The cost of that mismatch is the whole phase's output. `target-web-post-rule`
 * returned seven findings that between them named all seven of that sample's
 * planted defects — each with evidence, a location and a file:line
 * recommendation — and every one said `"source": "reproduced"` with no steps.
 * All seven failed `validateFinding`, all seven were dropped, and the hand-off
 * described a product with nothing wrong with it: `findings: []`,
 * `degraded_phases: []`, `status: "completed"`. A run that found everything,
 * reported as a run that found nothing.
 *
 * What this drops is the *claim*, not the finding, and that asymmetry is the
 * whole argument. `source` is optional and only `unconfirmed` is excluded from
 * scoring (`internal/scoring.partitionUnconfirmed`), so removing an
 * unsubstantiated `"reproduced"` keeps the defect in the score while refusing
 * to assert a provenance this run cannot show its work for. Writing the steps
 * in on the model's behalf would be the opposite trade: keeping the claim by
 * inventing the proof. Every repair is named in `testing_notes` — a finding
 * whose provenance was quietly downgraded must not read as one that never
 * claimed anything.
 *
 * Deliberately scoped to this one conditional. The other two in this
 * repository are structurally identical and must never be repaired this way,
 * because for them the trigger *is* the information: dropping
 * `confidence: "blocked"` from a DimensionResult turns an untested dimension
 * into a tested one, and dropping `provenance: "user_removed"` from a
 * capability resurrects one a human deleted. Those would hide bad data. This
 * one stops good data being discarded.
 */
export function repairUnprovenReproducedSource(candidate: unknown): unknown {
  if (!isPlainRecord(candidate)) return candidate;
  if (candidate[REPRODUCED_TRIGGER] !== REPRODUCED_VALUE) return candidate;
  // Present-but-wrong is bad data, not missing data: an empty array, or a
  // string where an array belongs, still fails validation and should.
  if (REPRODUCED_REQUIRES in candidate) return candidate;
  if (!schemaStatesReproducedConditional()) return candidate;

  const repaired = { ...candidate };
  delete repaired[REPRODUCED_TRIGGER];
  return repaired;
}

function repairNote(candidate: unknown): string {
  const title = isPlainRecord(candidate) && typeof candidate.title === 'string' ? candidate.title : '(untitled)';
  const key =
    isPlainRecord(candidate) && typeof candidate.capability_key === 'string' ? candidate.capability_key : '(unknown capability)';
  return (
    `provenance_unproven: finding "${title}" on ${key} claimed source "reproduced" without ` +
    'reproduction_steps (FR-3.3). The claim was dropped and the finding kept and scored; its ' +
    'provenance is not asserted by this run.'
  );
}

/**
 * Validates one raw `Finding` candidate against the real
 * `finding.schema.json` (`validateFinding` — evidence `minItems: 1`,
 * `recommendation` required) and, on top of that, restricts `dimension` to
 * this run's emitted set. A candidate failing either check is appended to
 * `dropped` and `null` is returned — the caller never admits it anywhere
 * (acceptance criteria 1 and 2).
 *
 * `notes`, when given, collects one line per finding whose unproven
 * `reproduced` claim was repaired away by `repairUnprovenReproducedSource`
 * before validation.
 */
export function admitFinding(
  candidate: unknown,
  dropped: DroppedItem[],
  notes?: string[],
  allowed: ReadonlySet<string> = ALLOWED_DIMENSIONS,
): Finding | null {
  const admitted = repairUnprovenReproducedSource(candidate);
  if (admitted !== candidate) {
    notes?.push(repairNote(candidate));
  }
  const validation = validateFinding(admitted);
  if (!validation.valid) {
    dropped.push({ kind: 'finding', reason: validation.errors.join('; '), raw_excerpt: excerpt(admitted) });
    return null;
  }
  const dimension = dimensionOf(admitted);
  if (typeof dimension !== 'string' || !allowed.has(dimension)) {
    dropped.push({
      kind: 'finding',
      reason: `dimension "${String(dimension)}" is outside this phase's emitted set (${[...allowed].join(', ')}).`,
      raw_excerpt: excerpt(admitted),
    });
    return null;
  }
  return admitted as Finding;
}

/**
 * Same admission contract as `admitFinding`, for `DimensionResult`
 * candidates. `allowed` defaults to this phase's own two dimensions;
 * `phases/assessment.ts` passes the single dimension its producer was asked
 * for, so a producer that drifts onto another dimension is dropped rather
 * than scored against a dimension nothing else in the run assessed.
 */
export function admitDimensionResult(
  candidate: unknown,
  dropped: DroppedItem[],
  allowed: ReadonlySet<string> = ALLOWED_DIMENSIONS,
): DimensionResult | null {
  const validation = validateDimensionResult(candidate);
  if (!validation.valid) {
    dropped.push({ kind: 'dimension_result', reason: validation.errors.join('; '), raw_excerpt: excerpt(candidate) });
    return null;
  }
  const dimension = dimensionOf(candidate);
  if (typeof dimension !== 'string' || !allowed.has(dimension)) {
    dropped.push({
      kind: 'dimension_result',
      reason: `dimension "${String(dimension)}" is outside this phase's emitted set (${[...allowed].join(', ')}).`,
      raw_excerpt: excerpt(candidate),
    });
    return null;
  }
  return candidate as DimensionResult;
}

function slotKey(capabilityKey: string, dimension: string): string {
  return `${capabilityKey} ${dimension}`;
}

/**
 * Guarantees exactly one `DimensionResult` per `(capability, scored
 * dimension)` pair, in three tiers of precedence: (1) a validated
 * dimension_result the model actually produced, (2) a `BLOCKED:`
 * checkpoint for that capability, turned into a `confidence: "blocked"`
 * result for every scored dimension, (3) a backfilled `confidence:
 * "blocked"` result with a generic, machine-readable reason — never a
 * silently missing slot (acceptance criterion 4).
 */
export function ensureFullCoverage(
  capabilities: readonly Capability[],
  produced: readonly DimensionResult[],
  blockedCheckpoints: ReadonlyMap<string, RawBlockedCheckpoint>,
  fallbackReason: (capabilityKey: string, dimension: string) => string,
): DimensionResult[] {
  const bySlot = new Map<string, DimensionResult>();
  for (const result of produced) {
    bySlot.set(slotKey(result.capability_key, result.dimension), result);
  }

  const final: DimensionResult[] = [];
  for (const capability of capabilities) {
    for (const dimension of SCORED_DIMENSIONS) {
      const key = slotKey(capability.capability_key, dimension);
      const existing = bySlot.get(key);
      if (existing) {
        final.push(existing);
        continue;
      }
      const blockedCheckpoint = blockedCheckpoints.get(capability.capability_key);
      if (blockedCheckpoint) {
        final.push({
          capability_key: capability.capability_key,
          dimension,
          score: 0,
          confidence: 'blocked',
          blocked_reason: `blocked_by_agent: ${blockedCheckpoint.reason}`,
          rationale: `Flagged by the testing agent as unexercisable: ${blockedCheckpoint.reason}`,
          scenarios_run: 0,
        });
        continue;
      }
      final.push({
        capability_key: capability.capability_key,
        dimension,
        score: 0,
        confidence: 'blocked',
        blocked_reason: fallbackReason(capability.capability_key, dimension),
        rationale: 'No dimension_result was produced for this capability/dimension by the end of the run — see blocked_reason.',
        scenarios_run: 0,
      });
    }
  }
  return final;
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

interface TestingOutputShape {
  readonly dimension_results: unknown[];
  readonly findings: unknown[];
}

function isTestingOutputShape(value: unknown): value is TestingOutputShape {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { dimension_results?: unknown }).dimension_results) &&
    Array.isArray((value as { findings?: unknown }).findings)
  );
}

/**
 * How the SDK session actually ended, read from its terminal `result`
 * message.
 *
 * This exists because "the session ended without producing a structured
 * testing output" names a symptom and throws the cause away, and the cause
 * is sitting in the message list the caller already holds. Run
 * `b503c448` (2026-08-25, the Discernive project's first run) mapped 62
 * capabilities, opened its testing session, ended five minutes later
 * having spent $0.36 of an $8 budget, and blocked all 62 with that
 * sentence. It had not hit the budget, the 400-turn ceiling, or the
 * 90-minute timebox, and `pipeline.ts`'s `terminationReasonFor` reported
 * `completed` — because it maps only `error_max_turns` and
 * `error_max_budget_usd`, so a `success` that emitted nothing and an
 * `error_during_execution` are the same answer to it. Nothing anywhere in
 * the run, the events stream, or the runner pod's logs distinguished the
 * two, which left the single most expensive failure mode this phase has
 * undiagnosable from its own output.
 *
 * Returns `null` when the stream carried no `result` at all — a distinct
 * fact from "ended badly", and the caller says so in its own words rather
 * than having this function invent a subtype that was never observed.
 */
export function describeSessionEnd(messages: readonly SDKMessage[]): string | null {
  let last: SDKResultMessage | undefined;
  for (const message of messages) {
    if (message.type === 'result') last = message;
  }
  if (last === undefined) return null;

  // `result` is the SDK's free-text detail on a non-success. It is the only
  // part of this that can carry target- or credential-derived text, so it is
  // truncated rather than passed through whole — this string reaches the
  // report surface, and an unbounded error body is how a stack trace ends up
  // in a customer-visible coverage gap.
  const detail = typeof last.result === 'string' && last.result.trim() !== '' ? `: ${excerpt(last.result.trim())}` : '';
  return `the session terminated with subtype "${last.subtype}" after ${String(last.num_turns)} turn(s) and $${last.total_cost_usd.toFixed(4)}${detail}`;
}


/**
 * Which platform a `mobile` capability key names.
 *
 * A capability key is the model's, so this is a read of a hint rather than a
 * contract — and the default is Android rather than "both" deliberately.
 * Booting both platforms for a batch that named neither doubles the slowest
 * part of the run to cover a case the map did not ask for; FR-M8 / #250 is
 * where the key format stops being a hint.
 */
export function inferMobilePlatform(capabilityKey: string): MobilePlatform {
  return /\bios\b|iphone|ipad/i.test(capabilityKey) ? 'ios' : 'android';
}

/**
 * The hosts whose login mail belongs to this target: its web origin, its API
 * origin when they differ, and every other origin the operator attested.
 *
 * `allowedOrigins` is included because it is already the authorization
 * boundary for what a run may reach (ADR 0051) — an origin an operator
 * attested for this project is one whose mail is this project's. It cannot
 * widen the set beyond that: it is operator-written and passes the same gate
 * `baseUrl` clears.
 *
 * A target that failed to provision yields an empty list rather than a
 * permissive one, which makes every message carrying a login link ineligible.
 * That is the right way round: a run that cannot say what its target is has no
 * basis for claiming another product's credential.
 */
export function targetMailHosts(targetEnv: TargetEnv): readonly string[] {
  if (targetEnv.status !== 'ready') {
    return [];
  }
  const raw = [targetEnv.baseUrl, ...(targetEnv.apiBaseUrl === undefined ? [] : [targetEnv.apiBaseUrl]), ...(targetEnv.allowedOrigins ?? [])];
  const hosts = new Set<string>();
  for (const origin of raw) {
    try {
      hosts.add(new URL(origin).hostname.toLowerCase());
    } catch {
      // An origin that will not parse cannot attribute anything. Provisioning
      // validated these, so this is defence rather than an expected branch.
      continue;
    }
  }
  return [...hosts];
}

/**
 * Runs Phase 3 (D1/D2) end to end. Never throws for a provisioning
 * failure, a timebox, missing structured output, or a schema-invalid
 * candidate — every one of those is an ordinary `TestingPhaseResult` with
 * full `dimension_results` coverage, so the run pipeline continues
 * (docs/CONVENTIONS.md "a failing phase degrades ... it never kills the
 * run").
 */
export async function runTestingPhase(config: TestingPhaseConfig): Promise<TestingPhaseResult> {
  const now = config.now ?? (() => new Date());
  const startedAt = now();
  function elapsedMs(): number {
    return now().getTime() - startedAt.getTime();
  }

  const capabilities = config.capabilityMap.capabilities;

  // Provisioning failed upstream — no capability can be exercised. No
  // session is run at all (module doc point 4); this mirrors Phase 2's own
  // degrade path (`blockAllCapabilities`).
  if (config.targetEnv.status === 'provisioning_failed') {
    return {
      status: 'completed',
      findings: [],
      unconfirmed_observations: [],
      dimension_results: blockAllCapabilities(capabilities, config.targetEnv),
      dropped: [],
      testing_notes: [`Target environment could not be provisioned (${formatBlockedReason(config.targetEnv)}); every capability is blocked.`],
      degraded_reason: null,
      // No store was built and nothing was requested, so there is no session
      // to hand on. Passing the incoming jar straight through would be worse
      // than empty: it would report a session this batch never held.
      session_cookies: [],
      session_origin_state: [],
      elapsed_ms: elapsedMs(),
      ran_at: startedAt.toISOString(),
      message_count: 0,
    };
  }

  // A production target is testable two ways, and this gate has to know both.
  //
  // The first is the non-destructive-only action policy, which is structural
  // rather than a prompt request: `http-capture.ts` restricts `http_request`
  // to NON_DESTRUCTIVE_METHODS, `browser.ts` does not register its click/fill
  // tools at all, and `sdk/client.ts` denies Bash commands that would issue a
  // mutating HTTP request. The second is the project's
  // `production_authorization` — the operator saying this target may be
  // exercised for real, writes included.
  //
  // `env/mode-b.ts` refuses to provision a production target that has neither,
  // so reaching here without either means the target was assembled by some
  // other path — block rather than trust it. This stays fail-closed: the gate
  // is the missing authority, not the environment name.
  //
  // Checking only the first flag was a live defect. `d017150` wrote this gate
  // when the policy was the sole route and justified it on mode-b.ts refusing
  // anything else; `6c95d24` then added authorization as a second route and
  // amended mode-b.ts, `exec_executor.go` and `config/env.ts` — but not this
  // line, and `productionAuthorized` was not on `ProvisionedTargetEnv` for it
  // to read. Worse, `exec_executor.go` sends `TARGET_NON_DESTRUCTIVE_ONLY`
  // as *false* precisely when a project is authorized, so authorizing a
  // project is what tripped this gate. A production run on 2026-08-16 mapped
  // 49 capabilities, blocked all 49 here, and scored 0 after paying for
  // comprehension and recall in full.
  if (
    config.targetEnv.targetEnvironment === 'production' &&
    config.targetEnv.nonDestructiveOnly !== true &&
    config.targetEnv.productionAuthorized !== true
  ) {
    const reason = 'production_policy: this production target was provisioned without the non-destructive-only action policy, so no capability may be exercised against it.';
    return {
      status: 'completed',
      findings: [],
      unconfirmed_observations: [],
      dimension_results: blockAllCapabilities(capabilities, {
        status: 'provisioning_failed',
        reason: 'production_policy',
        message: 'this production target was provisioned without the non-destructive-only action policy, so no capability may be exercised against it.',
        readinessChecks: config.targetEnv.readinessChecks,
      }),
      dropped: [],
      testing_notes: [reason],
      degraded_reason: reason,
      // As above — this gate returns before any session exists.
      session_cookies: [],
      session_origin_state: [],
      elapsed_ms: elapsedMs(),
      ran_at: startedAt.toISOString(),
      message_count: 0,
    };
  }

  await config.repoSource.prepare();

  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const systemPromptAppend = await buildSystemPromptAppend(config.systemPromptDir);

  // One session for the batch, shared by every tool that talks to the target.
  // Built here rather than inside either tool because that is the whole point:
  // a login performed through `http_request` has to be the same session the
  // browser renders under, or a run authenticates successfully and still
  // photographs a login screen (see `../tools/target-session.ts`).
  //
  // `knownSecrets` is deliberately a mutable copy. A session cookie is minted
  // by the target mid-run, so it cannot be in the list the run started with —
  // and both readers of this list (`EvidenceRecorder` for text, the browser's
  // DOM masking for pixels) consult it at capture time, so growing it is what
  // keeps a credential acquired at turn 12 out of an artifact written at turn
  // 40.
  const recorder = config.recorder;
  const knownSecrets: string[] = [...(config.knownSecrets ?? [])];
  const sessionStore =
    recorder !== undefined && config.targetEnv.status === 'ready'
      ? new TargetSessionStore({
          onCredential: (value) => {
            recorder.addSecret(value);
            if (!knownSecrets.includes(value)) knownSecrets.push(value);
          },
        })
      : undefined;

  // The minted identity goes in before anything navigates. `seedOriginState`
  // announces each value to the redaction set on the way through, which is the
  // whole reason it is done here rather than left to the browser tool: for an
  // E2E-encrypted product this is a private key, and the first screenshot of a
  // page that reads it would otherwise write it into a durable artifact.
  if (sessionStore !== undefined && config.identityState !== undefined && config.identityState.length > 0) {
    sessionStore.seedOriginState(config.identityState);
  }

  // Then the storage the run has accumulated since, by the same precedence the
  // jar below is seeded under: provisioning's identity first, the product's
  // later word second, so a key written by both ends up holding what the
  // application last said it holds.
  if (sessionStore !== undefined && config.sessionOriginState !== undefined && config.sessionOriginState.length > 0) {
    sessionStore.seedOriginState(config.sessionOriginState);
  }

  // The session the run already holds, from whichever earlier batch
  // established it. After the identity above rather than before, because the
  // two answer different questions and only their order settles a conflict:
  // the identity is what provisioning minted, the jar is what the product has
  // said since, and where both name the same thing the later word is the
  // product's.
  if (sessionStore !== undefined && config.sessionCookies !== undefined && config.sessionCookies.length > 0) {
    sessionStore.seedCookies(config.sessionCookies);
  }

  // What that identity can actually be used for. Storage is scoped by origin,
  // so the identity stops at the origin it was minted on — and the capabilities
  // past that boundary are removed from this batch *before* the prompt is built
  // rather than corrected afterwards. Correcting afterwards is not equivalent:
  // by then the model has spent turns on requests that could never have been
  // signed, and has filed findings against a product for refusing them.
  //
  // Only ever non-empty for a `self_provisioned` run — `identityState` is
  // absent otherwise, and `partitionByIdentityReach` returns everything
  // reachable for an empty origin list, so an anonymous or credentialed run is
  // untouched by this.
  // The browser is offered only when this batch actually contains a web
  // surface. Registering it for an API-only batch would put four tools in
  // front of a model that has nothing to point them at, and its instructions
  // ("screenshot the interfaces you test") would be describing a product with
  // no interfaces. The session itself is lazy on top of that, so a batch that
  // is offered the tools and never calls them never starts Chromium.
  //
  // Hoisted above the identity partition because that partition now depends on
  // it: whether an off-origin capability can be deferred rather than blocked
  // turns on whether this batch will have a page to issue the request from.
  // ADR 0051 item 4, and the cheapest decision this phase makes.
  //
  // A capability whose service is not served over HTTP — a raw TCP listener,
  // an event-driven function with no endpoint, a queue consumer — has no
  // request that could exercise it. Left in the batch it still costs a full
  // producer turn per dimension, and spends it inventing a failure: run
  // e315b7bb filed three High findings against Example's relay (net.Listen
  // over TCP on :9090, whose only HTTP surfaces are /metrics and /healthz)
  // and their invite path (an SES Lambda with no endpoint at all). Deciding
  // it here, before the prompt is assembled, makes those turns cost nothing.
  //
  // Excluded *before* the batch for the same reason the identity partition
  // below is: correcting afterwards is not equivalent. By then the model has
  // spent the turns, and has filed findings against a product for not
  // answering requests it was never listening for.
  //
  // The protocol value is model-authored, so an unrecognized one is measured
  // over HTTP and disclosed rather than allowed to drop a capability — a
  // field nobody anticipated must cost coverage nothing.
  // Every origin this run may dial, operator-attested. `baseUrl` and
  // `apiBaseUrl` are always in it — they are what the project has always been
  // allowed to reach — and `allowedOrigins` is what ADR 0051 adds for a
  // product that is several services. It is the authority a capability's
  // model-authored `origin` is checked against, never a set that origin can
  // extend.
  const attestedOrigins =
    config.targetEnv.status === 'ready'
      ? [
          config.targetEnv.baseUrl,
          ...(config.targetEnv.apiBaseUrl === undefined ? [] : [config.targetEnv.apiBaseUrl]),
          ...(config.targetEnv.allowedOrigins ?? []),
        ]
      : [];

  // Why this run holds no session, when a login was configured and failed —
  // and `undefined` in every other case, including a run that was never asked
  // to log in at all. An anonymous run by configuration is left exactly as it
  // was: nothing was promised, so nothing is withheld, and its map is probed
  // whole as it always has been.
  const noSession =
    config.targetEnv.status === 'ready' && config.targetEnv.authState.kind === 'login_failed'
      ? sessionUnavailableReason(config.targetEnv.authState.detail)
      : undefined;

  const httpCapabilities: Capability[] = [];
  const nonHttpKeys = new Set<string>();
  const needsSessionKeys = new Set<string>();
  const protocolNotes: string[] = [];
  let nonHttpReason = '';
  for (const capability of capabilities) {
    const classified = classifyProtocol(capability.protocol ?? '');
    if (classified.demoted) {
      protocolNotes.push(`${capability.capability_key}: ${classified.demotionReason}`);
    }
    if (!classified.probeOverHttp) {
      nonHttpKeys.add(capability.capability_key);
      nonHttpReason = classified.blockedReason;
      continue;
    }
    // Excluded here rather than probed and written up, for the same reason
    // the non-HTTP keys above are: the outcome is already known, and finding
    // it out costs a producer turn per dimension and risks the turn
    // describing the refusal as a defect. `requires_session` has to say `no`
    // positively — an omitted or `unknown` field keeps the capability out,
    // see `sessionUnavailableReason` for why that asymmetry is the right way
    // round.
    if (noSession !== undefined && capability.requires_session !== 'no') {
      needsSessionKeys.add(capability.capability_key);
      continue;
    }
    httpCapabilities.push(capability);
  }

  // Where each capability is actually served, allowlist applied (ADR 0051).
  //
  // Only the ones that land somewhere other than their surface's default go
  // into the prompt: restating the default on all 155 capabilities would bury
  // the four that differ, and those four are the entire point. A claim the
  // operator did not attest is demoted here and disclosed in `originNotes` —
  // it never reaches the prompt, and it was never in the tool layer's
  // permitted set to begin with, so this is disclosure rather than
  // enforcement. Enforcement is `attestedOrigins` above.
  const offDefaultOrigins = new Map<string, string>();
  const originNotes: string[] = [];
  if (config.targetEnv.status === 'ready') {
    for (const capability of httpCapabilities) {
      const resolved = resolveCapabilityOrigin(
        capability,
        attestedOrigins,
        config.targetEnv.baseUrl,
        config.targetEnv.apiBaseUrl,
      );
      if (resolved.demoted) {
        originNotes.push(resolved.reason);
        continue;
      }
      const surfaceDefault = resolveCapabilityOrigin(
        { ...capability, origin: undefined },
        attestedOrigins,
        config.targetEnv.baseUrl,
        config.targetEnv.apiBaseUrl,
      ).origin;
      if (resolved.origin !== null && resolved.origin !== surfaceDefault) {
        offDefaultOrigins.set(capability.capability_key, resolved.origin);
      }
    }
  }

  const hasWebSurface = httpCapabilities.some((capability) => capability.surface === 'web');

  const identityOrigins =
    config.targetEnv.status === 'ready' ? [...new Set((config.identityState ?? []).map((state) => state.origin))] : [];
  const reachBaseUrl = config.targetEnv.status === 'ready' ? config.targetEnv.baseUrl : '';
  const reachApiBaseUrl = config.targetEnv.status === 'ready' ? config.targetEnv.apiBaseUrl : undefined;

  // `browser_request` exists for exactly this run shape and is offered for no
  // other — see `BrowserToolConfig.pageRequestsPermitted` for why a second
  // HTTP client is the wrong default anywhere else.
  const pageRequestsPermitted =
    recorder !== undefined &&
    config.targetEnv.status === 'ready' &&
    config.targetEnv.authState.kind === 'self_provisioned' &&
    hasWebSurface;

  const identityReach = partitionByIdentityReach(
    httpCapabilities,
    identityOrigins,
    reachBaseUrl,
    reachApiBaseUrl,
    pageRequestsPermitted,
    offDefaultOrigins,
  );
  // Only the capabilities excluded *before* the batch. The deferred ones are
  // settled in `finalize`, from what the run observed rather than from what
  // their origins predicted; this set and that one are disjoint by
  // construction, because `partitionByIdentityReach` populates one or the
  // other and never both.
  const staticallyUnreachableKeys = new Set(identityReach.unreachable.map((capability) => capability.capability_key));

  // The recording HTTP tool is the only way a finding gets an artifact behind
  // its evidence ref, and — when the target is non-destructive-only — the only
  // thing that structurally prevents a mutating request. It is built per batch
  // from the provisioned target; with no recorder configured the session runs
  // exactly as it always has.
  //
  // These used to be built twice: once as in-process MCP servers for the
  // Claude runtime and once in this provider-neutral form, from identical
  // config and wrapping identical implementations, so that a run could not be
  // permitted more through one provider than the other. With one runtime left
  // there is one construction, and that class of divergence is gone rather
  // than guarded against.
  const targetTools: AgentTool[] = [];

  // `capture_doc` belongs to any producer whose prompt asks it to read the
  // repository, and this phase's does: a `cause` with `basis: "code_read"`
  // requires an excerpt captured with this tool, and the control plane demotes
  // a code_read cause that cannot cite one.
  //
  // It was registered only for D4 when the cause discipline shipped, so this
  // prompt instructed the model to call a tool the session had never been
  // given. A compliant model got `Error: no tool named "capture_doc"` and
  // either abandoned the cause — leaving the field inert on exactly the two
  // dimensions that invent mechanisms — or asserted `code_read` against a ref
  // it could not have captured.
  //
  // Read-only against the mounted checkout, exactly as D4 uses it, so it adds
  // no reach: the repository is already mounted and `Read`/`Grep` already see
  // it. What the tool adds is that the lines end up in the evidence store,
  // where a reader without the repository can check the claim.
  if (recorder !== undefined) {
    targetTools.push(createCaptureDocTool({ recorder, repoRoot: config.repoSource.rootPath }));
  }

  if (recorder !== undefined && config.targetEnv.status === 'ready') {
    const httpTool = createHttpRequestTool({
      baseUrl: config.targetEnv.baseUrl,
      apiBaseUrl: config.targetEnv.apiBaseUrl,
      allowedOrigins: attestedOrigins,
      nonDestructiveOnly: config.targetEnv.nonDestructiveOnly === true,
      ...(config.session === undefined ? {} : { session: config.session }),
      ...(sessionStore === undefined ? {} : { sessionStore }),
      recorder,
      fetchImpl: config.fetchImpl,
    });
    if (httpTool !== null) {
      targetTools.push(httpTool);
    }
  }

  // Without this a run against a web product can reach it over HTTP but
  // cannot photograph it — every capability would be testable and none of
  // them evidenced visually, which is the report with no interface
  // screenshots in it.
  const browser =
    recorder !== undefined && config.targetEnv.status === 'ready' && hasWebSurface
      ? createBrowserTools({
          baseUrl: config.targetEnv.baseUrl,
          apiBaseUrl: config.targetEnv.apiBaseUrl,
          allowedOrigins: attestedOrigins,
          nonDestructiveOnly: config.targetEnv.nonDestructiveOnly === true,
          pageRequestsPermitted,
          // Borrowed rather than launched, for a product whose identity cannot
          // leave the browser that minted it. `launch` below is still passed
          // and still ignored in that case — the retained context is checked
          // first, and a run that has one never launches anything.
          ...(config.identityBrowser === undefined ? {} : { retained: config.identityBrowser }),
          recorder,
          knownSecrets,
          ...(config.session === undefined ? {} : { session: config.session }),
          ...(sessionStore === undefined ? {} : { sessionStore }),
          launch: config.launchBrowser,
        })
      : null;
  if (browser !== null) {
    targetTools.push(...browser.tools);
  }

  // The CLI equivalent of the two above, and the one that was missing.
  //
  // `http_request` needs a base URL and the browser needs a rendered page, so
  // a product whose interface is a command line could be exercised — through
  // the general-purpose `Bash` tool — and could not be evidenced by anything.
  // Across the recorded corpus, target-cli runs cite `test_output` 14 times
  // and `log` 9 times, and every one of those refs named nothing: the model
  // reached for the kinds that described what it had actually done, and no
  // producer existed for either. This is that producer.
  //
  // Not gated on `targetEnv.status === 'ready'` the way the other two are: a
  // CLI is exercised in the mounted repository, not against a provisioned
  // URL, so a target that failed to provision does not make the product's own
  // command line unreachable. It is gated on the capability map naming a CLI
  // surface, so nothing spawns a process for a run that has no use for one.
  if (recorder !== undefined && httpCapabilities.some((capability) => capability.surface === 'cli')) {
    const runCommand = await createRunCommandTool({
      repoSource: config.repoSource,
      recorder,
      nonDestructiveOnly: config.targetEnv.status === 'ready' && config.targetEnv.nonDestructiveOnly === true,
      ...(config.commandRunner === undefined ? {} : { runner: config.commandRunner }),
    });
    if (runCommand !== null) {
      targetTools.push(runCommand);
    }
  }

  // The inbox half of a passwordless product.
  //
  // Not gated on a surface the way the browser and `run_command` are: mail is
  // not a surface, it is a step inside a flow whose surface is web or api, and
  // a capability map has no way to name it. It is gated on the run actually
  // having a mailbox and an address to read, which is the only condition under
  // which the tool could do anything — a run with neither is one where the
  // operator configured no inbox, and offering the tool there would advertise
  // a capability the run cannot perform.
  //
  // Gated on `recorder` like the others because a message that cannot be
  // recorded is a credential handed to the model with no artifact behind it.
  const mailReachable =
    recorder !== undefined &&
    config.mailbox !== undefined &&
    config.mailboxAddress !== undefined &&
    config.mailboxAddress.trim().length > 0;
  if (mailReachable && recorder !== undefined && config.mailbox !== undefined && config.mailboxAddress !== undefined) {
    targetTools.push(
      createAwaitEmailTool({
        mailbox: config.mailbox,
        address: config.mailboxAddress,
        targetHosts: targetMailHosts(config.targetEnv),
        recorder,
        ...(config.mailTokenParam === undefined ? {} : { tokenParam: config.mailTokenParam }),
        ...(config.now === undefined ? {} : { now: config.now }),
      }),
    );
  }

  // The mobile equivalent of the browser above, and lazy for a stronger
  // reason: a device boot is minutes and a Gradle build can be tens of
  // minutes, so a run that speculatively brought one up for a web-only product
  // would spend its budget before testing anything. Nothing here runs unless
  // the batch actually names a mobile capability.
  const mobilePlatforms = [
    ...new Set(
      capabilities
        .filter((capability) => capability.surface === 'mobile')
        .map((capability) => inferMobilePlatform(capability.capability_key)),
    ),
  ];
  let mobileSession: MobileSession | null = null;
  const mobileTeardownLeftovers: string[] = [];
  const startMobile = config.startMobile === undefined ? startMobileSession : config.startMobile;
  if (recorder !== undefined && startMobile !== null && mobilePlatforms.length > 0) {
    mobileSession = await startMobile({
      repoSource: config.repoSource,
      recorder,
      platforms: mobilePlatforms,
      nonDestructiveOnly: config.targetEnv.status === 'ready' && config.targetEnv.nonDestructiveOnly === true,
      runId: config.runId ?? 'run',
      ...(config.suppliedArtifactPath === undefined ? {} : { suppliedArtifactPath: config.suppliedArtifactPath }),
      ...(config.bringUpCeilingMs === undefined ? {} : { bringUpCeilingMs: config.bringUpCeilingMs }),
      // The phase's own injectable clock, adapted rather than duplicated: a
      // second `now` seam next to this one is two clocks a test can set to
      // disagree, and the bring-up's elapsed time and the phase's `ran_at`
      // describe the same run.
      ...(config.now === undefined ? {} : { now: (): number => now().getTime() }),
    });
    targetTools.push(...mobileSession.tools);
  }

  // Built after the mobile bring-up rather than with the other prompt pieces,
  // because whether a device was actually reached decides whether the mobile
  // testing policy belongs in it. Instructions describing tools the run does
  // not have are how a model ends up narrating a surface it cannot touch.
  const prompt = buildTaskPrompt(
    identityReach.reachable,
    config.targetEnv,
    config.credentialNames,
    mobileSession !== null && mobileSession.tools.length > 0,
    mailReachable,
    pageRequestsPermitted,
    identityReach.deferred,
    identityReach.deferredOffOrigins,
    offDefaultOrigins,
  );

  // Same shape as comprehension: a broken stream is not resumable, so the
  // retry re-dispatches the session rather than continuing one. A batch that
  // exhausts its retries still lands in the caller's existing catch and blocks
  // its capabilities — retrying reduces how often that happens, it does not
  // change what happens when it does.
  const { messages, timedOut } = await withTransientRetry(async () => {
    const query: Query = config.sdkClient.run(prompt, {
      mountedRepoPath: config.repoSource.rootPath,
      maxBudgetUsd: config.maxBudgetUsd ?? DEFAULT_MAX_BUDGET_USD,
      maxTurns: config.maxTurns ?? DEFAULT_MAX_TURNS,
      systemPromptAppend,
      structuredOutputSchema: TESTING_OUTPUT_SCHEMA,
      // This was 'fast', on the reasoning that the phase is tool-volume-bound
      // rather than depth-bound: comprehension already supplied the
      // capabilities and their acceptance criteria, so the work left is many
      // shallow calls against a running target, and the phase that burns the
      // most tokens is where a cheaper tier saves the most money.
      //
      // That reasoning was never actually tested. Under Anthropic both tiers
      // resolved to claude-sonnet-5 — every committed fixture's meta.json
      // shows the same model for both phases — so 'fast' bought a different
      // label and the identical model, and "the cheap tier does not risk
      // coverage" was a claim no run could have falsified.
      //
      // On Gemini the tiers are genuinely different models, and the same five
      // targets show what the cheap one costs: against samples with 5 planted
      // defects each, gemini-2.5-flash returned 0 findings in 8 turns for
      // target-api and 0 dimension_results at all for one target-cli run,
      // terminating `success` both times, where claude-sonnet-5 had taken
      // 28-56 turns and found 4-6. Deciding a capability is fine without
      // exercising it is the one answer this phase must never produce, so it
      // runs on the tier that does the work. Gemini's deep tier is still
      // roughly a tenth the price of the Anthropic corpus it replaces.
      modelTier: 'deep',
      apiKey: config.apiKey,
      env: config.env,
      ...(config.sandbox === undefined ? {} : { sandbox: config.sandbox }),
      auditLog: config.auditLog,
      nonDestructiveOnly: config.targetEnv.status === 'ready' && config.targetEnv.nonDestructiveOnly === true,
      ...(targetTools.length > 0 ? { extraTools: targetTools } : {}),
    });
    return drainWithTimeout(query, timeoutMs);
  }, config.retry).finally(async () => {
    // A Chromium left running outlives the batch and, in a pod with several
    // batches, accumulates. Closed in `finally` rather than after the await
    // because a timed-out or retry-exhausted session throws past any tidy-up
    // written below it, and that is precisely the case where a browser has
    // been started and abandoned.
    //
    // For a borrowed context (`config.identityBrowser`) this closes the page
    // and stops there — the browser is not this phase's to end, because the
    // identity lives in it and the next batch needs it. The leak that argument
    // could excuse is bounded by the run and owned by
    // `EnvironmentProvider.teardown()`.
    if (browser !== null) await browser.close();
    // The same argument, with a bigger bill: an abandoned emulator holds a
    // console port pair and hundreds of megabytes of RAM for as long as the
    // pod lives, and an abandoned simulator is a device another run's
    // teardown must never be tempted to clean up. Teardown reports what it
    // could not remove rather than broadening its scope; the leftover is
    // carried into the phase notes below.
    if (mobileSession !== null) {
      const reports = await mobileSession.close();
      for (const report of reports) {
        if (report.leftover !== undefined) mobileTeardownLeftovers.push(report.leftover);
      }
    }
  });

  // Whether this batch ever saw the product, read from the session rather than
  // from the transcript.
  //
  // Every browser tool answers a dead browser with a string for the model —
  // the right shape for a tool, and the point at which the trail used to end.
  // Nothing structural recorded it, so a Chromium that failed on every call
  // was indistinguishable from a batch that simply chose not to take
  // screenshots: run 923aa872 lost 13 capabilities and both JS-rendered
  // dimensions that way and still reported grade A.
  //
  // Null when there is no browser to fail (an API or CLI batch is never
  // offered one), when nothing ever asked for a page, and when an attempt that
  // failed was followed by one that worked.
  const browserFailure = browser === null ? null : browser.launchFailure();
  const browserBlockedReason =
    browserFailure === null
      ? null
      : `browser_unavailable: the browser never rendered a page for this batch (${browserFailure}).`;

  // The same question, asked of the mobile surface.
  //
  // Unlike the browser there is no runtime to ask yet, and that absence is the
  // answer rather than a reason to skip the check: a batch carrying a `mobile`
  // capability with nothing able to install, launch or drive an app did not
  // reach that app, and ADR 0027 already settles what a run may report about a
  // surface it never reached. A batch with no mobile capability is untouched —
  // `hasMobileSurface` is what keeps this from degrading every existing run.
  const hasMobileSurface = httpCapabilities.some((capability) => capability.surface === 'mobile');
  const mobileRuntime = mobileSession?.runtime ?? config.mobile;
  const mobileFailure = !hasMobileSurface
    ? null
    : mobileRuntime === undefined
      ? NO_MOBILE_RUNTIME
      : mobileRuntime.launchFailure();
  const mobileBlockedReason =
    mobileFailure === null
      ? null
      : `mobile_unavailable: no app was reached on a device for this batch (${mobileFailure}).`;

  const notes: string[] = [];
  const dropped: DroppedItem[] = [];
  const blockedCheckpoints = extractBlockedCheckpoints(messages, notes);
  notes.push(...extractTestingNotes(messages));
  // Written by the runner, not extracted from the transcript: what was
  // detected, built, booted and launched is something the platform observed,
  // and it belongs in the notes whether or not the model mentioned it.
  if (mobileSession !== null) notes.push(...mobileSession.notes.map((note) => `mobile: ${note}`));
  notes.push(...mobileTeardownLeftovers.map((leftover) => `mobile teardown left something behind: ${leftover}`));

  function fallbackReason(capabilityKey: string, dimension: string): string {
    return timedOut
      ? `timebox: the ${Math.round(timeoutMs / 1000)}s testing timebox elapsed before a dimension_result was produced for capability "${capabilityKey}" dimension "${dimension}".`
      : `not_covered: the session ended without producing a dimension_result for capability "${capabilityKey}" dimension "${dimension}".`;
  }

  /**
   * Re-states every capability on one surface as `blocked` when the thing that
   * surface is reached through never worked.
   *
   * Scoped by `surface` because that is what each runtime was offered for: a
   * capability whose surface is the interface cannot have been assessed by a
   * run that never saw the interface, whatever else the batch reached over
   * `http_request`. An API or CLI capability sharing the batch is untouched —
   * it has no browser and no device to lose.
   *
   * Parameterised rather than duplicated per surface. The `web` case is
   * ADR 0027's; the `mobile` case is the same rule reaching a second surface,
   * and writing it twice is how the first one came to be enforced by a filter
   * that silently excluded the second.
   *
   * The model's own `rationale` is replaced rather than kept alongside. It
   * describes an assessment of a rendered page, and a page was never rendered;
   * leaving it under a `blocked` verdict would put the exact sentence this
   * exists to stop ("the checkout form validates correctly") in front of a
   * reader. `scenarios_run` is left as it was — whatever the batch did over
   * HTTP, it did, and hard invariant 6 keeps a blocked result out of the score
   * regardless of what that count says.
   */
  function blockSurface(
    results: readonly DimensionResult[],
    surface: 'web' | 'mobile',
    reason: string,
    rationale: string,
  ): DimensionResult[] {
    const keys = new Set(
      capabilities.filter((capability) => capability.surface === surface).map((capability) => capability.capability_key),
    );
    return blockKeys(results, keys, reason, rationale);
  }

  /** The same restatement, addressed by capability rather than by surface — what the identity-reach rule needs, since it cuts across `web` and `api` on origin instead. */
  function blockKeys(
    results: readonly DimensionResult[],
    keys: ReadonlySet<string>,
    reason: string,
    rationale: string,
  ): DimensionResult[] {
    return results.map((result) =>
      keys.has(result.capability_key)
        ? {
            ...result,
            score: 0,
            confidence: 'blocked' as const,
            blocked_reason: reason,
            rationale,
          }
        : result,
    );
  }

  function finalize(status: TestingPhaseStatus, degradedReason: string | null, rawFindings: unknown[], rawDimensionResults: readonly DimensionResult[]): TestingPhaseResult {
    // The deferred half of the identity-reach rule, settled here because this
    // is the first moment the evidence for it exists.
    //
    // A capability the minted identity was not predicted to reach was kept in
    // the batch on the chance that the product's own page could carry the
    // identity to it (`tools/page-request.ts`). Whether it actually did is a
    // question about requests that have now been made. Each deferred
    // capability is admitted only if its own endpoints answered a
    // page-context request with something other than a refusal of the caller;
    // everything else lands in exactly the state the prediction would have
    // put it in, so the default is still to block and the run can only be
    // generous where it has evidence.
    const witness: ReachWitness & { entries?: () => string[] } = browser?.reachWitness() ?? { has: () => false };
    const unreachableKeys = new Set(staticallyUnreachableKeys);
    const unwitnessedOrigins = new Set<string>();
    for (const capability of identityReach.deferred) {
      const offOrigins = identityReach.deferredOffOrigins.get(capability.capability_key) ?? [];
      if (deferredCapabilityReached(capability, offOrigins, reachBaseUrl, reachApiBaseUrl, witness, offDefaultOrigins)) {
        continue;
      }
      unreachableKeys.add(capability.capability_key);
      for (const origin of offOrigins) unwitnessedOrigins.add(origin);
    }
    const identityReachReason =
      identityReach.reason ??
      (unwitnessedOrigins.size > 0 ? identityOutOfReachReason(identityOrigins, [...unwitnessedOrigins], true) : null);

    // The list a coverage decision was made from, so a reader can check it
    // rather than take it. Emitted whenever anything was deferred — including
    // when everything was admitted, because "we tried and it worked" is the
    // case most worth being able to audit later.
    if (identityReach.deferred.length > 0) {
      const witnessed = witness.entries?.() ?? [];
      notes.push(
        `${String(identityReach.deferred.length)} capability/capabilities sit on an origin the minted identity ` +
          `does not cover and were tested through the product's own page instead. ` +
          (witnessed.length > 0
            ? `Endpoints that answered: ${witnessed.join(', ')}.`
            : 'No endpoint answered a page-context request.'),
      );
    }

    const admittedFindings: Finding[] = [];
    for (const raw of rawFindings) {
      const finding = admitFinding(raw, dropped, notes);
      if (!finding) {
        continue;
      }
      // These capabilities were never put in front of the model, so a finding
      // against one is not an observation it made — it is a guess from reading
      // the repository, or a rejected unsigned request written up as broken
      // auth. Dropped rather than demoted to `unconfirmed`: an unconfirmed
      // observation still says "we saw something here and could not reproduce
      // it", and nothing was seen here at all. `dropped` keeps it auditable
      // instead of silent.
      if (unreachableKeys.has(finding.capability_key)) {
        dropped.push({
          kind: 'finding',
          reason:
            `identity_out_of_reach: capability "${finding.capability_key}" is on an origin the minted identity ` +
            'does not cover and was not tested by this run, so a finding cannot be raised against it.',
          raw_excerpt: JSON.stringify(finding).slice(0, 500),
        });
        continue;
      }
      admittedFindings.push(finding);
    }
    const findings = admittedFindings.filter((f) => f.source !== 'unconfirmed');
    const unconfirmed_observations = admittedFindings.filter((f) => f.source === 'unconfirmed');

    let dimension_results = ensureFullCoverage(capabilities, rawDimensionResults, blockedCheckpoints, fallbackReason);

    // Applied first, so that a later surface-wide block can still overwrite it
    // with something more specific. It does not degrade the phase: nothing went
    // wrong here. The run met a boundary it already knew about, tested up to
    // it, and says where it stopped — which is a coverage gap on a healthy
    // batch, not a degraded one.
    if (identityReachReason !== null) {
      notes.push(
        `${String(unreachableKeys.size)} capability/capabilities were not tested: ${identityReachReason}`,
      );
      dimension_results = blockKeys(
        dimension_results,
        unreachableKeys,
        identityReachReason,
        'The platform holds this product\'s identity but cannot sign a request to this origin, so this capability was not exercised and this run reports no verdict on it. See blocked_reason.',
      );
    }

    // A blind run degrades whatever else this batch managed, and it degrades
    // on top of any reason already established rather than replacing it: a
    // batch can both run out of timebox and never have had a browser, and a
    // reader needs both. `../pipeline.ts` turns `degraded` into a
    // `phase_degraded` event and a `DegradedPhase`; the blocked results it
    // carries are already excluded from scoring and reported as a coverage
    // gap (docs/CONVENTIONS.md hard invariant 6), so this needs no new
    // mechanism to stop the grade claiming ground the run never covered.
    let resultStatus = status;
    let resultReason = degradedReason;
    if (browserBlockedReason !== null) {
      notes.push(browserBlockedReason);
      resultStatus = 'degraded';
      resultReason = degradedReason === null ? browserBlockedReason : `${degradedReason} ${browserBlockedReason}`;
      dimension_results = blockSurface(
        dimension_results,
        'web',
        browserBlockedReason,
        'The browser never rendered a page for this batch, so nothing this run reports about this interface was observed. See blocked_reason.',
      );
    }

    // Accumulates on top of whatever the browser already established rather
    // than replacing it: a batch can carry both surfaces and lose both, and a
    // reader needs both reasons. Each `blockSurface` call touches only its own
    // surface's keys, so the two never contend for the same result.
    if (mobileBlockedReason !== null) {
      notes.push(mobileBlockedReason);
      resultStatus = 'degraded';
      resultReason = resultReason === null ? mobileBlockedReason : `${resultReason} ${mobileBlockedReason}`;
      dimension_results = blockSurface(
        dimension_results,
        'mobile',
        mobileBlockedReason,
        'No app was installed, launched or driven on a device for this batch, so nothing this run reports about the app was observed. See blocked_reason.',
      );
    }

    // The capabilities behind a login this run could not complete. Placed
    // before the non-HTTP block below so that the more final reason still
    // wins on any key that is both.
    if (needsSessionKeys.size > 0) {
      notes.push(
        `${String(needsSessionKeys.size)} of ${String(capabilities.length)} capability/capabilities were not ` +
          `tested because this run holds no session and their map does not mark them reachable without one. ` +
          `The rest of the product was tested normally. Keys: ${[...needsSessionKeys].sort().join(', ')}.`,
      );
      dimension_results = blockKeys(
        dimension_results,
        needsSessionKeys,
        noSession ?? '',
        'This capability needs a logged-in session and this run could not obtain one, so no request was made against it and no verdict is reported. See blocked_reason.',
      );
    }

    // Applied last, and deliberately so. Every other block above says the run
    // met a limit — a browser that never rendered, an identity that could not
    // be signed, a device that never came up — and a reader is meant to read
    // those as "we did not test this". This one says something different and
    // more final: no HTTP request could ever exercise this capability, so
    // there is nothing here for a future, more capable run to reach either.
    // It is the truest sentence available about these keys, so it wins over a
    // surface-wide reason that would otherwise overwrite it.
    if (nonHttpKeys.size > 0) {
      notes.push(
        `${String(nonHttpKeys.size)} capability/capabilities were not tested: ${nonHttpReason} ` +
          `They were excluded before the batch was built rather than probed and written up, so they cost no ` +
          `model turns. Keys: ${[...nonHttpKeys].join(', ')}.`,
      );
      dimension_results = blockKeys(
        dimension_results,
        nonHttpKeys,
        nonHttpReason,
        'This capability is not served over HTTP, so this run made no request against it and reports no verdict on it. See blocked_reason.',
      );
    }

    // A protocol value the runner did not recognize. The capability was
    // measured over HTTP exactly as it would have been before the field
    // existed — the disclosure is here so a reader can tell an unexamined
    // claim from an absent one.
    for (const note of protocolNotes) {
      notes.push(note);
    }

    // An origin the project has not attested. The capability was measured at
    // the default, exactly where it would have been measured before the field
    // existed — the disclosure is here because a demoted claim and an absent
    // one produce the same probe, and only one of them is worth someone
    // looking at.
    for (const note of originNotes) {
      notes.push(note);
    }

    return {
      status: resultStatus,
      ...(mobileSession?.bringUp === undefined ? {} : { mobile_bringup: mobileSession.bringUp }),
      // The runner's own findings first: a mobile build that failed is a
      // defect the platform *observed*, not one the model reported, and it
      // would otherwise be lost — the session that produced it never reached
      // the model at all.
      findings: [...(mobileSession?.findings ?? []), ...findings],
      unconfirmed_observations,
      dimension_results,
      dropped,
      testing_notes: notes,
      degraded_reason: resultReason,
      // Read at the end rather than captured earlier: `browser.close()` has
      // already run in the session's `finally`, and the tools sync the context
      // back into this store after every navigation.
      //
      // The `handoff*` readers rather than the live ones, because "where the
      // run finished" and "the session to give the next phase" turned out not
      // to be the same thing. A batch that tested a logout capability finishes
      // signed out — correctly, that is the capability working — and handing
      // that state forward is how a run that authenticated fine went on to
      // measure the login screen for the whole assessment phase. See
      // `TargetSessionStore.handoffCookieJar`.
      session_cookies: sessionStore?.handoffCookieJar() ?? [],
      session_origin_state: sessionStore?.handoffOriginStates() ?? [],
      elapsed_ms: elapsedMs(),
      ran_at: startedAt.toISOString(),
      message_count: messages.length,
    };
  }

  if (timedOut) {
    notes.push(`Exceeded the ${Math.round(timeoutMs / 1000)}s testing timebox after ${messages.length} message(s); recovering from checkpoints.`);
    const checkpointFindings = extractCheckpointFindings(messages, notes);
    return finalize('degraded', `Exceeded the ${Math.round(timeoutMs / 1000)}s testing timebox after ${messages.length} message(s).`, checkpointFindings, []);
  }

  const outputs = extractStructuredOutputs(messages);
  const last = outputs.at(-1);
  if (!last || !isTestingOutputShape(last.structured_output)) {
    // Say how the session ended, not just that it produced nothing. Both
    // halves matter: the subtype separates "the model finished and declined
    // to emit output" from "the session died", and the turn count separates
    // either from "it never got started" — and `extractStructuredOutputs`
    // discards a `structured_output` carried by a non-`success` result, so a
    // session that failed *after* answering also lands here.
    const sessionEnd = describeSessionEnd(messages);
    const cause =
      sessionEnd === null
        ? `no terminal result message was received after ${String(messages.length)} message(s)`
        : sessionEnd;
    const reason = `The session ended without producing a structured testing output (${cause}).`;
    notes.push(`${reason} Recovering from checkpoints.`);
    const checkpointFindings = extractCheckpointFindings(messages, notes);
    return finalize('degraded', reason, checkpointFindings, []);
  }

  const rawDimensionResults: DimensionResult[] = [];
  for (const raw of last.structured_output.dimension_results) {
    const result = admitDimensionResult(raw, dropped);
    if (result) {
      rawDimensionResults.push(result);
    }
  }

  return finalize('completed', null, last.structured_output.findings, rawDimensionResults);
}
