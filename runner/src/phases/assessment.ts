/**
 * Phase 3b — the assessment phase: the quality dimensions that are not D1
 * or D2.
 *
 * # Why this phase exists at all
 *
 * The scoring engine has always defined a product's grade against seven
 * dimensions, and the runner has only ever been able to produce two of
 * them. `env/blocked.ts`'s `SCORED_DIMENSIONS` is `['functional',
 * 'reliability']`, `phases/testing.ts`'s `ALLOWED_DIMENSIONS` drops any
 * candidate outside that set, and the testing prompt closes by naming
 * documentation, usability, visual, performance and security as out of
 * scope. Every report the platform has ever produced therefore says "2 of 7
 * dimensions", and the five it did not measure carry 60% of the weighting
 * the score is defined against. example-math run `f6fab4ad` — 87.69% coverage,
 * a 99.76 product score, grade A — is a measurement of 40% of the thing it
 * grades. The seven-value enums in `dimension_result.schema.json`,
 * `finding.schema.json` and `models.Dimension` were carried for
 * forward-compatibility from the beginning, and this is the phase that
 * finally has a use for them.
 *
 * # What it does not change
 *
 * Nothing about D1/D2. The testing phase keeps its own session, its own
 * two-dimension admission set and its own coverage backfill, because that
 * path works and is the one every existing fixture, golden file and report
 * depends on. This phase runs after it, produces additional
 * `DimensionResult`s and `Finding`s for other dimensions, and degrades on
 * its own — a producer that cannot run costs its dimension and nothing
 * else. That independence is the whole reason it is a separate phase rather
 * than five more instructions in a prompt that already returned nothing at
 * all on a 62-capability batch (run `b503c448`, 2026-08-25).
 *
 * # What "not measured" means here
 *
 * A producer that cannot run emits **no results**, rather than one
 * `blocked` result per capability. That is deliberate, and it is the
 * opposite of what the testing phase does. `scoring.Methodology` already
 * partitions the seven dimensions into evaluated and not-evaluated by
 * sample size, states the not-evaluated ones by name with their weight, and
 * refuses to serialise a report that omits them — so an absent dimension is
 * already reported as absent, on the report's own face, with its share of
 * the weighting attached. Backfilling 65 `blocked` records to say the same
 * thing would add noise to the hand-off without adding a fact to the
 * report. What it would lose is nothing; what it would cost is a coverage
 * gap list nobody can read. The reason is emitted as a degraded phase
 * instead, so it is still recorded and still reaches a human.
 *
 * A producer that *did* run gets the testing phase's treatment: exactly one
 * result per capability, backfilled `blocked` where the session produced
 * none, because there the absence is a fact about a capability the run
 * looked at and could not assess.
 */
import type { Query, SDKMessage } from '../sdk/protocol.js';
import { drainWithTimeout } from './comprehension.js';
import { loadSystemPrompt, SYSTEM_PROMPT_DIR } from '../prompts/system.js';
import type { AuditLog, SdkClient } from '../sdk/client.js';
import { withTransientRetry, type TransientRetryConfig } from '../sdk/retry.js';
import type { Sandbox } from '../sandbox/types.js';
import type { RepoSource } from '../repo/types.js';
import type { Capability, CapabilityMap, DimensionResult, Finding } from '../schemas/index.js';
import type { EvidenceRecorder } from '../evidence/recorder.js';
import type { AgentTool } from '../sdk/agent-tool.js';
import { createCaptureDocTool } from '../tools/doc-capture.js';
import type { TargetEnv } from '../env/types.js';
import { unassessableCapabilitiesPrompt } from '../env/applicability.js';
import type { BrowserToolConfig, RetainedBrowser } from '../tools/browser.js';
import type { SessionAuthorization } from '../tools/http-capture.js';
import type { StoredCookie, StoredOriginState } from '../tools/target-session.js';
import { TargetSessionStore } from '../tools/target-session.js';
import { createBrowserTools, createHttpRequestTool } from '../sdk/gemini/target-tools.js';
import { extractStructuredOutputs } from '../record/structured-output.js';
import { TESTING_OUTPUT_SCHEMA } from './testing-output-schema.js';
import { admitDimensionResult, admitFinding, describeSessionEnd, type DroppedItem } from './testing.js';

/** Wall-clock ceiling per producer. Shorter than testing's 20 minutes: a producer assesses one dimension, and no producer drives a full functional exercise of every capability. */
export const DEFAULT_ASSESSMENT_TIMEOUT_MS = 10 * 60_000;

/**
 * The visual producer's own ceiling, and the only dimension that gets one.
 *
 * D5 is the one producer whose unit of work is a page load rather than a read.
 * `inspect_layout` navigates a path once per viewport and again in place for
 * every state behind a control, so one capability with a form costs four or
 * more round trips against a live product — where D4 reads the repository and
 * D7 issues a request per endpoint. Measured on example-math run
 * 3050122550b5ff39df0792cfcc375010: under the shared 600s D5 spent its whole
 * timebox producing 28 screenshots, reached its terminal message in none of
 * them, and the run published `0 of 98` visual scores where the same target on
 * the previous build published 14. The dimension was lost to the clock, not to
 * the target, and the screenshots survived as evidence with no dimension
 * attached to them.
 */
export const DEFAULT_VISUAL_ASSESSMENT_TIMEOUT_MS = 20 * 60_000;
export const DEFAULT_ASSESSMENT_MAX_BUDGET_USD = 2;
export const DEFAULT_ASSESSMENT_MAX_TURNS = 120;

/**
 * The scope the per-producer ceilings above were sized against.
 *
 * They are flat constants, and a producer's work is per-capability, so the
 * ceiling that fits one target starves the next one that is four times the
 * size. That is not hypothetical — it is how `DEFAULT_VISUAL_ASSESSMENT_TIMEOUT_MS`
 * came to exist: D5 lost a whole run to the shared 600s, and the answer was to
 * raise one producer's constant rather than to tie any of them to how much
 * there was to assess. example-math run 840d9a82 is the same failure reaching the
 * other three: 95 capabilities, and D4, D5 and D6 each burned their entire
 * ceiling and published nothing, while the testing phase measured that same
 * scope in 2083s because `--timebox-minutes` reached it and gave it 5400s.
 *
 * Scaling from here keeps today's numbers exactly at this scope and grows them
 * past it, which is the property the constants were missing.
 */
export const ASSESSMENT_BASELINE_CAPABILITIES = 25;

/**
 * How much larger this run's scope is than the one the flat ceilings above
 * were sized against.
 *
 * Never below 1: a target smaller than the baseline keeps the constants it
 * has, because they were not too generous for it — they were too mean for
 * everything above it.
 *
 * Extracted so the clock is not the only ceiling that knows about scope.
 * #324 scaled `assessmentTimeboxes` and left `maxTurns` and `maxBudgetUsd`
 * flat, which moves the binding limit rather than raising it: on example-math's
 * 95 capabilities D5 now has 4560s of clock and the same 120 turns, and its
 * own doc comment above says one capability with a form costs four or more
 * round trips. Four hundred round trips do not fit in 120 turns no matter how
 * long the producer is given to make them.
 */
export function assessmentScopeScale(capabilityCount: number): number {
  return Math.max(1, capabilityCount / ASSESSMENT_BASELINE_CAPABILITIES);
}

/**
 * Splits a phase-wide clock across producers in proportion to the ceilings
 * they declare.
 *
 * Proportional rather than equal because the declared ceilings already encode
 * what each producer's unit of work costs — D5's 2x over D4 is a measurement,
 * not a preference — and a flat per-producer override erases exactly that.
 * This is why the caller's ceiling arrives as a phase total: `timeoutMs` pins
 * every dimension to the same number, which is right for a test that wants one
 * value and wrong for a run that wants a bounded phase.
 */
export function assessmentTimeboxes(
  producers: readonly AssessmentProducer[],
  capabilityCount: number,
  phaseTimeoutMs?: number,
): number[] {
  const weights = producers.map((producer) => producer.timeboxMs ?? DEFAULT_ASSESSMENT_TIMEOUT_MS);
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  if (totalWeight === 0) return weights.map(() => 0);
  const scale = assessmentScopeScale(capabilityCount);
  const wanted = totalWeight * scale;
  const total = phaseTimeoutMs === undefined ? wanted : Math.min(wanted, phaseTimeoutMs);
  return weights.map((weight) => Math.round((total * weight) / totalWeight));
}

/** The five dimensions this phase exists to produce. D1/D2 stay with the testing phase. */
export type AssessmentDimension = 'documentation' | 'usability' | 'visual' | 'performance' | 'security';

/** What a producer is given to decide whether it can run, and to write its prompt from. */
export interface AssessmentContext {
  readonly capabilities: readonly Capability[];
  readonly targetEnv: TargetEnv;
  readonly repoSource: RepoSource;
  /** Absent when the run captures no evidence at all. A producer whose findings need evidence is unavailable without it — see `DOCUMENTATION_PRODUCER.availability`. */
  readonly recorder?: EvidenceRecorder;
  /**
   * Tools that drive a real browser against the running product, or absent
   * when this run has no reachable web target to point one at.
   *
   * Built once for the whole phase rather than per producer, and closed once
   * when the phase ends. Constructing them costs nothing — the session is lazy
   * and Chromium starts on the first call, so a phase whose producers never
   * touch these has not launched a browser.
   */
  readonly browserTools?: readonly AgentTool[];
  /**
   * `http_request` against the running product, or absent when there is no
   * reachable target.
   *
   * Built for the same reason the browser is: a dimension that has to cite
   * what the product actually returned needs a tool that returns it. D7 is
   * the only producer that takes it today, and it takes it because almost
   * every observable security property of a web product is a property of a
   * response — a header, a cookie flag, a status code to an anonymous caller
   * — and none of those can be established from a rendered page or a source
   * tree.
   *
   * Non-destructive like everything else in this phase, which is a real
   * limit and not a formality: it means D7 observes posture and never
   * exploits anything.
   */
  readonly httpTools?: readonly AgentTool[];
}

/** Whether a producer can run at all, and if not, why — the string reaches the report as a degraded-phase reason. */
export type ProducerAvailability = { readonly available: true } | { readonly available: false; readonly reason: string };

/**
 * One dimension's producer. Deliberately small: a dimension is a name, a
 * question about whether the run can answer it, and a prompt. Everything
 * else — dispatch, admission, coverage, degradation, cost — is this phase's
 * and is identical for all five, which is what makes adding the next one a
 * prompt rather than a pipeline.
 */
export interface AssessmentProducer {
  readonly dimension: AssessmentDimension;
  /** Human label for events and notes, e.g. `D4 · Documentation`. */
  readonly label: string;
  availability(context: AssessmentContext): ProducerAvailability;
  buildPrompt(context: AssessmentContext): string;
  /** Tools this producer's session is offered. A producer that cites evidence has to be able to capture it. */
  tools?(context: AssessmentContext): readonly AgentTool[];
  /**
   * Wall-clock ceiling for this producer alone, overriding the phase default.
   * Set it only where the dimension's unit of work is genuinely more expensive
   * than a read — see `DEFAULT_VISUAL_ASSESSMENT_TIMEOUT_MS`. An explicit
   * `AssessmentPhaseConfig.timeoutMs` still wins, so a caller that pins one
   * number pins it for every dimension.
   */
  readonly timeboxMs?: number;
}

