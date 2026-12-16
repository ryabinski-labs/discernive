/**
 * `runPipeline` — the run orchestrator: intake → comprehension →
 * provisioning → recall → testing → hand-off (docs/CONVENTIONS.md's M0+M1
 * scope; PRD §8.4's phase 4-7/10 specialists are out of scope for this
 * run). This module owns three things this task adds on top of the
 * already-implemented phases (`phases/comprehension.ts`,
 * `phases/recall.ts`, `phases/testing.ts`, `env/*`):
 *
 * 1. **The budget governor** (`budget.ts`). `wrapWithCostTracking` taps
 *    every SDK call's terminal `result` message for `total_cost_usd` and
 *    reports it to a shared `BudgetGovernor`. Before each testing *batch*
 *    is dispatched, the governor is checked; once cumulative spend has
 *    reached 80% of `maxBudgetUsd`, no further batch is dispatched at
 *    all — its capabilities are blocked with a `"budget: ..."` reason
 *    (mirroring `env/blocked.ts`'s `formatBlockedReason`) and the run
 *    still reaches `hand_off` (this task's AC1).
 * 2. **Phase-failure degrade.** Every phase call is wrapped in try/catch.
 *    A thrown error never propagates out of `runPipeline` — it degrades
 *    the affected capabilities (blocked, with a reason that is never the
 *    literal `"budget"` prefix) and the run still reaches
 *    `status: 'completed'` (AC2). A phase can also degrade *without*
 *    throwing, by returning a `degraded_reason` — the production-policy
 *    gate and the timebox do that, and so does a testing batch whose
 *    browser never rendered a page (`phases/testing.ts`), which is not a
 *    thrown error anywhere: the browser tools report a dead browser to the
 *    model as text and the phase runs to completion around them.
 * 3. **The human-readable event stream.** Every phase start/end and every
 *    per-capability start/result is `send()`ed through an injected
 *    `EventSink` (the same shape `transport/client.ts`'s
 *    `EventTransportClient.send()` accepts) as a plain English sentence
 *    this module composes itself — never a raw `SDKMessage`,
 *    `tool_use`/`tool_result` payload, or any other model-authored JSON
 *    (AC3).
 *
 * Termination reasons (AC5). Each testing batch's dispatch records one of:
 *   - `'budget'`    — the governor was already past threshold; not dispatched.
 *   - `'max_turns'` — the SDK's own `result` message reported
 *                      `subtype: 'error_max_turns'` (or `'error_max_budget_usd'`,
 *                      the SDK's own hard ceiling, folded into `'budget'`).
 *   - `'timeout'`   — the phase's own wall-clock timebox elapsed
 *                      (`degraded_reason` naming the timebox).
 *   - `'completed'` — normal completion.
 * The run's overall `termination_reason` is the most-restrictive one seen
 * across every dispatch, in that order — never silently `'completed'` if
 * any dispatch degraded.
 */
import type { Query, SDKMessage } from './sdk/protocol.js';
import { BudgetGovernor, type BudgetEnforcement } from './budget.js';
import { summarizeBringUps, type BringUpReport, type BringUpSummary } from './mobile/bringup-clock.js';
import { runComprehensionPhase } from './phases/comprehension.js';
import { dedupeCapabilityKeys } from './phases/comprehension-reconcile.js';
import { fetchCapabilityVocabulary } from './phases/capability-vocabulary-client.js';
import { resolveCapabilityKeys, resolveNote } from './phases/capability-vocabulary.js';
import type { ComprehensionPhaseResult } from './phases/comprehension.js';
import { runRecallPhase } from './phases/recall.js';
import type { RecallPhaseResult } from './phases/recall.js';
import { runTestingPhase } from './phases/testing.js';
import { runAssessmentPhase, type AssessmentProducer } from './phases/assessment.js';
import type { DroppedItem, TestingPhaseConfig, TestingPhaseResult } from './phases/testing.js';
import { blockAllCapabilities, blockUnassessedCapabilities, formatBlockedReason, SCORED_DIMENSIONS } from './env/blocked.js';
import type { EnvironmentProvider, ProvisioningFailure, ResolvedAuthState, TargetEnv } from './env/types.js';
import type { AuditLog, SdkClient, SdkClientMode } from './sdk/client.js';
import type { TransientRetryConfig } from './sdk/retry.js';
import { selectCapabilitiesForScope } from './scope.js';
import { EvidenceRecorder } from './evidence/recorder.js';
import type { BrowserToolConfig } from './tools/browser.js';
import type { StoredCookie, StoredOriginState } from './tools/target-session.js';
import type { CapturedEvidence } from './evidence/recorder.js';
import { citedRefCount, reconcileEvidenceRefs, uncapturedRefCount } from './evidence/reconcile.js';
import { downgradeUnevidencedResults, unevidencedNote } from './evidence/attribution.js';
import type { EffectiveConfig } from './scope.js';
import type { RepoSource } from './repo/types.js';
import { LocalProcessSandbox } from './sandbox/local-process.js';
import type { Sandbox } from './sandbox/types.js';
import type { Capability, CapabilityMap, DimensionResult, Finding } from './schemas/index.js';

// ---------------------------------------------------------------------------
// Event stream
// ---------------------------------------------------------------------------

/** Matches `transport/client.ts`'s `EventTransportClient.send()` input shape exactly, so a real client can be passed in directly. */
export interface PipelineEventInput {
  readonly eventType: string;
  readonly phase?: string;
  readonly message: string;
  /**
   * What the run had spent, and the ceiling it was spending against, at the
   * moment it failed. Only ever set on `run_failed`: the hand-off carries
   * both for a run that reaches one, and a run that fails never does.
   */
  readonly budgetSpentUsd?: number;
  readonly budgetMaxUsd?: number;
}

/** The seam `runPipeline` sends every human-readable event through. `transport/client.ts`'s `EventTransportClient` satisfies this; tests inject an in-memory recorder. */
export interface EventSink {
  send(event: PipelineEventInput): void;
}

/**
 * Named, machine-readable event types this pipeline ever emits — never a
 * raw SDK event name. `run_failed` is never sent by `runPipeline` itself
 * (which never throws — see this module's doc comment — and so never
 * reaches a "failed" outcome on its own); it is emitted by callers ahead of
 * or around a `runPipeline` invocation, on an unrecoverable pre-pipeline or
 * pipeline-abort error (`cli/commands/run-command.ts`'s `reportRunFailed`),
 * and is what drives `backend/internal/runs.Service.IngestEvent`'s
 * running->failed transition (`db.FailRun`) for a run that never reaches
 * hand-off at all — the only production path that method is reachable
 * through.
 */
export const PIPELINE_EVENT_TYPES = [
  'run_started',
  'phase_started',
  'phase_completed',
  'phase_degraded',
  'capability_started',
  'capability_result',
  // A paid session was thrown away and re-dispatched after a transient
  // upstream failure. Deliberately not `phase_degraded`: the phase has not
  // degraded, and a retry that then succeeds must not leave the chip amber.
  'phase_retry',
  'run_completed',
  'run_failed',
] as const;

// ---------------------------------------------------------------------------
// Termination reasons (AC5)
// ---------------------------------------------------------------------------

export type TerminationReason = 'completed' | 'max_turns' | 'timeout' | 'budget';

/**
 * Whether the hand-off's dimension results/findings came from a live model
 * call or a replayed fixture (see `sdk/client.ts`'s `SdkClientMode`) —
 * `run_mode` on the wire. A type alias, not a re-declaration: keeping it
 * pinned to `SdkClientMode` means `run_mode` can only ever be the value
 * actually computed from which `SdkClient` this run was configured with,
 * never a separately-typed value a caller could set to something else.
 */
export type RunMode = SdkClientMode;

/** Priority order, most restrictive first — the run's overall termination_reason is the first of these seen across every dispatch. */
const TERMINATION_PRIORITY: readonly TerminationReason[] = ['timeout', 'max_turns', 'budget', 'completed'];

function mostRestrictive(a: TerminationReason, b: TerminationReason): TerminationReason {
  const ai = TERMINATION_PRIORITY.indexOf(a);
  const bi = TERMINATION_PRIORITY.indexOf(b);
  return ai <= bi ? a : b;
}

// ---------------------------------------------------------------------------
// Cost + termination tracking — taps the SDKMessage stream without
// modifying comprehension.ts/testing.ts, both of which already own their
// own `sdkClient.run()` calls.
// ---------------------------------------------------------------------------

interface DispatchDiagnostic {
  totalCostUsd: number;
  /** The SDK result message's own `subtype`, when one was seen — `'success'`, `'error_max_turns'`, `'error_max_budget_usd'`, etc. `undefined` if no `result` message was ever observed (e.g. the phase's own wall-clock timebox cut the stream first). */
  subtype: string | undefined;
}

function emptyDiagnostic(): DispatchDiagnostic {
  return { totalCostUsd: 0, subtype: undefined };
}

