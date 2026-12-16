import { describe, expect, it } from 'vitest';
import type { Query, SDKMessage } from '../sdk/protocol.js';
import { AuditLog, createSdkClientFrom } from '../sdk/client.js';
import type { RunnerQueryConfig, SdkClient } from '../sdk/client.js';
import type { Capability, CapabilityMap } from '../schemas/index.js';
import type { ProvisionedTargetEnv } from '../env/types.js';
import type { RepoSource } from '../repo/types.js';
import { EvidenceRecorder } from '../evidence/recorder.js';
import {
  ASSESSMENT_BASELINE_CAPABILITIES,
  assessmentScopeScale,
  assessmentTimeboxes,
  DEFAULT_ASSESSMENT_MAX_BUDGET_USD,
  DEFAULT_ASSESSMENT_MAX_TURNS,
  DEFAULT_ASSESSMENT_TIMEOUT_MS,
  DEFAULT_PRODUCERS,
  DEFAULT_VISUAL_ASSESSMENT_TIMEOUT_MS,
  DOCUMENTATION_PRODUCER,
  PERFORMANCE_BROWSER_TOOLS,
  PERFORMANCE_PRODUCER,
  runAssessmentPhase,
  SECURITY_PRODUCER,
  USABILITY_BROWSER_TOOLS,
  USABILITY_PRODUCER,
  VISUAL_BROWSER_TOOLS,
  VISUAL_PRODUCER,
  type AssessmentContext,
  type AssessmentProducer,
} from './assessment.js';
import { createBrowserTools } from '../sdk/gemini/target-tools.js';

const FIXED_NOW = new Date('2026-08-26T00:00:00.000Z');

const READY_TARGET_ENV: ProvisionedTargetEnv = {
  status: 'ready',
  baseUrl: 'https://example.test',
  authState: { kind: 'anonymous' },
  readinessChecks: [],
  targetEnvironment: 'non_production',
  nonDestructiveOnly: true,
} as unknown as ProvisionedTargetEnv;

function capability(key: string, name: string): Capability {
  return {
    capability_key: key,
    name,
    surface: 'api',
    entry_points: ['GET /x'],
    criticality: 'medium',
    intended_behavior: 'Does a thing.',
    acceptance_criteria: ['It does the thing.'],
    provenance: 'auto',
    provenance_actor: 'system',
    provenance_at: '2026-08-06T00:00:00.000Z',
  };
}

const MAP: CapabilityMap = {
  product_summary: 'Toy product.',
  detected_stack: {},
  capabilities: [capability('api:docs:view-guide', 'View guide'), capability('api:docs:list-guides', 'List guides')],
};

function makeRepoSource(): RepoSource {
  return {
    rootPath: '/tmp/does-not-matter',
    prepare: () => Promise.resolve(),
    dispose: () => Promise.resolve(),
  } as unknown as RepoSource;
}

function queryFrom(messages: readonly SDKMessage[]): Query {
  async function* generator(): AsyncGenerator<SDKMessage, void> {
    for (const message of messages) {
      await Promise.resolve();
      yield message;
    }
  }
  return generator() as unknown as Query;
}

function clientReturning(messages: readonly SDKMessage[]): SdkClient {
  return createSdkClientFrom((_prompt: string, _config: RunnerQueryConfig) => queryFrom(messages));
}

function resultWith(dimensionResults: unknown[], findings: unknown[] = []): SDKMessage {
  return {
    type: 'result',
    subtype: 'success',
    uuid: 'r1',
    session_id: 's1',
    is_error: false,
    num_turns: 4,
    duration_ms: 1000,
    total_cost_usd: 0.2,
    structured_output: { dimension_results: dimensionResults, findings },
  } as unknown as SDKMessage;
}

function docResult(key: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    capability_key: key,
    dimension: 'documentation',
    score: 4,
    confidence: 'tested',
    rationale: 'The README documents this endpoint with an example.',
    scenarios_run: 1,
    ...extra,
  };
}

async function run(client: SdkClient, producers?: readonly AssessmentProducer[], recorder?: EvidenceRecorder) {
  return runAssessmentPhase({
    capabilityMap: MAP,
    targetEnv: READY_TARGET_ENV,
    repoSource: makeRepoSource(),
    recorder: recorder ?? new EvidenceRecorder([], () => FIXED_NOW),
    sdkClient: client,
    auditLog: new AuditLog(() => 'FIXED'),
    ...(producers === undefined ? {} : { producers }),
    now: () => FIXED_NOW,
  });
}


describe('assessmentTimeboxes — the clock the producers actually get', () => {
  const baseline = ASSESSMENT_BASELINE_CAPABILITIES;
  const declared = DEFAULT_PRODUCERS.map((producer) => producer.timeboxMs ?? DEFAULT_ASSESSMENT_TIMEOUT_MS);
  const totalDeclared = declared.reduce((sum, ms) => sum + ms, 0);

  it('leaves a baseline-sized scope on exactly the constants it has today', () => {
    // The constants were not too generous for a small target, so nothing here
    // should move; the bug was only ever that they did not grow.
    expect(assessmentTimeboxes([...DEFAULT_PRODUCERS], baseline)).toEqual(declared);
  });

  it('does not shrink a scope smaller than the baseline', () => {
    expect(assessmentTimeboxes([...DEFAULT_PRODUCERS], 1)).toEqual(declared);
  });

  it('grows every producer with the size of the scope', () => {
    const scaled = assessmentTimeboxes([...DEFAULT_PRODUCERS], baseline * 4);
    scaled.forEach((ms, index) => {
      expect(ms).toBe((declared[index] as number) * 4);
    });
  });

  it("preserves D5's measured 2x over the flat producers at every scale", () => {
    const visual = DEFAULT_PRODUCERS.indexOf(VISUAL_PRODUCER);
    const documentation = DEFAULT_PRODUCERS.indexOf(DOCUMENTATION_PRODUCER);
    for (const count of [1, baseline, baseline * 4, 400]) {
      const scaled = assessmentTimeboxes([...DEFAULT_PRODUCERS], count, 90 * 60_000);
      expect(scaled[visual] as number).toBe((scaled[documentation] as number) * 2);
    }
  });

  it('spends the phase ceiling and never overruns it', () => {
    // example-math run 840d9a82's shape: 95 capabilities under --timebox-minutes 90.
    const phaseMs = 90 * 60_000;
    const scaled = assessmentTimeboxes([...DEFAULT_PRODUCERS], 95, phaseMs);
    const total = scaled.reduce((sum, ms) => sum + ms, 0);
    expect(total).toBeLessThanOrEqual(phaseMs);
    expect(total).toBeGreaterThan(totalDeclared);
    // The three that published nothing at 600s each get materially more.
    expect(scaled[DEFAULT_PRODUCERS.indexOf(DOCUMENTATION_PRODUCER)] as number).toBeGreaterThan(
      DEFAULT_ASSESSMENT_TIMEOUT_MS,
    );
    expect(scaled[DEFAULT_PRODUCERS.indexOf(VISUAL_PRODUCER)] as number).toBeGreaterThan(
      DEFAULT_VISUAL_ASSESSMENT_TIMEOUT_MS,
    );
    expect(scaled[DEFAULT_PRODUCERS.indexOf(PERFORMANCE_PRODUCER)] as number).toBeGreaterThan(
      DEFAULT_ASSESSMENT_TIMEOUT_MS,
    );
  });

  it('caps at the phase ceiling rather than at what the scope asks for', () => {
    // A very large map must not be able to talk the phase past its own clock.
    const phaseMs = 30 * 60_000;
    const total = assessmentTimeboxes([...DEFAULT_PRODUCERS], 4000, phaseMs).reduce((sum, ms) => sum + ms, 0);
    expect(total).toBeLessThanOrEqual(phaseMs);
  });
});

describe('the ceilings that are not a clock', () => {
  const baseline = ASSESSMENT_BASELINE_CAPABILITIES;

  // #324 taught the clock about scope and left these two behind, which moves
  // the binding limit instead of raising it. On example-math's 95 capabilities D5
  // came out of that change with 4560s of clock and the same 120 turns, and
  // its own doc comment puts one capability with a form at four or more round
  // trips — a number that does not fit however long the producer is given.
  function capturingClient(): { client: SdkClient; configs: RunnerQueryConfig[] } {
    const configs: RunnerQueryConfig[] = [];
    const client = createSdkClientFrom((_prompt: string, config: RunnerQueryConfig) => {
      configs.push(config);
      return queryFrom([resultWith([])]);
    });
    return { client, configs };
  }

  function mapOf(count: number): CapabilityMap {
    return {
      ...MAP,
      capabilities: Array.from({ length: count }, (_unused, index) =>
        capability(`api:bulk:item-${String(index)}`, `Item ${String(index)}`),
      ),
    };
  }

  async function dispatchWith(count: number, overrides: Record<string, unknown> = {}) {
    const { client, configs } = capturingClient();
    await runAssessmentPhase({
      capabilityMap: mapOf(count),
      targetEnv: READY_TARGET_ENV,
      repoSource: makeRepoSource(),
      recorder: new EvidenceRecorder([], () => FIXED_NOW),
      sdkClient: client,
      auditLog: new AuditLog(() => 'FIXED'),
      producers: [DOCUMENTATION_PRODUCER],
      now: () => FIXED_NOW,
      ...overrides,
    });
    return configs[0];
  }

  it('reports 1 at and below the baseline, so today\u2019s constants are unchanged there', () => {
    expect(assessmentScopeScale(baseline)).toBe(1);
    expect(assessmentScopeScale(1)).toBe(1);
    expect(assessmentScopeScale(0)).toBe(1);
  });

  it('grows in proportion to the scope above the baseline', () => {
    expect(assessmentScopeScale(baseline * 4)).toBe(4);
    expect(assessmentScopeScale(95)).toBeCloseTo(95 / baseline);
  });

  it('leaves a baseline-sized scope on exactly the turn and budget ceilings it has today', async () => {
    const config = await dispatchWith(baseline);
    expect(config?.maxTurns).toBe(DEFAULT_ASSESSMENT_MAX_TURNS);
    expect(config?.maxBudgetUsd).toBe(DEFAULT_ASSESSMENT_MAX_BUDGET_USD);
  });

  // The shape that motivated this: 95 capabilities, where 120 turns is the
  // ceiling the producer hits first and the extra clock cannot be spent.
  it('raises turns and budget with the scope, not just the clock', async () => {
    const config = await dispatchWith(95);
    const scale = 95 / baseline;
    expect(config?.maxTurns).toBe(Math.round(DEFAULT_ASSESSMENT_MAX_TURNS * scale));
    expect(config?.maxBudgetUsd).toBeCloseTo(DEFAULT_ASSESSMENT_MAX_BUDGET_USD * scale);
    expect(config?.maxTurns as number).toBeGreaterThan(DEFAULT_ASSESSMENT_MAX_TURNS);
  });

  // Both move together or the fix is the one it is replacing: turns bought
  // with a budget that cannot pay for them is the same failure one ceiling
  // over.
  it('never raises one of the two without the other', async () => {
    for (const count of [baseline * 2, 95, 400]) {
      const config = await dispatchWith(count);
      const scale = count / baseline;
      expect(config?.maxTurns).toBe(Math.round(DEFAULT_ASSESSMENT_MAX_TURNS * scale));
      expect(config?.maxBudgetUsd).toBeCloseTo(DEFAULT_ASSESSMENT_MAX_BUDGET_USD * scale);
    }
  });

  // Same contract the clock keeps: an explicit caller ceiling pins the value,
  // because a test that asks for one number has to get that number.
  it('lets an explicit caller ceiling pin both, at any scope', async () => {
    const config = await dispatchWith(400, { maxTurns: 7, maxBudgetUsd: 0.5 });
    expect(config?.maxTurns).toBe(7);
    expect(config?.maxBudgetUsd).toBe(0.5);
  });
});