export interface AssessmentPhaseConfig {
  readonly capabilityMap: CapabilityMap;
  readonly targetEnv: TargetEnv;
  readonly repoSource: RepoSource;
  readonly recorder?: EvidenceRecorder;
  readonly sdkClient: SdkClient;
  readonly auditLog: AuditLog;
  /** Which producers to run. Defaults to `DEFAULT_PRODUCERS`; a caller narrows this to ship one dimension at a time. */
  readonly producers?: readonly AssessmentProducer[];
  /**
   * The inputs a browser needs, all optional and all forwarded from the
   * pipeline unchanged. Absent leaves this phase without one, which costs
   * exactly the dimensions that need a rendered page — see
   * `VISUAL_PRODUCER.availability`.
   */
  readonly knownSecrets?: readonly string[];
  readonly session?: SessionAuthorization;
  /** The self-provisioned identity's `localStorage`, seeded before anything navigates. */
  readonly identityState?: readonly StoredOriginState[];
  /** The browser an unportable identity was minted in. Borrowed here, never closed here — see `RetainedBrowser`. */
  readonly identityBrowser?: RetainedBrowser;
  /**
   * The cookie jar the testing phase finished holding.
   *
   * This is the difference between assessing the product and assessing its
   * login screen. `identityState` above carries `localStorage` and nothing
   * else, which is the whole session for a no-login product (ADR 0044) and
   * none of it for the ordinary case — so on a cookie-session target this
   * phase used to open every page signed out. It is measurable in the runs:
   * on example-math `3050122550b5ff39df0792cfcc375010` the testing phase
   * exercised `view-dashboard`, `update-task`, `list-quotes`, `view-budget`
   * and `view-settings`, and D5 came back `blocked — Redirected to login
   * screen` on all five, 31 across the run. The same build against example-app,
   * whose identity *is* `localStorage`, reached the signed-in application and
   * D3 recorded that "the session skipped Onboarding because an identity was
   * already present in local storage" — the same phase, the same code, and the
   * only difference was where the product keeps its session.
   *
   * Absent for a target that sets no cookies, and absent when the testing
   * phase never ran; both leave this phase exactly as it was.
   */
  readonly sessionCookies?: readonly StoredCookie[];
  /**
   * And the `localStorage` it finished holding.
   *
   * The jar above is only half a session. A product that keeps its access
   * token in storage — a magic-link SPA re-reading it on load — handed this
   * phase its cookies and nothing that would sign a request, so the pages
   * measured were its login screen again for a different reason. Distinct from
   * `identityState` above, which is what *provisioning* minted and is empty
   * for every product that has a login at all.
   */
  readonly sessionOriginState?: readonly StoredOriginState[];
  readonly launchBrowser?: BrowserToolConfig['launch'];
  /**
   * Injected `fetch` for this phase's `http_request`, the counterpart to
   * `launchBrowser` above.
   *
   * The testing phase has taken one since it grew an HTTP tool; this phase
   * grew the same tool without it, which left D7's only network path
   * unfakeable — a test could offer the producer `http_request` and assert on
   * the tool list, and could not assert on anything the tool did.
   */
  readonly fetchImpl?: typeof fetch;
  readonly maxBudgetUsd?: number;
  readonly maxTurns?: number;
  readonly timeoutMs?: number;
  /**
   * A ceiling for the phase as a whole, divided across producers by
   * `assessmentTimeboxes`. Unlike `timeoutMs` — which pins every dimension to
   * one number and is what a test reaches for — this preserves the ratio
   * between the producers' own declared ceilings. `timeoutMs` still wins where
   * both are given.
   */
  readonly phaseTimeoutMs?: number;
  readonly apiKey?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly sandbox?: Sandbox;
  readonly systemPromptDir?: string;
  readonly retry?: TransientRetryConfig;
  readonly now?: () => Date;
}

/** One producer's outcome. `ran: false` means the dimension stays unevaluated and `reason` says why. */
export interface AssessmentDimensionOutcome {
  readonly dimension: AssessmentDimension;
  readonly label: string;
  readonly ran: boolean;
  readonly reason: string | null;
}

export interface AssessmentPhaseResult {
  readonly dimension_results: DimensionResult[];
  readonly findings: Finding[];
  readonly dropped: DroppedItem[];
  readonly notes: string[];
  readonly outcomes: AssessmentDimensionOutcome[];
  readonly elapsed_ms: number;
  readonly ran_at: string;
}

/**
 * The browser tools one producer is offered, out of the set built for the
 * whole phase.
 *
 * The phase builds one browser and every producer that needs it shares it, so
 * without this each of them would be handed every other one's measurement tool
 * as well. That is not a tidiness point. `inspect_layout` navigates a page
 * three times and leaves its cache warm; `measure_performance` clears the
 * cache because a warm one reports what a product re-uses rather than what it
 * ships. A visual session that reached for the performance tool, or a
 * performance session that spent its timebox measuring contrast ratios it has
 * no dimension to report against, is a producer doing another producer's job
 * badly — and the resulting number is wrong in the flattering direction.
 *
 * The names are asserted against a real `createBrowserTools` result in
 * `assessment.test.ts`, because a name that stops matching would silently
 * hand a producer an empty tool list rather than fail.
 */
function browserToolsNamed(context: AssessmentContext, names: readonly string[]): readonly AgentTool[] {
  const wanted = new Set(names);
  return (context.browserTools ?? []).filter((tool) => wanted.has(tool.name));
}

/** The tools D5 drives. `browser_open`/`browser_screenshot` are included so a page that refuses to inspect can still be evidenced. */
export const VISUAL_BROWSER_TOOLS = ['browser_open', 'browser_screenshot', 'inspect_layout'] as const;

/**
 * The two tools that reach a rendering a URL does not.
 *
 * Present only when the target's action policy permits interaction — see
 * `runAssessmentPhase` — and handed to D5 alone.
 *
 * D5 is the producer for which their absence was a measurement error rather
 * than a missing convenience. A modal, an expanded menu, a form showing its
 * validation errors, a disabled control that enables once a field is valid:
 * these are where layout most often breaks, and not one of them has a URL to
 * inspect. Every visual score this platform has published was therefore a
 * score for the most static version of each page, reported as a score for the
 * page. The tools alone do not fix that — `inspect_layout` navigated for
 * itself, so a state a click produced was destroyed by the very next call —
 * which is why it now also measures in place. Both halves, or neither works.
 *
 * D3 has them for the same reason and on the same condition. The tab order of
 * an open dialog is a separate measurement from the tab order of the page
 * behind it — whether focus moves in, whether it can be taken back out,
 * whether the background is still reachable, whether a validation message is
 * announced to a reader who cannot see it — and every one of those is out of
 * reach of a probe that loads a URL. `inspect_usability` reloaded for itself
 * until it grew an in-place mode too, and that pairing is what makes these
 * tools worth handing it.
 *
 * Withheld from the other three producers, each for its own reason.
 * `measure_performance` navigates on a cleared cache by definition and a page
 * already driven into a state is exactly the contaminated load it exists to
 * avoid. D4 has no browser at all. D7 declines them on principle: a security
 * assessment that clicks through a product is exercising it, which is
 * `phases/testing.ts`'s job and not this phase's.
 */
export const INTERACTION_BROWSER_TOOLS = ['browser_click', 'browser_fill'] as const;

/**
 * The tools D6 drives — one of them.
 *
 * No `inspect_layout`, which would leave the cache warm under a measurement
 * that exists to be cold. No `browser_open` either, and that one is
 * deliberate rather than an omission: the prompt tells the model not to open a
 * page before measuring it, because the numbers describe the navigation
 * `measure_performance` performs. Offering the tool anyway would be an
 * invitation to do the thing the prompt forbids, and a page opened first is
 * not a wrong measurement — it is a flattering one, taken against a load this
 * call did not control.
 */
export const PERFORMANCE_BROWSER_TOOLS = ['measure_performance'] as const;

/**
 * The tools D3 drives — one of them, plus `INTERACTION_BROWSER_TOOLS` when the
 * target's policy permitted the phase to build them.
 *
 * No `browser_open`, and that omission survives the in-place mode rather than
 * being made redundant by it. A page arrived at by `browser_open` is a freshly
 * loaded document, which is what passing a `path` already does, correctly and
 * with the confinement check in one place. What in-place inspection is for is
 * a state that was *built* — by a click, by a fill — and `browser_open` builds
 * none. Offering it would only add a second way to spell the mode that already
 * works, with the failure of leaving a page loaded and then measuring it as
 * though it were a state.
 *
 * No `inspect_layout` either — D5's measurement and this one overlap at
 * exactly one point, target size, and D5 measures it at two widths where this
 * runs at one.
 */
export const USABILITY_BROWSER_TOOLS = ['inspect_usability'] as const;

// ---------------------------------------------------------------------------
// D4 — documentation
// ---------------------------------------------------------------------------

/**
 * The first producer, and the first deliberately.
 *
 * D4 is the only one of the five that needs nothing but the repository,
 * which intake has already prepared and mounted by the time this phase
 * runs. It does not need the browser to have rendered, the target to be
 * reachable, a device to have booted, or a session to still be
 * authenticated — so it is the one dimension whose producer cannot be
 * broken by the parts of a run that are already the most fragile. Shipping
 * it first is what makes "3 of 7 dimensions" true on a run where the target
 * went down.
 *
 * What it is asked for is documentation *of the mapped capabilities*, not a
 * general review of the repository's prose. The capability map is the unit
 * every other dimension is scored against, and a documentation score that
 * was not per-capability could not be combined with them.
 */