/** Wraps a live/replayed `Query`'s async iterator, forwarding every message unchanged while updating `diagnostic` from the terminal `result` message — no message is altered, dropped, or added. */
function tapQuery(query: Query, diagnostic: DispatchDiagnostic): Query {
  async function* generator(): AsyncGenerator<SDKMessage, void> {
    for await (const message of query) {
      const candidate = message as unknown as { type?: unknown; subtype?: unknown; total_cost_usd?: unknown };
      if (candidate.type === 'result') {
        diagnostic.subtype = typeof candidate.subtype === 'string' ? candidate.subtype : undefined;
        // Accumulated, not assigned. One session emits exactly one terminal
        // `result`, so within a session this is the same number either way —
        // but a phase that retried a transient upstream failure dispatches
        // more than one session against this diagnostic, and assigning would
        // silently forgive the discarded attempt's cost. The run must be
        // charged for what it actually spent, or the budget guard that
        // decides whether a *further* retry is affordable is reading a
        // number that is too small.
        diagnostic.totalCostUsd += typeof candidate.total_cost_usd === 'number' ? candidate.total_cost_usd : 0;
      }
      yield message;
    }
  }
  const wrapped = generator();
  // Preserve the underlying Query's control methods (interrupt, etc.) —
  // both a live SDK Query and record/replay-source.ts's asQuery() attach
  // these as own enumerable properties on the generator object itself.
  return Object.assign(wrapped, query);
}

/** Wraps `inner` so every `run()` call's terminal `result` message is captured into `diagnostic` (reset by the caller before each dispatch) — never changes what the wrapped phase code sees. */
function withCostTracking(inner: SdkClient, diagnostic: DispatchDiagnostic): SdkClient {
  return {
    mode: inner.mode,
    run(prompt, config) {
      return tapQuery(inner.run(prompt, config), diagnostic);
    },
  };
}

/** Turns a dispatch's diagnostic + the phase result's own degrade signal into one of this task's four termination reasons. */
function terminationReasonFor(diagnostic: DispatchDiagnostic, degradedReason: string | null): TerminationReason {
  if (degradedReason !== null && /timebox/i.test(degradedReason)) {
    return 'timeout';
  }
  if (diagnostic.subtype === 'error_max_turns') {
    return 'max_turns';
  }
  if (diagnostic.subtype === 'error_max_budget_usd') {
    return 'budget';
  }
  return 'completed';
}

// ---------------------------------------------------------------------------
// Config / result types
// ---------------------------------------------------------------------------

export interface PipelineConfig {
  readonly runId: string;
  readonly repoSource: RepoSource;
  /** Injected so no test makes a live model call (docs/CONVENTIONS.md "Testing"). */
  readonly sdkClient: SdkClient;
  readonly auditLog: AuditLog;
  /** Resolves the Phase 3 target. Omitted entirely (e.g. no run configuration supplied one) is treated as a provisioning failure — testing still runs, every capability comes back `blocked`, exactly as a real provisioning failure would (this is not itself a "failing phase" for AC2's purposes; see `runEnvironmentProvisioning`). */
  readonly environmentProvider?: EnvironmentProvider;
  /** Every phase start/end and per-capability event is sent here as a human-readable sentence (AC3). */
  readonly eventSink: EventSink;
  /** The SDK's per-run cost ceiling (PRD FR-8.2). The governor measures cumulative run spend against this (AC1). */
  readonly maxBudgetUsd: number;
  readonly budgetThresholdRatio?: number;
  /**
   * What happens when cumulative spend reaches the ceiling. Defaults to
   * `'continue'` (see `budget.ts`): the run finishes measuring and reports
   * the overrun, rather than reporting the untested remainder as
   * `blocked (budget)` and scoring the product on whatever fraction it got
   * through.
   */
  readonly budgetEnforcement?: BudgetEnforcement;
  /**
   * Called with the run's cumulative spend every time a phase is charged for
   * one, whether that phase returned or threw.
   *
   * Exists because the only other place this number is published is the
   * hand-off, which a run that fails never produces — so a run that spent its
   * comprehension ceiling and then died reported no spend at all, and the run
   * screen told its operator the total would arrive "once the run completes"
   * on a run that already had. The caller holds the last value it was given
   * and reports it alongside `run_failed`.
   */
  readonly onSpendRecorded?: (spentUsd: number) => void;
  /**
   * The scope preset this run was dispatched under (`scope.ts`). Decides which
   * capabilities are exercised; everything else is blocked with a `scope:`
   * reason. Unset selects every capability.
   */
  readonly scopePreset?: string;
  /** The turn ceiling this run enforced, stamped onto the hand-off. Separate from `comprehensionMaxTurns`/`testingMaxTurns` only because those are per-phase. */
  readonly maxTurns?: number;
  /** The wall-clock timebox this run enforced, in minutes, stamped onto the hand-off. */
  readonly timeboxMinutes?: number;
  /** Total model-session attempts per phase dispatch, including the first. Defaults to `sdk/retry.ts`'s 3; 1 disables retrying entirely. */
  readonly retryMaxAttempts?: number;
  /** Injected so a test never waits out a real backoff. Production leaves it unset. */
  readonly retrySleep?: (ms: number) => Promise<void>;
  /**
   * Literal secret values injected into this run, removed from every captured
   * artifact before it is hashed or stored (FR-2.1).
   *
   * Deliberately a mutable array rather than `readonly`: not every secret is
   * known when the run starts. A passwordless login mints its bearer token
   * during the provisioning phase, which is *after* the recorder has been
   * built and after the caller captured this list — so the set has to be able
   * to grow, and every holder has to observe the growth. Passing one array by
   * reference is what makes that true; copying it anywhere would silently
   * reintroduce the leak, because the copy would be the pre-login list.
   */
  knownSecrets?: string[];
  /** Injected so no test makes a real network call through the capture tool. */
  readonly fetchImpl?: typeof fetch;
  /**
   * Overrides the recorder this run would build for itself. Exists because a
   * stubbed `query()` cannot call a tool, so the only way to assert that the
   * hand-off carries what was captured is to hand the run a recorder the test
   * also holds. Production never sets it.
   */
  readonly recorder?: EvidenceRecorder;
  /** Injected so no test launches a real Chromium. See `./tools/browser.ts`. */
  readonly launchBrowser?: BrowserToolConfig['launch'];
  /**
   * The inbox the target's outbound mail lands in — the same reader the
   * environment provider is given for a passwordless login, handed to the
   * testing phase so the login flow itself is testable rather than only
   * survivable. See `./tools/mail-capture.ts` and `./phases/testing.ts`'s
   * `mailbox`.
   */
  readonly mailbox?: TestingPhaseConfig['mailbox'];
  /** The address `mailbox` is read for — the test account the target sends to. */
  readonly mailboxAddress?: string;
  /** The query parameter the product's login link carries its token in, when it is not `token`. */
  readonly mailTokenParam?: string;
  /**
   * Overrides the mobile bring-up. Production leaves it unset and gets the
   * real one; a test passes `null` to keep a run off any device at all.
   */
  readonly startMobile?: TestingPhaseConfig['startMobile'];
  /**
   * FR-M3 — an operator-supplied app binary, installed instead of building
   * one from the repository. Passed straight through to the testing phase,
   * which documents why absent and empty are different here.
   */
  readonly suppliedArtifactPath?: string;
  readonly comprehensionTimeoutMs?: number;
  readonly comprehensionMaxTurns?: number;
  readonly comprehensionMaxBudgetUsd?: number;
  readonly testingTimeoutMs?: number;
  readonly testingMaxTurns?: number;
  readonly testingMaxBudgetUsd?: number;
  /** How many capabilities each testing dispatch covers in one `query()` call. Default: every remaining capability in a single batch (matches the existing `testing/target-api` fixture, one session for the whole phase). Set to 1 for per-capability budget granularity. */
  readonly testingBatchSize?: number;
  /** Skips phase 1.8 (independent recall estimation) when `false`. Default `true`. */
  readonly runRecall?: boolean;
  /**
   * Which D3-D7 producers the assessment phase runs. Undefined uses the
   * phase's own default set; an explicit empty array turns the phase off,
   * which is what lets a dimension ship one at a time and what keeps every
   * existing fixture replaying against a two-dimension hand-off unchanged.
   */
  readonly assessmentProducers?: readonly AssessmentProducer[];
  /**
   * Pins the wall-clock ceiling for every assessment producer, overriding
   * both the phase default and any ceiling a producer states for itself
   * (`AssessmentProducer.timeboxMs`, which today only D5 sets). Production
   * leaves it unset so each dimension gets the ceiling its unit of work
   * needs.
   */
  readonly assessmentTimeoutMs?: number;
  /**
   * A ceiling for the assessment phase as a whole, split across its producers
   * in proportion to the ceilings they declare. This is what `--timebox-minutes`
   * reaches; `assessmentTimeoutMs` above stays the flat per-dimension pin.
   */
  readonly assessmentPhaseTimeoutMs?: number;
  readonly recallCrawl?: Parameters<typeof runRecallPhase>[0]['crawl'];
  readonly recallCli?: Parameters<typeof runRecallPhase>[0]['cli'];
  readonly now?: () => Date;
  /** Provider-neutral model credential, consumed by the Gemini runtime — see `RunnerQueryConfig.apiKey`. */
  readonly apiKey?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * The sandbox every execution of repository-supplied code goes through
   * (ADR 0038). One per run, never reused across runs or tenants (AR-1).
   * Absent means `LocalProcessSandbox`, which isolates nothing.
   */
  readonly sandbox?: Sandbox;
  /**
   * Names — never values — of the credentials the dispatcher injected into
   * this process (PRD FR-2.1). Passed to the testing phase so the agent
   * knows which environment variables hold the target's test account and
   * secrets. The values reach the agent's tools through the process
   * environment; putting them in a prompt would write them into a
   * transcript.
   */
  readonly credentialNames?: readonly string[];
  readonly systemPromptDir?: string;
  /**
   * Posts the final structured hand-off payload to the control plane, and is
   * expected to flush any buffered events first — posting the payload is what
   * makes the run terminal, and a terminal run refuses further phase events.
   * Optional — defaults to a no-op so a test that only cares about the
   * returned payload doesn't need to inject one.
   *
   * Unlike every phase call above, a rejection here is *not* caught and
   * degraded: there is nowhere left to degrade to, since the payload is the
   * run's entire result. It propagates out of `runPipeline` to the CLI, which
   * reports `run_failed` — the run must not read "completed" when the control
   * plane never received anything.
   */
  readonly postHandoff?: (payload: HandoffPayload) => Promise<void>;
}