describe('runAssessmentPhase — D4 documentation', () => {
  it('admits documentation results and reports one per capability', async () => {
    const result = await run(
      clientReturning([resultWith([docResult('api:docs:view-guide'), docResult('api:docs:list-guides')])]),
      [DOCUMENTATION_PRODUCER],
    );

    expect(result.dimension_results).toHaveLength(2);
    for (const dimensionResult of result.dimension_results) {
      expect(dimensionResult.dimension).toBe('documentation');
      expect(dimensionResult.confidence).toBe('tested');
    }
    expect(result.outcomes).toEqual([
      { dimension: 'documentation', label: 'D4 · Documentation', ran: true, reason: null },
    ]);
  });

  it('backfills a blocked result for a capability the producer skipped, never a missing slot', async () => {
    const result = await run(clientReturning([resultWith([docResult('api:docs:view-guide')])]), [DOCUMENTATION_PRODUCER]);

    expect(result.dimension_results).toHaveLength(2);
    const skipped = result.dimension_results.find((r) => r.capability_key === 'api:docs:list-guides');
    expect(skipped?.confidence).toBe('blocked');
    expect(skipped?.blocked_reason?.split(':')[0]).toBe('not_assessed');
  });

  /**
   * The reason the admission set is per-producer rather than the union of all
   * seven: a producer asked for documentation that answers with a security
   * result has not assessed security, and scoring it as security would put a
   * number on a dimension nothing in the run looked at.
   */
  it('drops a result for a dimension this producer was not asked for', async () => {
    const result = await run(
      clientReturning([
        resultWith([
          docResult('api:docs:view-guide'),
          { ...docResult('api:docs:list-guides'), dimension: 'security' },
        ]),
      ]),
      [DOCUMENTATION_PRODUCER],
    );

    expect(result.dimension_results.filter((r) => r.dimension === 'security')).toHaveLength(0);
    expect(result.dropped.some((d) => d.kind === 'dimension_result' && d.reason.includes('security'))).toBe(true);
    // Dropped, then backfilled — the capability still has exactly one slot.
    expect(result.dimension_results).toHaveLength(2);
  });

  it('produces no results at all when the producer cannot run, so the dimension stays unevaluated', async () => {
    const result = await runAssessmentPhase({
      capabilityMap: { ...MAP, capabilities: [] },
      targetEnv: READY_TARGET_ENV,
      repoSource: makeRepoSource(),
      recorder: new EvidenceRecorder([], () => FIXED_NOW),
      sdkClient: clientReturning([resultWith([])]),
      auditLog: new AuditLog(() => 'FIXED'),
      producers: [DOCUMENTATION_PRODUCER],
      now: () => FIXED_NOW,
    });

    expect(result.dimension_results).toHaveLength(0);
    expect(result.outcomes[0]?.ran).toBe(false);
    expect(result.outcomes[0]?.reason).toMatch(/no_capabilities/);
    expect(result.notes.join(' ')).toMatch(/D4 · Documentation was not assessed/);
  });

  it('names how the session ended when it produced no structured output', async () => {
    const died = {
      type: 'result',
      subtype: 'error_during_execution',
      uuid: 'r1',
      session_id: 's1',
      is_error: true,
      num_turns: 2,
      duration_ms: 10,
      total_cost_usd: 0.05,
      result: 'the model stream closed unexpectedly',
    } as unknown as SDKMessage;

    const result = await run(clientReturning([died]), [DOCUMENTATION_PRODUCER]);

    expect(result.dimension_results).toHaveLength(0);
    expect(result.outcomes[0]?.ran).toBe(false);
    expect(result.outcomes[0]?.reason).toMatch(/no_output/);
    expect(result.outcomes[0]?.reason).toMatch(/error_during_execution/);
    expect(result.outcomes[0]?.reason).toMatch(/the model stream closed unexpectedly/);
  });

  it('never throws when a producer dispatch fails — the dimension is lost, the run is not', async () => {
    const exploding = createSdkClientFrom(() => {
      throw new Error('upstream refused the connection');
    });

    const result = await run(exploding, [DOCUMENTATION_PRODUCER]);

    expect(result.dimension_results).toHaveLength(0);
    expect(result.outcomes[0]?.ran).toBe(false);
    expect(result.outcomes[0]?.reason).toMatch(/assessment_dispatch_failed/);
    expect(result.outcomes[0]?.reason).toMatch(/upstream refused the connection/);
  });

  const docFinding = {
    capability_key: 'api:docs:view-guide',
    dimension: 'documentation',
    severity: 'medium',
    title: 'The guide endpoint is undocumented.',
    user_impact: 'An integrator cannot discover the required page parameter.',
    location: { kind: 'file', value: 'README.md' },
    expected_behavior: 'README documents GET /guide and its parameters.',
    observed_behavior: 'README does not mention GET /guide; docs/ has no page for it.',
    evidence: [{ kind: 'test_output', ref: 'evidence/readme-excerpt.txt' }],
    recommendation: { summary: 'Document GET /guide and its page parameter.', location: 'README.md' },
  };

  /**
   * The rule that made `doc` worth adding, kept as a test so it cannot
   * regress quietly. Before it existed a documentation finding could cite no
   * medium at all, `finding.schema.json` requires at least one evidence item,
   * so every one was dropped — and `scoring/weights.go` anchors a dimension
   * with no findings at 5. The missing vocabulary entry was a guaranteed
   * perfect documentation score, not a missing way to phrase one.
   */
  it('admits a documentation finding that cites the document it is about', async () => {
    const result = await run(
      clientReturning([
        resultWith(
          [docResult('api:docs:view-guide'), docResult('api:docs:list-guides')],
          [{ ...docFinding, evidence: [{ kind: 'doc', ref: 'evidence/readme' }] }],
        ),
      ]),
      [DOCUMENTATION_PRODUCER],
    );

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.evidence[0]?.kind).toBe('doc');
  });

  it('declines to run when the run captures no evidence, rather than scoring every capability perfect', async () => {
    const result = await runAssessmentPhase({
      capabilityMap: MAP,
      targetEnv: READY_TARGET_ENV,
      repoSource: makeRepoSource(),
      // No recorder.
      sdkClient: clientReturning([resultWith([docResult('api:docs:view-guide')])]),
      auditLog: new AuditLog(() => 'FIXED'),
      producers: [DOCUMENTATION_PRODUCER],
      now: () => FIXED_NOW,
    });

    expect(result.dimension_results).toHaveLength(0);
    expect(result.outcomes[0]?.ran).toBe(false);
    expect(result.outcomes[0]?.reason).toMatch(/no_recorder/);
  });

  it('offers capture_doc to the documentation producer only when there is a recorder to capture into', () => {
    const base = { capabilities: MAP.capabilities, targetEnv: READY_TARGET_ENV, repoSource: makeRepoSource() };
    expect(DOCUMENTATION_PRODUCER.tools?.(base) ?? []).toHaveLength(0);
    const withRecorder = DOCUMENTATION_PRODUCER.tools?.({ ...base, recorder: new EvidenceRecorder([], () => FIXED_NOW) }) ?? [];
    expect(withRecorder.map((tool) => tool.name)).toEqual(['capture_doc']);
  });

  it('carries documentation findings through, and drops findings on other dimensions', async () => {

    const result = await run(
      clientReturning([
        resultWith(
          [docResult('api:docs:view-guide'), docResult('api:docs:list-guides')],
          [docFinding, { ...docFinding, dimension: 'performance' }],
        ),
      ]),
      [DOCUMENTATION_PRODUCER],
    );

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.dimension).toBe('documentation');
    expect(result.dropped.some((d) => d.kind === 'finding' && d.reason.includes('performance'))).toBe(true);
  });

  it('runs no producers, and produces nothing, when given an empty producer list', async () => {
    const result = await run(clientReturning([resultWith([])]), []);
    expect(result.dimension_results).toHaveLength(0);
    expect(result.findings).toHaveLength(0);
    expect(result.outcomes).toHaveLength(0);
  });
});

describe('DOCUMENTATION_PRODUCER — the prompt', () => {
  const context = { capabilities: MAP.capabilities, targetEnv: READY_TARGET_ENV, repoSource: makeRepoSource() };

  it('tells the model to capture the document its findings cite', () => {
    const prompt = DOCUMENTATION_PRODUCER.buildPrompt(context);
    expect(prompt).toMatch(/capture_doc/);
    expect(prompt).toMatch(/A finding with no evidence is dropped/);
  });

  it('asks only for documentation and says the other dimensions are assessed elsewhere', () => {
    const prompt = DOCUMENTATION_PRODUCER.buildPrompt(context);
    expect(prompt).toMatch(/DOCUMENTATION \(D4\)/);
    expect(prompt).toMatch(/results for them will be discarded/);
  });

  it('names every capability it is asked about', () => {
    const prompt = DOCUMENTATION_PRODUCER.buildPrompt(context);
    for (const cap of MAP.capabilities) {
      expect(prompt).toContain(cap.capability_key);
    }
  });

  // The rule that keeps a README from certifying a capability nobody reached.
  //
  // The prompt used to split tested from inferred on how thoroughly the model
  // had read — "opened and read the documentation" against "reasoning from the
  // repository's shape". Both halves of that are repository work, so a
  // conscientious model reading a complete README for an Android capability on
  // a runner with no device correctly answered `tested`, which PRD §6.4
  // defines as "directly exercised with evidence". Scoring then had a truthful
  // result asserting something that never happened.
  it('splits tested from inferred on the running product, not on how carefully the docs were read', () => {
    const prompt = DOCUMENTATION_PRODUCER.buildPrompt(context);
    expect(prompt).toMatch(/directly exercised with evidence/);
    expect(prompt).toMatch(/judged from static analysis or code reading only/);
    expect(prompt).toMatch(/only where you judged the documentation against the capability actually running/);
    expect(prompt).toMatch(/assessed from the repository alone/);
    // And it says which way that lands in practice, so the model does not read
    // the rule as an unreachable ideal and default to the flattering answer.
    expect(prompt).toMatch(/This will be most of them/);
  });

  it('still tells the model what to do when it cannot assess a capability at all', () => {
    const prompt = DOCUMENTATION_PRODUCER.buildPrompt(context);
    expect(prompt).toMatch(/emit `confidence: "blocked"` with a `blocked_reason` that names what stopped you/);
  });

  it('tells the model to assess the repository rather than penalise the product when the target is unreachable', () => {
    const prompt = DOCUMENTATION_PRODUCER.buildPrompt({
      ...context,
      targetEnv: { status: 'provisioning_failed', reason: 'x', message: 'y', readinessChecks: [] } as unknown as ProvisionedTargetEnv,
    });
    expect(prompt).toMatch(/rather than penalising the product for what you could not open/);
  });
});