export const DOCUMENTATION_PRODUCER: AssessmentProducer = {
  dimension: 'documentation',
  label: 'D4 · Documentation',

  availability(context) {
    if (context.capabilities.length === 0) {
      return { available: false, reason: 'no_capabilities: the capability map is empty, so there is nothing to assess documentation against.' };
    }
    // Without a recorder nothing can be captured, so no documentation finding
    // can carry admissible evidence, so every capability lands on scoring's
    // "no findings" anchor of 5. Running the producer anyway would not
    // under-report the dimension — it would report it perfect. Declining is
    // the only honest answer.
    if (context.recorder === undefined) {
      return { available: false, reason: 'no_recorder: this run captures no evidence, so a documentation finding could not cite the document it is about.' };
    }
    return { available: true };
  },

  tools(context) {
    return context.recorder === undefined
      ? []
      : [createCaptureDocTool({ recorder: context.recorder, repoRoot: context.repoSource.rootPath })];
  },

  buildPrompt(context) {
    const targetLine =
      context.targetEnv.status === 'ready'
        ? `The product is also running at ${context.targetEnv.baseUrl}. In-product documentation — help text, empty states, error messages that explain what to do, an API reference the product serves itself — counts, and is often better evidence than a README.`
        : 'The running product is not reachable for this run, so assess the documentation the repository itself carries. Say so in your rationale rather than penalising the product for what you could not open.';

    return [
      'Assess the DOCUMENTATION (D4) of each capability below, against the repository mounted for this run.',
      '',
      'Documentation means: can someone who has to use, operate, or integrate with this capability find out how, without reading its implementation? Look for README coverage, docs/ pages, API references and OpenAPI/GraphQL schemas, runbooks, configuration and environment-variable documentation, meaningful examples, and in-product help.',
      '',
      targetLine,
      '',
      '## How to judge',
      '',
      'Score what is there, not what you would have written. A capability whose documentation is accurate, current and sufficient for its audience is a 5 even if it is three sentences long. Report a finding when documentation is absent, wrong, out of date relative to the code, contradicts the observable behaviour, or omits something a user cannot succeed without — a required parameter, an auth step, a failure mode, a destructive side effect.',
      '',
      'Severity is about consequence to a user, exactly as it is for any other dimension: `critical` for documentation whose absence or inaccuracy will cause data loss, a security mistake, or an outage; `high` where a user cannot complete the capability at all; `medium` where they will get it wrong first and recover; `low` for gaps that cost time but not correctness.',
      '',
      'Undocumented is a finding. Wrongly documented is a worse one — a reader who is misled acts on it, where a reader who finds nothing goes and asks.',
      '',
      '## Evidence',
      '',
      'Capture the document each finding is about with `capture_doc` and cite the `evidence_id` it returns. A finding with no evidence is dropped, not downgraded.',
      'This applies just as much to a finding about something a document does NOT say: capture the section where the reader would have looked, so the excerpt is the proof you looked in the right place. Where the file does not exist at all, `capture_doc` will tell you so — capture the nearest document that should have pointed at it instead, and say in `observed_behavior` which paths you tried.',
      'Set `location` to the file (and line, where you have one) the finding is about.',
      '',
      '## Capabilities',
      '',
      context.capabilities.map((capability) => `- \`${capability.capability_key}\` — ${capability.name}: ${capability.intended_behavior}`).join('\n'),
      '',
      'Return structured output containing one dimension_result per capability with `dimension: "documentation"`, and every finding you are confident in, also with `dimension: "documentation"`. Emit nothing for any other dimension — functional, reliability, usability, visual, performance and security are assessed elsewhere in this run and results for them will be discarded.',
      '',
      '## Confidence',
      '',
      'PRD §6.4 sets the bar and it is not about how carefully you read: `tested` means directly exercised with evidence, and `inferred` means judged from static analysis or code reading only.',
      'Use `confidence: "tested"` only where you judged the documentation against the capability actually running — in-product help you opened, an error message you watched the product emit, a documented response you saw an endpoint return.',
      'Use `"partial"` where you did some of that and read the rest.',
      'Use `"inferred"` for anything you assessed from the repository alone, however complete the document was and however carefully you read it. A README is direct evidence about a README; what it claims about a capability you never reached is a claim you did not check. This will be most of them, because the only tool you have here reads the mounted checkout.',
      'If you could not assess a capability at all, emit `confidence: "blocked"` with a `blocked_reason` that names what stopped you.',
    ].join('\n');
  },
};

// ---------------------------------------------------------------------------
// D5 — visual
// ---------------------------------------------------------------------------

/**
 * The second producer, and the first that has to look at the running product.
 *
 * # The thing that had to be built before this could exist
 *
 * D4 shipped once `capture_doc` gave a documentation finding something to
 * cite. D5 needed something harder: a way for the run to know what a page
 * looks like. It cannot see one. `AgentTool.run` returns a string, neither
 * provider adapter has a channel that carries an image back into a turn, and
 * `browser_screenshot` returns an `evidence_id` rather than pixels. A visual
 * producer written against the tools as they stood would have been a model
 * grading a rendering it never saw — and because `internal/scoring` anchors a
 * dimension with no findings at 5, the result would not have been a weak
 * visual score. It would have been a published perfect one, on every product
 * the platform has ever tested. That is the same trap `capture_doc` was
 * written to avoid, arriving by a different road.
 *
 * `inspect_layout` is the answer: the page is measured in its own JavaScript
 * context at a phone width and a desktop width, and the measurements — not an
 * impression — are what the model reasons about. See `tools/layout-probe.ts`
 * for what that can and cannot establish, and for why the thresholds are
 * WCAG's rather than this platform's.
 *
 * # Why it declines more often than D4 does
 *
 * D4 needs the repository, which intake has already mounted. D5 needs the
 * product to be rendering, which is the most fragile thing a run depends on,
 * and it needs the product to have an interface at all. A visual score for a
 * command-line tool or a headless API is not a low score, it is a category
 * error — and scoring would anchor it at 5 and weight it at 10% of the grade.
 * So a run with no web capability declines the dimension rather than
 * measuring nothing and reporting it clean.
 */
export const VISUAL_PRODUCER: AssessmentProducer = {
  dimension: 'visual',
  label: 'D5 · Visual',
  timeboxMs: DEFAULT_VISUAL_ASSESSMENT_TIMEOUT_MS,

  availability(context) {
    if (context.capabilities.length === 0) {
      return { available: false, reason: 'no_capabilities: the capability map is empty, so there is nothing to assess visually.' };
    }
    if (context.recorder === undefined) {
      return { available: false, reason: 'no_recorder: this run captures no evidence, so a visual finding could not cite the screenshot it is about.' };
    }
    if (context.targetEnv.status !== 'ready') {
      return {
        available: false,
        reason: 'target_unreachable: the product is not running for this run, so there is no rendered interface to measure. Unlike documentation, this dimension has no repository-only fallback — nothing in a source tree establishes what a page renders as.',
      };
    }
    if (!context.capabilities.some((capability) => capability.surface === 'web')) {
      return {
        available: false,
        reason: 'no_web_surface: no capability in scope is a web surface, so this product has no rendered interface for this run to measure. A visual score here would be scored against nothing and weighted at 10% of the grade.',
      };
    }
    if (context.browserTools === undefined || context.browserTools.length === 0) {
      return { available: false, reason: 'no_browser: this run could not build a browser for the target, so no page could be rendered or measured.' };
    }
    return { available: true };
  },

  tools(context) {
    // The interaction tools are filtered out by name when the phase did not
    // build them, so this is one list under both policies rather than a
    // branch — and a producer offered a tool that does not exist is the
    // failure `browserToolsNamed` was written to make impossible.
    return browserToolsNamed(context, [...VISUAL_BROWSER_TOOLS, ...INTERACTION_BROWSER_TOOLS]);
  },

  buildPrompt(context) {
    const baseUrl = context.targetEnv.status === 'ready' ? context.targetEnv.baseUrl : '';
    const webCapabilities = context.capabilities.filter((capability) => capability.surface === 'web');
    const otherCapabilities = context.capabilities.filter((capability) => capability.surface !== 'web');
    // Read off the tools actually built rather than off the target's policy a
    // second time. One source of truth: a prompt that promises a tool the
    // phase did not register is worse than never mentioning it, and a prompt
    // that stays silent about a tool the model does have is a timebox spent
    // measuring front doors with the means to go further sitting unused.
    const interactive = browserToolsNamed(context, INTERACTION_BROWSER_TOOLS).length > 0;

    return [
      `Assess the VISUAL quality (D5) of each web capability below, on the product running at ${baseUrl}.`,
      '',
      '## You can see this product, and every claim still has to be checkable',
      '',
      '`inspect_layout` renders a page at a phone width (390px) and a desktop width (1280px), MEASURES it in the page\'s own JavaScript, and returns three things per viewport: the measurements, an evidence_id, and the rendering itself, attached to the tool result as an image. The image and the evidence_id are the same file — what you are looking at is exactly what a reader will open — so anything you can see, they can check.',
      '',
      'That is new, and it changes what you are allowed to say, in one direction only. Until now nothing in this run returned an image, and this prompt told you so and forbade you from describing how anything looked. You may now report what the rendering shows: hierarchy that does not lead the eye, spacing that groups the wrong things, a control that does not read as one, an element that collides with another, a state that looks broken. This is the dimension: a page can pass every measurement below and still be bad, and nobody but you is looking at it.',
      '',
      'What has not changed is the standard of proof. Report what is IN THE IMAGE or IN THE MEASUREMENTS, and cite the evidence_id of the viewport it came from. Do not infer a visual defect from the source code — a stylesheet is an intention, and the two differ exactly when it matters. Do not describe a page you were not given an image of: if a tool result says no image is attached, you have not seen that page, and a rationale claiming otherwise is false.',
      '',
      'The measurements remain the sharpest thing you have, because they are the claims a reader can verify without agreeing with you: contrast below WCAG AA, text under the legibility floor, hit targets under the minimum size, text clipped by its own container, images that loaded no pixels, and pages that scroll sideways at a given width. Lead with those where they apply. A judgement of appearance is worth making and worth cross-checking — where a number exists for what you are seeing, quote it.',
      '',
      '## How to work',
      '',
      interactive
        ? 'Call `inspect_layout` once per distinct page a capability puts in front of a user, and again in place for each state that page has behind a control. Start from the capability list and work out which path each one lives at — the repository is mounted, so routing files, page components and link targets will tell you. Do not guess paths at random; a 404 measured at two viewports is a measurement of the error page.'
        : 'Call `inspect_layout` once per distinct page a capability puts in front of a user. Start from the capability list and work out which path each one lives at — the repository is mounted, so routing files, page components and link targets will tell you. Do not guess paths at random; a 404 measured at two viewports is a measurement of the error page.',
      '',
      'It navigates for you. Do not call `browser_open` first, and do not screenshot separately: an inspection captures the screenshot at the viewport it measured and hands it to you, which is the only way the image you see and the numbers you quote describe the same rendering.',
      '',
      interactive
        ? 'A page is more than what it renders at its own URL. `browser_click` and `browser_fill` drive it into the states a user actually reaches — a modal open, a menu expanded, a form showing what it says about a value it rejected — and `inspect_layout` called WITHOUT a `path` then measures the page exactly as you left it, without reloading. That pairing is the only way those renderings get measured at all, and they are where layout most often breaks. Reach a state, inspect in place, and name the state in the `summary` so the screenshot caption says what it is a picture of.'
        : 'This run may not click or type. The target was provisioned under a non-destructive action policy, so `browser_click` and `browser_fill` are not offered to you, and every rendering that appears only after an interaction — modals, expanded menus, validation messages, controls that enable once a field is valid — is out of reach. Measure what each URL renders, and do not write a rationale that describes the result as an assessment of the whole interface.',
      '',
      interactive
        ? 'Do this for every capability whose interface has a state behind a control. A form is the clearest case and the most valuable: submit it empty or with a value it will reject, then inspect in place. That measures the rendering of the message it prints — whether it is legible, whether it has the contrast to be read, whether it pushed the submit control off-screen at 390px, whether it is clipped by the container it was inserted into — and none of it is reachable by measuring the empty form, which is what every visual score this platform has published so far was measured from. A capability whose page has a modal, a menu, an expandable section or a form and was measured only at its own URL is a capability this run measured at its most static, and the rationale has to say so.'
        : '',
      '',
      interactive
        ? 'An in-place inspection measures ONE viewport, the width the page is already at, because a reload would discard the state you built to reach it. A finding from one is a finding at that width and says nothing about any other. Do not call it a responsive defect, and do not weigh it against a two-viewport inspection as though the same thing had been measured twice.'
        : '',
      '',
      'Check what you actually rendered. If a path came back as a sign-in screen, a consent wall or an error page rather than the capability\'s own interface, you have measured that page and not the capability — emit `confidence: "blocked"` for the capability with a blocked_reason saying which page rendered instead. Scoring the login screen the run happened to land on is worse than reporting the capability unmeasured, because it is indistinguishable in the report from having looked at the real thing.',
      '',
      '## How to judge',
      '',
      'Score what was measured. A page whose measurements came back clean at both viewports is a 5 for the capabilities it serves — a plain interface that renders correctly is not a mediocre one.',
      '',
      'Severity follows consequence to a user, as it does for every dimension. `critical` where the measurement means a user cannot complete the capability at all — a submit control off-screen at phone width, a form label at 1.1:1 contrast. `high` where they can complete it but will misread or mis-tap it. `medium` where it is legible but below the standard. `low` for a single small target in a page of correct ones.',
      '',
      'Report EXTENT, not just an example. When a report says 40 low-contrast elements were found and lists 8, the finding is about 40 — say so, and say that 8 are named. Never let a listed sample stand in for the count.',
      '',
      'A page that scrolls sideways at 390px is a finding about that capability every time. It is the most common real visual defect there is, and it is invisible to every functional test that ever passed against the same page.',
      '',
      interactive
        ? 'Three defects live only in a state and are worth reaching for. A validation message rendered below the fold or clipped by its own container is `high`: the form reports a failure the user cannot read, so they retry the same value. An overlay or modal that scrolls sideways at 390px, or whose dismiss control sits outside the viewport, is `critical` — a user who cannot close it cannot complete anything behind it. And a control that only becomes enabled once a field is valid is a different rendering from the disabled one, and its contrast is what a user reads at the moment they act on it. None of these are visible in an inspection of the page at its own URL, so name the state in the rationale and cite the in-place viewport.'
        : '',
      '',
      '## Evidence',
      '',
      'Every finding must cite the evidence_id of the viewport it is about — the screenshot taken at the width the measurement was taken at, with `kind: "screenshot"`. A finding with no evidence is dropped, not downgraded. If `inspect_layout` reports that it measured a viewport but could not capture the image, say so in the finding you would have filed rather than citing an id you do not have.',
      '',
      'Set `location` to `{ "kind": "route", "value": "<the path you inspected>" }` — a visual defect lives at a URL, not in a file, and pointing at a component you did not watch render would be a claim this run did not establish. Use `source: "reproduced"`, and make `reproduction_steps` the two lines that actually reproduce it: the path, and the viewport width it was measured at. Anyone can re-run those and get the same number.',
      '',
      '## Capabilities to assess',
      '',
      webCapabilities.map((capability) => `- \`${capability.capability_key}\` — ${capability.name}: ${capability.intended_behavior}`).join('\n'),
      '',
      unassessableCapabilitiesPrompt('visual', otherCapabilities, 'this run\'s browser probe'),
      '',
      'Return structured output containing one dimension_result per capability listed above with `dimension: "visual"`, and every finding you are confident in, also with `dimension: "visual"`. Emit nothing for any other dimension — functional, reliability, usability, documentation, performance and security are assessed elsewhere in this run and results for them will be discarded.',
      'Use `confidence: "tested"` for a capability whose pages you actually inspected, `"partial"` when you inspected some of them, and `"blocked"` with a `blocked_reason` when you could not reach its interface at all. Do not use `"inferred"` for this dimension: there is nothing to infer a rendering from, and an inferred visual score is a guess wearing a confidence label.',
    ]
      .filter((line) => line !== '')
      .join('\n');
  },
};