export interface DegradedPhase {
  readonly phase: string;
  readonly reason: string;
}

export interface HandoffBudgetSummary {
  readonly max_budget_usd: number;
  readonly threshold_usd: number;
  readonly spent_usd: number;
  /** Whether the ceiling actually stopped this run from dispatching. Always false under `enforcement: 'continue'`. */
  readonly exhausted: boolean;
  /** Whether the ceiling was reached at all — true even when the run kept going. Reporting reads this; dispatch reads `exhausted`. */
  readonly threshold_reached: boolean;
  /** USD spent beyond the ceiling. Non-zero only when the run continued past it. */
  readonly overrun_usd: number;
  readonly enforcement: BudgetEnforcement;
}

/** The final structured payload posted to the control plane — everything hand-off needs, always present even for a fully degraded run (AC1, AC2). */
/** See `HandoffPayload.sandbox`. Mirrors `Sandbox`'s own `kind`/`isolation`. */
export interface SandboxDisclosure {
  readonly kind: string;
  readonly isolation: string;
}

export interface HandoffPayload {
  readonly run_id: string;
  readonly status: 'completed';
  readonly termination_reason: TerminationReason;
  /**
   * Whether this run actually dispatched a live model call or replayed a
   * recorded fixture — computed from `config.sdkClient.mode` (the concrete
   * `SdkClient` this run was built with), never from a separate config
   * flag that could disagree with what actually executed. Required: a
   * Score Integrity block must never be shown without disclosing whether a
   * model ran (docs/CONVENTIONS.md hard invariant 7's sibling rule).
   */
  readonly run_mode: RunMode;
  /**
   * Which sandbox implementation executed this run's repository code, and
   * what it does and does not isolate — taken from the `Sandbox` the run was
   * built with (ADR 0038), never from configuration intent, for the same
   * reason `run_mode` is.
   *
   * Required, and required *early*, because #189's R4 says a partial
   * implementation of the sandbox is worse than none if it licenses an
   * isolation claim. A run that executed under `local-process` says so in its
   * own hand-off, so no reader downstream can imply a property it did not
   * have.
   */
  readonly sandbox: SandboxDisclosure;
  readonly capability_map: CapabilityMap;
  readonly comprehension_notes: readonly string[];
  readonly target_env_status: TargetEnv['status'];
  readonly dimension_results: readonly DimensionResult[];
  readonly findings: readonly Finding[];
  readonly unconfirmed_observations: readonly Finding[];
  readonly dropped: readonly DroppedItem[];
  readonly testing_notes: readonly string[];
  readonly recall: RecallPhaseResult | null;
  readonly budget: HandoffBudgetSummary;
  /**
   * NFR-M3 — what this run's mobile bring-up cost against its stated ceiling,
   * summed over every batch that brought a device up. Absent on a run with no
   * mobile surface.
   *
   * The time counterpart of `budget`, and advisory for the same reason: a run
   * that reaches this ceiling finishes measuring and reports the excess. There
   * is deliberately no `exhausted` here — nothing stops, so there is nothing
   * for a reader to check.
   */
  readonly mobile_bringup?: BringUpSummary;
  readonly degraded_phases: readonly DegradedPhase[];
  /**
   * What this run was configured to do and what that configuration selected —
   * the ceilings the run actually enforced, not whatever the project record
   * holds when the report is later read. A project edited after a run must not
   * retroactively change that run's account of itself.
   */
  readonly effective_config: EffectiveConfig;
  /**
   * The exchanges the recording HTTP tool captured, with their hashes — the
   * bytes a finding's `evidence[].ref` points at. Empty when no target was
   * provisioned or the run predates capture; a finding whose ref names nothing
   * here is reported as having no artifact rather than silently linking to one
   * that does not exist.
   */
  readonly evidence: readonly CapturedEvidence[];
  readonly ran_at: string;
  readonly elapsed_ms: number;
}