// ---------------------------------------------------------------------------
// D5 — visual
// ---------------------------------------------------------------------------

const WEB_CAPABILITY: Capability = { ...capability('web:checkout:pay', 'Pay'), surface: 'web' };
const CLI_CAPABILITY: Capability = { ...capability('cli:admin:seed', 'Seed data'), surface: 'cli' };

function visualContext(overrides: Partial<AssessmentContext> = {}): AssessmentContext {
  return {
    capabilities: [WEB_CAPABILITY],
    targetEnv: READY_TARGET_ENV,
    repoSource: makeRepoSource(),
    recorder: new EvidenceRecorder([], () => FIXED_NOW),
    browserTools: [{ name: 'inspect_layout', description: '', parameters: {}, run: () => Promise.resolve('') }],
    ...overrides,
  };
}

describe('VISUAL_PRODUCER — when it declines, and why', () => {
  it('runs when the product is reachable, has a web surface, and the run can capture evidence', () => {
    expect(VISUAL_PRODUCER.availability(visualContext())).toEqual({ available: true });
  });

  it('declines an empty capability map', () => {
    const availability = VISUAL_PRODUCER.availability(visualContext({ capabilities: [] }));
    expect(availability.available).toBe(false);
    expect(availability.available === false && availability.reason).toContain('no_capabilities');
  });

  it('declines without a recorder, because a visual finding could cite nothing', () => {
    // Same rule that kept D4 off until `capture_doc` existed: an inadmissible
    // finding is a dropped finding, and scoring anchors a dimension with no
    // findings at 5. Running anyway would publish a perfect visual score.
    const context: Record<string, unknown> = { ...visualContext() };
    delete context.recorder;
    const availability = VISUAL_PRODUCER.availability(context as unknown as AssessmentContext);
    expect(availability.available).toBe(false);
    expect(availability.available === false && availability.reason).toContain('no_recorder');
  });

  it('declines an unreachable target, and says there is no repository-only fallback', () => {
    // The distance from D4: documentation survives a target that never came
    // up, because it lives in the mounted repository. Nothing in a source tree
    // establishes what a page renders as.
    const availability = VISUAL_PRODUCER.availability(
      visualContext({ targetEnv: { status: 'failed', reason: 'dns' } as unknown as AssessmentContext['targetEnv'] }),
    );
    expect(availability.available).toBe(false);
    expect(availability.available === false && availability.reason).toContain('target_unreachable');
    expect(availability.available === false && availability.reason).toContain('no repository-only fallback');
  });

  it('declines a product with no web surface rather than scoring one that has no interface', () => {
    // A visual score for a CLI is not a low score, it is a category error —
    // and scoring would anchor it at 5 and weight it at 10% of the grade.
    const availability = VISUAL_PRODUCER.availability(visualContext({ capabilities: [CLI_CAPABILITY] }));
    expect(availability.available).toBe(false);
    expect(availability.available === false && availability.reason).toContain('no_web_surface');
  });

  it('declines when the run could not build a browser at all', () => {
    const availability = VISUAL_PRODUCER.availability(visualContext({ browserTools: [] }));
    expect(availability.available).toBe(false);
    expect(availability.available === false && availability.reason).toContain('no_browser');
  });
});

describe('VISUAL_PRODUCER — the prompt', () => {
  const prompt = (): string =>
    VISUAL_PRODUCER.buildPrompt(visualContext({ capabilities: [WEB_CAPABILITY, CLI_CAPABILITY] }));

  it('tells the model it can see the product, and that the image is the reader’s too', () => {
    // This assertion used to be its exact inverse — "You cannot see this
    // product, and that is the point" — and it was true: every tool in the
    // runtime returned a string, so D5 was graded by a model that had never
    // seen a rendering. `weights.go` anchors a dimension with no findings at
    // 5, so what that produced was not an under-report, it was a perfect
    // visual score on every product this platform had ever tested.
    expect(prompt()).toContain('You can see this product');
    expect(prompt()).toContain('attached to the tool result as an image');
    expect(prompt()).toContain('the same file');
    // The half that must survive being able to see: a stylesheet is still not
    // a rendering, and a page with no image attached is still one the model
    // has not seen.
    expect(prompt()).toContain('Do not infer a visual defect from the source code');
    expect(prompt()).toContain('you have not seen that page');
  });

  it('lists the web capabilities to assess, and calls a CLI inapplicable rather than blocked', () => {
    expect(prompt()).toContain('`web:checkout:pay`');
    expect(prompt()).toContain('`cli:admin:seed` (cli)');
    // The distinction this producer exists on the wrong side of until now. A
    // command renders nothing, so there is no visual design to miss — filing
    // it as blocked counts it against the run's reach for a screenshot that
    // could never have been taken.
    expect(prompt()).toContain('confidence: "not_applicable"');
    expect(prompt()).toContain('these are measurements nobody owes');
    expect(prompt()).not.toContain('DO have a visual worth measuring');
  });

  it('forbids an inferred confidence, because there is nothing to infer a rendering from', () => {
    expect(prompt()).toContain('Do not use `"inferred"` for this dimension');
  });

  it('asks for extent rather than a sample', () => {
    expect(prompt()).toContain('Report EXTENT, not just an example');
  });

  it('tells the model to block rather than score a page it did not mean to render', () => {
    // A run whose session did not reach a page measures the sign-in screen
    // instead. A visual score for that page is indistinguishable in the report
    // from a score for the real one, which is the worse of the two outcomes.
    expect(prompt()).toContain('a sign-in screen, a consent wall or an error page');
    expect(prompt()).toContain('you have measured that page and not the capability');
  });

  it('names the target it is assessing', () => {
    expect(prompt()).toContain('https://example.test');
  });

  it('spells out the schema fields a visual finding needs, because a finding that misses one is dropped', () => {
    // `finding.schema.json` requires `location`, and requires
    // `reproduction_steps` once `source` is `reproduced`. A producer whose
    // every finding is schema-invalid does not under-report its dimension —
    // scoring anchors a dimension with no findings at 5, so it publishes a
    // perfect one.
    expect(prompt()).toContain('`kind: "screenshot"`');
    expect(prompt()).toContain('"kind": "route"');
    expect(prompt()).toContain('`source: "reproduced"`');
    expect(prompt()).toContain('reproduction_steps');
  });

  it('says a clean page is a 5, so a plain interface is not marked down for being plain', () => {
    expect(prompt()).toContain('a plain interface that renders correctly is not a mediocre one');
  });

  it('offers whatever browser tools the phase built, and nothing when it built none', () => {
    expect(VISUAL_PRODUCER.tools?.(visualContext())?.map((tool) => tool.name)).toEqual(['inspect_layout']);
    const context: Record<string, unknown> = { ...visualContext() };
    delete context.browserTools;
    expect(VISUAL_PRODUCER.tools?.(context as unknown as AssessmentContext)).toEqual([]);
  });

  /**
   * Written against a live run rather than a hunch. On example-math
   * `24c4f3ea9d56e0b9993f09d2dfe09e4d` D5 and D3 were handed the interaction
   * tools by the same gate, off the same shared pool, on the same target — and
   * D3 built three states while D5 built none, taking 26 inspections that all
   * navigated. The tools were there and the permission was there; what was
   * missing was an instruction shaped like D3's.
   *
   * The difference was three things, and these tests pin each of them: D3
   * redefines the UNIT OF WORK in its interactive branch ("and again in place
   * for each state"), gives a CONCRETE RECIPE with an imperative ("Do this for
   * every capability…submit it empty"), and names DEFECTS THAT ONLY EXIST IN A
   * STATE so the model has a reason to want one. D5 had a single descriptive
   * sentence and no imperative at all, which is a permission rather than a
   * step, and it was read as one.
   */
  describe('on a target that permits actions', () => {
    const interactivePrompt = (): string =>
      VISUAL_PRODUCER.buildPrompt(
        visualContext({
          capabilities: [WEB_CAPABILITY, CLI_CAPABILITY],
          browserTools: [
            { name: 'inspect_layout', description: '', parameters: {}, run: () => Promise.resolve('') },
            { name: 'browser_click', description: '', parameters: {}, run: () => Promise.resolve('') },
            { name: 'browser_fill', description: '', parameters: {}, run: () => Promise.resolve('') },
          ],
        }),
      );

    it('makes a state part of the unit of work rather than an extra a model may skip', () => {
      // The non-interactive wording asks for one inspection per page and stops
      // there. A model that completes that list has done what it was told, and
      // 26 navigated inspections is what that looks like from outside.
      expect(interactivePrompt()).toContain('and again in place for each state that page has behind a control');
    });

    it('gives the imperative and the recipe, because a permission is not a step', () => {
      expect(interactivePrompt()).toContain('Do this for every capability whose interface has a state behind a control');
      expect(interactivePrompt()).toContain('submit it empty or with a value it will reject, then inspect in place');
      expect(interactivePrompt()).toContain('which is what every visual score this platform has published so far was measured from');
    });

    it('names the defects that live only in a state, so reaching one has a payoff', () => {
      expect(interactivePrompt()).toContain('rendered below the fold or clipped by its own container');
      expect(interactivePrompt()).toContain('whose dismiss control sits outside the viewport');
    });

    it('still teaches the pairing, which is the half that makes the state survive', () => {
      expect(interactivePrompt()).toContain('called WITHOUT a `path`');
      expect(interactivePrompt()).toContain('name the state in the `summary`');
    });

    it('drops the claim that the run may not click, which is false here and would be obeyed', () => {
      expect(interactivePrompt()).not.toContain('This run may not click or type');
    });
  });

  it('asks for none of it when the phase built no way to reach a state', () => {
    // The mirror. A non-destructive run told to submit a form spends its
    // timebox discovering it cannot, and reports the refusals as findings.
    expect(prompt()).not.toContain('and again in place for each state that page has behind a control');
    expect(prompt()).not.toContain('Do this for every capability whose interface has a state behind a control');
    expect(prompt()).not.toContain('rendered below the fold or clipped by its own container');
    expect(prompt()).toContain('This run may not click or type');
  });
});