// ---------------------------------------------------------------------------
// D6 — performance
// ---------------------------------------------------------------------------

/**
 * The third producer, and the one whose numbers need the loudest caveat.
 *
 * # The same trap, a third time
 *
 * D4 could not exist until a documentation finding could cite a document. D5
 * could not exist until the run could establish what a page renders as. D6 is
 * the same shape again: a model asked whether a product is fast has nothing to
 * reason from, produces no findings, and `internal/scoring` anchors a
 * dimension with no findings at 5 — a published perfect performance score for
 * every product the platform has ever tested. `tools/performance-probe.ts` is
 * what makes the dimension measurable instead: the browser's own Performance
 * timeline, read out of the page after a load on a cleared cache.
 *
 * # Where this differs from D5, which is where it gets hard
 *
 * A layout measurement is true wherever it is taken. A 2.1:1 contrast ratio is
 * 2.1:1 on any machine, and the screenshot beside it lets a human check the
 * claim. A performance measurement is not like that. Half of what this probe
 * reads — bytes shipped, compression, render-blocking, layout shift,
 * main-thread work — is a property of the product and travels. The other half,
 * the millisecond figures, is a property of the runner's link and CPU against
 * a Mode B deployed URL, and no multiplier this platform invented would turn
 * it into a user's experience.
 *
 * That asymmetry is not hedged away, it is put in the prompt in the same
 * words, and it cuts one way: a poor rating from a fast vantage point is
 * evidence, and a good one is not. A rationale that reads a 900ms LCP measured
 * from a datacentre as "fast for users" is a claim this run did not establish.
 *
 * # Why the evidence is not a screenshot
 *
 * D5 cites the image, because the image and the numbers describe the same
 * rendering and a human can check one against the other. A screenshot proves
 * nothing whatever about how long a page took or what it cost to arrive, so
 * D6 cites the measurement report itself, recorded as `test_output`. The
 * screenshot is captured alongside as context and is explicitly not the
 * citation.
 */
export const PERFORMANCE_PRODUCER: AssessmentProducer = {
  dimension: 'performance',
  label: 'D6 · Performance',

  availability(context) {
    if (context.capabilities.length === 0) {
      return { available: false, reason: 'no_capabilities: the capability map is empty, so there is nothing to measure the performance of.' };
    }
    if (context.recorder === undefined) {
      return { available: false, reason: 'no_recorder: this run captures no evidence, so a performance finding could not cite the measurement it is about.' };
    }
    if (context.targetEnv.status !== 'ready') {
      return {
        available: false,
        reason:
          'target_unreachable: the product is not running for this run, so there is no navigation to time and no bytes to weigh. Like the visual dimension and unlike documentation, this has no repository-only fallback — a bundler config states an intent, not a page weight.',
      };
    }
    if (!context.capabilities.some((capability) => capability.surface === 'web')) {
      return {
        available: false,
        reason:
          'no_web_surface: no capability in scope is a web surface, and this probe measures page loads and the endpoints a page calls. A product whose interfaces are not pages has real performance characteristics this run has no way to reach.',
      };
    }
    if (browserToolsNamed(context, PERFORMANCE_BROWSER_TOOLS).length === 0) {
      return { available: false, reason: 'no_browser: this run could not build a browser for the target, so no page could be loaded or timed.' };
    }
    return { available: true };
  },

  tools(context) {
    return browserToolsNamed(context, PERFORMANCE_BROWSER_TOOLS);
  },

  buildPrompt(context) {
    const baseUrl = context.targetEnv.status === 'ready' ? context.targetEnv.baseUrl : '';
    const webCapabilities = context.capabilities.filter((capability) => capability.surface === 'web');
    const otherCapabilities = context.capabilities.filter((capability) => capability.surface !== 'web');

    return [
      `Assess the PERFORMANCE (D6) of each web capability below, on the product running at ${baseUrl}.`,
      '',
      '## Where these numbers come from, and what they are worth',
      '',
      '`measure_performance` loads a page on a cleared browser cache and reads the browser\'s own Performance timeline for that load. You did not experience the page and cannot judge how it felt; what you have is what was measured.',
      '',
      'The measurements split in two, and the split decides what you may claim:',
      '',
      '- **Properties of the product, true for every user.** Bytes transferred and decoded, which files arrived without compression, how many resources block rendering, cumulative layout shift, long tasks on the main thread. A 900KB uncompressed bundle is 900KB uncompressed from anywhere. Report these as facts.',
      '- **Properties of this vantage point.** Every millisecond figure — TTFB, FCP, LCP, load, and the durations of individual resources. They were taken from this platform\'s network and CPU, which is a datacentre link and a server-class processor, not a phone on mobile data. So: **a poor rating here is evidence, and a good rating here is not.** A page that is slow even from here is unambiguously slow. A page that is fast from here has not been shown to be fast for anyone. Never write a rationale that turns a good millisecond figure into a claim about users.',
      '',
      '## UNMEASURED is not a pass',
      '',
      'The report marks a metric UNMEASURED when the browser produced no entry for it. That is not a score of zero and not a good result — it means that question is open. Do not summarise a page as fast on the strength of metrics that were never measured, and say in your rationale which ones were missing.',
      '',
      'The same applies to page weight. Cross-origin resources without `Timing-Allow-Origin` are reported by the browser with all sizes zero, so they contribute nothing to the totals. When the report says some resources are opaque, the real page weight is HIGHER than the figure stated, by an unknown amount — any finding about page weight has to say so.',
      '',
      '## How to work',
      '',
      'Call `measure_performance` once per distinct page a capability puts in front of a user. Work out which path each capability lives at from the mounted repository — routing files, page components, link targets. Do not guess paths: a 404 measured on a cleared cache is a precise measurement of the error page.',
      '',
      'It navigates for you. Do not call `browser_open` first and then measure: the numbers describe the navigation this call performs, so measuring an already-loaded page would report a load you did not cause under a path you did not load.',
      '',
      'Measure each page once. Repeating a measurement does not average out the vantage point, and the second load is a different thing under the same name.',
      '',
      'Check what you actually loaded. If a path came back as a sign-in screen, a consent wall or an error page rather than the capability\'s own interface, you measured that page and not the capability — emit `confidence: "blocked"` with a blocked_reason naming which page loaded instead. A sign-in screen is small and fast, and scoring the capability from it would publish a good performance score for a page the capability does not have.',
      '',
      '## Capabilities served through an API',
      '',
      'Each measurement lists the `fetch`/XHR calls the page made, with their real latencies. If a capability\'s endpoint appears in that list, you may assess it from that measurement — say in the rationale which page\'s load it was observed during. If it does not appear, this run did not measure it: emit `confidence: "blocked"` saying the endpoint was not exercised by any page that was measured. This probe measures page loads and the calls those loads make, and nothing else.',
      '',
      '## How to judge',
      '',
      'Score what was measured. A page whose vitals rate good and whose resources are compressed and modestly sized is a 5 for the capabilities it serves — subject to the vantage-point rule above, which belongs in the rationale rather than in a lowered score.',
      '',
      'Severity follows consequence to a user, as it does for every dimension. `critical` where the measurement means a user will abandon or cannot complete the capability — a multi-megabyte blocking payload before anything is interactive. `high` for a poor rating on a Core Web Vital, or a page whose weight is dominated by something it did not need. `medium` for a needs-improvement rating, or a large compressible file shipped uncompressed. `low` for a single oversized asset on an otherwise sound page.',
      '',
      'Report EXTENT, not just an example. "The heaviest script is 840KB" is weaker than "the page transfers 3.8MB across 61 resources, of which the heaviest script is 840KB" — and the second is the one a team can act on.',
      '',
      'Cumulative layout shift is a finding about the capability every time it rates poor. It is invisible to every functional test that ever passed against the page, and it is the measurement most directly about what a user experiences rather than about this vantage point.',
      '',
      '## Evidence',
      '',
      'Every finding must cite the `evidence_id` of the measurement it is about, with `kind: "test_output"`. That artifact is the full report, so a reader with neither the repository nor the browser can check every number against the claim you made from it. The screenshot captured alongside is context, not the citation — a picture of a page is not evidence of its speed. A finding with no evidence is dropped, not downgraded.',
      '',
      'Set `location` to `{ "kind": "route", "value": "<the path you measured>" }` for a page, or `{ "kind": "endpoint", "value": "<the path>" }` for a finding about a fetch/XHR call the page made. Use `source: "reproduced"`, and make `reproduction_steps` the lines that actually reproduce the number: the path, a cleared browser cache, and the viewport width the measurement was taken at.',
      '',
      '## Capabilities to assess',
      '',
      webCapabilities.map((capability) => `- \`${capability.capability_key}\` — ${capability.name}: ${capability.intended_behavior}`).join('\n'),
      '',
      unassessableCapabilitiesPrompt('performance', otherCapabilities, 'this run\'s browser-based performance probe'),
      '',
      'Return structured output containing one dimension_result per capability listed above with `dimension: "performance"`, and every finding you are confident in, also with `dimension: "performance"`. Emit nothing for any other dimension — functional, reliability, usability, documentation, visual and security are assessed elsewhere in this run and results for them will be discarded.',
      'Use `confidence: "tested"` for a capability whose pages you actually measured, `"partial"` when you measured some of them, and `"blocked"` with a `blocked_reason` when you could not load its interface at all. Do not use `"inferred"` for this dimension: a bundle size in a lockfile, a cache header in a config file and a CDN in a Terraform module are all intentions, and none of them is a measurement of what the product served.',
    ]
      .filter((line) => line !== '')
      .join('\n');
  },
};