export interface PipelineResult {
  readonly handoff: HandoffPayload;
  /** Every event `eventSink.send()` was called with, in order — convenient for a test to assert against without threading its own spy through `eventSink`. */
  readonly events: readonly PipelineEventInput[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function emptyCapabilityMap(summary: string): CapabilityMap {
  return { product_summary: summary, detected_stack: {}, capabilities: [] };
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  if (size <= 0) return items.length > 0 ? [items.slice()] : [];
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    batches.push(items.slice(i, i + size));
  }
  return batches;
}

function blockedDimensionResults(capabilities: readonly Capability[], reason: string): DimensionResult[] {
  return blockAllCapabilities(capabilities, {
    status: 'provisioning_failed',
    reason: 'invalid_configuration',
    message: reason,
    readinessChecks: [],
  } satisfies ProvisioningFailure).map((result) => ({ ...result, blocked_reason: reason, rationale: reason }));
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Runs every phase of the pipeline end to end for one run. Failures after a
 * capability map exists degrade into blocked capability results. Intake and
 * comprehension failures that leave no capabilities are fatal because no
 * product assessment was performed and therefore no scored hand-off is valid.
 */
/**
 * How this run is identified to the target, said out loud in the provisioning
 * event.
 *
 * An anonymous run used to be indistinguishable from a credentialed one here:
 * both ended at "Target environment ready at <url>." Run dc3cc5d4 (2026-08-27)
 * measured 98 example-math capabilities signed out and blocked ~30 of them on a
 * sign-in redirect, and the only place that fact appeared was inside the
 * individual blocked reasons — where it reads as a property of the product
 * rather than of the run. A reader has to be told once, up front, which of the
 * two they are looking at.
 *
 * `unusableLoginCredentialNames` (cli/commands/run-command.ts) fails the run
 * outright when the operator configured a login that cannot complete. This
 * covers the other case: a project with no login configured at all, which is
 * legitimately anonymous and must still not be mistaken for an authenticated
 * run.
 */
function authPosture(auth: ResolvedAuthState): string {
  switch (auth.kind) {
    case 'credentialed':
      return ', signed in with the configured test account';
    case 'self_provisioned':
      return `, carrying a client-minted identity (${auth.detail ?? 'identity minted at provisioning'})`;
    case 'login_failed':
      return (
        `, signed out — the configured login could not be completed (${auth.detail ?? 'no detail recorded'}). ` +
        `Only capabilities this product's map marks as needing no session will be exercised`
      );
    default:
      return ' — signed out, because this project configures no login. Capabilities behind one will be measured as a logged-out visitor sees them';
  }
}

export async function runPipeline(config: PipelineConfig): Promise<PipelineResult> {
  const now = config.now ?? (() => new Date());
  // One sandbox per run (AR-1). Defaulted here rather than required of every
  // caller so the seam could land without touching the record path and the
  // tests; the default isolates nothing and says so in the hand-off.
  const sandbox = config.sandbox ?? new LocalProcessSandbox();
  const startedAt = now();
  const events: PipelineEventInput[] = [];
  const degradedPhases: DegradedPhase[] = [];
  const testingNotes: string[] = [];
  let targetEnv: TargetEnv = {
    status: 'provisioning_failed',
    reason: 'invalid_configuration',
    message: 'Repository preparation failed before the target environment was resolved.',
    readinessChecks: [],
  };

  function emit(eventType: string, phase: string | undefined, message: string): void {
    const event: PipelineEventInput = phase !== undefined ? { eventType, phase, message } : { eventType, message };
    events.push(event);
    config.eventSink.send(event);
  }

  const governor = new BudgetGovernor({
    maxBudgetUsd: config.maxBudgetUsd,
    thresholdRatio: config.budgetThresholdRatio,
    enforcement: config.budgetEnforcement,
  });

  /**
   * Charges the run for one dispatch, whether the phase that made it returned
   * or threw.
   *
   * `governor.recordSpend` used to be called only on each phase's success
   * path. The SDK's budget stop is not a transient error and is not retried,
   * so a phase that hits it throws — and left the governor believing the run
   * had spent nothing. `tapQuery` accumulates into the diagnostic as messages
   * stream, so the number is already correct at the instant of the throw; it
   * was simply never read. Two things depend on reading it: whether a further
   * testing batch is affordable, and what the run reports it spent.
   *
   * Idempotent per diagnostic, so a success path that charges and then throws
   * on its way out of the try block cannot be charged twice by the catch.
   */
  const charged = new WeakSet<DispatchDiagnostic>();
  function chargeRun(diagnostic: DispatchDiagnostic): void {
    if (charged.has(diagnostic)) {
      return;
    }
    charged.add(diagnostic);
    governor.recordSpend(diagnostic.totalCostUsd);
    config.onSpendRecorded?.(governor.spentUsd);
  }
  // One recorder for the whole run: content-addressed, so two batches that
  // happen to capture the same exchange store it once and cite one id.
  // Seeded with the run's injected credentials so a target that echoes one
  // back never reaches durable storage.
  const recorder = config.recorder ?? new EvidenceRecorder(config.knownSecrets ?? [], now);
  let overallTermination: TerminationReason = 'completed';

  /**
   * The retry policy for one model session. Two things have to come from here
   * rather than from the phase:
   *
   * - **The budget.** `governor.recordSpend` only runs when a phase *returns*,
   *   so mid-phase the governor has no idea what this session has cost. The
   *   guard adds the in-flight diagnostic itself, or a run with nothing left
   *   would cheerfully pay for two more attempts.
   * - **The event.** A retry throws away a paid session; a run where that
   *   happened twice is materially different from one where it never did, and
   *   without a line in the timeline the two are indistinguishable. It is
   *   deliberately *not* `phase_degraded`: the phase has not degraded, it is
   *   trying again, and colouring the chip for an attempt that then succeeds
   *   would be its own false statement.
   */
  function retryFor(phase: string, diagnostic: DispatchDiagnostic): TransientRetryConfig {
    return {
      maxAttempts: config.retryMaxAttempts,
      sleep: config.retrySleep,
      budgetRemainingUsd: () => governor.maxBudgetUsd - governor.spentUsd - diagnostic.totalCostUsd,
      onRetry: (notice) => {
        emit(
          'phase_retry',
          phase,
          `Attempt ${notice.attempt} of ${notice.maxAttempts} failed with a transient upstream error and is being retried ` +
            `in ${Math.round(notice.delayMs / 1000)}s: ${notice.reason}`,
        );
      },
    };
  }

  emit('run_started', undefined, `Run ${config.runId} started with a $${config.maxBudgetUsd.toFixed(2)} budget.`);

  // -------------------------------------------------------------------
  // Phase: intake
  // -------------------------------------------------------------------
  emit('phase_started', 'intake', 'Preparing the repository under test.');
  try {
    await config.repoSource.prepare();
    emit('phase_completed', 'intake', 'Repository is ready to read.');
  } catch (err) {
    const reason = `intake_failed: ${err instanceof Error ? err.message : String(err)}`;
    degradedPhases.push({ phase: 'intake', reason });
    emit('phase_degraded', 'intake', `Intake failed: ${reason}. No assessment was produced.`);
    throw new Error(`repository intake failed: ${reason}`);
  }

  // -------------------------------------------------------------------
  // Phase: comprehension
  // -------------------------------------------------------------------
  emit('phase_started', 'comprehension', 'Reading the repository to build a Capability Map.');
  let capabilityMap: CapabilityMap = emptyCapabilityMap('Comprehension did not run.');
  let comprehensionNotes: string[] = [];
  const comprehensionDiagnostic = emptyDiagnostic();
  const terminationReasons: TerminationReason[] = [];

  try {
    const result: ComprehensionPhaseResult = await runComprehensionPhase({
      repoSource: config.repoSource,
      sdkClient: withCostTracking(config.sdkClient, comprehensionDiagnostic),
      auditLog: config.auditLog,
      maxBudgetUsd: config.comprehensionMaxBudgetUsd,
      maxTurns: config.comprehensionMaxTurns,
      timeoutMs: config.comprehensionTimeoutMs,
      now: config.now,
      apiKey: config.apiKey,
      env: config.env,
      sandbox,
      systemPromptDir: config.systemPromptDir,
      retry: retryFor('comprehension', comprehensionDiagnostic),
    });
    chargeRun(comprehensionDiagnostic);
    capabilityMap = result.capability_map;
    comprehensionNotes = [...result.comprehension_notes];
    const termination = terminationReasonFor(comprehensionDiagnostic, result.degraded_reason);
    terminationReasons.push(termination);
    if (result.status === 'degraded') {
      degradedPhases.push({ phase: 'comprehension', reason: result.degraded_reason ?? 'unknown' });
      emit(
        'phase_degraded',
        'comprehension',
        `Comprehension degraded (${result.degraded_reason ?? 'unknown reason'}); continuing with ${capabilityMap.capabilities.length} capability/capabilities recovered from checkpoints.`,
      );
    } else {
      emit('phase_completed', 'comprehension', `Comprehension completed: found ${capabilityMap.capabilities.length} capability/capabilities.`);
    }
  } catch (err) {
    // Charged before anything else: a phase that threw still spent, and this
    // is the branch a budget stop arrives through.
    chargeRun(comprehensionDiagnostic);
    const reason = `comprehension_failed: ${err instanceof Error ? err.message : String(err)}`;
    degradedPhases.push({ phase: 'comprehension', reason });
    emit('phase_degraded', 'comprehension', `Comprehension phase raised an error and was skipped: ${reason}. The run continues with no capabilities discovered.`);
  }

  if (capabilityMap.capabilities.length === 0) {
    throw new Error('capability comprehension produced no capabilities; no assessment was produced');
  }

  // Before provisioning, before testing, before the budget: a duplicate
  // capability key is rejected by the control plane with a 400 that discards
  // the entire hand-off, and it is knowable the moment comprehension returns.
  // Run `6439d01a` spent $7.35 and ninety minutes to learn this at the end.
  const deduped = dedupeCapabilityKeys(capabilityMap);
  if (deduped.removed > 0) {
    capabilityMap = deduped.capability_map;
    comprehensionNotes.push(...deduped.notes);
    emit(
      'phase_degraded',
      'comprehension',
      `Comprehension listed ${String(deduped.removed)} capability/capabilities more than once; the duplicates were removed, leaving ${String(capabilityMap.capabilities.length)}. A map that carries the same key twice cannot be handed off.`,
    );
  }

  // Resolve the keys comprehension proposed against the ones this project
  // already uses (ADR 0043). This is the only point in the pipeline where a
  // key can change without a remap pass: recall and testing have not run, so
  // no finding cites a key yet. Two runs of one repository agree on what the
  // product does and disagree on what to call it more often than not — 58.5%
  // of entry-point-matched capability pairs across eleven measured runs — and
  // that is what makes capability history inert.
  //
  // Never fatal. An unreachable control plane yields an empty vocabulary,
  // which resolves nothing and leaves every key exactly as comprehension
  // proposed it, which is the behaviour that shipped before this existed.
  try {
    const { vocabulary, unavailable } = await fetchCapabilityVocabulary({ runId: config.runId });
    if (unavailable !== undefined) {
      comprehensionNotes.push(
        `The project's existing capability keys could not be read (${unavailable}), so no key was resolved against them and every key is as comprehension proposed it.`,
      );
    } else if (vocabulary.length > 0) {
      const resolvedKeys = resolveCapabilityKeys(capabilityMap.capabilities, vocabulary);
      const note = resolveNote(resolvedKeys.tally);
      if (note.length > 0) {
        capabilityMap = { ...capabilityMap, capabilities: [...resolvedKeys.capabilities] };
        comprehensionNotes.push(note);
        emit(
          'phase_completed',
          'comprehension',
          `${String(resolvedKeys.tally.resolved)} capability key(s) were resolved to the name this project already uses; the proposed keys are kept as aliases.`,
        );
      }
    }
  } catch (err) {
    comprehensionNotes.push(
      `Resolving capability keys against the project's existing ones raised an error and was skipped: ${err instanceof Error ? err.message : String(err)}. Every key is as comprehension proposed it.`,
    );
  }

  // -------------------------------------------------------------------
  // Phase: provisioning
  // -------------------------------------------------------------------
  emit('phase_started', 'provisioning', 'Resolving the target environment for testing.');
  try {
    if (config.environmentProvider) {
      targetEnv = await config.environmentProvider.provision();
    } else {
      targetEnv = { status: 'provisioning_failed', reason: 'invalid_configuration', message: 'No environment provider was configured for this run.', readinessChecks: [] };
    }
  } catch (err) {
    const message = `Environment provider raised an error instead of resolving normally: ${err instanceof Error ? err.message : String(err)}`;
    targetEnv = { status: 'provisioning_failed', reason: 'invalid_configuration', message, readinessChecks: [] };
  }
  // A session established by provisioning holds a live bearer token for the
  // product under test. Registering it here, before any phase runs, is what
  // keeps it out of stored evidence: the recorder holds this same array by
  // reference and re-reads it on every capture, so a target that echoes the
  // Authorization header back into an error body still has it stripped.
  // The same argument, for the same reason, one identity along: a no-login
  // product's minted identity (ADR 0044) is a private key living in origin
  // storage, and it has to reach both the redaction set and every batch's
  // browser. `phases/testing.ts` announces it to the recorder when it seeds the
  // session store; registering it here as well covers the phases that run
  // before that and hold the same array by reference.
  const identityState = config.environmentProvider?.identityState?.() ?? [];
  // The other half of that identity, for a client that keeps it behind a key
  // nothing can serialise: the live browser it was minted in. `identityState`
  // above is still the snapshot — real, and on its own not enough — and this is
  // the context it is real *in*. Undefined for every product whose identity does
  // survive a snapshot. The provider's `teardown()` closes it; nothing here
  // does, because it has to outlive every batch.
  const identityBrowser = config.environmentProvider?.identityBrowser?.();
  if (config.knownSecrets !== undefined) {
    for (const state of identityState) {
      for (const entry of state.localStorage) {
        if (entry.value.length > 0 && !config.knownSecrets.includes(entry.value)) {
          config.knownSecrets.push(entry.value);
        }
      }
    }
  }
  const session = config.environmentProvider?.session?.();
  if (session !== undefined && config.knownSecrets !== undefined) {
    for (const secret of session.secrets()) {
      if (secret.length > 0 && !config.knownSecrets.includes(secret)) {
        config.knownSecrets.push(secret);
      }
    }
  }

  if (targetEnv.status === 'ready') {
    emit('phase_completed', 'provisioning', `Target environment ready at ${targetEnv.baseUrl}${authPosture(targetEnv.authState)}.`);
  } else {
    degradedPhases.push({ phase: 'provisioning', reason: formatBlockedReason(targetEnv) });
    emit('phase_degraded', 'provisioning', `Target environment could not be provisioned (${targetEnv.reason}: ${targetEnv.message}). Every capability will be blocked in testing.`);
  }

  // -------------------------------------------------------------------
  // Phase: recall (independent discovery — never touches the model)
  // -------------------------------------------------------------------
  let recallResult: RecallPhaseResult | null = null;
  if (config.runRecall !== false) {
    emit('phase_started', 'recall', 'Cross-checking the Capability Map against independently discovered surface.');
    try {
      recallResult = await runRecallPhase({
        repoSource: config.repoSource,
        capabilityMap,
        crawl: config.recallCli !== undefined || config.recallCrawl !== undefined ? config.recallCrawl : targetEnv.status === 'ready' ? { baseUrl: targetEnv.baseUrl } : undefined,
        // The run's sandbox, not the CLI runner's module-level default: this
        // is the earliest repository-controlled code a run executes, and the
        // hand-off's `sandbox` disclosure speaks for the whole run (AR-1).
        cli: { ...config.recallCli, sandbox },
        now: config.now,
      });
      emit(
        'phase_completed',
        'recall',
        `Recall estimation found ${recallResult.enumerated} independently-discovered entry point(s); ${recallResult.mapped} matched the Capability Map, ${recallResult.misses.length} did not.`,
      );
    } catch (err) {
      const reason = `recall_failed: ${err instanceof Error ? err.message : String(err)}`;
      degradedPhases.push({ phase: 'recall', reason });
      emit('phase_degraded', 'recall', `Recall estimation raised an error and was skipped: ${reason}.`);
    }
  }

  // -------------------------------------------------------------------
  // Phase: testing — budget-governed, batch dispatch
  // -------------------------------------------------------------------
  // The scope preset decides what this run exercises before anything is
  // dispatched. Until now `--scope` reached the runner and went no further
  // than a log line, so Quick and Standard tested identically and the project
  // screen's "a fast pass over the highest-signal capabilities" was untrue.
  const scope = selectCapabilitiesForScope(capabilityMap.capabilities, config.scopePreset);

  emit(
    'phase_started',
    'testing',
    scope.outOfScope.length === 0
      ? `Testing ${capabilityMap.capabilities.length} capability/capabilities for functional correctness and reliability.`
      : `Testing ${scope.selected.length} of ${capabilityMap.capabilities.length} capability/capabilities for functional ` +
        `correctness and reliability; the "${config.scopePreset ?? ''}" scope preset placed ${scope.outOfScope.length} out of scope.`,
  );

  const findings: Finding[] = [];
  const unconfirmedObservations: Finding[] = [];
  const dimensionResults: DimensionResult[] = [];
  const dropped: DroppedItem[] = [];

  // Blocked, not dropped. FR-8.2's "never silently skipped" has no exception
  // for "the customer picked a smaller preset" — an out-of-scope capability
  // must appear in the results saying it was not tested and why, or a Quick
  // run's coverage reads as a Standard run's.
  if (scope.outOfScopeReason !== null) {
    dimensionResults.push(...blockedDimensionResults(scope.outOfScope, scope.outOfScopeReason));
    testingNotes.push(
      `Scope preset "${config.scopePreset ?? ''}" selected ${scope.selected.length} of ` +
        `${capabilityMap.capabilities.length} capability/capabilities (criticality "${scope.selectedTier ?? ''}"); ` +
        `${scope.outOfScope.length} were not tested.`,
    );
    for (const capability of scope.outOfScope) {
      emit(
        'capability_result',
        'testing',
        `Capability "${capability.name}" was not tested: outside the "${config.scopePreset ?? ''}" scope preset.`,
      );
    }
  }

  const batchSize = config.testingBatchSize ?? scope.selected.length;
  const batches = chunk(scope.selected, batchSize);
  let budgetStopped = false;
  let budgetOverrunAnnounced = false;
  /** One per testing batch that actually brought a device up; folded into the hand-off's `mobile_bringup` at the end. */
  const bringUpReports: BringUpReport[] = [];
  // The run's session, carried across boundaries that destroy the store
  // holding it but not the session itself.
  //
  // A `TargetSessionStore` lives for one batch in the testing phase and for
  // the whole of the assessment phase, and each was starting empty. For a
  // product whose session is a cookie that meant the run signed in once, per
  // batch, and then assessed the login screen — see
  // `AssessmentPhaseConfig.sessionCookies` for what that cost on a live run.
  // Threaded through here rather than by sharing one store, because a store
  // announces each credential to its own phase's redaction set on the way in,
  // and a shared one would announce a cookie once and leave every later
  // phase's screenshots unmasked.
  //
  // Not put in `config.knownSecrets` alongside the bearer token and the minted
  // identity above: those are known before any phase runs and stay fixed, and
  // this changes every batch. `seedCookies` announcing into the receiving
  // phase is what covers it.
  //
  // It starts at what provisioning's own login set, not at empty. Empty was
  // the reason a run could log in and its browser could not: `session()` hands
  // back a bearer token, an application keeps its access token in memory and
  // renews it from an httpOnly cookie, and no header the run adds tells the
  // app anything. So Chromium booted the app with a bare jar, found no token,
  // refreshed against nothing and rendered the logon screen — on a run whose
  // provisioning line read "signed in with the configured test account".
  // offermettle's run 6d283fc0 on 2026-09-07 blocked 27 dimension rows that
  // way, every one of them saying it had been redirected to the sign-in
  // screen.
  //
  // Unlike the per-batch value this then becomes, these *are* fixed and known
  // before any phase runs, so they are registered for redaction below on the
  // same terms as the bearer token.
  let sessionCookies: readonly StoredCookie[] = config.environmentProvider?.sessionCookies?.() ?? [];
  if (config.knownSecrets !== undefined) {
    for (const cookie of sessionCookies) {
      if (cookie.value.length > 0 && !config.knownSecrets.includes(cookie.value)) {
        config.knownSecrets.push(cookie.value);
      }
    }
  }
  // The other half of the same session, carried on identical terms.
  //
  // A cookie was only ever half of what a store holds. `tools/browser.ts`
  // syncs the context's `localStorage` back into the batch's store on
  // teardown, and that store then died with the batch — so a product that
  // keeps its access token in storage signed in once per batch and handed the
  // assessment phase nothing. `identityState` below looks like it covers this
  // and does not: it is `EnvironmentProvider.identityState()`, which is the
  // identity *provisioning* minted, non-empty only for a no-login product
  // (ADR 0044). Nothing carried what the application itself wrote.
  let sessionOriginState: readonly StoredOriginState[] = [];

  for (const batch of batches) {
    for (const capability of batch) {
      emit('capability_started', 'testing', `Testing capability "${capability.name}" (${capability.capability_key}).`);
    }

    // Under `enforcement: 'continue'` nothing stops here, so the crossing
    // has to be said out loud exactly once — an overrun the operator only
    // learns about from an invoice is worse than one they watched happen.
    if (governor.thresholdReached && !governor.exhausted && !budgetOverrunAnnounced) {
      budgetOverrunAnnounced = true;
      const notice = governor.overrunNotice();
      testingNotes.push(notice);
      emit('phase_degraded', 'testing', notice);
    }

    if (targetEnv.status === 'ready' && governor.exhausted) {
      budgetStopped = true;
      const reason = governor.blockedReason();
      dimensionResults.push(...blockedDimensionResults(batch, reason));
      testingNotes.push(`Skipped ${batch.length} capability/capabilities: ${reason}`);
      terminationReasons.push('budget');
      for (const capability of batch) {
        emit('capability_result', 'testing', `Capability "${capability.name}" was not tested: the run budget is exhausted.`);
      }
      continue;
    }

    const diagnostic = emptyDiagnostic();
    try {
      const result: TestingPhaseResult = await runTestingPhase({
        capabilityMap: { ...capabilityMap, capabilities: batch },
        targetEnv,
        ...(session === undefined ? {} : { session }),
        ...(identityState.length === 0 ? {} : { identityState }),
        ...(identityBrowser === undefined ? {} : { identityBrowser }),
        ...(sessionCookies.length === 0 ? {} : { sessionCookies }),
        ...(sessionOriginState.length === 0 ? {} : { sessionOriginState }),
        credentialNames: config.credentialNames,
        repoSource: config.repoSource,
        sdkClient: withCostTracking(config.sdkClient, diagnostic),
        auditLog: config.auditLog,
        maxBudgetUsd: config.testingMaxBudgetUsd,
        maxTurns: config.testingMaxTurns,
        timeoutMs: config.testingTimeoutMs,
        now: config.now,
        apiKey: config.apiKey,
        env: config.env,
        sandbox,
        systemPromptDir: config.systemPromptDir,
        retry: retryFor('testing', diagnostic),
        recorder,
        fetchImpl: config.fetchImpl,
        // Passed alongside the recorder rather than read from it: the
        // recorder holds these to scrub text, and deliberately does not hand
        // them back out. The browser needs the literals themselves to find
        // the DOM nodes displaying them and mask those before a screenshot is
        // encoded — pixels cannot be scrubbed after the fact.
        knownSecrets: config.knownSecrets,
        launchBrowser: config.launchBrowser,
        ...(config.mailbox === undefined ? {} : { mailbox: config.mailbox }),
        ...(config.mailboxAddress === undefined ? {} : { mailboxAddress: config.mailboxAddress }),
        ...(config.mailTokenParam === undefined ? {} : { mailTokenParam: config.mailTokenParam }),
        ...(config.startMobile === undefined ? {} : { startMobile: config.startMobile }),
        ...(config.suppliedArtifactPath === undefined ? {} : { suppliedArtifactPath: config.suppliedArtifactPath }),
        runId: config.runId,
      });
      chargeRun(diagnostic);
      // Before anything else that could throw or `continue`: whatever this
      // batch ended signed in as is what the next one, and the assessment
      // phase, start from. A batch that logged out on purpose hands back an
      // empty jar and correctly signs the run out.
      sessionCookies = result.session_cookies;
      sessionOriginState = result.session_origin_state;
      const termination = terminationReasonFor(diagnostic, result.degraded_reason);
      terminationReasons.push(termination);

      // Before the notes are merged, so the overrun line lands beside the
      // batch that paid for it rather than at the end of the run.
      if (result.mobile_bringup !== undefined) {
        bringUpReports.push(result.mobile_bringup);
        // Said out loud for the same reason the budget overrun is: under an
        // advisory ceiling nothing stops, so a crossing nobody announces is a
        // crossing the operator first meets in a duration column.
        if (result.mobile_bringup.ceiling_reached) {
          emit(
            'phase_degraded',
            'testing',
            `Mobile bring-up passed its stated wall-clock ceiling by ${String(Math.round(result.mobile_bringup.overrun_ms / 1000))}s; testing continued so the mobile capabilities are measured rather than blocked.`,
          );
        }
      }

      findings.push(...result.findings);
      unconfirmedObservations.push(...result.unconfirmed_observations);
      dimensionResults.push(...result.dimension_results);
      dropped.push(...result.dropped);
      testingNotes.push(...result.testing_notes);

      if (result.status === 'degraded') {
        degradedPhases.push({ phase: 'testing', reason: result.degraded_reason ?? 'unknown' });
        emit('phase_degraded', 'testing', `A testing batch degraded (${result.degraded_reason ?? 'unknown reason'}).`);
      } else if (result.degraded_reason !== null) {
        // A batch can explain *why* it did nothing and still return
        // `completed`, because it handed back a full, schema-valid set of
        // blocked results — the production-policy gate does exactly that.
        // Keying only on `status` dropped that explanation on the floor:
        // a production run emitted 67 "could not be fully exercised" lines
        // and then "Testing phase finished: 0 finding(s)", which reads as a
        // clean assessment that found nothing rather than an assessment
        // that never ran.
        degradedPhases.push({ phase: 'testing', reason: result.degraded_reason });
        emit('phase_degraded', 'testing', `Testing was not performed: ${result.degraded_reason}`);
      } else {
        // A batch can report `completed` with `degraded_reason: null` and
        // still have measured nothing. `phases/testing.ts`'s
        // `ensureFullCoverage` guarantees one result per (capability,
        // dimension), so a session that produced no dimension_result at all
        // comes back as a *full* set of `blocked` slots rather than as the
        // empty array that would have given it away. That backfill is right —
        // a silently missing slot is worse — but it is also what makes this
        // case invisible to the two checks above, which read the batch's own
        // verdict, and the batch's own verdict is "success". Counting what
        // came back *unblocked* is the only reading that sees it.
        //
        // Recorded here rather than left to the run-level check below,
        // because that one only fires when *every* batch measured nothing: a
        // run whose first batch scored 13 capabilities and whose second
        // measured 0 of 13 would otherwise report `degraded_phases: []`.
        // `message_count > 0` is what separates "a session ran and produced
        // nothing" from "no session was run at all". `phases/testing.ts`'s
        // provisioning-failed gate returns `completed` with a full blocked set
        // and `message_count: 0` without dispatching anything, and accusing
        // that path of having "reported success" would name the wrong culprit
        // — provisioning already carries its own reason, and the run-level
        // check below states the denominator for it.
        const exercised = new Set(
          result.dimension_results.filter((d) => d.confidence !== 'blocked').map((d) => d.capability_key),
        ).size;
        if (exercised === 0 && batch.length > 0 && result.message_count > 0) {
          const reason = `measured_nothing: the batch reported success but exercised 0 of ${String(batch.length)} capability/capabilities.`;
          degradedPhases.push({ phase: 'testing', reason });
          emit('phase_degraded', 'testing', `A testing batch measured nothing: ${reason}`);
        }
      }
      for (const capability of batch) {
        const capFindings = result.findings.filter((f) => f.capability_key === capability.capability_key).length;
        // Which dimensions were lost, not merely whether any was. `some()`
        // collapsed "reliability was never measured" and "nothing about this
        // capability was reached" into one sentence, and the first is by far
        // the more common: a testing session that runs out of room does the
        // functional pass and stops, so the dimension that goes missing is
        // almost always D2. A reader counting "could not be fully exercised"
        // lines saw a coverage gap of the wrong shape and the wrong size.
        const blockedDimensions = SCORED_DIMENSIONS.filter((dimension) =>
          result.dimension_results.some(
            (d) => d.capability_key === capability.capability_key && d.dimension === dimension && d.confidence === 'blocked',
          ),
        );
        emit(
          'capability_result',
          'testing',
          blockedDimensions.length === SCORED_DIMENSIONS.length
            ? `Capability "${capability.name}" could not be exercised on any scored dimension — see its blocked_reason.`
            : blockedDimensions.length > 0
              ? `Capability "${capability.name}" partially exercised: ${blockedDimensions.join(', ')} not measured — see its blocked_reason. ${String(capFindings)} finding(s) on the rest.`
              : `Capability "${capability.name}" tested: ${String(capFindings)} finding(s).`,
        );
      }
    } catch (err) {
      // As in comprehension: a batch that threw still spent, and the governor
      // is what decides whether the *next* batch is affordable.
      chargeRun(diagnostic);
      const reason = `testing_phase_failed: ${err instanceof Error ? err.message : String(err)}`;
      degradedPhases.push({ phase: 'testing', reason });
      emit('phase_degraded', 'testing', `A testing batch raised an error and was skipped: ${reason}.`);
      dimensionResults.push(...blockedDimensionResults(batch, reason));
      for (const capability of batch) {
        emit('capability_result', 'testing', `Capability "${capability.name}" could not be tested: ${reason}.`);
      }
    }
  }

  // "Exercised" means at least one dimension came back unblocked. A phase
  // that exercised nothing did not complete, whatever the reason, and must
  // not report itself as completed — that single event is what turned a
  // production run in which no capability was ever touched into a green
  // "Testing: Completed" chip on the live run page.
  const exercisedCapabilities = new Set(
    dimensionResults.filter((d) => d.confidence !== 'blocked').map((d) => d.capability_key),
  ).size;
  const testingReason = degradedPhases.find((p) => p.phase === 'testing')?.reason ?? null;
  // When testing exercised nothing because something upstream of it failed,
  // that upstream reason is the answer to "why zero". A note that reports only
  // the zero sends the reader looking for the cause in the one phase that is
  // not where it happened.
  //
  // Restricted to the phases that can actually stop testing from measuring
  // anything. Taking the first non-testing degradation would let a failed
  // recall — which does not gate testing at all — be reported as the reason
  // testing exercised nothing, which is a causal claim the run cannot support.
  const BLOCKS_TESTING: readonly DegradedPhase['phase'][] = ['intake', 'provisioning'];
  const zeroReason =
    testingReason ?? degradedPhases.find((p) => BLOCKS_TESTING.includes(p.phase))?.reason ?? null;

  if (budgetStopped) {
    emit('phase_degraded', 'testing', 'Testing phase stopped early: the run budget was exhausted before every capability could be dispatched.');
  } else if (exercisedCapabilities === 0 && capabilityMap.capabilities.length > 0) {
    // Stated with its denominator in both places a reader can land: the event
    // stream, which drives the live run page's phase chip, and `testing_notes`,
    // which is what the stored report renders. The event alone was the defect —
    // the payload is what the score and the report are computed from, and a
    // reader of the report never sees the stream.
    // The reason is appended only when it adds something. A batch-level
    // `measured_nothing:` already states the same count, and gluing the two
    // together produced "exercised 0 of 2 mapped capability/capabilities:
    // measured_nothing: the batch reported success but exercised 0 of 2
    // capability/capabilities." — one sentence saying it twice, in a note a
    // customer reads.
    const stated = `The testing phase exercised 0 of ${String(capabilityMap.capabilities.length)} mapped capability/capabilities`;
    const note = zeroReason === null || zeroReason.startsWith('measured_nothing:') ? `${stated}.` : `${stated}: ${zeroReason}`;
    testingNotes.push(note);
    if (testingReason === null) {
      // Nothing above claimed the phase — neither a batch's own verdict nor
      // the per-batch check, which cannot fire when no batch was dispatched
      // at all (scope selected nothing, provisioning blocked before dispatch).
      degradedPhases.push({ phase: 'testing', reason: note });
    }
    emit('phase_degraded', 'testing', note);
  } else {
    emit('phase_completed', 'testing', `Testing phase finished: ${findings.length} finding(s), ${unconfirmedObservations.length} unconfirmed observation(s).`);
  }

  // -------------------------------------------------------------------------
  // Phase 3b — assessment (D3-D7)
  // -------------------------------------------------------------------------
  //
  // Deliberately after the testing phase's own completion check above, not
  // before it. That check counts unblocked dimension_results to decide
  // whether testing measured anything, and it is the single event that keeps
  // a run in which no capability was ever touched from showing a green
  // "Testing: Completed" chip. Assessment results are unblocked
  // dimension_results too — running this first would let a documentation
  // score paper over a testing phase that reached nothing, which is exactly
  // the failure that check exists to catch.
  //
  // Its results still join the same arrays, so the hand-off, the score and
  // the report see one set of dimension_results with no idea which phase
  // produced which — which is correct: scoring.Methodology partitions them by
  // dimension, and it has always been able to.
  //
  // Replay is the one mode this phase must not run in. A fixture records the
  // messages one session produced, and every committed corpus fixture was
  // recorded before this phase existed — so there is no assessment session in
  // any of them to replay. What a replay client does with a prompt it has no
  // recording for is hand back the recording it does have, which is the
  // testing session's: D1/D2 results, correctly refused by this phase's
  // single-dimension admission set, leaving a full set of `blocked`
  // documentation slots that describe nothing that happened. A dimension
  // fabricated from another phase's transcript is worse than an unmeasured
  // one, and unmeasured is already reported honestly. Re-recording the corpus
  // with an assessment session is what turns this on for replay.
  const assessmentProducers = config.assessmentProducers;
  if (assessmentProducers === undefined || assessmentProducers.length > 0) {
    if (config.sdkClient.mode === 'replay') {
      const reason = 'replay_mode: this fixture carries no recorded assessment session, so D3-D7 were not assessed.';
      testingNotes.push(`The assessment phase (D3-D7) did not run: ${reason}`);
      emit('phase_degraded', 'assessment', `Assessment was not performed: ${reason}`);
    } else if (governor.exhausted) {
      const reason = governor.blockedReason();
      testingNotes.push(`The assessment phase (D3-D7) did not run: ${reason}`);
      emit('phase_degraded', 'assessment', `Assessment was not performed: ${reason}`);
    } else {
      emit('phase_started', 'assessment', 'Assessing the dimensions beyond functional correctness and reliability.');
      const assessmentDiagnostic = emptyDiagnostic();
      try {
        const assessment = await runAssessmentPhase({
          capabilityMap: { ...capabilityMap, capabilities: scope.selected },
          targetEnv,
          repoSource: config.repoSource,
          ...(recorder === undefined ? {} : { recorder }),
          sdkClient: withCostTracking(config.sdkClient, assessmentDiagnostic),
          auditLog: config.auditLog,
          ...(assessmentProducers === undefined ? {} : { producers: assessmentProducers }),
          ...(config.assessmentTimeoutMs === undefined ? {} : { timeoutMs: config.assessmentTimeoutMs }),
          ...(config.assessmentPhaseTimeoutMs === undefined ? {} : { phaseTimeoutMs: config.assessmentPhaseTimeoutMs }),
          // The same browser inputs the testing phase gets, for the same
          // reasons: `knownSecrets` so a credential on screen is masked out of
          // the pixels rather than after them, the bearer session, the minted
          // identity and the accumulated cookie jar so the pages measured are
          // the ones a signed-in user actually sees, and `identityBrowser` so a
          // product whose identity cannot leave its browser is measured inside
          // that browser instead of behind its own login screen. All four
          // together, because between them they are the three places a product
          // can keep a session and the one case where it keeps it somewhere
          // nothing can copy.
          knownSecrets: config.knownSecrets,
          ...(session === undefined ? {} : { session }),
          ...(identityState.length === 0 ? {} : { identityState }),
          ...(identityBrowser === undefined ? {} : { identityBrowser }),
          ...(sessionCookies.length === 0 ? {} : { sessionCookies }),
          ...(sessionOriginState.length === 0 ? {} : { sessionOriginState }),
          launchBrowser: config.launchBrowser,
          fetchImpl: config.fetchImpl,
          apiKey: config.apiKey,
          env: config.env,
          sandbox,
          systemPromptDir: config.systemPromptDir,
          retry: retryFor('assessment', assessmentDiagnostic),
          now: config.now,
        });
        chargeRun(assessmentDiagnostic);

        dimensionResults.push(...assessment.dimension_results);
        findings.push(...assessment.findings);
        dropped.push(...assessment.dropped);
        testingNotes.push(...assessment.notes);

        // One event per dimension, whether or not it produced anything. A
        // dimension that could not be assessed is a fact about this run, and
        // the alternative — saying nothing — is how "not measured" comes to
        // read as "nothing to report".
        for (const outcome of assessment.outcomes) {
          if (outcome.ran) {
            const scored = assessment.dimension_results.filter(
              (result) => result.dimension === outcome.dimension && result.confidence !== 'blocked',
            ).length;
            emit('phase_completed', 'assessment', `${outcome.label}: ${String(scored)} of ${String(scope.selected.length)} capability/capabilities assessed.`);
            // A producer can finish with results and still have been cut short
            // — the phase now keeps what a timed-out session had already
            // emitted rather than discarding it. Reporting only the count
            // would put the shortfall on the target instead of on the clock,
            // which is the same reading of a partial number this pipeline
            // refuses everywhere else.
            if (outcome.reason !== null) {
              degradedPhases.push({ phase: 'assessment', reason: `${outcome.dimension}: ${outcome.reason}` });
              emit('phase_degraded', 'assessment', `${outcome.label} was cut short: ${outcome.reason}`);
            }
          } else {
            degradedPhases.push({ phase: 'assessment', reason: `${outcome.dimension}: ${outcome.reason ?? 'unknown'}` });
            emit('phase_degraded', 'assessment', `${outcome.label} was not assessed: ${outcome.reason ?? 'unknown reason'}`);
          }
        }
      } catch (err) {
        // As everywhere else in this pipeline: a phase that threw still
        // spent, and a failing phase degrades rather than killing the run.
        // Nothing is backfilled here — an assessment that never ran leaves
        // its dimensions unevaluated, which the report already states by
        // name and by weight.
        chargeRun(assessmentDiagnostic);
        const reason = `assessment_phase_failed: ${err instanceof Error ? err.message : String(err)}`;
        degradedPhases.push({ phase: 'assessment', reason });
        testingNotes.push(`The assessment phase (D3-D7) raised an error and was skipped: ${reason}`);
        emit('phase_degraded', 'assessment', `The assessment phase raised an error and was skipped: ${reason}.`);
      }
    }
  }

  // Every phase that drives the target has now run, so anything provisioning
  // acquired to serve them is dead weight. In practice that is one thing: the
  // browser held open for a product whose identity cannot leave it
  // (`identityBrowser` above), which is a whole Chromium and lives until
  // something ends it.
  //
  // This is the only call to `teardown()` on the pipeline path. Mode B's was a
  // documented no-op for as long as provisioning acquired nothing, so its
  // absence cost nothing and went unnoticed; it stopped being free the moment
  // a provider had something to release.
  //
  // Placed after assessment rather than after the testing loop, which is where
  // it went in when the only consumer was D1/D2. D5 measures a rendered page,
  // so the assessment phase drives the target too — and for a run whose
  // identity is retained, tearing down before it would have handed the visual
  // producer a closed browser and scored the product's every interface
  // unreachable. Anything added after this line that needs the target needs
  // this call to move again.
  //
  // Awaited but never allowed to fail the run: a target environment the
  // platform could not tidy up is a platform problem, and a run that produced
  // findings must still report them.
  try {
    await config.environmentProvider?.teardown();
  } catch (err) {
    testingNotes.push(
      `The target environment could not be released cleanly: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  for (const reason of terminationReasons) {
    overallTermination = mostRestrictive(overallTermination, reason);
  }

  return finish(capabilityMap, comprehensionNotes, dimensionResults, findings, unconfirmedObservations, dropped, recallResult, [overallTermination]);

  // -----------------------------------------------------------------
  // Hand-off
  // -----------------------------------------------------------------
  async function finish(
    finalCapabilityMap: CapabilityMap,
    finalComprehensionNotes: readonly string[],
    finalDimensionResults: readonly DimensionResult[],
    finalFindings: readonly Finding[],
    finalUnconfirmed: readonly Finding[],
    finalDropped: readonly DroppedItem[],
    finalRecall: RecallPhaseResult | null,
    terminationCandidates: readonly TerminationReason[],
  ): Promise<PipelineResult> {
    let termination: TerminationReason = 'completed';
    for (const candidate of terminationCandidates) {
      termination = mostRestrictive(termination, candidate);
    }

    emit('phase_started', 'handoff', 'Assembling the final hand-off payload.');

    // Check what the findings *cite* against what was actually *captured*,
    // before anything downstream can render a ref as though it opens. A ref
    // naming nothing is a defect in the finding, identical for every consumer,
    // so it is resolved once here rather than re-derived by each viewer.
    const reconciledFindings = reconcileEvidenceRefs(finalFindings, recorder);
    const reconciledUnconfirmed = reconcileEvidenceRefs(finalUnconfirmed, recorder);
    const uncaptured = uncapturedRefCount(reconciledFindings) + uncapturedRefCount(reconciledUnconfirmed);
    const cited = citedRefCount(reconciledFindings) + citedRefCount(reconciledUnconfirmed);
    if (uncaptured > 0) {
      // Surfaced on the run rather than left for whoever opens a finding: the
      // operator should learn the report cites artifacts that do not exist
      // from the run itself, not one dead exhibit at a time.
      //
      // With its denominator. "5 cited references name nothing this run
      // captured" reads as a rounding error against a run that cited six and
      // as a total failure against one that cited five, and the note gave a
      // reader no way to tell which — while every recorded run in this
      // repository was the second.
      testingNotes.push(
        `${uncaptured} of ${cited} cited evidence reference(s) name nothing this run captured, and are marked not captured.`,
      );
    }

    // Enforced here rather than asked for in the testing prompt. A prompt
    // instructing the model not to claim `tested` without evidence is a
    // request; this is the check. It runs after reconciliation because both
    // answer the same question from opposite ends — reconciliation catches a
    // finding citing an artifact that does not exist, this catches a score
    // citing no artifact at all.
    // A backstop, not the primary mechanism: `phases/testing.ts` already
    // backfills a `not_covered:` blocked result for a capability inside a
    // dispatched batch that produced nothing. This catches the capability that
    // never reached a batch at all — scope selection, a batch that failed
    // before dispatch — which that guard cannot see. Placed ahead of the
    // evidence downgrade because a capability with no result has nothing to
    // downgrade, and the control plane rejects the entire hand-off over it.
    const assessedResults = blockUnassessedCapabilities(finalCapabilityMap.capabilities, finalDimensionResults);
    const unassessed = assessedResults.length - finalDimensionResults.length;
    if (unassessed > 0) {
      const note = `The testing phase produced no result for ${String(unassessed / SCORED_DIMENSIONS.length)} mapped capability/capabilities; each is reported blocked rather than dropped.`;
      testingNotes.push(note);
      emit('phase_degraded', 'testing', note);
    }

    const capturedEvidence = recorder.all();
    const downgrade = downgradeUnevidencedResults(assessedResults, capturedEvidence.length);
    if (downgrade.downgraded > 0) {
      const note = unevidencedNote(downgrade);
      testingNotes.push(note);
      // Attributed to testing, not to hand-off. The hand-off assembled fine;
      // what degraded is the testing phase, which reported observations it
      // could not support. `runActivityLog` maps a phase_degraded onto that
      // phase's chip, and "Testing: Completed" on a run that exercised
      // nothing is the exact reading this whole change exists to stop.
      emit('phase_degraded', 'testing', note);
    }

    const bringUpSummary = summarizeBringUps(bringUpReports);
    const payload: HandoffPayload = {
      run_id: config.runId,
      status: 'completed',
      termination_reason: termination,
      run_mode: config.sdkClient.mode,
      sandbox: { kind: sandbox.kind, isolation: sandbox.isolation },
      capability_map: finalCapabilityMap,
      comprehension_notes: finalComprehensionNotes,
      target_env_status: targetEnv.status,
      dimension_results: downgrade.results,
      findings: reconciledFindings,
      unconfirmed_observations: reconciledUnconfirmed,
      dropped: finalDropped,
      testing_notes: testingNotes,
      recall: finalRecall,
      budget: {
        max_budget_usd: governor.maxBudgetUsd,
        threshold_usd: governor.thresholdUsd,
        spent_usd: governor.spentUsd,
        exhausted: governor.exhausted,
        threshold_reached: governor.thresholdReached,
        overrun_usd: governor.overrunUsd,
        enforcement: governor.enforcement,
      },
      ...(bringUpSummary === undefined ? {} : { mobile_bringup: bringUpSummary }),
      degraded_phases: degradedPhases,
      evidence: capturedEvidence,
      effective_config: {
        scope_preset: config.scopePreset ?? null,
        max_budget_usd: governor.maxBudgetUsd,
        max_turns: config.maxTurns ?? null,
        timebox_minutes: config.timeboxMinutes ?? null,
        capabilities_mapped: finalCapabilityMap.capabilities.length,
        capabilities_selected: scope.selected.length,
        capabilities_out_of_scope: scope.outOfScope.length,
        selected_criticality: scope.selectedTier,
      },
      ran_at: startedAt.toISOString(),
      elapsed_ms: now().getTime() - startedAt.getTime(),
    };

    // Emitted *before* the post, not after. Posting the payload is what makes
    // the run terminal in the control plane, and a terminal run rejects a
    // `phase_completed` with 409 (`runs.IngestEvent`: not-running events are
    // refused so a stale attempt cannot append to a finished run). The runner
    // correctly does not retry that rejection, so the event was simply lost —
    // and run `dfce4a4e5b3a1453775091283e3e142b` reads "completed" with its
    // Hand-off phase pinned at "In progress" forever. `postHandoff` flushes
    // the event queue before it posts, so emitting here is what guarantees
    // this line lands while the run is still running. The wording is what the
    // runner can honestly claim at this instant: the payload is assembled and
    // about to go, and a post that then fails is reported as `run_failed`.
    emit('phase_completed', 'handoff', 'Hand-off payload assembled; posting it to the control plane.');

    await config.postHandoff?.(payload);

    // `run_completed` is the one event the control plane accepts *only* after
    // validated results have completed the run, so it must stay on this side
    // of the post.
    emit('run_completed', undefined, `Run ${config.runId} completed (termination_reason: ${termination}).`);

    return { handoff: payload, events };
  }
}