describe('runAssessmentPhase — the browser it builds for D5', () => {
  /** Records every dispatch's config, so the tools a producer was actually offered can be asserted. */
  function recordingClient(messages: readonly SDKMessage[]): { client: SdkClient; configs: RunnerQueryConfig[] } {
    const configs: RunnerQueryConfig[] = [];
    const client = createSdkClientFrom((_prompt: string, config: RunnerQueryConfig) => {
      configs.push(config);
      return queryFrom(messages);
    });
    return { client, configs };
  }

  function visualResult(key: string): Record<string, unknown> {
    return {
      capability_key: key,
      dimension: 'visual',
      score: 3,
      confidence: 'tested',
      rationale: 'Measured at both viewports; the total scrolls off screen at 390px.',
      scenarios_run: 2,
    };
  }

  const WEB_MAP: CapabilityMap = { ...MAP, capabilities: [WEB_CAPABILITY] };

  async function runVisual(client: SdkClient, extra: Partial<Parameters<typeof runAssessmentPhase>[0]> = {}) {
    return runAssessmentPhase({
      capabilityMap: WEB_MAP,
      targetEnv: READY_TARGET_ENV,
      repoSource: makeRepoSource(),
      recorder: new EvidenceRecorder([], () => FIXED_NOW),
      sdkClient: client,
      auditLog: new AuditLog(() => 'FIXED'),
      producers: [VISUAL_PRODUCER],
      launchBrowser: () => {
        throw new Error('this test must never start a browser');
      },
      now: () => FIXED_NOW,
      ...extra,
    });
  }

  it('offers the visual producer a browser, and never starts one nobody calls', async () => {
    // `launchBrowser` throws on purpose. The session is lazy — Chromium starts
    // on the first tool call — so a phase that built the tools and dispatched
    // without using them has launched nothing, and this test proves it.
    const { client, configs } = recordingClient([resultWith([visualResult('web:checkout:pay')])]);
    const result = await runVisual(client);

    expect(result.outcomes).toEqual([{ dimension: 'visual', label: 'D5 · Visual', ran: true, reason: null }]);
    const offered = (configs[0]?.extraTools ?? []).map((tool) => tool.name);
    expect(offered).toContain('inspect_layout');
    expect(offered).toContain('browser_open');
    // Nothing that mutates, because this target was provisioned under a
    // non-destructive action policy and the phase forwards it. The flag used
    // to be hard-coded here, which made this assertion true of every target
    // there has ever been — see the tests below for the other policy.
    expect(offered).not.toContain('browser_click');
    expect(offered).not.toContain('browser_fill');
    expect(configs[0]?.nonDestructiveOnly).toBe(true);
  });

  /** A target whose operator permitted actions — the other half of the policy. */
  const ACTIONS_PERMITTED = { ...READY_TARGET_ENV, nonDestructiveOnly: false } as ProvisionedTargetEnv;

  it('offers D5 click and fill when the target permits actions, so a rendering behind an interaction can be measured', async () => {
    // A modal, an expanded menu and a form showing its validation errors have
    // no URL. Without these the visual score was a score for the quietest
    // version of each page, published as a score for the page.
    const { client, configs } = recordingClient([resultWith([visualResult('web:checkout:pay')])]);
    await runVisual(client, { targetEnv: ACTIONS_PERMITTED });

    const offered = (configs[0]?.extraTools ?? []).map((tool) => tool.name);
    expect(offered).toContain('browser_click');
    expect(offered).toContain('browser_fill');
    expect(offered).toContain('inspect_layout');
  });

  it('withholds them from a production target nobody authorized, rather than reading the policy flag alone', async () => {
    // Fail-closed on the second authority. `env/mode-b.ts` refuses to provision
    // a production target carrying neither, so one that arrives here with
    // neither came by a path this phase cannot account for.
    const { client, configs } = recordingClient([resultWith([visualResult('web:checkout:pay')])]);
    await runVisual(client, {
      targetEnv: { ...READY_TARGET_ENV, targetEnvironment: 'production', nonDestructiveOnly: false } as ProvisionedTargetEnv,
    });

    const offered = (configs[0]?.extraTools ?? []).map((tool) => tool.name);
    expect(offered).not.toContain('browser_click');
    expect(offered).not.toContain('browser_fill');
    // Still measured. Withholding interaction is not blocking the dimension —
    // that conflation blocked all 49 capabilities of an authorized target once.
    expect(offered).toContain('inspect_layout');
  });

  it('offers them against a production target the operator did authorize', async () => {
    const { client, configs } = recordingClient([resultWith([visualResult('web:checkout:pay')])]);
    await runVisual(client, {
      targetEnv: {
        ...READY_TARGET_ENV,
        targetEnvironment: 'production',
        nonDestructiveOnly: false,
        productionAuthorized: true,
      } as ProvisionedTargetEnv,
    });

    const offered = (configs[0]?.extraTools ?? []).map((tool) => tool.name);
    expect(offered).toContain('browser_click');
    expect(offered).toContain('browser_fill');
  });

  it('tells the model which of the two inspection modes it actually has', async () => {
    // A prompt that promises a tool the phase did not register is worse than
    // one that never mentioned it. A prompt that stays silent about a tool the
    // model does have is a timebox spent measuring front doors with the means
    // to go further sitting unused. Both are the same bug: the prompt and the
    // tool list disagreeing about what this run can do.
    const prompts: string[] = [];
    const client = createSdkClientFrom((prompt: string) => {
      prompts.push(prompt);
      return queryFrom([resultWith([visualResult('web:checkout:pay')])]);
    });

    await runVisual(client, { targetEnv: ACTIONS_PERMITTED });
    expect(prompts[0]).toContain('WITHOUT a `path`');
    expect(prompts[0]).toContain('measures ONE viewport');
    expect(prompts[0]).not.toContain('may not click or type');

    prompts.length = 0;
    await runVisual(client);
    expect(prompts[0]).toContain('may not click or type');
    expect(prompts[0]).not.toContain('WITHOUT a `path`');
  });

  it('gives them to D3 as well as D5, and keeps them from D6, when the target permits actions', async () => {
    // D6 cannot use them: `measure_performance` navigates on a cleared cache by
    // definition, so a state a click produced is discarded by the very call
    // that would measure it — and a tool offered for nothing is a timebox spent
    // building states nothing reads.
    //
    // D3 can, now that `inspect_usability` walks in place. The tab order of an
    // open dialog and the announcement of a validation message are real
    // measurements that no inspection of a URL reaches.
    const { client, configs } = recordingClient([resultWith([visualResult('web:checkout:pay')])]);
    await runAssessmentPhase({
      capabilityMap: WEB_MAP,
      targetEnv: ACTIONS_PERMITTED,
      repoSource: makeRepoSource(),
      recorder: new EvidenceRecorder([], () => FIXED_NOW),
      sdkClient: client,
      auditLog: new AuditLog(() => 'FIXED'),
      producers: [VISUAL_PRODUCER, PERFORMANCE_PRODUCER, USABILITY_PRODUCER],
      launchBrowser: () => {
        throw new Error('this test must never start a browser');
      },
      now: () => FIXED_NOW,
    });

    const namesFor = (index: number): string[] => (configs[index]?.extraTools ?? []).map((tool) => tool.name);
    expect(namesFor(0)).toContain('browser_click');
    expect(namesFor(1)).not.toContain('browser_click');
    expect(namesFor(1)).not.toContain('browser_fill');
    expect(namesFor(2)).toContain('browser_click');
    expect(namesFor(2)).toContain('browser_fill');

    // And still not `browser_open` for D3 — a page it loads is a page a `path`
    // already loads, with the confinement check in one place, and offering it
    // adds only a way to leave a page sitting and then measure it as a state.
    expect(namesFor(2)).not.toContain('browser_open');
  });

  it('admits visual results and gives every capability exactly one', async () => {
    const { client } = recordingClient([resultWith([visualResult('web:checkout:pay')])]);
    const result = await runVisual(client);
    expect(result.dimension_results).toHaveLength(1);
    expect(result.dimension_results[0]?.dimension).toBe('visual');
    expect(result.dimension_results[0]?.score).toBe(3);
  });

  it('backfills a blocked visual result for a capability the producer skipped', async () => {
    const { client } = recordingClient([resultWith([])]);
    const result = await runVisual(client);
    expect(result.dimension_results[0]?.confidence).toBe('blocked');
    expect(result.dimension_results[0]?.blocked_reason).toContain('not_assessed');
  });

  it('seeds a minted identity into the redaction set before anything can navigate', async () => {
    // For an E2E-encrypted product this is a private key. The first screenshot
    // of a page that renders it would otherwise write it into a durable
    // artifact — pixels cannot be scrubbed after the fact.
    const recorder = new EvidenceRecorder([], () => FIXED_NOW);
    const { client } = recordingClient([resultWith([visualResult('web:checkout:pay')])]);
    await runVisual(client, {
      recorder,
      identityState: [{ origin: 'https://example.test', localStorage: [{ name: 'identity', value: 'super-secret-key' }] }],
    });
    const captured = recorder.record({
      kind: 'api_response',
      contentType: 'text/plain',
      summary: 'a response that echoes the identity',
      body: 'the key is super-secret-key',
      call: { method: 'GET', path: '/me', status: 200 },
    });
    expect(captured.body).not.toContain('super-secret-key');
  });

  it('carries the testing phase\'s cookie jar in, so the pages measured are the signed-in ones', async () => {
    // The defect this closes: `identityState` above carries `localStorage` and
    // nothing else, which is the whole session for a no-login product and none
    // of it for the ordinary case. On example-math
    // 3050122550b5ff39df0792cfcc375010 the testing phase exercised five
    // capabilities behind the login and D5 came back `blocked — Redirected to
    // login screen` on every one of them.
    //
    // Observed through the redaction set because that is where the seeding is
    // externally visible without starting a browser: `seedCookies` announces
    // through the same `onCredential` the store uses for a cookie it captured
    // itself, so a value reaching the recorder proves it reached the store the
    // browser and `http_request` share.
    const recorder = new EvidenceRecorder([], () => FIXED_NOW);
    const { client } = recordingClient([resultWith([visualResult('web:checkout:pay')])]);
    await runVisual(client, {
      recorder,
      sessionCookies: [
        {
          name: 'sid',
          value: 'a-live-session',
          domain: 'example.test',
          hostOnly: true,
          path: '/',
          secure: true,
          httpOnly: true,
        },
      ],
    });
    const captured = recorder.record({
      kind: 'api_response',
      contentType: 'text/plain',
      summary: 'a response that echoes the session cookie',
      body: 'Cookie: sid=a-live-session',
      call: { method: 'GET', path: '/me', status: 200 },
    });
    expect(captured.body).not.toContain('a-live-session');
  });

  it('carries the testing phase\'s localStorage in, so a token-in-storage product is signed in too', async () => {
    // The other half of the same defect. A cookie jar is the whole session for
    // a product that keeps it in a cookie and none of it for a magic-link SPA
    // that re-reads an access token out of storage on load — which was the
    // shape of example-math, whose provisioning said `signed in with the
    // configured test account` while this phase opened every page signed out.
    //
    // Observed through the redaction set for the same reason as the jar above:
    // `seedOriginState` announces through the same `onCredential`, so a value
    // reaching the recorder proves it reached the store the browser seeds its
    // context from.
    const recorder = new EvidenceRecorder([], () => FIXED_NOW);
    const { client } = recordingClient([resultWith([visualResult('web:checkout:pay')])]);
    await runVisual(client, {
      recorder,
      sessionOriginState: [
        { origin: 'https://example.test', localStorage: [{ name: 'access_token', value: 'a-live-access-token' }] },
      ],
    });
    const captured = recorder.record({
      kind: 'api_response',
      contentType: 'text/plain',
      summary: 'a response that echoes the stored token',
      body: 'Authorization: Bearer a-live-access-token',
      call: { method: 'GET', path: '/me', status: 200 },
    });
    expect(captured.body).not.toContain('a-live-access-token');
  });

  it('leaves the store alone when the run holds no storage', async () => {
    // Every run against a product that writes none. Empty has to be
    // indistinguishable from absent, exactly as for the jar.
    const { client, configs } = recordingClient([resultWith([visualResult('web:checkout:pay')])]);
    const result = await runVisual(client, { sessionOriginState: [] });
    expect(result.outcomes[0]?.ran).toBe(true);
    expect(configs).toHaveLength(1);
  });

  it('leaves the store alone when the run holds no cookies', async () => {
    // Every anonymous run, and every no-login product. An empty jar has to be
    // indistinguishable from no jar at all, or this phase changes behaviour
    // for targets the change has nothing to do with.
    const { client, configs } = recordingClient([resultWith([visualResult('web:checkout:pay')])]);
    const result = await runVisual(client, { sessionCookies: [] });
    expect(result.outcomes[0]?.ran).toBe(true);
    expect(configs).toHaveLength(1);
  });

  it('builds no browser when the target never came up, and the producer says so', async () => {
    const { client, configs } = recordingClient([resultWith([visualResult('web:checkout:pay')])]);
    const result = await runVisual(client, {
      targetEnv: { status: 'failed', reason: 'dns' } as unknown as Parameters<typeof runAssessmentPhase>[0]['targetEnv'],
    });
    expect(configs).toHaveLength(0);
    expect(result.outcomes[0]?.ran).toBe(false);
    expect(result.outcomes[0]?.reason).toContain('target_unreachable');
  });
});