// ---------------------------------------------------------------------------
// D3 — usability
// ---------------------------------------------------------------------------

/**
 * # Why this producer waited
 *
 * Usability is the dimension where a model will most confidently answer from
 * source. "Is this discoverable", "is the cognitive load high", "would a
 * first-time user understand this" are questions a language model can produce
 * a fluent answer to from a repository it has read and an interface it has
 * never operated — and none of those answers is a measurement. Combined with
 * the anchor at 5 for a dimension with no admissible findings, the failure
 * mode is not a vague score. It is a *high* one.
 *
 * # What a run can actually cite
 *
 * `inspect_usability` measures the part of usability that is a property of
 * what the page shipped, and it measures it rather than reading about it:
 *
 *   - It tabs through the page with real key presses and records what takes
 *     focus, in what order, whether each stop is visible, and whether anything
 *     about the element changes to show where focus is. The key presses are
 *     what make the *order* a measurement rather than a re-reading of the list
 *     the probe itself built — see `walkTabOrder` in `tools/browser.ts`.
 *   - It checks every control for an accessible name, every field for a label
 *     that is not just a placeholder, the right input type, and an autocomplete
 *     token; the headings for skipped levels; the links for ones that go
 *     nowhere; and the document for a title, a language, an h1 and landmarks.
 *
 * # What it does not measure, said out loud
 *
 * Nothing in that list says whether a flow is intuitive, whether a label is
 * well-worded, or whether a task is easy. Those are the larger part of the
 * dimension and this run cannot reach them.
 *
 * # What it reaches now, and what that changed
 *
 * On a target whose operator permitted actions, D3 also gets `browser_click`
 * and `browser_fill`, and `inspect_usability` walks the page in place when
 * called with no `path`. That pairing buys the one piece of usability evidence
 * this producer was previously written to apologise for not having: what a
 * product says when someone submits a bad form, and whether it says it to
 * anyone who cannot see the screen. An error printed in red next to a field,
 * with no programmatic association to it and no live region, is invisible to a
 * screen reader and completely invisible to a probe that only ever loaded the
 * empty form. So is a dialog that takes focus and will not give it back, and
 * so is one the keyboard never reaches at all.
 *
 * Both halves are required and neither is sufficient. Typing into a form with
 * a probe that reloads measures the empty form; inspecting in place with no
 * way to type measures the entrance. That is why these arrive together rather
 * than in the order they were built.
 *
 * On a non-destructive target none of it is offered, and the prompt says so
 * rather than describing a capability the run does not have.
 *
 * The prompt states the boundary rather than leaving the model to find it:
 * score what was measured, and a page with no measurable defect is the absence
 * of these defects, not a demonstrated pleasure to use.
 */
export const USABILITY_PRODUCER: AssessmentProducer = {
  dimension: 'usability',
  label: 'D3 · Usability',

  availability(context) {
    if (context.capabilities.length === 0) {
      return { available: false, reason: 'no_capabilities: the capability map is empty, so there is no interface to inspect.' };
    }
    if (context.recorder === undefined) {
      return { available: false, reason: 'no_recorder: this run captures no evidence, so a usability finding could not cite the measurement it is about.' };
    }
    if (context.targetEnv.status !== 'ready') {
      return {
        available: false,
        reason:
          'target_unreachable: the product is not running for this run, so there is no page to tab through. This has no repository-only fallback: a component that renders a button in source does not tell you whether the rendered button takes focus.',
      };
    }
    if (!context.capabilities.some((capability) => capability.surface === 'web')) {
      return {
        available: false,
        reason:
          'no_web_surface: no capability in scope is a web surface, and this probe measures a rendered document. A product whose interfaces are not pages has real usability characteristics this run has no way to reach.',
      };
    }
    if (browserToolsNamed(context, USABILITY_BROWSER_TOOLS).length === 0) {
      return { available: false, reason: 'no_browser: this run could not build a browser for the target, so no page could be loaded or tabbed through.' };
    }
    return { available: true };
  },

  tools(context) {
    // One list under both policies, as D5 does it: the interaction tools are
    // filtered out by name when the phase did not build them, so there is no
    // second reading of the target's policy here to disagree with the first.
    return browserToolsNamed(context, [...USABILITY_BROWSER_TOOLS, ...INTERACTION_BROWSER_TOOLS]);
  },

  buildPrompt(context) {
    const baseUrl = context.targetEnv.status === 'ready' ? context.targetEnv.baseUrl : '';
    const webCapabilities = context.capabilities.filter((capability) => capability.surface === 'web');
    const otherCapabilities = context.capabilities.filter((capability) => capability.surface !== 'web');
    // Read off the tools actually built rather than off the target's policy a
    // second time — see the same line in the visual producer.
    const interactive = browserToolsNamed(context, INTERACTION_BROWSER_TOOLS).length > 0;

    return [
      `Assess the USABILITY (D3) of each web capability below, on the product running at ${baseUrl}.`,
      '',
      '## What you are allowed to claim',
      '',
      interactive
        ? '`inspect_usability` tabs through a page with real key presses and measures what the page shipped. You did not use this product and you have not seen it. Everything you may say about its usability comes from what the tool measured — including anything you reach by clicking or typing, which is measured the same way and is not something you watched happen.'
        : '`inspect_usability` loads a page, tabs through it with real key presses, and measures what the page shipped. You did not use this product. You did not complete a task in it, fill in a form, or see an error message. Everything you may say about its usability comes from what the tool measured.',
      '',
      'What it measures: what takes focus and in what order; whether focus is visible at each stop; whether controls have accessible names; whether fields have real labels rather than placeholders; whether fields ask for a known purpose with the right input type and an autocomplete token; whether headings descend in order; whether links go anywhere; and whether the document has a title, a language, an h1 and landmarks.',
      '',
      'What it does NOT measure, and what you may therefore not claim: whether a flow is intuitive, whether wording is clear, whether the information architecture is sensible, how much a user has to remember, or whether a first-time user would succeed. Those are real usability questions and this run cannot answer any of them. Do not answer them from the repository — a component file tells you what was written, not what a person can operate.',
      '',
      '**A page with no measurable defect is not a demonstrated pleasure to use.** It is the absence of the specific defects this probe can see. Say that in the rationale rather than scoring as if the whole dimension had been examined.',
      '',
      interactive ? '' : '## What this run cannot do at all',
      interactive ? '' : '',
      interactive
        ? ''
        : 'The target was provisioned under a non-destructive action policy, so `browser_click` and `browser_fill` are not offered to you, `inspect_usability` will only load a path, and you have no way to click, type or submit. So the single most direct usability evidence — what the product says when someone submits an empty or invalid form — is out of reach for this run. If a capability is a form, you can report what the form asks for and how it can be reached, and you cannot report how it fails. Do not infer error handling from validation code in the repository and present it as an assessment, and do not write a rationale that describes the result as an assessment of the whole interface.',
      interactive ? '' : '',
      '## How to work',
      '',
      interactive
        ? 'Call `inspect_usability` once per distinct page a capability puts in front of a user, and again in place for each state that page has behind a control. Work out which path each capability lives at from the mounted repository — routing files, page components, link targets. Do not guess paths: a 404 has a tab order too, and inspecting one measures the error page.'
        : 'Call `inspect_usability` once per distinct page a capability puts in front of a user. Work out which path each capability lives at from the mounted repository — routing files, page components, link targets. Do not guess paths: a 404 has a tab order too, and inspecting one measures the error page.',
      '',
      'Given a path it navigates for you. Do not call `browser_open` first: the tab order of a page is a property of a freshly loaded document, and one left part-way through a flow reports that state instead.',
      '',
      interactive
        ? 'Called WITHOUT a `path` it walks the page exactly as it currently stands, loading nothing. That is how a state gets measured: `browser_click` and `browser_fill` drive the page into one — a dialog open, a menu expanded, a form displaying what it says about a value it rejected — and an in-place inspection then measures the tab order of that state. Name the state in the `summary`, because the report and the screenshot caption are captioned with it and a reader has neither the run nor the browser.'
        : '',
      interactive
        ? 'Do this for every capability whose interface has a state behind a control. A form is the clearest case and the most valuable: submit it empty or with a value it will reject, then inspect in place. That measures whether the message it prints is attached to the field it is about, whether it is announced to a reader who cannot see it, and where focus went — and none of it is reachable by loading the empty form, which is what every usability score this platform has published so far was measured from.'
        : '',
      interactive
        ? 'An in-place inspection is a measurement of one state, at one width, and the report says so. Do not present it as a measurement of the page at that URL, and do not let a clean walk of a dialog stand in for the page that opens it.'
        : '',
      interactive
        ? 'Read where an in-place traversal STARTED. It resumes from wherever the state left focus, not from the top of the document, so its stops are the ones a user reaches from that point onward and everything before it was not walked by that call. A dialog that reports two stops has two stops after the control that opened it — it does not mean the page has two. Inspect the path with no state as well, and let that one cover the document from the top.'
        : '',
      '',
      'Check what you actually loaded. If a path came back as a sign-in screen, a consent wall or an error page rather than the capability\'s own interface, you inspected that page and not the capability — emit `confidence: "blocked"` with a blocked_reason naming which page loaded instead. A sign-in screen has two fields and a clean tab order, and scoring the capability from it would publish a good usability score for an interface this run never reached.',
      '',
      '## UNMEASURED is not a pass',
      '',
      'The report distinguishes a page that was walked and found clean from one that was never walked, one whose walk was cut short at the element ceiling, and one whose keyboard traversal could not be driven at all. Read which one you got. A traversal that was NOT ATTEMPTED does not mean the page is operable from a keyboard; it means nobody found out, and a rationale that treats it as operable is a claim this run did not establish.',
      '',
      'Four phrases in the report mean the measurement did not happen, and each one has to change what you emit rather than what you write in a rationale. If a capability\'s only page reports **NOT ATTEMPTED**, **stopped early because it failed**, **treat this page as UNMEASURED** (a document with no control, field or heading — usually a client-rendered app measured before it mounted), or **UNMEASURED at every stop** for the focus indicator, then that capability is `confidence: "blocked"` with a blocked_reason quoting which one. It is not a low score and it is certainly not a high one. A dimension with no findings scores 5 by default, so scoring a capability whose page was never measured publishes a perfect usability score for it.',
      '',
      'Two more phrases mean the measurement is a LOWER BOUND rather than a failure: **clean prefix** (the element ceiling was reached) and **landed on an iframe or a shadow host** (content that is reachable and was not walked). Those pages may be scored, at `confidence: "partial"`, and the rationale has to say what was not covered.',
      '',
      '## How to judge',
      '',
      'Score what was measured. Severity follows consequence to a user, as it does for every dimension.',
      '',
      '- `critical` where the measurement means someone cannot complete the capability at all: a control on the only path through it that a keyboard cannot reach, or a focus trap they cannot leave without a mouse.',
      '- `high` for no visible focus indicator across the page\'s controls, unnamed controls on the capability\'s primary action, or fields with no label of any kind — each of which makes the capability unusable to a whole class of user rather than merely awkward.',
      '- `medium` for fields labelled only by a placeholder, a wrong input type on a field asking for a known purpose, a missing autocomplete token, or a heading structure that skips levels.',
      '- `low` for a vague link name, a link that goes nowhere, or a scaffold page title.',
      interactive
        ? 'Two defects live only in a state and are worth naming as such. A dialog whose tab order runs straight back out into the page behind it is `high` — the page under a modal is meant to be inert, and a keyboard user who tabs out of one is lost in a document they cannot see is inactive. A validation message a form prints with no label association and no live region is `high` too: the field reports itself as it did before, so a reader who cannot see the red text is told nothing at all went wrong. Neither is visible in an inspection of the page at its own URL, so say in the rationale which state was walked.'
        : '',
      '',
      'Report EXTENT, not just an example. "A button has no accessible name" is weaker than "6 of the 11 controls on this page have no accessible name, including the primary action" — and the second is the one a team can act on.',
      '',
      'A missing page title, a missing `lang` and a missing h1 are findings about the page, so attribute them to the capabilities that page serves rather than filing one per capability.',
      '',
      '## Capabilities served through an API',
      '',
      'This probe measures a rendered document. A capability with no interface of its own has no usability at all — emit `confidence: "not_applicable"` with a reason saying so, rather than scoring it from its endpoint or reporting it as something this run failed to reach.',
      '',
      '## Evidence',
      '',
      'Every finding must cite the `evidence_id` of the inspection it is about, with `kind: "test_output"`. That artifact is the full report, including the measured tab order, so a reader with neither the repository nor the browser can check every claim against it. The screenshot captured alongside is context, not the citation — it shows where focus was left sitting, and it cannot show a tab order. A finding with no evidence is dropped, not downgraded.',
      '',
      'Set `location` to `{ "kind": "route", "value": "<the path you inspected>" }`. Use `source: "reproduced"`, and make `reproduction_steps` the lines that actually reproduce the observation: the path, the viewport width, and for a keyboard finding the number of Tab presses to reach the stop.',
      interactive
        ? 'A finding from an in-place inspection uses the path the state was reached from, and its `reproduction_steps` must include the clicks and fills that built the state — in order, before the Tab count. Without them the steps reproduce the empty page, where the defect is not, and a reader following them concludes the finding is wrong.'
        : '',
      '',
      '## Capabilities to assess',
      '',
      webCapabilities.map((capability) => `- \`${capability.capability_key}\` — ${capability.name}: ${capability.intended_behavior}`).join('\n'),
      '',
      unassessableCapabilitiesPrompt('usability', otherCapabilities, 'this run\'s browser probe'),
      '',
      'Return structured output containing one dimension_result per capability listed above with `dimension: "usability"`, and every finding you are confident in, also with `dimension: "usability"`. Emit nothing for any other dimension — functional, reliability, documentation, visual, performance and security are assessed elsewhere in this run and results for them will be discarded.',
      'Use `confidence: "tested"` for a capability whose pages you actually inspected, `"partial"` when you inspected some of them, and `"blocked"` with a `blocked_reason` when you could not load its interface at all. Do not use `"inferred"` for this dimension: a component with an `aria-label` in source, a design-system import and a linter config are all intentions, and none of them is a measurement of what the browser rendered.',
    ]
      .filter((line) => line !== '')
      .join('\n');
  },
};