// ---------------------------------------------------------------------------
// D6 — performance
// ---------------------------------------------------------------------------

function performanceContext(overrides: Partial<AssessmentContext> = {}): AssessmentContext {
  return {
    capabilities: [WEB_CAPABILITY],
    targetEnv: READY_TARGET_ENV,
    repoSource: makeRepoSource(),
    recorder: new EvidenceRecorder([], () => FIXED_NOW),
    browserTools: [
      { name: 'measure_performance', description: '', parameters: {}, run: () => Promise.resolve('') },
      { name: 'browser_open', description: '', parameters: {}, run: () => Promise.resolve('') },
      { name: 'inspect_layout', description: '', parameters: {}, run: () => Promise.resolve('') },
    ],
    ...overrides,
  };
}

describe('PERFORMANCE_PRODUCER — when it declines, and why', () => {
  it('runs when the product is reachable, has a web surface, and the run can capture evidence', () => {
    expect(PERFORMANCE_PRODUCER.availability(performanceContext())).toEqual({ available: true });
  });

  it('declines an empty capability map', () => {
    const availability = PERFORMANCE_PRODUCER.availability(performanceContext({ capabilities: [] }));
    expect(availability.available === false && availability.reason).toContain('no_capabilities');
  });

  it('declines without a recorder, because a performance finding could cite nothing', () => {
    const context: Record<string, unknown> = { ...performanceContext() };
    delete context.recorder;
    const availability = PERFORMANCE_PRODUCER.availability(context as unknown as AssessmentContext);
    expect(availability.available === false && availability.reason).toContain('no_recorder');
  });

  it('declines an unreachable target, and says a bundler config is an intent rather than a page weight', () => {
    const availability = PERFORMANCE_PRODUCER.availability(
      performanceContext({ targetEnv: { status: 'failed' } as unknown as AssessmentContext['targetEnv'] }),
    );
    expect(availability.available === false && availability.reason).toContain('target_unreachable');
    expect(availability.available === false && availability.reason).toContain('states an intent, not a page weight');
  });

  it('declines a product with no web surface rather than reporting one whose interfaces it cannot load', () => {
    const availability = PERFORMANCE_PRODUCER.availability(performanceContext({ capabilities: [CLI_CAPABILITY] }));
    expect(availability.available === false && availability.reason).toContain('no_web_surface');
  });

  it('declines when the phase built a browser without the tool it needs', () => {
    // Not merely "no browser": a browser built for D5 alone carries
    // inspect_layout and no measure_performance, and running against it would
    // produce a dimension measured by nothing.
    const availability = PERFORMANCE_PRODUCER.availability(
      performanceContext({ browserTools: [{ name: 'inspect_layout', description: '', parameters: {}, run: () => Promise.resolve('') }] }),
    );
    expect(availability.available === false && availability.reason).toContain('no_browser');
  });

  it('is offered its own tools and not the visual producer’s', () => {
    // The two spoil each other: an inspection leaves the cache warm, and a
    // warm cache reports what a product re-uses rather than what it ships.
    const offered = PERFORMANCE_PRODUCER.tools?.(performanceContext())?.map((tool) => tool.name) ?? [];
    expect(offered).toContain('measure_performance');
    expect(offered).not.toContain('inspect_layout');

    const visual = VISUAL_PRODUCER.tools?.(performanceContext())?.map((tool) => tool.name) ?? [];
    expect(visual).toContain('inspect_layout');
    expect(visual).not.toContain('measure_performance');
  });
});

describe('PERFORMANCE_PRODUCER — the prompt', () => {
  const prompt = (overrides: Partial<AssessmentContext> = {}) => PERFORMANCE_PRODUCER.buildPrompt(performanceContext(overrides));

  it('says which half of the numbers travel and which half do not', () => {
    // The single most likely way this dimension goes wrong: a rationale that
    // reads a fast millisecond figure taken from a datacentre link as a claim
    // about what a user experiences.
    expect(prompt()).toContain('a poor rating here is evidence, and a good rating here is not');
    expect(prompt()).toContain('Properties of the product, true for every user');
    expect(prompt()).toContain('Never write a rationale that turns a good millisecond figure into a claim about users');
  });

  it('forbids reading an unmeasured metric as a pass', () => {
    expect(prompt()).toContain('UNMEASURED is not a pass');
    expect(prompt()).toContain('That is not a score of zero and not a good result');
  });

  it('tells the model that page weight is a lower bound when resources could not be sized', () => {
    expect(prompt()).toContain('the real page weight is HIGHER than the figure stated');
  });

  it('tells the model not to open the page first, because the numbers describe the navigation the tool performs', () => {
    expect(prompt()).toContain('Do not call `browser_open` first and then measure');
    expect(prompt()).toContain('Measure each page once');
  });

  it('tells the model to block rather than score a page it did not mean to load', () => {
    expect(prompt()).toContain('sign-in screen');
    expect(prompt()).toContain('A sign-in screen is small and fast');
  });

  it('says what may and may not be claimed about an endpoint the page called', () => {
    expect(prompt()).toContain("If a capability's endpoint appears in that list");
    expect(prompt()).toContain('the endpoint was not exercised by any page that was measured');
  });

  it('spells out the schema fields a performance finding needs, because one that misses them is dropped', () => {
    expect(prompt()).toContain('kind: "test_output"');
    expect(prompt()).toContain('"kind": "route"');
    expect(prompt()).toContain('`source: "reproduced"`');
    expect(prompt()).toContain('reproduction_steps');
    expect(prompt()).toContain('a picture of a page is not evidence of its speed');
  });

  it('forbids an inferred confidence, because a config file is an intention rather than a measurement', () => {
    expect(prompt()).toContain('Do not use `"inferred"` for this dimension');
    expect(prompt()).toContain('none of them is a measurement of what the product served');
  });

  it('lists the web capabilities to assess, and keeps a CLI blocked rather than inapplicable', () => {
    const text = prompt({ capabilities: [WEB_CAPABILITY, CLI_CAPABILITY] });
    expect(text).toContain('web:checkout:pay');
    expect(text).toContain('cli:admin:seed');
    // The convenient lie, refused. A command invocation has a duration; this
    // platform cannot measure it because the probe drives a browser. Calling
    // that inapplicable would erase our own remaining work from coverage.
    expect(text).toContain('DO have a performance worth measuring');
    expect(text).toContain('confidence: "blocked"');
    expect(text).toContain('erase our own remaining work from the coverage number');
    expect(text).not.toContain('confidence: "not_applicable"');
  });

  it('asks only for performance and says the other dimensions are assessed elsewhere', () => {
    expect(prompt()).toContain('dimension: "performance"');
    expect(prompt()).toContain('results for them will be discarded');
  });

  it('says a clean page is a 5, so a fast plain page is not marked down', () => {
    expect(prompt()).toContain('is a 5 for the capabilities it serves');
  });
});

describe('runAssessmentPhase — the browser it builds for D6', () => {
  const WEB_MAP_D6: CapabilityMap = { ...MAP, capabilities: [WEB_CAPABILITY] };

  function recordingClientD6(messages: readonly SDKMessage[]): { client: SdkClient; configs: RunnerQueryConfig[] } {
    const configs: RunnerQueryConfig[] = [];
    const client = createSdkClientFrom((_prompt: string, config: RunnerQueryConfig) => {
      configs.push(config);
      return queryFrom(messages);
    });
    return { client, configs };
  }

  const performanceResult = (key: string): Record<string, unknown> => ({
    capability_key: key,
    dimension: 'performance',
    score: 2,
    confidence: 'tested',
    rationale: 'LCP 5.1s and 3.8MB transferred on a cleared cache, measured from the platform rather than a device.',
    scenarios_run: 1,
  });

  it('offers the performance producer measure_performance and never the visual tool', async () => {
    const { client, configs } = recordingClientD6([resultWith([performanceResult('web:checkout:pay')])]);
    const result = await runAssessmentPhase({
      capabilityMap: WEB_MAP_D6,
      targetEnv: READY_TARGET_ENV,
      repoSource: makeRepoSource(),
      recorder: new EvidenceRecorder([], () => FIXED_NOW),
      sdkClient: client,
      auditLog: new AuditLog(() => 'FIXED'),
      producers: [PERFORMANCE_PRODUCER],
      launchBrowser: () => {
        throw new Error('this test must never start a browser');
      },
      now: () => FIXED_NOW,
    });

    expect(result.outcomes).toEqual([{ dimension: 'performance', label: 'D6 · Performance', ran: true, reason: null }]);
    const offered = (configs[0]?.extraTools ?? []).map((tool) => tool.name);
    expect(offered).toContain('measure_performance');
    expect(offered).not.toContain('inspect_layout');
    expect(offered).not.toContain('browser_click');
    expect(configs[0]?.nonDestructiveOnly).toBe(true);
    expect(result.dimension_results).toHaveLength(1);
    expect(result.dimension_results[0]?.dimension).toBe('performance');
  });

  it('produces nothing for the dimension when the target never came up, and says why', async () => {
    const { client } = recordingClientD6([resultWith([performanceResult('web:checkout:pay')])]);
    const result = await runAssessmentPhase({
      capabilityMap: WEB_MAP_D6,
      targetEnv: { status: 'failed' } as unknown as AssessmentContext['targetEnv'],
      repoSource: makeRepoSource(),
      recorder: new EvidenceRecorder([], () => FIXED_NOW),
      sdkClient: client,
      auditLog: new AuditLog(() => 'FIXED'),
      producers: [PERFORMANCE_PRODUCER],
      now: () => FIXED_NOW,
    });

    expect(result.dimension_results).toHaveLength(0);
    expect(result.outcomes[0]?.ran).toBe(false);
    expect(result.outcomes[0]?.reason).toContain('target_unreachable');
  });
});

// ---------------------------------------------------------------------------
// D3 — usability
// ---------------------------------------------------------------------------

function usabilityContext(overrides: Partial<AssessmentContext> = {}): AssessmentContext {
  return {
    capabilities: [WEB_CAPABILITY],
    targetEnv: READY_TARGET_ENV,
    repoSource: makeRepoSource(),
    recorder: new EvidenceRecorder([], () => FIXED_NOW),
    browserTools: [
      { name: 'inspect_usability', description: '', parameters: {}, run: () => Promise.resolve('') },
      { name: 'browser_open', description: '', parameters: {}, run: () => Promise.resolve('') },
      { name: 'inspect_layout', description: '', parameters: {}, run: () => Promise.resolve('') },
      { name: 'measure_performance', description: '', parameters: {}, run: () => Promise.resolve('') },
    ],
    ...overrides,
  };
}

describe('USABILITY_PRODUCER — when it declines, and why', () => {
  it('runs when the product is reachable, has a web surface, and the run can capture evidence', () => {
    expect(USABILITY_PRODUCER.availability(usabilityContext())).toEqual({ available: true });
  });

  it('declines an empty capability map', () => {
    const availability = USABILITY_PRODUCER.availability(usabilityContext({ capabilities: [] }));
    expect(availability.available).toBe(false);
    expect(availability.available === false && availability.reason).toContain('no_capabilities');
  });

  it('declines without a recorder, because a usability finding could cite nothing', () => {
    // The inspection report is the artifact a usability finding cites, and a
    // finding that cites nothing is schema-invalid and dropped. A run with no
    // recorder would therefore produce no usability findings at all, and
    // scoring anchors a dimension with no findings at 5.
    const context: Record<string, unknown> = { ...usabilityContext() };
    delete context.recorder;
    const availability = USABILITY_PRODUCER.availability(context as unknown as AssessmentContext);
    expect(availability.available).toBe(false);
    expect(availability.available === false && availability.reason).toContain('no_recorder');
  });

  it('declines an unreachable target, and says a component in source is not a rendered control', () => {
    // The distance from D4 again: a repository holds every component this
    // product renders, and reading them would produce a fluent usability
    // answer. None of it establishes whether the rendered button takes focus.
    const availability = USABILITY_PRODUCER.availability(
      usabilityContext({ targetEnv: { status: 'failed', reason: 'dns' } as unknown as AssessmentContext['targetEnv'] }),
    );
    expect(availability.available).toBe(false);
    expect(availability.available === false && availability.reason).toContain('target_unreachable');
    expect(availability.available === false && availability.reason).toContain(
      'a component that renders a button in source does not tell you whether the rendered button takes focus',
    );
  });

  it('declines a product with no web surface rather than scoring one whose interfaces are not pages', () => {
    const availability = USABILITY_PRODUCER.availability(usabilityContext({ capabilities: [CLI_CAPABILITY] }));
    expect(availability.available).toBe(false);
    expect(availability.available === false && availability.reason).toContain('no_web_surface');
  });

  it('declines when the run could not build a browser at all', () => {
    const availability = USABILITY_PRODUCER.availability(usabilityContext({ browserTools: [] }));
    expect(availability.available).toBe(false);
    expect(availability.available === false && availability.reason).toContain('no_browser');
  });

  it('declines a browser built for the other dimensions, because nothing in it walks a tab order', () => {
    // Not merely "no browser": a phase that built inspect_layout and
    // measure_performance but not inspect_usability hands this producer an
    // empty tool list, and an empty tool list is not an error anywhere. The
    // producer would run, measure nothing, find nothing, and land the whole
    // dimension on scoring's anchor of 5.
    const availability = USABILITY_PRODUCER.availability(
      usabilityContext({
        browserTools: [
          { name: 'inspect_layout', description: '', parameters: {}, run: () => Promise.resolve('') },
          { name: 'measure_performance', description: '', parameters: {}, run: () => Promise.resolve('') },
        ],
      }),
    );
    expect(availability.available).toBe(false);
    expect(availability.available === false && availability.reason).toContain('no_browser');
  });

  it('is offered inspect_usability alone, and not browser_open even though the phase built one', () => {
    // browser_open is withheld on purpose rather than forgotten: a tab order is
    // a property of a freshly loaded document, so a page an earlier call left
    // part-way through a flow has a tab order that describes that state. The
    // other two are the neighbouring dimensions' tools, and D5 already measures
    // the one thing the two overlap on at two widths where this runs at one.
    expect(USABILITY_PRODUCER.tools?.(usabilityContext())?.map((tool) => tool.name)).toEqual(['inspect_usability']);
  });

  it('is offered nothing when the phase built no browser', () => {
    const context: Record<string, unknown> = { ...usabilityContext() };
    delete context.browserTools;
    expect(USABILITY_PRODUCER.tools?.(context as unknown as AssessmentContext)).toEqual([]);
  });
});