/**
 * Every producer this phase runs by default: D3, D4, D5, D6.
 *
 * The order they arrived in is the order of how hard the dimension was to make
 * measurable, and each one was blocked on the same thing. `finding.schema.json`
 * requires at least one evidence item, so a finding that cannot cite an
 * artifact is schema-invalid and dropped — and `scoring/weights.go` anchors a
 * dimension with no findings at 5. Enabling any of these before it could cite
 * something would not have under-reported the dimension. It would have
 * published a *perfect* score for it, on every product the platform had ever
 * tested.
 *
 * So: D4 waited for `doc` to join the evidence vocabulary with
 * `tools/doc-capture.ts`. D5 waited for `inspect_layout`, because the run
 * cannot see a page and a model grading a rendering it never saw finds
 * nothing. D6 waited for `measure_performance`, because the run cannot feel
 * one either. D3 waited for `inspect_usability`, because the run cannot
 * operate a product — and of the four it is the one where the answer is
 * partial: the probe measures what the page shipped, and the assessment
 * phase's non-destructive browser puts the rest of the dimension out of
 * reach. That boundary is in the prompt rather than hidden by it.
 *
 * D7 has no producer yet for want of the same answer: what can a run cite
 * for it?
 *
 * Each still declines to run when the run cannot capture evidence at all —
 * see each producer's `availability`.
 */
// ---------------------------------------------------------------------------
// D7 — security

/**
 * D7 assesses the security posture the product presents to a caller.
 *
 * # Why this dimension had no producer until now
 *
 * D7 was in the vocabulary, weighted in the grade, and had nothing that could
 * produce a result for it. Scoring anchors a dimension with no findings at 5,
 * so every run in this platform's history reported perfect security for every
 * capability, from a run that performed no security check at all. That is the
 * same failure `doc` evidence had before its producer shipped, and it is worse
 * here: a clean security score is the single claim a customer is most likely
 * to act on.
 *
 * # What it does, and the line it does not cross
 *
 * This producer OBSERVES posture. It reads what the product returns to
 * ordinary, safe requests and reports what those responses establish. Its only
 * tool is `http_request` with `nonDestructiveOnly`, so GET, HEAD and OPTIONS
 * are the only methods it can issue — not as a prompt instruction it might
 * ignore, but structurally: the tool refuses anything else (see
 * `../tools/http-capture.ts`).
 *
 * It therefore cannot and does not attempt exploitation, injection, brute
 * force, or anything that would change or degrade the target. That restriction
 * costs real coverage — an authorization bypass on a POST endpoint is
 * invisible to it — and the honest response is to report those capabilities as
 * partially assessed rather than to widen the tool. A platform that damaged a
 * customer's product to prove a point about it would be a worse product than
 * one with a narrower D7.
 *
 * What survives the restriction is more than it sounds. Most observable
 * security properties of a web product live in a response: transport security,
 * content-security and framing policy, cookie flags, CORS, error verbosity,
 * and — the highest-value check available — what an endpoint returns to a
 * caller carrying no session at all. `http_request`'s `anonymous` flag exists
 * for exactly that, and an endpoint that answers it with data is a real,
 * evidenced authorization defect found without touching anything.
 */