describe('USABILITY_PRODUCER — the prompt', () => {
  const prompt = (overrides: Partial<AssessmentContext> = {}) => USABILITY_PRODUCER.buildPrompt(usabilityContext(overrides));

  it('names the target it is assessing', () => {
    expect(prompt()).toContain('https://example.test');
  });

  it('says outright that the run never operated the product', () => {
    expect(prompt()).toContain('You did not use this product.');
    expect(prompt()).toContain('Everything you may say about its usability comes from what the tool measured.');
  });

  /**
   * The questions this test names are the ones a language model answers most
   * fluently and least truthfully: "is this discoverable", "is the cognitive
   * load high", "would a first-time user understand this" all have confident
   * answers available from a repository alone, and none of them is a
   * measurement. The prompt has to refuse them by name.
   */
  it('refuses the usability questions a model can answer from source without measuring anything', () => {
    expect(prompt()).toContain('whether a flow is intuitive, whether wording is clear');
    expect(prompt()).toContain('a component file tells you what was written, not what a person can operate');
  });

  /**
   * The single sentence that separates this dimension from a flattering one. A
   * page whose inspection turns up nothing has demonstrated the absence of the
   * handful of defects this probe can see, and a rationale that reads that as
   * "pleasant to use" scores the whole dimension from a fraction of it.
   */
  it('says a clean report is the absence of specific defects and not a good product', () => {
    expect(prompt()).toContain('A page with no measurable defect is not a demonstrated pleasure to use.');
    expect(prompt()).toContain('It is the absence of the specific defects this probe can see.');
  });

  /**
   * The failure this dimension exists to avoid, stated in the prompt: a page
   * that was never walked reads exactly like a page that was walked and found
   * clean, unless the model is told to look at which one it got. Scoring the
   * first as the second publishes a perfect usability score for an interface
   * nothing measured.
   */
  it('turns each of the four phrases that mean the measurement did not happen into a blocked confidence', () => {
    const text = prompt();
    expect(text).toContain('UNMEASURED is not a pass');
    expect(text).toContain('NOT ATTEMPTED');
    expect(text).toContain('stopped early because it failed');
    expect(text).toContain('treat this page as UNMEASURED');
    expect(text).toContain('UNMEASURED at every stop');
    expect(text).toContain('A dimension with no findings scores 5 by default');
  });

  it('separates a lower bound, which may be scored at partial, from a measurement that did not happen', () => {
    expect(prompt()).toContain('clean prefix');
    expect(prompt()).toContain('landed on an iframe or a shadow host');
    expect(prompt()).toContain('`confidence: "partial"`');
  });

  /**
   * The larger half of usability is on the other side of the non-destructive
   * line, and the model has to be told so rather than left to fill the gap.
   * What a product says when someone submits a bad form is the best usability
   * evidence there is, it is unreachable here, and a validation file in the
   * repository is close enough to it to be mistaken for it.
   */
  it('says the run cannot click, type or submit, so error handling is out of reach', () => {
    expect(prompt()).toContain('you have no way to click, type or submit');
    expect(prompt()).toContain('is out of reach for this run');
    expect(prompt()).toContain('Do not infer error handling from validation code in the repository');
  });

  /**
   * The two modes, and the rule they share: the prompt describes the tools the
   * phase actually built, never the target's policy read a second time. A
   * prompt promising a tool that is not there wastes the timebox on refusals;
   * one silent about a tool that is there spends it measuring front doors.
   */
  describe('on a target that permits actions', () => {
    const interactiveContext = (): Partial<AssessmentContext> => ({
      browserTools: [
        { name: 'inspect_usability', description: '', parameters: {}, run: () => Promise.resolve('') },
        { name: 'browser_click', description: '', parameters: {}, run: () => Promise.resolve('') },
        { name: 'browser_fill', description: '', parameters: {}, run: () => Promise.resolve('') },
      ],
    });

    it('teaches the pairing, because either half alone measures the empty form', () => {
      const text = prompt(interactiveContext());
      expect(text).toContain('WITHOUT a `path`');
      expect(text).toContain('loading nothing');
      expect(text).toContain('Name the state in the `summary`');
    });

    it('asks for the one measurement this dimension was written to apologise for not having', () => {
      // What a product says when someone submits a bad form is the best
      // usability evidence there is. Left unnamed, a model will inspect the
      // pages it can find a route for and never think to build a state.
      const text = prompt(interactiveContext());
      expect(text).toContain('submit it empty or with a value it will reject');
      expect(text).toContain('announced to a reader who cannot see it');
      expect(text).toContain('which is what every usability score this platform has published so far was measured from');
    });

    it('drops the claim that the run cannot click, which is false here and would be obeyed', () => {
      const text = prompt(interactiveContext());
      expect(text).not.toContain('you have no way to click, type or submit');
      expect(text).not.toContain('You did not complete a task in it, fill in a form, or see an error message.');
    });

    it('requires the steps that built the state, or the reproduction leads a reader to the wrong page', () => {
      // A finding whose steps reproduce the empty form is a finding a reader
      // follows, fails to see, and concludes is wrong.
      const text = prompt(interactiveContext());
      expect(text).toContain('must include the clicks and fills that built the state');
      expect(text).toContain('reproduce the empty page, where the defect is not');
    });

    it('keeps an in-place walk from standing in for the page that opens it', () => {
      const text = prompt(interactiveContext());
      expect(text).toContain('a measurement of one state, at one width');
      expect(text).toContain('do not let a clean walk of a dialog stand in for the page that opens it');
    });

    it('says an in-place traversal resumes rather than restarting, or its stop count reads as the page\'s', () => {
      // Measured against a real Chromium, not assumed: the browser's
      // sequential focus starting point survives the probe's blur, so the walk
      // continues from the state. A model that thinks it started at the top
      // reads "two stops" as a page with two focusable controls.
      const text = prompt(interactiveContext());
      expect(text).toContain('It resumes from wherever the state left focus, not from the top of the document');
      expect(text).toContain('it does not mean the page has two');
    });

    it('names the two defects that live only in a state, with the consequence that sets their severity', () => {
      const text = prompt(interactiveContext());
      expect(text).toContain('runs straight back out into the page behind it');
      expect(text).toContain('no label association and no live region');
    });
  });

  it('says nothing about walking in place when the phase did not build the tools to reach a state', () => {
    // The mirror of the above. A non-destructive run told to reach a state
    // first spends its timebox discovering it cannot.
    const text = prompt();
    expect(text).not.toContain('WITHOUT a `path`');
    expect(text).not.toContain('submit it empty or with a value it will reject');
    expect(text).toContain('`inspect_usability` will only load a path');
  });

  it('forbids an inferred confidence, because an aria-label in source is an intention rather than a rendering', () => {
    expect(prompt()).toContain('Do not use `"inferred"` for this dimension');
    expect(prompt()).toContain('none of them is a measurement of what the browser rendered');
  });

  it('spells out the schema fields a usability finding needs, because one that misses them is dropped', () => {
    expect(prompt()).toContain('kind: "test_output"');
    expect(prompt()).toContain('"kind": "route"');
    expect(prompt()).toContain('`source: "reproduced"`');
    expect(prompt()).toContain('reproduction_steps');
    expect(prompt()).toContain('A finding with no evidence is dropped, not downgraded.');
  });

  it('says the screenshot is context rather than the citation, because it cannot show a tab order', () => {
    expect(prompt()).toContain('it cannot show a tab order');
  });

  it('tells the model not to open the page first, and not to guess the path it inspects', () => {
    expect(prompt()).toContain('Do not call `browser_open` first');
    expect(prompt()).toContain('a 404 has a tab order too');
  });

  it('tells the model to block rather than score a page it did not mean to load', () => {
    // The sign-in screen is the specific trap here rather than a general one:
    // two labelled fields and a short clean tab order measure well, so a run
    // that never reached the capability reports a good score for it.
    expect(prompt()).toContain('a sign-in screen, a consent wall or an error page');
    expect(prompt()).toContain('A sign-in screen has two fields and a clean tab order');
  });

  it('asks for extent rather than a sample', () => {
    expect(prompt()).toContain('Report EXTENT, not just an example');
  });

  it('lists the web capabilities to assess, and keeps a CLI blocked rather than inapplicable', () => {
    const text = prompt({ capabilities: [WEB_CAPABILITY, CLI_CAPABILITY] });
    expect(text).toContain('`web:checkout:pay`');
    expect(text).toContain('`cli:admin:seed` (cli)');
    // A CLI has help text, flag names and error messages — every one of them
    // a usability question this platform does not yet ask. That is a gap and
    // must keep reading as one.
    expect(text).toContain('DO have a usability worth measuring');
    expect(text).toContain('confidence: "blocked"');
    // Not asserted by absence of the string: the prompt's standing rule about
    // API-served capabilities names not_applicable whether or not any is in
    // scope. What must be absent is the CLI landing in the inapplicable list.
    expect(text).not.toContain('have no usability to measure');
  });

  it('calls an API capability inapplicable rather than something the run failed to reach', () => {
    const text = prompt({ capabilities: [WEB_CAPABILITY, API_CAPABILITY] });
    expect(text).toContain('A capability with no interface of its own has no usability at all');
    expect(text).toContain('confidence: "not_applicable"');
    expect(text).toContain('`api:orders:list` (api)');
  });

  it('asks only for usability and says the other dimensions are assessed elsewhere', () => {
    expect(prompt()).toContain('dimension: "usability"');
    expect(prompt()).toContain('results for them will be discarded');
  });
});

describe('runAssessmentPhase — the browser it builds for D3', () => {
  const WEB_MAP_D3: CapabilityMap = { ...MAP, capabilities: [WEB_CAPABILITY] };

  function recordingClientD3(messages: readonly SDKMessage[]): { client: SdkClient; configs: RunnerQueryConfig[] } {
    const configs: RunnerQueryConfig[] = [];
    const client = createSdkClientFrom((_prompt: string, config: RunnerQueryConfig) => {
      configs.push(config);
      return queryFrom(messages);
    });
    return { client, configs };
  }

  const usabilityResult = (key: string): Record<string, unknown> => ({
    capability_key: key,
    dimension: 'usability',
    score: 2,
    confidence: 'tested',
    rationale: 'Tabbed through /checkout: 6 of the 11 controls have no accessible name, including the primary action.',
    scenarios_run: 1,
  });

  async function runUsability(client: SdkClient, extra: Partial<Parameters<typeof runAssessmentPhase>[0]> = {}) {
    return runAssessmentPhase({
      capabilityMap: WEB_MAP_D3,
      targetEnv: READY_TARGET_ENV,
      repoSource: makeRepoSource(),
      recorder: new EvidenceRecorder([], () => FIXED_NOW),
      sdkClient: client,
      auditLog: new AuditLog(() => 'FIXED'),
      producers: [USABILITY_PRODUCER],
      launchBrowser: () => {
        throw new Error('this test must never start a browser');
      },
      now: () => FIXED_NOW,
      ...extra,
    });
  }

  it('builds its browser with the usability probe permitted, and offers that tool and no other', async () => {
    // inspect_usability only exists in a tool list built with
    // `usabilityInspectionPermitted`, so its presence here is what proves the
    // phase set the flag. The absences are the rest of the contract: no
    // browser_open to leave a page part-way through a flow, and neither
    // neighbouring probe to spend this timebox measuring another dimension.
    const { client, configs } = recordingClientD3([resultWith([usabilityResult('web:checkout:pay')])]);
    const result = await runUsability(client);

    expect(result.outcomes).toEqual([{ dimension: 'usability', label: 'D3 · Usability', ran: true, reason: null }]);
    const offered = (configs[0]?.extraTools ?? []).map((tool) => tool.name);
    expect(offered).toEqual(['inspect_usability']);
    expect(configs[0]?.nonDestructiveOnly).toBe(true);
  });

  it('admits usability results and gives every capability exactly one', async () => {
    const { client } = recordingClientD3([resultWith([usabilityResult('web:checkout:pay')])]);
    const result = await runUsability(client);
    expect(result.dimension_results).toHaveLength(1);
    expect(result.dimension_results[0]?.dimension).toBe('usability');
    expect(result.dimension_results[0]?.score).toBe(2);
  });

  it('backfills a blocked usability result for a capability the producer skipped', async () => {
    const { client } = recordingClientD3([resultWith([])]);
    const result = await runUsability(client);
    expect(result.dimension_results).toHaveLength(1);
    expect(result.dimension_results[0]?.confidence).toBe('blocked');
    expect(result.dimension_results[0]?.blocked_reason).toContain('not_assessed');
  });

  it('produces nothing for the dimension when the target never came up, and says why', async () => {
    const { client, configs } = recordingClientD3([resultWith([usabilityResult('web:checkout:pay')])]);
    const result = await runUsability(client, {
      targetEnv: { status: 'failed' } as unknown as AssessmentContext['targetEnv'],
    });

    expect(configs).toHaveLength(0);
    expect(result.dimension_results).toHaveLength(0);
    expect(result.outcomes[0]?.ran).toBe(false);
    expect(result.outcomes[0]?.reason).toContain('target_unreachable');
  });
});

const API_CAPABILITY: Capability = { ...capability('api:orders:list', 'List orders'), surface: 'api' };

function securityContext(overrides: Partial<AssessmentContext> = {}): AssessmentContext {
  return {
    capabilities: [WEB_CAPABILITY],
    targetEnv: READY_TARGET_ENV,
    repoSource: makeRepoSource(),
    recorder: new EvidenceRecorder([], () => FIXED_NOW),
    httpTools: [{ name: 'http_request', description: '', parameters: {}, run: () => Promise.resolve('') }],
    ...overrides,
  };
}

describe('SECURITY_PRODUCER — when it declines, and why', () => {
  it('runs against a reachable product with an HTTP surface and a recorder', () => {
    expect(SECURITY_PRODUCER.availability(securityContext())).toEqual({ available: true });
  });

  it('runs for an api-only product, not just a web one', () => {
    // The distance from D5: a headless API has no rendered interface and so
    // no visual posture, but it has every security property that matters.
    expect(SECURITY_PRODUCER.availability(securityContext({ capabilities: [API_CAPABILITY] }))).toEqual({ available: true });
  });

  it('declines an empty capability map', () => {
    const availability = SECURITY_PRODUCER.availability(securityContext({ capabilities: [] }));
    expect(availability.available).toBe(false);
    expect(availability.available === false && availability.reason).toContain('no_capabilities');
  });

  it('declines without a recorder, because a security finding could cite nothing', () => {
    // The stakes are higher here than for any other dimension: an unevidenced
    // security claim is one a reader will act on.
    const context: Record<string, unknown> = { ...securityContext() };
    delete context.recorder;
    const availability = SECURITY_PRODUCER.availability(context as unknown as AssessmentContext);
    expect(availability.available).toBe(false);
    expect(availability.available === false && availability.reason).toContain('no_recorder');
  });

  it('declines an unreachable target rather than reading posture off the source', () => {
    // A header the code intends to set and a header the product sent differ
    // exactly when it matters — a proxy, a CDN or a framework default sits
    // between them.
    const availability = SECURITY_PRODUCER.availability(
      securityContext({ targetEnv: { status: 'failed', reason: 'dns' } as unknown as AssessmentContext['targetEnv'] }),
    );
    expect(availability.available).toBe(false);
    expect(availability.available === false && availability.reason).toContain('target_unreachable');
  });

  it('declines without an HTTP tool', () => {
    const context: Record<string, unknown> = { ...securityContext() };
    delete context.httpTools;
    const availability = SECURITY_PRODUCER.availability(context as unknown as AssessmentContext);
    expect(availability.available).toBe(false);
    expect(availability.available === false && availability.reason).toContain('no_http_tool');
  });

  it('declines a product with no HTTP surface at all', () => {
    // Scoring anchors a dimension with no findings at 5, so running here
    // would certify the security of a CLI nobody made a request against.
    const availability = SECURITY_PRODUCER.availability(securityContext({ capabilities: [CLI_CAPABILITY] }));
    expect(availability.available).toBe(false);
    expect(availability.available === false && availability.reason).toContain('no_reachable_surface');
  });

  it('offers the HTTP tool and capture_doc, and no browser tool', () => {
    // D7 observes responses. A browser would let it describe a page, which is
    // not a security fact and is D5's job.
    //
    // `capture_doc` is here for a different reason and is not a widening of
    // reach: the repository is already mounted and Read/Grep already see it.
    // What the tool adds is that the lines a cause rests on end up in the
    // evidence store. This prompt asks for `basis: "code_read"`, and the
    // control plane demotes a code_read cause that cannot cite a captured
    // excerpt — so withholding the tool left the field inert on the dimension
    // most likely to reach for a mechanism.
    const offered = SECURITY_PRODUCER.tools?.(
      securityContext({ browserTools: [{ name: 'inspect_layout', description: '', parameters: {}, run: () => Promise.resolve('') }] }),
    );
    expect(offered?.map((tool) => tool.name)).toEqual(['http_request', 'capture_doc']);
    expect(offered?.map((tool) => tool.name)).not.toContain('inspect_layout');
  });
});

describe('SECURITY_PRODUCER — the prompt', () => {
  const prompt = (): string =>
    SECURITY_PRODUCER.buildPrompt(securityContext({ capabilities: [WEB_CAPABILITY, API_CAPABILITY, CLI_CAPABILITY] }));

  it('draws the line at observation and says why widening it is refused', () => {
    expect(prompt()).toContain('You are not attacking it');
    expect(prompt()).toContain('GET, HEAD and OPTIONS only');
    expect(prompt()).toContain('Do not attempt injection payloads');
    expect(prompt()).toContain('Reporting less is correct');
  });

  it('names the anonymous check as the highest-value one, with its control', () => {
    // The check `http_request`'s `anonymous` flag exists for, and the only one
    // that finds a real authorization defect without touching anything.
    expect(prompt()).toContain('"anonymous": true');
    expect(prompt()).toContain('Always compare against the same request WITH the session');
  });

  it('refuses a posture read off the source tree', () => {
    expect(prompt()).toContain('establishes what the code intends to send, not what the product sent');
    expect(prompt()).toContain('Do not use `"inferred"`');
  });

  it('requires a capability that could not be checked to say so', () => {
    // The failure this dimension is most prone to: a clean header check
    // standing in for an authorization check nobody made.
    expect(prompt()).toContain('Be exact about what you did not check');
    expect(prompt()).toContain('mark it `partial`');
  });

  it('lists HTTP capabilities to assess and non-HTTP ones to block', () => {
    expect(prompt()).toContain('`web:checkout:pay` (web)');
    expect(prompt()).toContain('`api:orders:list` (api)');
    expect(prompt()).toContain('`cli:admin:seed` (cli)');
    expect(prompt()).toContain('not served over HTTP');
  });

  it('does not let one missing header become a finding per capability', () => {
    expect(prompt()).toContain('that is one finding about the product, not one per capability');
  });

  it('confines the output to its own dimension', () => {
    expect(prompt()).toContain('one dimension_result per capability listed above with `dimension: "security"`');
    expect(prompt()).toContain('results for them will be discarded');
  });
});

describe('DEFAULT_PRODUCERS', () => {
  it('runs documentation, visual, performance, usability and security, in that order', () => {
    // Order matters in one way: D4 needs nothing but the mounted repository,
    // so it produces a dimension even on a run whose target went down. D5, D6
    // and D3 all need the target, and D6 goes before D3 because it clears the
    // browser cache — doing that before an inspection would cost D5 or D3
    // nothing, but the reverse order is the one that is free, so it is the one
    // taken. Producers run sequentially (see the loop in `runAssessmentPhase`),
    // which is load-bearing here: three of them drive the same Chromium page,
    // and a tab order measured while another producer was navigating would be
    // a measurement of neither page.
    //
    // D7 is last and is the one producer that touches no browser at all — it
    // drives `http_request` only — so it neither disturbs nor is disturbed by
    // the three that share the page. Last is therefore free rather than
    // required.
    expect(DEFAULT_PRODUCERS.map((producer) => producer.dimension)).toEqual([
      'documentation',
      'visual',
      'performance',
      'usability',
      'security',
    ]);
  });

  it('asks for browser tools that actually exist, so a renamed tool fails here rather than silently emptying a producer', () => {
    // `browserToolsNamed` filters by name. A name that stops matching hands the
    // producer an empty array, and an empty array is not an error anywhere —
    // the producer would run with no tools, measure nothing, find nothing, and
    // scoring anchors a dimension with no findings at 5. So the names are
    // checked against a real build rather than trusted.
    const built = createBrowserTools({
      baseUrl: 'https://example.test',
      nonDestructiveOnly: true,
      layoutInspectionPermitted: true,
      performanceMeasurementPermitted: true,
      usabilityInspectionPermitted: true,
      recorder: new EvidenceRecorder([], () => FIXED_NOW),
      knownSecrets: [],
      launch: () => {
        throw new Error('this test reads declarations and must never start a browser');
      },
    });
    const available = new Set((built?.tools ?? []).map((tool) => tool.name));
    expect(available.size).toBeGreaterThan(0);
    for (const name of [...VISUAL_BROWSER_TOOLS, ...PERFORMANCE_BROWSER_TOOLS, ...USABILITY_BROWSER_TOOLS]) {
      expect(available.has(name)).toBe(true);
    }
  });
});


describe('runAssessmentPhase — a producer that runs out of clock', () => {
  /** Yields every message, then never yields again: the shape of a session still working when its deadline lands. */
  function clientThatHangsAfter(messages: readonly SDKMessage[]): SdkClient {
    async function* generator(): AsyncGenerator<SDKMessage, void> {
      for (const message of messages) {
        await Promise.resolve();
        yield message;
      }
      await new Promise<void>(() => {
        // Never resolves. The phase's own timebox is what ends this.
      });
    }
    return createSdkClientFrom((_prompt: string, _config: RunnerQueryConfig) => generator() as unknown as Query);
  }

  async function runWith(client: SdkClient, producer: AssessmentProducer, timeoutMs?: number) {
    return runAssessmentPhase({
      capabilityMap: MAP,
      targetEnv: READY_TARGET_ENV,
      repoSource: makeRepoSource(),
      recorder: new EvidenceRecorder([], () => FIXED_NOW),
      sdkClient: client,
      auditLog: new AuditLog(() => 'FIXED'),
      producers: [producer],
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      now: () => FIXED_NOW,
    });
  }

  it('keeps the results a timed-out producer had already emitted', async () => {
    // The defect this covers: the timeout branch used to return before the
    // transcript was read, so D5 published `0 of 98` on example-math after
    // spending its whole timebox producing 28 screenshots.
    const result = await runWith(
      clientThatHangsAfter([resultWith([docResult('api:docs:view-guide')])]),
      { ...DOCUMENTATION_PRODUCER, timeboxMs: 30 },
    );

    const scored = result.dimension_results.filter((r) => r.confidence !== 'blocked');
    expect(scored).toHaveLength(1);
    expect(scored[0]?.capability_key).toBe('api:docs:view-guide');
    expect(result.outcomes[0]?.ran).toBe(true);
    expect(result.outcomes[0]?.reason).toContain('timebox');
    expect(result.notes.some((note) => note.includes('cut short'))).toBe(true);
  });

  it('reports the capabilities a salvaged producer never reached as blocked', async () => {
    // A partial rescued from the clock must not read as a complete pass: the
    // second capability was never scored and has to say so.
    const result = await runWith(
      clientThatHangsAfter([resultWith([docResult('api:docs:view-guide')])]),
      { ...DOCUMENTATION_PRODUCER, timeboxMs: 30 },
    );

    const unreached = result.dimension_results.find((r) => r.capability_key === 'api:docs:list-guides');
    expect(unreached?.confidence).toBe('blocked');
    expect(unreached?.blocked_reason ?? '').not.toBe('');
  });

  it('still reports a producer that timed out with nothing to salvage as not assessed', async () => {
    const result = await runWith(clientThatHangsAfter([]), { ...DOCUMENTATION_PRODUCER, timeboxMs: 30 });

    expect(result.outcomes[0]?.ran).toBe(false);
    expect(result.outcomes[0]?.reason).toContain('timebox');
    expect(result.dimension_results.every((r) => r.confidence === 'blocked')).toBe(true);
  });

  it("honours a producer's own timebox when the caller pins none", async () => {
    // Under the shared default this producer would wait ten minutes and the
    // test would never finish, so reaching the assertion is the assertion.
    const result = await runWith(clientThatHangsAfter([]), { ...DOCUMENTATION_PRODUCER, timeboxMs: 30 });

    expect(result.outcomes[0]?.reason).toContain('timebox');
  });

  it('lets an explicit caller timeout override the producer', async () => {
    // Same reasoning inverted: the producer asks for ten minutes, the caller
    // pins 30ms, and the run ends on the caller's number.
    const result = await runWith(
      clientThatHangsAfter([]),
      { ...DOCUMENTATION_PRODUCER, timeboxMs: DEFAULT_ASSESSMENT_TIMEOUT_MS },
      30,
    );

    expect(result.outcomes[0]?.reason).toContain('timebox');
  });

  it('gives the visual producer more clock than a dimension that only reads', () => {
    // D5 navigates each path once per viewport and again in place per state;
    // D4 reads the repository. One ceiling for both is what cost example-math
    // its visual dimension.
    expect(VISUAL_PRODUCER.timeboxMs).toBe(DEFAULT_VISUAL_ASSESSMENT_TIMEOUT_MS);
    expect(DEFAULT_VISUAL_ASSESSMENT_TIMEOUT_MS).toBeGreaterThan(DEFAULT_ASSESSMENT_TIMEOUT_MS);
    expect(DOCUMENTATION_PRODUCER.timeboxMs).toBeUndefined();
  });
});