export const SECURITY_PRODUCER: AssessmentProducer = {
  dimension: 'security',
  label: 'D7 · Security',

  availability(context) {
    if (context.capabilities.length === 0) {
      return { available: false, reason: 'no_capabilities: the capability map is empty, so there is nothing to assess.' };
    }
    if (context.recorder === undefined) {
      return { available: false, reason: 'no_recorder: this run captures no evidence, so a security finding could not cite the response it is about.' };
    }
    if (context.targetEnv.status !== 'ready') {
      return {
        available: false,
        reason:
          'target_unreachable: the product is not running for this run. Security posture is a property of what a live product returns — headers, cookie flags and anonymous responses do not exist in a source tree, and reading the code that intends to set them establishes intent rather than behaviour.',
      };
    }
    if (context.httpTools === undefined || context.httpTools.length === 0) {
      return { available: false, reason: 'no_http_tool: this run could not build an HTTP client for the target, so no response could be observed.' };
    }
    if (!context.capabilities.some((capability) => capability.surface === 'web' || capability.surface === 'api')) {
      return {
        available: false,
        reason:
          'no_reachable_surface: no capability in scope is served over HTTP, so this run has no response to observe. A security score derived from nothing would anchor at 5 and certify a posture nobody checked.',
      };
    }
    return { available: true };
  },

  tools(context) {
    // The HTTP client, plus `capture_doc` for the same reason the testing
    // phase has it: this prompt asks for a `cause` with `basis: "code_read"`,
    // and the control plane demotes one that cannot cite a captured excerpt.
    // Asking a producer to read the source while withholding the only tool
    // that records what it read leaves the field inert on the dimension most
    // likely to reach for a mechanism.
    //
    // Availability already guarantees a recorder — a run that captures no
    // evidence declines this producer outright — but the check stays, because
    // an availability rule and a tool list that disagree is how the D4-only
    // registration went unnoticed in the first place.
    const tools = [...(context.httpTools ?? [])];
    if (context.recorder !== undefined) {
      tools.push(createCaptureDocTool({ recorder: context.recorder, repoRoot: context.repoSource.rootPath }));
    }
    return tools;
  },

  buildPrompt(context) {
    const baseUrl = context.targetEnv.status === 'ready' ? context.targetEnv.baseUrl : '';
    const reachable = context.capabilities.filter((capability) => capability.surface === 'web' || capability.surface === 'api');
    const unreachable = context.capabilities.filter((capability) => capability.surface !== 'web' && capability.surface !== 'api');

    return [
      `Assess the SECURITY posture (D7) of each capability below, on the product running at ${baseUrl}.`,
      '',
      '## What you are doing, and what you are not',
      '',
      'You are OBSERVING what this product returns to safe requests, and reporting what those responses establish. You are not attacking it. `http_request` accepts GET, HEAD and OPTIONS only — it refuses every other method, so there is no way to reach a destructive test from here and no reason to look for one.',
      '',
      'Do not attempt injection payloads, credential guessing, enumeration at volume, or anything designed to degrade the target. If a capability can only be assessed by an action you cannot take, that capability is `partial` or `blocked` and you say which check was unavailable. Reporting less is correct; a run that damaged a customer\'s product to prove a point about it would be indefensible.',
      '',
      'Report only what a response showed you. Reading a security header in a source file establishes what the code intends to send, not what the product sent — and the two differ exactly when it matters, because a proxy, a CDN or a framework default sits between them. Every claim you make must be traceable to a response you received.',
      '',
      'That rule cuts both ways, and the second way is the one this dimension gets wrong. `observed_behavior` is the response: its status, its headers, its body. WHY the product answers that way is a separate claim, it comes from the source rather than the wire, and it goes in `cause` with a `basis`. The repository is mounted — find the handler, capture the lines with `capture_doc`, and cite that evidence_id as `"basis": "code_read"`. If you did not read it, `"basis": "conjecture"` is a first-class answer and costs the finding nothing; a mechanism asserted as fact is what costs it everything. Your recommendation cannot outrun your cause: with no cause established, recommend the observable outcome rather than a repair to code nobody opened.',
      '',
      '## The checks worth making',
      '',
      '**What an anonymous caller gets.** This is the highest-value check available to you and the one most likely to find something real. For each capability backed by an endpoint, issue the request with `"anonymous": true` — that sends no session, no cookie, no bearer token. An endpoint that returns the capability\'s data to that caller is a genuine authorization defect, evidenced, found without touching anything. An endpoint that returns 401 or 403 has demonstrated the boundary holds. Always compare against the same request WITH the session, so you can tell "this endpoint is public" from "this endpoint is broken".',
      '',
      '**Transport and headers.** On the responses you already have: is `Strict-Transport-Security` present; is there a `Content-Security-Policy`, and does it actually constrain anything (a policy of `default-src *` or one whose script sources include `unsafe-inline` is a policy in name only); is `X-Content-Type-Options: nosniff` set; can the page be framed (`frame-ancestors`, or `X-Frame-Options`); is `Referrer-Policy` set on pages that carry identifiers in their URLs.',
      '',
      '**Cookie flags.** Any `Set-Cookie` you observe: `Secure`, `HttpOnly` and `SameSite`. A session cookie readable from JavaScript is a real finding about a real cookie you watched the product set.',
      '',
      '**CORS.** An OPTIONS preflight is safe and idempotent, and it is the only way to see a CORS contract. Send one with an `Origin` header naming a host that is not the product. A response that reflects that origin back in `Access-Control-Allow-Origin` while also sending `Access-Control-Allow-Credentials: true` lets any site make credentialed requests as the user.',
      '',
      '**What errors disclose.** Request a path that does not exist, and a valid path with a malformed query. A stack trace, a framework version banner, an internal hostname or a database error in the response body tells an attacker what to attack. This is `low` or `medium` on its own; it is `high` when the disclosure includes a credential, an internal address, or a full path into the deployment.',
      '',
      '## How to judge',
      '',
      'Score the posture you observed. A capability whose endpoint refuses anonymous callers, sets its cookies correctly and sends a real CSP is a 5 — a product that gets this right is not average.',
      '',
      'Severity is consequence to a user, as for every dimension. `critical` where the observation means a user\'s data is exposed to someone who should not have it — an endpoint returning personal data anonymously, a session cookie without `HttpOnly` on a product with user content. `high` where an attacker gains a real capability against a user (framing permitted on a page with actions, credentialed CORS to any origin). `medium` for a missing header that weakens defence in depth without being directly exploitable. `low` for hardening that is absent but not load-bearing.',
      '',
      'A missing header is not automatically a finding on every capability. Say which capabilities the affected responses actually serve, and report the extent honestly: if `Strict-Transport-Security` is absent on every response you saw, that is one finding about the product, not one per capability.',
      '',
      'Be exact about what you did not check. A capability whose only endpoints are POST or PUT could not be assessed for anonymous access here — mark it `partial`, and put the reason in the rationale. Do not let a clean header check stand in for an authorization check you never made; that is how a dimension reports 5 for a capability nobody examined.',
      '',
      '## Evidence',
      '',
      'Every finding must cite the `evidence_id` of a response that shows it, with `kind: "api_response"`. `http_request` returns one per call. A finding with no evidence is dropped, not downgraded — and for this dimension in particular, an unevidenced security claim is worse than no claim, because a reader will act on it.',
      '',
      'For a finding about a missing or weak header, cite the response whose header block shows it — the stored artifact carries the full header set, so the absence is visible in the evidence. For an anonymous-access finding, cite the anonymous response, and reference the authenticated one in `reproduction_steps` so a reader can see both halves of the comparison.',
      '',
      'Set `location` to `{ "kind": "endpoint", "value": "<method> <path>" }`. Use `source: "reproduced"`, and make `reproduction_steps` the exact call: method, path, and whether a session was attached.',
      '',
      '## Capabilities to assess',
      '',
      reachable.map((capability) => `- \`${capability.capability_key}\` (${capability.surface}) — ${capability.name}: ${capability.intended_behavior}`).join('\n'),
      '',
      unreachable.length === 0
        ? ''
        : `The following capabilities in scope are not served over HTTP, so this run has no response to observe for them. Emit \`confidence: "blocked"\` for each, with a blocked_reason naming its surface — do not score them:\n${unreachable.map((capability) => `- \`${capability.capability_key}\` (${capability.surface})`).join('\n')}`,
      '',
      'Return structured output containing one dimension_result per capability listed above with `dimension: "security"`, and every finding you are confident in, also with `dimension: "security"`. Emit nothing for any other dimension — functional, reliability, usability, documentation, visual and performance are assessed elsewhere in this run and results for them will be discarded.',
      'Use `confidence: "tested"` for a capability whose endpoints you actually requested and observed, `"partial"` when you could make some of the checks above but not others, and `"blocked"` with a `blocked_reason` when you could not reach it at all. Do not use `"inferred"`: a security posture inferred from source code is a claim about intent, and this dimension exists to report what the product actually does.',
    ]
      .filter((line) => line !== '')
      .join('\n');
  },
};

export const DEFAULT_PRODUCERS: readonly AssessmentProducer[] = [
  DOCUMENTATION_PRODUCER,
  VISUAL_PRODUCER,
  PERFORMANCE_PRODUCER,
  USABILITY_PRODUCER,
  SECURITY_PRODUCER,
];

// ---------------------------------------------------------------------------
// Phase
// ---------------------------------------------------------------------------

function isOutputShape(value: unknown): value is { dimension_results: unknown[]; findings: unknown[] } {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { dimension_results?: unknown }).dimension_results) &&
    Array.isArray((value as { findings?: unknown }).findings)
  );
}

/**
 * Exactly one result per capability for `dimension`, same three-tier rule as
 * the testing phase's `ensureFullCoverage`: the producer's own validated
 * result if there is one, otherwise a `blocked` backfill naming the absence.
 * A silently missing slot would let a capability the producer skipped read
 * as one it had nothing to say about.
 */
function ensureDimensionCoverage(
  capabilities: readonly Capability[],
  dimension: AssessmentDimension,
  produced: readonly DimensionResult[],
): DimensionResult[] {
  const byCapability = new Map(produced.map((result) => [result.capability_key, result]));
  return capabilities.map((capability) => {
    const existing = byCapability.get(capability.capability_key);
    if (existing) return existing;
    return {
      capability_key: capability.capability_key,
      dimension,
      score: 0,
      confidence: 'blocked',
      blocked_reason: `not_assessed: the ${dimension} assessment ran but produced no result for capability "${capability.capability_key}".`,
      rationale: `No ${dimension} result was produced for this capability by the end of the assessment — see blocked_reason.`,
      scenarios_run: 0,
    };
  });
}

/**
 * Runs each configured producer in its own session and returns their
 * combined results. Never throws: a producer that is unavailable, times out,
 * dies, or returns nothing usable costs its own dimension and leaves every
 * other producer — and the whole D1/D2 hand-off assembled before this phase
 * ran — untouched.
 */
export async function runAssessmentPhase(config: AssessmentPhaseConfig): Promise<AssessmentPhaseResult> {
  const now = config.now ?? (() => new Date());
  const startedAt = now();
  const producers = config.producers ?? DEFAULT_PRODUCERS;
  // Resolved before the loop rather than inside it: the split is a property of
  // the producer set and the scope, and computing it per iteration would let a
  // producer that never ran still take its share off the others.
  const timeboxOf = new Map<AssessmentProducer, number>(
    assessmentTimeboxes([...producers], config.capabilityMap.capabilities.length, config.phaseTimeoutMs).map(
      (ms, index) => [producers[index] as AssessmentProducer, ms],
    ),
  );
  // The same factor the split above applies to the clock, applied to the two
  // ceilings that are not a clock. Resolved here for the same reason.
  const scopeScale = assessmentScopeScale(config.capabilityMap.capabilities.length);

  const dimensionResults: DimensionResult[] = [];
  const findings: Finding[] = [];
  const dropped: DroppedItem[] = [];
  const notes: string[] = [];
  const outcomes: AssessmentDimensionOutcome[] = [];

  const capabilities = config.capabilityMap.capabilities;

  // The browser, built once for the phase and closed once at the end of it.
  //
  // Built before the loop rather than inside a producer because it holds the
  // run's cookie jar and the seeded identity, and two producers building two
  // of those would be two clients of the same product disagreeing about who
  // is signed in. Costs nothing when nobody uses it: the session is lazy and
  // Chromium starts on the first call, so a phase where every browser-backed
  // producer declined has launched no browser to close.
  //
  // The action policy is forwarded from the target rather than hard-coded.
  // It was `true` unconditionally, on the reasoning that this phase measures
  // and has no reason to click anything. That is right about most of what
  // happens here and wrong about the part that decides the grade: a state
  // reached only by opening a menu, submitting a form or dismissing a dialog
  // is a state this phase could not reach at all, so every dimension it
  // scored described what the product renders at a URL and nothing behind an
  // interaction. That is not a conservative measurement. It is a partial one
  // reported as a whole, against an anchor of 5 for a dimension with no
  // findings — the same shape of failure D5 and D7 were each built to stop.
  //
  // Interaction is still granted producer by producer. This flag only decides
  // whether `browser_click` and `browser_fill` are registered at all;
  // `browserToolsNamed` decides which producer is handed them, and D3, D6 and
  // D7 are deliberately not — see their tool sets for why each declines it.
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
  // Announced to the redaction set on the way through, exactly as the testing
  // phase does it: for an E2E-encrypted product this is a private key, and the
  // first screenshot of a page that renders it would otherwise write it into a
  // durable artifact.
  if (sessionStore !== undefined && config.identityState !== undefined && config.identityState.length > 0) {
    sessionStore.seedOriginState(config.identityState);
  }

  // And the session the testing phase established, for every product that
  // keeps one in a cookie. Announced through the same `onCredential` as the
  // identity above, which is why the jar is copied in rather than the store
  // shared: this phase's recorder and this phase's pixel-masking list both
  // have to learn a value that was first seen in another phase's store.
  if (sessionStore !== undefined && config.sessionCookies !== undefined && config.sessionCookies.length > 0) {
    sessionStore.seedCookies(config.sessionCookies);
  }

  // And the storage half of it, after `identityState` above rather than
  // before: where both name the same key, the one the application wrote last
  // is the one the application will read.
  if (sessionStore !== undefined && config.sessionOriginState !== undefined && config.sessionOriginState.length > 0) {
    sessionStore.seedOriginState(config.sessionOriginState);
  }

  // One store per phase, seeded from the run rather than started empty. The
  // bearer session arrives through `config.session`, the minted identity
  // through `config.identityState`, and the cookie jar through
  // `config.sessionCookies` — the last of those because a phase that built its
  // own empty jar measured the login screen of every cookie-session product it
  // was pointed at. For a run whose identity was retained none of it applies:
  // the borrowed context already holds the identity, and `BrowserSession`
  // skips re-preparing a context it did not create, so the seeding above is a
  // no-op there rather than a second copy of it.
  //
  // Whether this phase may register `browser_click` and `browser_fill` at all.
  //
  // Two authorities, read exactly as `phases/testing.ts` reads them: the
  // target's non-destructive action policy, and — for a production target —
  // the project's `production_authorization`. Fail-closed on the second. A
  // production target carrying neither is one `env/mode-b.ts` refuses to
  // provision, so a target that reaches here without either was assembled by
  // some path this phase cannot account for, and the safe reading of a target
  // nobody can explain is the narrow one. Checking only the first flag is the
  // defect that blocked all 49 capabilities of an authorized target on
  // 2026-08-16; checking neither would be the same mistake pointing outward.
  const interactionsPermitted =
    config.targetEnv.status === 'ready' &&
    config.targetEnv.nonDestructiveOnly !== true &&
    (config.targetEnv.targetEnvironment !== 'production' || config.targetEnv.productionAuthorized === true);

  const browser =
    recorder !== undefined && config.targetEnv.status === 'ready'
      ? createBrowserTools({
          baseUrl: config.targetEnv.baseUrl,
          apiBaseUrl: config.targetEnv.apiBaseUrl,
          nonDestructiveOnly: !interactionsPermitted,
          layoutInspectionPermitted: true,
          performanceMeasurementPermitted: true,
          usabilityInspectionPermitted: true,
          ...(config.identityBrowser === undefined ? {} : { retained: config.identityBrowser }),
          recorder,
          knownSecrets,
          ...(config.session === undefined ? {} : { session: config.session }),
          ...(sessionStore === undefined ? {} : { sessionStore }),
          launch: config.launchBrowser,
        })
      : null;

  // `nonDestructiveOnly: true` unconditionally — and deliberately no longer
  // matching the browser above, which now follows the target's policy.
  //
  // The asymmetry is the whole point. A click reaches a state the product
  // offers its own users and the product decides what request that state
  // sends; a hand-written request decides the method itself. The first is how
  // this phase sees a page it could not otherwise see. The second is how a
  // security assessment stops being one: for D7 the restriction is what keeps
  // a tool that structurally cannot issue a mutating method from being talked
  // into proving a vulnerability by exploiting it. Widening this because the
  // browser widened would trade the dimension's credibility for coverage the
  // browser already supplies.
  const httpTool =
    recorder !== undefined && config.targetEnv.status === 'ready'
      ? createHttpRequestTool({
          baseUrl: config.targetEnv.baseUrl,
          apiBaseUrl: config.targetEnv.apiBaseUrl,
          nonDestructiveOnly: true,
          ...(config.session === undefined ? {} : { session: config.session }),
          ...(sessionStore === undefined ? {} : { sessionStore }),
          ...(config.fetchImpl === undefined ? {} : { fetchImpl: config.fetchImpl }),
          recorder,
        })
      : null;

  const context: AssessmentContext = {
    capabilities,
    targetEnv: config.targetEnv,
    repoSource: config.repoSource,
    ...(config.recorder === undefined ? {} : { recorder: config.recorder }),
    ...(browser === null ? {} : { browserTools: browser.tools }),
    ...(httpTool === null ? {} : { httpTools: [httpTool] }),
  };

  const systemPromptAppend = await loadSystemPrompt('base.md', config.systemPromptDir ?? SYSTEM_PROMPT_DIR);

  try {
  for (const producer of producers) {
    const availability = producer.availability(context);
    if (!availability.available) {
      outcomes.push({ dimension: producer.dimension, label: producer.label, ran: false, reason: availability.reason });
      notes.push(`${producer.label} was not assessed: ${availability.reason}`);
      continue;
    }

    // The allowed set is this producer's dimension alone. A producer asked
    // for documentation that returns a security finding has not found a
    // security defect this run can stand behind — it has drifted, and the
    // finding would be scored against a dimension nothing else in the run
    // assessed. Same admission contract as the testing phase, narrower set.
    const allowed = new Set<string>([producer.dimension]);
    const producerTools = producer.tools?.(context) ?? [];

    // An explicit caller ceiling pins every dimension; otherwise this
    // producer's share of the phase clock, which already folds in its own
    // stated ceiling (only D5 states one) and the size of the scope.
    const timeboxMs = config.timeoutMs ?? timeboxOf.get(producer) ?? DEFAULT_ASSESSMENT_TIMEOUT_MS;

    let messages: readonly SDKMessage[];
    let timedOut = false;
    try {
      const drained = await withTransientRetry(async () => {
        const query: Query = config.sdkClient.run(producer.buildPrompt(context), {
          mountedRepoPath: config.repoSource.rootPath,
          // Scaled by the same factor as the clock, and for the same reason.
          // An explicit caller ceiling still pins them, exactly as `timeoutMs`
          // pins the clock — a test that wants one value gets one value.
          maxBudgetUsd: config.maxBudgetUsd ?? DEFAULT_ASSESSMENT_MAX_BUDGET_USD * scopeScale,
          maxTurns: config.maxTurns ?? Math.round(DEFAULT_ASSESSMENT_MAX_TURNS * scopeScale),
          systemPromptAppend,
          structuredOutputSchema: TESTING_OUTPUT_SCHEMA,
          modelTier: 'deep',
          apiKey: config.apiKey,
          env: config.env,
          ...(config.sandbox === undefined ? {} : { sandbox: config.sandbox }),
          auditLog: config.auditLog,
          // This phase reads. It has no browser, no device, no CLI runner and
          // no HTTP tool, so there is nothing here that could mutate a target
          // whether or not the project authorised it.
          nonDestructiveOnly: true,
          ...(producerTools.length > 0 ? { extraTools: producerTools } : {}),
        });
        return drainWithTimeout(query, timeboxMs);
      }, config.retry);
      messages = drained.messages;
      timedOut = drained.timedOut;
    } catch (err) {
      const reason = `assessment_dispatch_failed: ${err instanceof Error ? err.message : String(err)}`;
      outcomes.push({ dimension: producer.dimension, label: producer.label, ran: false, reason });
      notes.push(`${producer.label} was not assessed: ${reason}`);
      continue;
    }

    // Read the transcript before ruling on the clock. `drainWithTimeout`
    // returns the messages it did receive, so a producer that ran out of time
    // after emitting a structured output has its work sitting right here.
    const output = extractStructuredOutputs(messages).at(-1);
    const structured = output !== undefined && isOutputShape(output.structured_output) ? output.structured_output : null;

    // A producer that ran out of clock is not the same as one that measured
    // nothing, and until now this phase treated them identically: the timeout
    // branch returned before the transcript was ever read, so a dimension that
    // had scored half its capabilities published none of them. That is the
    // failure this whole pipeline is built against — coverage lost to a
    // ceiling and then reported as though the target were the reason. What the
    // producer did not reach is backfilled `blocked` by
    // `ensureDimensionCoverage` below, so a salvaged result reads as partial
    // rather than as complete.
    let cutShort: string | null = null;
    if (timedOut) {
      const seconds = Math.round(timeboxMs / 1000);
      cutShort = `timebox: the ${String(seconds)}s ${producer.dimension} assessment timebox elapsed after ${String(messages.length)} message(s).`;
      if (structured === null) {
        outcomes.push({ dimension: producer.dimension, label: producer.label, ran: false, reason: cutShort });
        notes.push(`${producer.label} was not assessed: ${cutShort}`);
        continue;
      }
      notes.push(`${producer.label} was cut short: ${cutShort} What it had already emitted is kept; every capability it did not reach is reported blocked.`);
    }

    if (structured === null) {
      // Same lesson as `phases/testing.ts`: name the cause, not only the
      // symptom. A dimension that silently produced nothing is exactly the
      // failure that left run b503c448 undiagnosable.
      const sessionEnd = describeSessionEnd(messages);
      const cause = sessionEnd ?? `no terminal result message was received after ${String(messages.length)} message(s)`;
      const reason = `no_output: the ${producer.dimension} assessment produced no structured output (${cause}).`;
      outcomes.push({ dimension: producer.dimension, label: producer.label, ran: false, reason });
      notes.push(`${producer.label} was not assessed: ${reason}`);
      continue;
    }

    const produced: DimensionResult[] = [];
    for (const raw of structured.dimension_results) {
      const admitted = admitDimensionResult(raw, dropped, allowed);
      if (admitted) produced.push(admitted);
    }
    for (const raw of structured.findings) {
      const admitted = admitFinding(raw, dropped, notes, allowed);
      if (admitted) findings.push(admitted);
    }

    dimensionResults.push(...ensureDimensionCoverage(capabilities, producer.dimension, produced));
    // `reason` on a producer that ran is what a salvage looks like from the
    // outside: scores worth publishing, and a shortfall the clock caused.
    outcomes.push({ dimension: producer.dimension, label: producer.label, ran: true, reason: cutShort });
  }

  } finally {
    // Whatever happened above, the browser this phase built is this phase's to
    // release — including when a producer threw on its way out of the loop,
    // which is the case a plain sequential close would have leaked a whole
    // Chromium on. A borrowed context is the exception the close already knows
    // about: `BrowserSession.close` shuts the page and leaves a lent browser
    // running, because the pipeline owns that one and ends it at teardown.
    if (browser !== null) {
      try {
        await browser.close();
      } catch (err) {
        notes.push(`The assessment browser could not be closed cleanly: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return {
    dimension_results: dimensionResults,
    findings,
    dropped,
    notes,
    outcomes,
    elapsed_ms: now().getTime() - startedAt.getTime(),
    ran_at: startedAt.toISOString(),
  };
}
