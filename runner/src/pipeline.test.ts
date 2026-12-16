import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { Query, SDKMessage } from './sdk/protocol.js';
import { AuditLog, createSdkClientFrom } from './sdk/client.js';
import type { RunnerQueryConfig, SdkClient } from './sdk/client.js';
import { readFixture } from './record/fixture.js';
import { createFixtureSdkClient } from './record/fixture-sdk-client.js';
import { LocalPathRepoSource } from './repo/local-path.js';
import type { CapabilityMap } from './schemas/index.js';
import type { EnvironmentProvider, ProvisionedTargetEnv } from './env/types.js';
import type { AssessmentProducer } from './phases/assessment.js';
import type { StoredOriginState } from './tools/target-session.js';
import { BudgetGovernor } from './budget.js';
import { BringUpClock } from './mobile/bringup-clock.js';
import type { MobileSession } from './mobile/session.js';
import { runPipeline } from './pipeline.js';
import { EvidenceRecorder } from './evidence/recorder.js';
import { LocalProcessSandbox } from './sandbox/local-process.js';
import type { Sandbox } from './sandbox/types.js';
import type { CliRunner } from './phases/recall/types.js';
import type { EventSink, HandoffPayload, PipelineEventInput } from './pipeline.js';

/**
 * Stands in for the `createSdkClient({ query })` seam that existed while the
 * runner had a Claude runtime: a fake session source wired into real phase
 * code, so a test drives the production path without a model. `options` is now
 * the `RunnerQueryConfig` the phase assembled — the same object the Gemini
 * runtime consumes — rather than the Claude `Options` object that used to be
 * built from it.
 */
type FakeQueryFn = (params: { prompt: string; options: RunnerQueryConfig }) => Query;

function sdkClientFrom(query: FakeQueryFn): SdkClient {
  return createSdkClientFrom((prompt, config) => query({ prompt, options: config }));
}



const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TESTDATA_DIR = fileURLToPath(new URL('./phases/testdata', import.meta.url));
const FIXTURES_DIR = fileURLToPath(new URL('../fixtures', import.meta.url));

const FIXED_NOW = new Date('2026-08-06T12:00:00.000Z');

// ---------------------------------------------------------------------------
// Test doubles — same pattern comprehension.test.ts / testing.test.ts use.
// ---------------------------------------------------------------------------

function queryFromMessages(messages: readonly SDKMessage[]): Query {
  async function* generator(): AsyncGenerator<SDKMessage, void> {
    for (const message of messages) {
      await Promise.resolve();
      yield message;
    }
  }
  return generator() as unknown as Query;
}

/** A Query whose generator never yields — races only against a wall-clock timebox, never resolves on its own. */
function queryThatNeverYields(): Query {
  async function* generator(): AsyncGenerator<SDKMessage, void> {
    await new Promise<void>(() => {
      /* never resolves */
    });
     
    yield undefined as unknown as SDKMessage;
  }
  return generator() as unknown as Query;
}

/** Returns a `query()` stub that serves one message list per call, in order, and throws if called more times than it has responses for — proves a dispatch that shouldn't happen never does. */
function fakeQuerySequence(responses: readonly (readonly SDKMessage[] | 'never')[]): FakeQueryFn {
  let callIndex = 0;
  return ((_params: { prompt: string; options: RunnerQueryConfig }): Query => {
    const response = responses[callIndex];
    callIndex += 1;
    if (response === undefined) {
      throw new Error(`fakeQuerySequence: sdkClient.run() was called more times (${String(callIndex)}) than expected (${String(responses.length)}) — an SDK call happened that the test did not expect.`);
    }
    return response === 'never' ? queryThatNeverYields() : queryFromMessages(response);
  });
}

class MemoryEventSink implements EventSink {
  readonly events: PipelineEventInput[] = [];
  send(event: PipelineEventInput): void {
    this.events.push(event);
  }
}

const READY_TARGET_ENV: ProvisionedTargetEnv = {
  status: 'ready',
  baseUrl: 'http://127.0.0.1:28080',
  authState: { kind: 'anonymous', loginVerified: false },
  nonProductionAttestation: { signedBy: 'demo@example.com', signedAt: '2026-08-06T00:00:00.000Z', statement: 'This is a non-production test deployment.' },
  readinessChecks: [{ kind: 'http', ok: true, detail: '200 OK from /healthz', durationMs: 12 }],
};

function readyProvider(): EnvironmentProvider {
  return {
    kind: 'mode-b',
    provision: () => Promise.resolve(READY_TARGET_ENV),
    teardown: () => Promise.resolve(),
  };
}

/** Two-capability map, small enough to drive precise budget-governor assertions. */
const SMALL_MAP: CapabilityMap = {
  product_summary: 'A small test product.',
  detected_stack: {},
  capabilities: [
    {
      capability_key: 'api:widgets:create',
      name: 'Create widget',
      surface: 'api',
      entry_points: ['POST /widgets'],
      criticality: 'high',
      intended_behavior: 'POST /widgets creates a widget.',
      acceptance_criteria: ['A valid POST /widgets returns 201.'],
      provenance: 'auto',
      provenance_actor: 'system',
      provenance_at: FIXED_NOW.toISOString(),
    },
    {
      capability_key: 'api:widgets:list',
      name: 'List widgets',
      surface: 'api',
      entry_points: ['GET /widgets'],
      criticality: 'medium',
      intended_behavior: 'GET /widgets lists widgets.',
      acceptance_criteria: ['A valid GET /widgets returns 200.'],
      provenance: 'auto',
      provenance_actor: 'system',
      provenance_at: FIXED_NOW.toISOString(),
    },
  ],
};

/** SMALL_MAP's shape with the one surface that brings a device up. */
const MOBILE_MAP: CapabilityMap = {
  product_summary: 'A small test product with an app.',
  detected_stack: {},
  capabilities: [
    {
      capability_key: 'mobile:android:place-order',
      name: 'Place an order in the app',
      surface: 'mobile',
      entry_points: ['MainActivity'],
      criticality: 'high',
      intended_behavior: 'An order can be placed from the app.',
      acceptance_criteria: ['An order placed in the app is created.'],
      provenance: 'auto',
      provenance_actor: 'system',
      provenance_at: FIXED_NOW.toISOString(),
    },
  ],
};

function comprehensionResultMessage(costUsd: number, capabilityMap: CapabilityMap = SMALL_MAP): SDKMessage {
  return {
    type: 'result',
    subtype: 'success',
    uuid: 'c0000000-0000-0000-0000-000000000001',
    session_id: 'test-comprehension-session',
    is_error: false,
    num_turns: 2,
    duration_ms: 1000,
    total_cost_usd: costUsd,
    structured_output: capabilityMap,
  } as unknown as SDKMessage;
}

const COMPREHENSION_SYSTEM_INIT: SDKMessage = {
  type: 'system',
  subtype: 'init',
  model: 'claude-opus-4-6-20261101',
  cwd: '/workspace/repo',
  tools: ['Read', 'Grep', 'Glob', 'Skill'],
  mcp_servers: [],
} as unknown as SDKMessage;

function testingResultMessage(costUsd: number, capabilityKeys: readonly string[], findingCount = 0): SDKMessage {
  const dimension_results = capabilityKeys.flatMap((key) => [
    { capability_key: key, dimension: 'functional', score: 4, confidence: 'tested', rationale: 'Exercised normally.', scenarios_run: 2 },
    { capability_key: key, dimension: 'reliability', score: 3, confidence: 'tested', rationale: 'Exercised normally.', scenarios_run: 1 },
  ]);
  const findings = Array.from({ length: findingCount }, (_unused, i) => ({
    capability_key: capabilityKeys[0],
    dimension: 'functional',
    severity: 'medium',
    title: `Test finding ${String(i)}`,
    user_impact: 'Minor impact.',
    location: { kind: 'endpoint', value: 'GET /widgets' },
    expected_behavior: 'Returns 200.',
    observed_behavior: 'Returns 500.',
    evidence: [{ kind: 'api_response', ref: 'evidence/response.json' }],
    recommendation: { summary: 'Fix it.', location: 'src/handler.ts:1' },
    source: 'reproduced',
    reproduction_steps: ['GET /widgets'],
  }));
  return {
    type: 'result',
    subtype: 'success',
    uuid: 't0000000-0000-0000-0000-000000000001',
    session_id: 'test-testing-session',
    is_error: false,
    num_turns: 3,
    duration_ms: 2000,
    total_cost_usd: costUsd,
    structured_output: { dimension_results, findings },
  } as unknown as SDKMessage;
}

/**
 * testingResultMessage, but the single finding cites `evidenceId` instead of
 * the invented `evidence/response.json` — i.e. a model that used the capture
 * tool and cited what it got back.
 */
function testingResultMessageCitingEvidence(
  costUsd: number,
  capabilityKeys: readonly string[],
  evidenceId: string,
): SDKMessage {
  const message = testingResultMessage(costUsd, capabilityKeys, 1) as unknown as {
    structured_output: { findings: { evidence: { ref: string }[] }[] };
  };
  message.structured_output.findings[0]!.evidence[0]!.ref = evidenceId;
  return message as unknown as SDKMessage;
}

function baseConfig(overrides: Partial<Parameters<typeof runPipeline>[0]> = {}): Parameters<typeof runPipeline>[0] {
  const repoSource = new LocalPathRepoSource({ sourcePath: join(TESTDATA_DIR, 'api-repo') });
  return {
    runId: 'test-run',
    repoSource,
    sdkClient: sdkClientFrom(fakeQuerySequence([])),
    auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
    eventSink: new MemoryEventSink(),
    maxBudgetUsd: 10,
    now: () => FIXED_NOW,
    runRecall: false,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// run_mode — the hand-off discloses whether this run actually dispatched a
// live model call or replayed a recorded fixture, computed from which
// concrete SdkClient the pipeline was configured with (sdk/client.ts's
// `mode`), never from a separate config flag.
// ---------------------------------------------------------------------------

describe('runPipeline — run_mode', () => {
  it('stamps run_mode: "live" on the hand-off for a live-mode dispatch (a stubbed SdkClient standing in for the SDK)', async () => {
    // createSdkClient is the live code path regardless of what the injected
    // `query` does — the same pattern every other test in this file uses to
    // avoid a real network call (docs/CONVENTIONS.md "Testing": no test
    // makes a live model call). What matters here is that the client came
    // from createSdkClient, not createFixtureSdkClient.
    const query = fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)]]);

    const { handoff } = await runPipeline(baseConfig({ sdkClient: sdkClientFrom(query) }));

    expect(handoff.run_mode).toBe('live');
  });

  it('stamps run_mode: "replay" on the hand-off for a replay-mode `runner run` (createFixtureSdkClient, never the network)', async () => {
    const { handoff } = await runPipeline(
      baseConfig({ sdkClient: createFixtureSdkClient([join(FIXTURES_DIR, 'comprehension', 'api')]) }),
    );

    expect(handoff.run_mode).toBe('replay');
  });
});

// ---------------------------------------------------------------------------
// AC1 — budget governor: a low maxBudgetUsd completes, blocks the untested
// remainder with reason "budget", and still produces a hand-off payload.
// ---------------------------------------------------------------------------

describe('runPipeline — AC1: budget governor', () => {
  it('under enforcement "stop", stops dispatching once spend reaches maxBudgetUsd, blocking the remainder with a "budget:" reason', async () => {
    const eventSink = new MemoryEventSink();
    // maxBudgetUsd=1 -> threshold=1.0. Comprehension alone spends 1.2, already
    // past the line, so testing must never dispatch a single sdkClient.run()
    // call — fakeQuerySequence only has ONE response and throws if called again.
    const query = fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(1.2)]]);

    const { handoff } = await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(query),
        environmentProvider: readyProvider(),
        eventSink,
        maxBudgetUsd: 1,
        budgetEnforcement: 'stop',
        testingBatchSize: 1,
      }),
    );

    expect(handoff.status).toBe('completed');
    expect(handoff.budget.exhausted).toBe(true);
    expect(handoff.budget.threshold_reached).toBe(true);
    expect(handoff.budget.enforcement).toBe('stop');
    expect(handoff.budget.spent_usd).toBeCloseTo(1.2, 5);
    expect(handoff.dimension_results.length).toBe(SMALL_MAP.capabilities.length * 2); // functional + reliability per capability
    for (const result of handoff.dimension_results) {
      expect(result.confidence).toBe('blocked');
      expect(result.blocked_reason).toMatch(/^budget:/);
    }
    expect(handoff.termination_reason).toBe('budget');
    expect(handoff.findings).toEqual([]);

    // AC1's "still produces a hand-off payload" — postHandoff was actually called.
    let posted: HandoffPayload | undefined;
    const query2 = fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(1.2)]]);
    await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(query2),
        environmentProvider: readyProvider(),
        maxBudgetUsd: 1,
        budgetEnforcement: 'stop',
        testingBatchSize: 1,
        postHandoff: (payload) => {
          posted = payload;
          return Promise.resolve();
        },
      }),
    );
    expect(posted).toBeDefined();
    expect(posted?.run_id).toBe('test-run');
  });

  // The default, and the point of the whole setting: a run that reaches its
  // ceiling has a choice between reporting the product and reporting its own
  // budget. Blocking the remainder scores the product on whatever fraction
  // got dispatched before the money ran out, which reads as an assessment
  // rather than the partial sample it is. Continuing costs more and says so.
  it('by default keeps testing past the ceiling, blocks nothing, and reports the overrun', async () => {
    const eventSink = new MemoryEventSink();
    // Comprehension alone spends 1.2 against a $1 ceiling, so the governor is
    // already past the line when the first testing batch is considered.
    const query = fakeQuerySequence([
      [COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(1.2)],
      [testingResultMessage(0.3, SMALL_MAP.capabilities.map((c) => c.capability_key))],
    ]);

    const { handoff } = await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(query),
        environmentProvider: readyProvider(),
        eventSink,
        maxBudgetUsd: 1,
      }),
    );

    expect(handoff.budget.enforcement).toBe('continue');
    // Reached the ceiling, and did not let that stop the run.
    expect(handoff.budget.threshold_reached).toBe(true);
    expect(handoff.budget.exhausted).toBe(false);
    expect(handoff.budget.spent_usd).toBeCloseTo(1.5, 5);
    expect(handoff.budget.overrun_usd).toBeCloseTo(0.5, 5);

    // Nothing blocked for budget — every capability was actually measured.
    for (const result of handoff.dimension_results) {
      expect(result.blocked_reason ?? '').not.toMatch(/^budget:/);
    }
    expect(handoff.termination_reason).not.toBe('budget');

    // And the overrun is visible rather than only appearing on an invoice.
    expect(handoff.testing_notes.some((note) => /^budget: .*passed the/.test(note))).toBe(true);
    expect(eventSink.events.some((event) => event.eventType === 'phase_degraded' && /passed the .* run budget/.test(event.message))).toBe(true);
  });

  // NFR-M3 / SC-M09-a — the time counterpart of the budget overrun above, and
  // the hop `phases/testing.ts` cannot test: a bring-up report produced per
  // batch has to survive the batch loop and land on the hand-off as one
  // summary. Without this the field would exist on `TestingPhaseResult`,
  // be read by nobody, and reach no reader — a feature with no caller, which
  // is the defect SC-M03-c was opened for one layer down.
  it('carries the mobile bring-up overrun onto the hand-off, and blocks nothing for it', async () => {
    const eventSink = new MemoryEventSink();
    const query = fakeQuerySequence([
      [COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01, MOBILE_MAP)],
      [testingResultMessage(0.02, MOBILE_MAP.capabilities.map((c) => c.capability_key))],
    ]);

    // Over its ceiling by 460 s, measured by the real clock rather than typed
    // into the expectation below.
    const clock = new BringUpClock({ ceilingMs: 600_000 });
    clock.record('build', 900_000);
    clock.record('boot', 160_000);

    const { handoff } = await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(query),
        environmentProvider: readyProvider(),
        eventSink,
        startMobile: () =>
          Promise.resolve({
            runtime: { launchFailure: () => null },
            tools: [],
            notes: [clock.overrunNotice()],
            bringUp: clock.report(),
            close: () => Promise.resolve([]),
          } as unknown as MobileSession),
      }),
    );

    expect(handoff.mobile_bringup?.bring_ups).toBe(1);
    expect(handoff.mobile_bringup?.ceiling_ms).toBe(600_000);
    expect(handoff.mobile_bringup?.elapsed_ms).toBe(1_060_000);
    expect(handoff.mobile_bringup?.overrun_ms).toBe(460_000);
    expect(handoff.mobile_bringup?.ceiling_reached).toBe(true);
    expect(handoff.mobile_bringup?.enforcement).toBe('continue');

    for (const result of handoff.dimension_results) {
      expect(result.blocked_reason ?? '').not.toMatch(/^(budget|timebox|timeout)\b/i);
    }
    expect(eventSink.events.some((event) => event.eventType === 'phase_degraded' && /passed its stated wall-clock ceiling/.test(event.message))).toBe(true);
  });

  // The absence half, and not a formality: `mobile_bringup` is optional, and an
  // all-zero summary on an API-only run would tell a reader a build and a boot
  // took no time rather than that neither happened.
  it('says nothing about bring-up on a run with no mobile surface', async () => {
    const query = fakeQuerySequence([
      [COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)],
      [testingResultMessage(0.02, SMALL_MAP.capabilities.map((c) => c.capability_key))],
    ]);

    const { handoff } = await runPipeline(
      baseConfig({ sdkClient: sdkClientFrom(query), environmentProvider: readyProvider() }),
    );

    expect(handoff.mobile_bringup).toBeUndefined();
  });

  it('does not block anything on a generous budget', async () => {
    const query = fakeQuerySequence([
      [COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)],
      [testingResultMessage(0.02, SMALL_MAP.capabilities.map((c) => c.capability_key))],
    ]);
    const { handoff } = await runPipeline(
      baseConfig({ sdkClient: sdkClientFrom(query), environmentProvider: readyProvider(), maxBudgetUsd: 10 }),
    );
    expect(handoff.budget.exhausted).toBe(false);
    expect(handoff.termination_reason).toBe('completed');
    for (const result of handoff.dimension_results) {
      expect(result.confidence).not.toBe('blocked');
    }
  });

  // `recordSpend` used to be called only on each phase's success path. The
  // SDK's budget stop is not a transient error and is not retried, so a phase
  // that hits it throws — and the run was left believing it had spent nothing,
  // both for the governor deciding whether a further batch is affordable and
  // for the number the run reports. `tapQuery` accumulates as messages stream,
  // so the cost was already known at the instant of the throw; nothing read it.
  it('charges the run for a phase that threw, and hands the total to onSpendRecorded', async () => {
    const spends: number[] = [];
    // Structured output that is not a capability map at all: comprehension
    // rejects it and raises, exactly as an unusable phase result does.
    const unusable = {
      type: 'result',
      subtype: 'success',
      uuid: 'c0000000-0000-0000-0000-0000000000ff',
      session_id: 'test-comprehension-session',
      is_error: false,
      num_turns: 2,
      duration_ms: 1000,
      total_cost_usd: 0.9,
      structured_output: { not: 'a capability map' },
    } as unknown as SDKMessage;
    const query = fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, unusable]]);

    await expect(
      runPipeline(
        baseConfig({
          sdkClient: sdkClientFrom(query),
          maxBudgetUsd: 8,
          onSpendRecorded: (spentUsd) => spends.push(spentUsd),
        }),
      ),
    ).rejects.toThrow(/produced no capabilities/);

    // The run died, and it still knows what it cost.
    expect(spends.at(-1)).toBeCloseTo(0.9, 5);
  });

  it('reports the spend of a run that fails after comprehension came back empty', async () => {
    // The other route to the same terminal failure: comprehension *returns*,
    // with nothing in it. Charged on the success path, then killed by the
    // "produced no capabilities" guard before any hand-off can publish it.
    const spends: number[] = [];
    const empty = comprehensionResultMessage(0.5, { ...SMALL_MAP, capabilities: [] });
    const query = fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, empty]]);

    await expect(
      runPipeline(
        baseConfig({
          sdkClient: sdkClientFrom(query),
          maxBudgetUsd: 8,
          onSpendRecorded: (spentUsd) => spends.push(spentUsd),
        }),
      ),
    ).rejects.toThrow(/produced no capabilities/);

    expect(spends.at(-1)).toBeCloseTo(0.5, 5);
  });

  it('charges a phase exactly once when it succeeds and then throws on its way out', async () => {
    // chargeRun is idempotent per diagnostic, so the catch cannot re-charge
    // what the success path already did — a double charge would make the
    // governor stop dispatching early and overstate what the run cost.
    //
    // Reaching that guard needs a throw *after* the success-path charge but
    // still inside the try, which in practice means the event sink: the phase
    // completed and was charged, then reporting it to the backend failed. The
    // empty-capability-map throw alone does not get there — it is raised after
    // the try/catch, so the catch never runs and the assertion would hold
    // whether or not chargeRun deduplicated anything. It is kept because it is
    // what makes the run terminate here rather than proceed into testing.
    const spends: number[] = [];
    class SinkThatFailsOnCompletion extends MemoryEventSink {
      override send(event: PipelineEventInput): void {
        super.send(event);
        if (event.eventType === 'phase_completed' && event.phase === 'comprehension') {
          throw new Error('event sink: POST /runs/{id}/events returned 503');
        }
      }
    }
    const empty = comprehensionResultMessage(0.5, { ...SMALL_MAP, capabilities: [] });
    const query = fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, empty]]);

    await expect(
      runPipeline(
        baseConfig({
          sdkClient: sdkClientFrom(query),
          eventSink: new SinkThatFailsOnCompletion(),
          maxBudgetUsd: 8,
          onSpendRecorded: (spentUsd) => spends.push(spentUsd),
        }),
      ),
    ).rejects.toThrow(/produced no capabilities/);

    expect(spends).toEqual([expect.closeTo(0.5, 5)]);
  });
});

// ---------------------------------------------------------------------------
// Captured evidence — a finding's evidence[].ref used to be a free string the
// model invented, with nothing anywhere producing, storing or serving the
// artifact behind it. The runner now performs the request itself and carries
// the real bytes on the hand-off.
// ---------------------------------------------------------------------------

describe('runPipeline — captured evidence', () => {
  it('carries the bytes the target actually returned, hashed', async () => {
    const query = fakeQuerySequence([
      [COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)],
      [testingResultMessage(0.02, SMALL_MAP.capabilities.map((c) => c.capability_key))],
    ]);
    const recorder = new EvidenceRecorder([], () => FIXED_NOW);
    // Stands in for the model driving the capture tool during its session.
    recorder.record({
      kind: 'api_response',
      contentType: 'application/json',
      summary: 'GET /v1/orders?page=2 \u2192 200',
      body: 'HTTP 200 OK\n\n{"orders":[]}',
    });

    const { handoff } = await runPipeline(
      baseConfig({ sdkClient: sdkClientFrom(query), environmentProvider: readyProvider(), recorder }),
    );

    expect(handoff.evidence).toHaveLength(1);
    const [artifact] = handoff.evidence;
    expect(artifact?.kind).toBe('api_response');
    expect(artifact?.body).toContain('{"orders":[]}');
    // The hash is over the stored bytes, so a viewer can verify what it serves
    // is what was captured.
    expect(artifact?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(artifact?.evidence_id).toBe(artifact?.sha256.slice(0, 32));
    expect(artifact?.size_bytes).toBe(Buffer.byteLength(artifact?.body ?? '', 'utf8'));
  });

  it('reports no evidence for a run that never reached a target', async () => {
    const query = fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)]]);
    const { handoff } = await runPipeline(baseConfig({ sdkClient: sdkClientFrom(query) }));

    expect(handoff.evidence).toEqual([]);
  });

  // The fixture finding cites `evidence/response.json` — the exact invented
  // ref from the incident, a file nothing ever produced. The hand-off must
  // say so rather than pass it on as a plausible artifact.
  it('marks a cited ref that names nothing captured', async () => {
    const query = fakeQuerySequence([
      [COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)],
      [testingResultMessage(0.02, SMALL_MAP.capabilities.map((c) => c.capability_key), 1)],
    ]);

    const { handoff } = await runPipeline(
      baseConfig({ sdkClient: sdkClientFrom(query), environmentProvider: readyProvider() }),
    );

    expect(handoff.findings).toHaveLength(1);
    expect(handoff.findings[0]?.evidence[0]?.captured).toBe(false);
  });

  // The operator should learn the report cites artifacts that do not exist
  // from the run itself, not one dead exhibit at a time.
  it('states the discrepancy in the testing notes', async () => {
    const query = fakeQuerySequence([
      [COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)],
      [testingResultMessage(0.02, SMALL_MAP.capabilities.map((c) => c.capability_key), 2)],
    ]);

    const { handoff } = await runPipeline(
      baseConfig({ sdkClient: sdkClientFrom(query), environmentProvider: readyProvider() }),
    );

    expect(handoff.testing_notes.join('\n')).toContain('2 cited evidence reference(s) name nothing this run captured');
  });

  it('marks a ref that does name a captured artifact', async () => {
    const recorder = new EvidenceRecorder([], () => FIXED_NOW);
    const captured = recorder.record({
      kind: 'api_response',
      contentType: 'application/json',
      summary: 'GET /widgets → 500',
      body: 'HTTP 500\n\n{"error":"boom"}',
    });

    const query = fakeQuerySequence([
      [COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)],
      [
        testingResultMessageCitingEvidence(
          0.02,
          SMALL_MAP.capabilities.map((c) => c.capability_key),
          captured.evidence_id,
        ),
      ],
    ]);

    const { handoff } = await runPipeline(
      baseConfig({ sdkClient: sdkClientFrom(query), environmentProvider: readyProvider(), recorder }),
    );

    expect(handoff.findings[0]?.evidence[0]?.captured).toBe(true);
    expect(handoff.testing_notes.join('\n')).not.toContain('name nothing this run captured');
  });
});

// ---------------------------------------------------------------------------
// Issue #174 — a "tested" claim with nothing behind it. `tested` and `partial`
// both count at 1.0, and until now nothing checked either against what the run
// recorded. Production run 085edab scored 31 capabilities grade A off zero
// artifacts. See docs/adr/0025-an-unevidenced-claim-is-inferred.md; the rule
// itself lives in evidence/attribution.ts and is unit-tested there. These
// cover the wiring: that finish() applies it, and says so.
// ---------------------------------------------------------------------------

describe('runPipeline — an unevidenced claim is admitted as inferred', () => {
  function runWith(recorder?: EvidenceRecorder) {
    const query = fakeQuerySequence([
      [COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)],
      [testingResultMessage(0.02, SMALL_MAP.capabilities.map((c) => c.capability_key))],
    ]);
    return runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(query),
        environmentProvider: readyProvider(),
        ...(recorder === undefined ? {} : { recorder }),
      }),
    );
  }

  it('downgrades every tested result when the run captured nothing', async () => {
    const { handoff } = await runWith();

    expect(handoff.evidence).toHaveLength(0);
    expect(handoff.dimension_results.length).toBeGreaterThan(0);
    for (const result of handoff.dimension_results) {
      expect(result.confidence).toBe('inferred');
      expect(result.rationale).toContain('captured no artifact');
    }
  });

  it('says so on the run and in the notes, attributed to testing', async () => {
    const eventSink = new MemoryEventSink();
    const query = fakeQuerySequence([
      [COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)],
      [testingResultMessage(0.02, SMALL_MAP.capabilities.map((c) => c.capability_key))],
    ]);
    await runPipeline(
      baseConfig({ sdkClient: sdkClientFrom(query), environmentProvider: readyProvider(), eventSink }),
    );

    const degraded = eventSink.events.filter((e) => e.eventType === 'phase_degraded');
    const notice = degraded.find((e) => e.message.includes('captured no artifact of any kind'));
    expect(notice).toBeDefined();
    // Not 'handoff': the hand-off assembled fine, and it is the testing phase
    // whose chip must stop reading Completed.
    expect(notice?.phase).toBe('testing');
  });

  it('leaves the claims alone when the run captured something', async () => {
    const recorder = new EvidenceRecorder([], () => FIXED_NOW);
    recorder.record({
      kind: 'api_response',
      contentType: 'application/json',
      summary: 'GET /widgets → 200',
      body: 'HTTP 200\n\n{"ok":true}',
    });

    const { handoff } = await runWith(recorder);

    for (const result of handoff.dimension_results) {
      expect(result.confidence).toBe('tested');
    }
    expect(handoff.testing_notes.join('\n')).not.toContain('captured no artifact of any kind');
  });
});

// ---------------------------------------------------------------------------
// Scope presets — `--scope` reached the runner and went no further than a log
// line, so Quick and Standard tested identically while the project screen sold
// Quick as "a fast pass over the highest-signal capabilities".
// SMALL_MAP's two capabilities are `high` and `medium`, so Quick selects the
// first and places the second out of scope.
// ---------------------------------------------------------------------------

describe('runPipeline — scope presets', () => {
  function quickRun(overrides: Partial<Parameters<typeof runPipeline>[0]> = {}) {
    const query = fakeQuerySequence([
      [COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)],
      [testingResultMessage(0.02, ['api:widgets:create'])],
    ]);
    return runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(query),
        environmentProvider: readyProvider(),
        scopePreset: 'quick',
        ...overrides,
      }),
    );
  }

  it('never asks the model about a capability the preset excluded', async () => {
    const prompts: string[] = [];
    const responses = [
      [COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)],
      [testingResultMessage(0.02, ['api:widgets:create'])],
    ];
    let callIndex = 0;
    const query = ((params: { prompt: string; options: RunnerQueryConfig }): Query => {
      prompts.push(params.prompt);
      return queryFromMessages(responses[callIndex++] ?? []);
    }) as FakeQueryFn;

    const { handoff } = await runPipeline(
      baseConfig({ sdkClient: sdkClientFrom(query), environmentProvider: readyProvider(), scopePreset: 'quick' }),
    );

    // Asserting on the results alone would pass without any of this: an
    // untested capability is backfilled as blocked either way. What "not
    // tested" has to mean is that no paid session ever mentioned it.
    const testingPrompt = prompts.at(-1) ?? '';
    expect(testingPrompt).toContain('api:widgets:create');
    expect(testingPrompt).not.toContain('api:widgets:list');

    const exercised = new Set(
      handoff.dimension_results.filter((d) => d.confidence !== 'blocked').map((d) => d.capability_key),
    );
    expect([...exercised]).toEqual(['api:widgets:create']);
  });

  it('blocks the out-of-scope capability rather than dropping it', async () => {
    const { handoff } = await quickRun();

    // FR-8.2's "never silently skipped" has no exception for a smaller preset:
    // a Quick run's coverage must not read like a Standard run's.
    const excluded = handoff.dimension_results.filter((d) => d.capability_key === 'api:widgets:list');
    expect(excluded).toHaveLength(2); // functional + reliability
    for (const result of excluded) {
      expect(result.confidence).toBe('blocked');
      expect(result.blocked_reason).toMatch(/^scope:/);
      expect(result.blocked_reason).toContain('standard');
    }
  });

  it('stamps the configuration the run actually enforced', async () => {
    const { handoff } = await quickRun({ maxTurns: 120, timeboxMinutes: 20, maxBudgetUsd: 6 });

    expect(handoff.effective_config).toEqual({
      scope_preset: 'quick',
      max_budget_usd: 6,
      max_turns: 120,
      timebox_minutes: 20,
      capabilities_mapped: 2,
      capabilities_selected: 1,
      capabilities_out_of_scope: 1,
      selected_criticality: 'high',
    });
  });

  it('says on the timeline that the preset narrowed the run', async () => {
    const eventSink = new MemoryEventSink();
    await quickRun({ eventSink });

    const started = eventSink.events.find((e) => e.eventType === 'phase_started' && e.phase === 'testing');
    expect(started?.message).toContain('1 of 2 capability/capabilities');
    expect(
      eventSink.events.some(
        (e) => e.eventType === 'capability_result' && e.message.includes('outside the "quick" scope preset'),
      ),
    ).toBe(true);
  });

  it('tests everything under standard, and stamps that it did', async () => {
    const query = fakeQuerySequence([
      [COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)],
      [testingResultMessage(0.02, SMALL_MAP.capabilities.map((c) => c.capability_key))],
    ]);
    const { handoff } = await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(query),
        environmentProvider: readyProvider(),
        scopePreset: 'standard',
      }),
    );

    expect(handoff.effective_config.capabilities_selected).toBe(2);
    expect(handoff.effective_config.capabilities_out_of_scope).toBe(0);
    expect(handoff.dimension_results.some((d) => d.blocked_reason?.startsWith('scope:'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Transient upstream retry — production run 07acafa5ae541a78205d93145d20f2ef
// spent five minutes reading a repository and lost all of it to one
// `API Error: Server error mid-response`. The retry is bounded, charged
// against the run budget, and never applied to a failure that will repeat.
// ---------------------------------------------------------------------------

/**
 * A `query()` stub whose stream breaks part-way through the first `n` calls
 * and succeeds after that — the shape of a mid-response upstream failure,
 * which throws while the caller is iterating rather than at dispatch.
 */
function queryFailingMidStream(failures: number, error: Error, then: readonly SDKMessage[]): FakeQueryFn {
  let calls = 0;
  return ((_params: { prompt: string; options: RunnerQueryConfig }): Query => {
    const attempt = (calls += 1);
    async function* generator(): AsyncGenerator<SDKMessage, void> {
      await Promise.resolve();
      if (attempt <= failures) {
        yield COMPREHENSION_SYSTEM_INIT;
        throw error;
      }
      for (const message of then) {
        yield message;
      }
    }
    return generator() as unknown as Query;
  });
}

describe('runPipeline — transient upstream retry', () => {
  const noSleep = () => Promise.resolve();

  it('recovers a run that a broken stream would previously have discarded', async () => {
    const eventSink = new MemoryEventSink();
    const query = queryFailingMidStream(1, new Error('API Error: Server error mid-response'), [
      COMPREHENSION_SYSTEM_INIT,
      comprehensionResultMessage(0.01),
    ]);

    const { handoff } = await runPipeline(
      baseConfig({ eventSink, sdkClient: sdkClientFrom(query), retrySleep: noSleep }),
    );

    // Before the retry this run threw "capability comprehension produced no
    // capabilities" and the whole five minutes were lost.
    expect(handoff.capability_map.capabilities.length).toBeGreaterThan(0);
    expect(handoff.degraded_phases.some((p) => p.phase === 'comprehension')).toBe(false);
  });

  it('records the discarded attempt rather than hiding it as a slow run', async () => {
    const eventSink = new MemoryEventSink();
    const query = queryFailingMidStream(1, new Error('API Error: Server error mid-response'), [
      COMPREHENSION_SYSTEM_INIT,
      comprehensionResultMessage(0.01),
    ]);

    await runPipeline(baseConfig({ eventSink, sdkClient: sdkClientFrom(query), retrySleep: noSleep }));

    const retries = eventSink.events.filter((event) => event.eventType === 'phase_retry');
    expect(retries).toHaveLength(1);
    expect(retries[0]?.phase).toBe('comprehension');
    expect(retries[0]?.message).toContain('Server error mid-response');
    // Not a degrade: the phase recovered, and an amber chip would say the run
    // produced a lesser result than it did.
    expect(eventSink.events.some((e) => e.eventType === 'phase_degraded' && e.phase === 'comprehension')).toBe(false);
    expect(eventSink.events.some((e) => e.eventType === 'phase_completed' && e.phase === 'comprehension')).toBe(true);
  });

  it('does not retry a failure that would fail identically', async () => {
    const eventSink = new MemoryEventSink();
    let calls = 0;
    const query = ((_params: { prompt: string; options: RunnerQueryConfig }): Query => {
      calls += 1;
      async function* generator(): AsyncGenerator<SDKMessage, void> {
        await Promise.resolve();
        yield COMPREHENSION_SYSTEM_INIT;
        throw new Error('API Error: 401 authentication_error: invalid x-api-key');
      }
      return generator() as unknown as Query;
    }) as FakeQueryFn;

    await expect(
      runPipeline(baseConfig({ eventSink, sdkClient: sdkClientFrom(query), retrySleep: noSleep })),
    ).rejects.toThrow(/no capabilities/);

    // A bad credential is not worth three sessions to confirm.
    expect(calls).toBe(1);
    expect(eventSink.events.some((event) => event.eventType === 'phase_retry')).toBe(false);
  });

  it('stops retrying at the bound and still reports the upstream cause', async () => {
    const eventSink = new MemoryEventSink();
    const query = queryFailingMidStream(99, new Error('API Error: 529 Overloaded'), []);

    await expect(
      runPipeline(
        baseConfig({ eventSink, sdkClient: sdkClientFrom(query), retryMaxAttempts: 2, retrySleep: noSleep }),
      ),
    ).rejects.toThrow(/no capabilities/);

    expect(eventSink.events.filter((event) => event.eventType === 'phase_retry')).toHaveLength(1);
    const degraded = eventSink.events.find((e) => e.eventType === 'phase_degraded' && e.phase === 'comprehension');
    expect(degraded?.message).toContain('529 Overloaded');
  });

  it('leaves retrying off when the caller asks for a single attempt', async () => {
    const eventSink = new MemoryEventSink();
    const query = queryFailingMidStream(99, new Error('API Error: Server error mid-response'), []);

    await expect(
      runPipeline(
        baseConfig({ eventSink, sdkClient: sdkClientFrom(query), retryMaxAttempts: 1, retrySleep: noSleep }),
      ),
    ).rejects.toThrow(/no capabilities/);
    expect(eventSink.events.some((event) => event.eventType === 'phase_retry')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Hand-off event ordering — posting the payload is what makes the run terminal
// in the control plane, and `runs.IngestEvent` refuses a `phase_completed` on a
// run that is no longer running (409, so a stale attempt cannot append to a
// finished run). Any hand-off phase event emitted after the post is therefore
// lost, and the run renders "completed" with Hand-off stuck "In progress".
// ---------------------------------------------------------------------------

describe('runPipeline — hand-off event ordering', () => {
  it('closes the hand-off phase before the post that makes the run terminal', async () => {
    const eventSink = new MemoryEventSink();
    const query = fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)]]);
    let sentAtPostTime: readonly string[] = [];

    await runPipeline(
      baseConfig({
        eventSink,
        sdkClient: sdkClientFrom(query),
        // Snapshots what the control plane has already been handed at the
        // instant the run goes terminal. Asserting on the final event list
        // would pass either way — order is the whole property under test.
        postHandoff: () => {
          sentAtPostTime = eventSink.events.map((event) => `${event.eventType}:${event.phase ?? ''}`);
          return Promise.resolve();
        },
      }),
    );

    expect(sentAtPostTime).toContain('phase_completed:handoff');
    // `run_completed` is the one event the control plane accepts only *after*
    // validated results complete the run, so it must not be here.
    expect(sentAtPostTime).not.toContain('run_completed:');
    expect(eventSink.events.at(-1)?.eventType).toBe('run_completed');
  });

  it('emits no phase event at all after the hand-off payload is posted', async () => {
    const eventSink = new MemoryEventSink();
    const query = fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)]]);
    let countAtPostTime = 0;

    await runPipeline(
      baseConfig({
        eventSink,
        sdkClient: sdkClientFrom(query),
        postHandoff: () => {
          countAtPostTime = eventSink.events.length;
          return Promise.resolve();
        },
      }),
    );

    // Guards the general rule, not just today's hand-off line: everything
    // after the post is refused by the control plane, so `run_completed` —
    // which is explicitly exempted there — must be the only thing left.
    const afterPost = eventSink.events.slice(countAtPostTime);
    expect(afterPost.map((event) => event.eventType)).toEqual(['run_completed']);
  });
});

// ---------------------------------------------------------------------------
// AC2 — a failing phase degrades: affected capabilities become blocked with
// a (non-budget) reason, and the run still reaches "completed".
// ---------------------------------------------------------------------------

describe('runPipeline — AC2: phase-failure degrade', () => {
  it('fails without posting a hand-off when repository preparation fails before provisioning', async () => {
    const repoSource = new LocalPathRepoSource({ sourcePath: join(TESTDATA_DIR, 'api-repo') });
    vi.spyOn(repoSource, 'prepare').mockRejectedValue(new Error('snapshot archive unavailable'));
    const postHandoff = vi.fn();

    await expect(runPipeline(baseConfig({ repoSource, postHandoff }))).rejects.toThrow(
      /repository intake failed: intake_failed: snapshot archive unavailable/,
    );
    expect(postHandoff).not.toHaveBeenCalled();
  });

  it('a throwing testing dispatch blocks its batch with a reason and the run still completes', async () => {
    const query = ((_params: { prompt: string; options: RunnerQueryConfig }): Query => {
      throw new Error('simulated SDK transport failure');
    }) as FakeQueryFn;

    // First call (comprehension) must succeed normally; only the testing
    // dispatch should throw — wrap manually to sequence the two behaviors.
    let calls = 0;
    const sequencedQuery = ((params: { prompt: string; options: RunnerQueryConfig }) => {
      calls += 1;
      if (calls === 1) {
        return queryFromMessages([COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)]);
      }
      return query(params);
    }) as FakeQueryFn;

    const { handoff } = await runPipeline(
      baseConfig({ sdkClient: sdkClientFrom(sequencedQuery), environmentProvider: readyProvider(), maxBudgetUsd: 10 }),
    );

    expect(handoff.status).toBe('completed');
    expect(handoff.dimension_results.length).toBeGreaterThan(0);
    for (const result of handoff.dimension_results) {
      expect(result.confidence).toBe('blocked');
      expect(result.blocked_reason).toMatch(/^testing_phase_failed:/);
      expect(result.blocked_reason).not.toMatch(/^budget:/);
    }
    expect(handoff.degraded_phases.some((d) => d.phase === 'testing')).toBe(true);
  });

  it('a throwing comprehension phase fails rather than publishing an empty assessment', async () => {
    const query = ((_params: { prompt: string; options: RunnerQueryConfig }): Query => {
      throw new Error('simulated comprehension failure');
    }) as FakeQueryFn;

    await expect(runPipeline(baseConfig({ sdkClient: sdkClientFrom(query), maxBudgetUsd: 10 }))).rejects.toThrow(
      /capability comprehension produced no capabilities/,
    );
  });

  it('fails when the final results hand-off is rejected', async () => {
    const query = fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)]]);

    await expect(
      runPipeline(
        baseConfig({
          sdkClient: sdkClientFrom(query),
          postHandoff: () => Promise.reject(new Error('control plane returned 503')),
        }),
      ),
    ).rejects.toThrow(/control plane returned 503/);
  });
});

// ---------------------------------------------------------------------------
// AC3 — human-readable event stream: phase start/end + per-capability
// start/result, never raw tool_use/tool_result JSON.
// ---------------------------------------------------------------------------

describe('runPipeline — AC3: human-readable event stream', () => {
  it('emits phase and capability events as plain sentences, never raw SDK tool JSON', async () => {
    const query = fakeQuerySequence([
      [COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)],
      [testingResultMessage(0.02, SMALL_MAP.capabilities.map((c) => c.capability_key), 1)],
    ]);
    const { events } = await runPipeline(
      baseConfig({ sdkClient: sdkClientFrom(query), environmentProvider: readyProvider(), maxBudgetUsd: 10 }),
    );

    expect(events.length).toBeGreaterThan(0);

    const eventTypes = new Set(events.map((e) => e.eventType));
    expect(eventTypes.has('phase_started')).toBe(true);
    expect(eventTypes.has('phase_completed')).toBe(true);
    expect(eventTypes.has('capability_started')).toBe(true);
    expect(eventTypes.has('capability_result')).toBe(true);

    const phases = new Set(events.filter((e) => e.phase !== undefined).map((e) => e.phase));
    expect(phases.has('comprehension')).toBe(true);
    expect(phases.has('testing')).toBe(true);

    for (const event of events) {
      expect(typeof event.message).toBe('string');
      expect(event.message.length).toBeGreaterThan(0);
      // Never a raw SDKMessage/tool payload — human sentences only.
      expect(event.message).not.toMatch(/"tool_use"/);
      expect(event.message).not.toMatch(/"tool_result"/);
      expect(event.message).not.toMatch(/"type":\s*"(assistant|user|result|system)"/);
      // Never accidentally JSON-serialized (a stray '{"' anywhere in the sentence).
      expect(event.message).not.toMatch(/\{"/);
    }
  });
});

// ---------------------------------------------------------------------------
// A phase that exercised nothing must not report itself completed. The
// production-safety gate blocks every capability by policy and still hands
// back a full, schema-valid result, so the pipeline used to emit "Testing
// phase finished: 0 finding(s)" — a green chip and a clean-looking run in
// which nothing was ever tested.
// ---------------------------------------------------------------------------

describe('runPipeline — a testing phase that exercised nothing', () => {
  // A production target carrying the non-destructive-only policy is now
  // tested rather than blocked (see testing.ts's gate), so the vehicle for
  // "the phase exercised nothing" is the fail-closed case: a production
  // target that arrived without that policy.
  function productionProvider(): EnvironmentProvider {
    return {
      kind: 'mode-b',
      provision: () =>
        Promise.resolve({ ...READY_TARGET_ENV, targetEnvironment: 'production' as const, nonDestructiveOnly: false }),
      teardown: () => Promise.resolve(),
    };
  }

  it('reports the production policy as the reason instead of completing the phase', async () => {
    // Only comprehension reaches the SDK — the gate blocks before dispatch.
    const query = fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)]]);
    const { events, handoff } = await runPipeline(
      baseConfig({ sdkClient: sdkClientFrom(query), environmentProvider: productionProvider(), maxBudgetUsd: 10 }),
    );

    const testingEvents = events.filter((e) => e.phase === 'testing');
    expect(testingEvents.some((e) => e.eventType === 'phase_completed')).toBe(false);

    const degraded = testingEvents.filter((e) => e.eventType === 'phase_degraded');
    expect(degraded.length).toBeGreaterThan(0);
    // Someone reading only the event stream has to learn *why* nothing ran.
    expect(degraded.map((e) => e.message).join(' ')).toMatch(/production_policy/);
    expect(degraded.map((e) => e.message).join(' ')).toMatch(/without the non-destructive-only action policy/);

    expect(handoff.degraded_phases.some((d) => d.phase === 'testing')).toBe(true);
  });

  it('still completes the run and blocks every capability rather than failing', async () => {
    const query = fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)]]);
    const { handoff } = await runPipeline(
      baseConfig({ sdkClient: sdkClientFrom(query), environmentProvider: productionProvider(), maxBudgetUsd: 10 }),
    );

    expect(handoff.status).toBe('completed');
    expect(handoff.findings).toEqual([]);
    expect(handoff.dimension_results.length).toBe(SMALL_MAP.capabilities.length * 2);
    for (const result of handoff.dimension_results) {
      expect(result.confidence).toBe('blocked');
      expect(result.blocked_reason).toMatch(/^production_policy:/);
    }
  });
});


// ---------------------------------------------------------------------------
// #219 — a batch the provider called a success, which measured nothing.
//
// `phases/testing.ts` already backfills every unproduced (capability,
// dimension) slot as `blocked`, so the batch never hands back an empty
// `dimension_results` array. That backfill is what makes this case *invisible*
// rather than what fixes it: the batch returns `status: "completed"`,
// `degraded_reason: null` and a full set of results, every one of them
// blocked, and the pipeline's two degrade checks both key on the batch's own
// verdict. The `exercisedCapabilities === 0` guard below them emits a
// `phase_degraded` event — which is why the live run page's chip is right —
// but writes nothing into the payload, and the payload is what the report and
// the score are computed from. `degraded_phases: []` on a run that measured
// 0 of N capabilities is absence rendered as completeness.
// ---------------------------------------------------------------------------

describe('runPipeline — a batch that reported success and measured nothing', () => {
  function emptyTestingResult(costUsd: number): SDKMessage {
    return testingResultMessage(costUsd, []);
  }

  it('records the degradation in the hand-off payload, not only in the event stream', async () => {
    const query = fakeQuerySequence([
      [COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)],
      [emptyTestingResult(0.85)],
    ]);
    const { events, handoff } = await runPipeline(
      baseConfig({ sdkClient: sdkClientFrom(query), environmentProvider: readyProvider(), maxBudgetUsd: 10 }),
    );

    // The event stream already said so before this change.
    const degradedEvents = events.filter((e) => e.phase === 'testing' && e.eventType === 'phase_degraded');
    expect(degradedEvents.length).toBeGreaterThan(0);

    // The payload is the part that did not.
    const testingDegraded = handoff.degraded_phases.filter((d) => d.phase === 'testing');
    expect(testingDegraded.length).toBeGreaterThan(0);
    // The true denominator has to be in the reason a reader sees, not implied
    // by counting blocked results.
    expect(testingDegraded.map((d) => d.reason).join(' ')).toMatch(/0 of 2/);
  });

  it('does not report the testing phase as completed', async () => {
    const query = fakeQuerySequence([
      [COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)],
      [emptyTestingResult(0.85)],
    ]);
    const { events, handoff } = await runPipeline(
      baseConfig({ sdkClient: sdkClientFrom(query), environmentProvider: readyProvider(), maxBudgetUsd: 10 }),
    );

    expect(events.some((e) => e.phase === 'testing' && e.eventType === 'phase_completed')).toBe(false);
    expect(handoff.testing_notes.join(' ')).toMatch(/0 of 2/);
    expect(handoff.dimension_results.length).toBe(SMALL_MAP.capabilities.length * 2);
    for (const result of handoff.dimension_results) {
      expect(result.confidence).toBe('blocked');
    }
  });

  // Found by QA: a run whose single batch measured nothing produced
  // "exercised 0 of 2 mapped capability/capabilities: measured_nothing: the
  // batch reported success but exercised 0 of 2 capability/capabilities." —
  // one sentence stating the same count twice, in a note a customer reads.
  it('states the count once, not twice, when the batch reason already carries it', async () => {
    const query = fakeQuerySequence([
      [COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)],
      [emptyTestingResult(0.85)],
    ]);
    const { handoff } = await runPipeline(
      baseConfig({ sdkClient: sdkClientFrom(query), environmentProvider: readyProvider(), maxBudgetUsd: 10 }),
    );

    const note = handoff.testing_notes.find((n) => n.startsWith('The testing phase exercised'));
    expect(note).toBe('The testing phase exercised 0 of 2 mapped capability/capabilities.');
  });

  // Also QA: only a phase that can actually stop testing may be named as the
  // reason it measured nothing. Recall does not gate testing, so reporting a
  // recall failure as the cause is a causal claim the run cannot support.
  it('degrades exactly once per batch that measured nothing', async () => {
    const query = fakeQuerySequence([
      [COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)],
      [testingResultMessage(0.5, ['api:widgets:create'])],
      [emptyTestingResult(0.5)],
    ]);
    const { handoff } = await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(query),
        environmentProvider: readyProvider(),
        maxBudgetUsd: 10,
        testingBatchSize: 1,
      }),
    );

    const testing = handoff.degraded_phases.filter((d) => d.phase === 'testing');
    expect(testing).toHaveLength(1);
    expect(testing[0]?.reason).toContain('0 of 1');
    // The batch that *did* measure is not retroactively condemned.
    expect(handoff.testing_notes.some((n) => n.startsWith('The testing phase exercised 0 of'))).toBe(false);
  });

  it('leaves a batch that measured even one capability alone', async () => {
    const query = fakeQuerySequence([
      [COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)],
      [testingResultMessage(0.85, ['api:widgets:create'])],
    ]);
    const { handoff } = await runPipeline(
      baseConfig({ sdkClient: sdkClientFrom(query), environmentProvider: readyProvider(), maxBudgetUsd: 10 }),
    );

    expect(handoff.degraded_phases.filter((d) => d.phase === 'testing')).toEqual([]);
    expect(handoff.testing_notes.join(' ')).not.toMatch(/exercised none/);
  });
});

// ---------------------------------------------------------------------------
// AC5 — maxTurns and the wall-clock timebox each produce a distinct
// recorded termination_reason.
// ---------------------------------------------------------------------------

describe('runPipeline — AC5: distinct termination reasons', () => {
  it('records termination_reason "max_turns" when the SDK reports error_max_turns', async () => {
    const maxTurnsResult: SDKMessage = {
      type: 'result',
      subtype: 'error_max_turns',
      uuid: 't0000000-0000-0000-0000-000000000002',
      session_id: 'test-testing-session-max-turns',
      is_error: true,
      num_turns: 200,
      duration_ms: 5000,
      total_cost_usd: 0.03,
      permission_denials: [],
      errors: [],
      usage: {},
      modelUsage: {},
    } as unknown as SDKMessage;

    const query = fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)], [maxTurnsResult]]);
    const { handoff } = await runPipeline(
      baseConfig({ sdkClient: sdkClientFrom(query), environmentProvider: readyProvider(), maxBudgetUsd: 10 }),
    );

    expect(handoff.termination_reason).toBe('max_turns');
    expect(handoff.status).toBe('completed');
  });

  it('records termination_reason "timeout" when the wall-clock timebox elapses, distinct from "max_turns"', async () => {
    const query = fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)], 'never']);
    const { handoff } = await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(query),
        environmentProvider: readyProvider(),
        maxBudgetUsd: 10,
        testingTimeoutMs: 20,
      }),
    );

    expect(handoff.termination_reason).toBe('timeout');
    expect(handoff.status).toBe('completed');
    expect(handoff.termination_reason).not.toBe('max_turns');
  });
});

// ---------------------------------------------------------------------------
// AC4 — end-to-end replay of every corpus fixture set present in
// runner/fixtures reproduces its committed golden hand-off payload.
// ---------------------------------------------------------------------------

interface CorpusCase {
  readonly name: string;
  readonly comprehensionFixtureDir: string;
  readonly repoDir: string;
  readonly testingFixtureDir?: string;
  readonly environmentProvider?: EnvironmentProvider;
}

const CORPUS_CASES: CorpusCase[] = [
  { name: 'web', comprehensionFixtureDir: join(FIXTURES_DIR, 'comprehension', 'web'), repoDir: join(TESTDATA_DIR, 'web-repo') },
  { name: 'api', comprehensionFixtureDir: join(FIXTURES_DIR, 'comprehension', 'api'), repoDir: join(TESTDATA_DIR, 'api-repo') },
  { name: 'cli', comprehensionFixtureDir: join(FIXTURES_DIR, 'comprehension', 'cli'), repoDir: join(TESTDATA_DIR, 'cli-repo') },
  {
    name: 'target-api',
    comprehensionFixtureDir: join(FIXTURES_DIR, 'pipeline', 'target-api', 'comprehension'),
    repoDir: join(REPO_ROOT, 'samples', 'target-api'),
    // The testing capture recorded against *this* comprehension capture, not
    // the hand-authored `fixtures/testing/target-api` asset this case used to
    // replay. That asset is written against `samples/ground-truth/
    // target-api.json`'s capability keys, which ADR 0033's derivation
    // (`scripts/ground-truth/derive-target-api.py`) has since moved to ADR
    // 0032's canonical verbs — and a testing fixture only lines up with the
    // capability map it was produced against. Pairing a hand-authored fixture
    // with a live comprehension capture left two capabilities `not_covered`
    // even before that move, and would have left seven after it. The real
    // recorded pair leaves none, because it is a pair.
    testingFixtureDir: join(FIXTURES_DIR, 'pipeline', 'target-api', 'testing'),
    environmentProvider: readyProvider(),
  },
];

function goldenPath(name: string): string {
  return join(FIXTURES_DIR, 'pipeline', name, 'golden-handoff.json');
}

describe('runPipeline — AC4: end-to-end corpus fixture replay produces its committed golden hand-off payload', () => {
  it.each(CORPUS_CASES)('replays the "$name" corpus fixture set and matches its committed golden hand-off payload', async (testCase) => {
    const comprehensionFixture = await readFixture(testCase.comprehensionFixtureDir);
    const responses: (readonly SDKMessage[])[] = [comprehensionFixture.messages as unknown as SDKMessage[]];
    if (testCase.testingFixtureDir !== undefined) {
      const testingFixture = await readFixture(testCase.testingFixtureDir);
      responses.push(testingFixture.messages as unknown as SDKMessage[]);
    }

    const repoSource = new LocalPathRepoSource({ sourcePath: testCase.repoDir });
    const query = fakeQuerySequence(responses);

    const { handoff } = await runPipeline(
      baseConfig({
        repoSource,
        sdkClient: sdkClientFrom(query),
        environmentProvider: testCase.environmentProvider,
        maxBudgetUsd: 10,
        // These fixtures were recorded from a two-phase pipeline and their
        // goldens pin its exact hand-off bytes. There is no assessment
        // session in any of them, so running D3-D7 here would assert a
        // payload produced by a fake answering a prompt it has no recording
        // for. The assessment path has its own pipeline coverage below,
        // driven by a fake that does answer it.
        assessmentProducers: [],
      }),
    );

    // `UPDATE_GOLDEN=1 npx vitest run src/pipeline.test.ts` rewrites the
    // goldens from this replay. ADR 0025 already tells a reader to regenerate
    // them; hand-editing the JSON to match is how a payload change lands with
    // a field nobody looked at. Regenerating is not review: read the diff and
    // decide whether the new payload is the one the product should produce.
    if (process.env.UPDATE_GOLDEN === '1') {
      writeFileSync(goldenPath(testCase.name), `${JSON.stringify(handoff, null, 2)}\n`);
    }
    const golden = JSON.parse(readFileSync(goldenPath(testCase.name), 'utf8')) as unknown;
    expect(handoff).toEqual(golden);
  });
});

// ---------------------------------------------------------------------------
// BudgetGovernor unit coverage
// ---------------------------------------------------------------------------

describe('BudgetGovernor', () => {
  // The threshold is the whole budget, not 80% of it. The old 20% haircut
  // bought no safety — the hard stop is the SDK's own per-dispatch ceiling —
  // and it cost every run a fifth of the coverage it was paid for.
  it('reaches its threshold at the full budget, not at 80% of it', () => {
    const governor = new BudgetGovernor({ maxBudgetUsd: 10, enforcement: 'stop' });
    governor.recordSpend(8);
    expect(governor.thresholdReached).toBe(false);
    expect(governor.exhausted).toBe(false);
    governor.recordSpend(1.99);
    expect(governor.exhausted).toBe(false);
    governor.recordSpend(0.01);
    expect(governor.exhausted).toBe(true);
    expect(governor.blockedReason()).toMatch(/^budget:/);
  });

  it('under "continue" reports the ceiling as reached but never as exhausted, and measures the overrun', () => {
    const governor = new BudgetGovernor({ maxBudgetUsd: 10 });
    expect(governor.enforcement).toBe('continue');
    governor.recordSpend(12.5);
    expect(governor.thresholdReached).toBe(true);
    expect(governor.exhausted).toBe(false);
    expect(governor.overrunUsd).toBeCloseTo(2.5, 5);
    expect(governor.overrunNotice()).toMatch(/^budget:/);
  });

  it('reports no overrun while still inside the ceiling', () => {
    const governor = new BudgetGovernor({ maxBudgetUsd: 10 });
    governor.recordSpend(4);
    expect(governor.thresholdReached).toBe(false);
    expect(governor.overrunUsd).toBe(0);
  });

  it('treats a negative or non-finite spend as zero, never corrupting the counter', () => {
    const governor = new BudgetGovernor({ maxBudgetUsd: 10 });
    governor.recordSpend(-5);
    governor.recordSpend(Number.NaN);
    expect(governor.spentUsd).toBe(0);
  });

  it('rejects a non-positive maxBudgetUsd', () => {
    expect(() => new BudgetGovernor({ maxBudgetUsd: 0 })).toThrow();
    expect(() => new BudgetGovernor({ maxBudgetUsd: -1 })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// A run whose browser never launched (issue #178)
// ---------------------------------------------------------------------------

describe('runPipeline — a run whose browser never launched is not scored as if it saw the product', () => {
  const WEB_MAP: CapabilityMap = {
    product_summary: 'A product whose surface is its interface.',
    detected_stack: {},
    capabilities: [
      {
        capability_key: 'web:checkout:place-order',
        name: 'Place an order',
        surface: 'web',
        entry_points: ['/checkout'],
        criticality: 'high',
        intended_behavior: 'An order can be placed from the checkout page.',
        acceptance_criteria: ['The checkout page places an order.'],
        provenance: 'auto',
        provenance_actor: 'system',
        provenance_at: FIXED_NOW.toISOString(),
      },
    ],
  };

  /**
   * Pins the shape run 923aa872 (2026-08-14) actually had: a web target, a
   * Chromium that died before the first page existed, a model that reported
   * every capability tested and passing — and, before this, a grade A.
   *
   * The browser tools never throw (a launch failure is reported to the model
   * as text, which is correct for a tool), so nothing here reaches the
   * pipeline's try/catch. The degrade has to come from the phase's own result
   * or it does not come at all.
   */
  it('degrades the testing phase and blocks the capability instead of grading it', async () => {
    let calls = 0;
    const sequenced = ((params: { prompt: string; options: RunnerQueryConfig }): Query => {
      calls += 1;
      if (calls === 1) {
        return queryFromMessages([COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01, WEB_MAP)]);
      }
      const screenshot = (params.options.extraTools ?? []).find((tool) => tool.name === 'browser_screenshot');
      async function* generator(): AsyncGenerator<SDKMessage, void> {
        if (screenshot !== undefined) {
          await screenshot.run({ summary: 'Checkout' }, { cwd: '.', bashTimeoutMs: 1_000, maxOutputChars: 10_000 });
        }
        yield testingResultMessage(0.02, ['web:checkout:place-order']);
      }
      return generator() as unknown as Query;
    }) as FakeQueryFn;

    const eventSink = new MemoryEventSink();
    const { handoff } = await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(sequenced),
        environmentProvider: readyProvider(),
        eventSink,
        // The Crashpad fault, in the words Playwright reports it with.
        launchBrowser: () => Promise.reject(new Error('Target page, context or browser has been closed')),
      }),
    );

    expect(
      handoff.degraded_phases.some((phase) => phase.phase === 'testing' && phase.reason.includes('browser_unavailable')),
    ).toBe(true);

    // Scoped to the dimensions this rule is about. The assessment phase runs
    // in this pipeline too and reads the repository rather than the browser,
    // so its results are neither evidence for nor against "the run never saw
    // the product" — asserting over them would make this test fail for a
    // reason that has nothing to do with Chromium.
    const testedDimensions = handoff.dimension_results.filter(
      (result) => result.dimension === 'functional' || result.dimension === 'reliability',
    );
    expect(testedDimensions.length).toBeGreaterThan(0);
    for (const result of testedDimensions) {
      expect(result.confidence).toBe('blocked');
      expect(result.blocked_reason).toContain('browser_unavailable');
    }

    expect(
      eventSink.events.some((event) => event.eventType === 'phase_degraded' && event.message.includes('browser')),
    ).toBe(true);
  });
});

describe('runPipeline — a hand-off the control plane would reject is repaired before the money is spent', () => {
  function capability(key: string, name: string): CapabilityMap['capabilities'][number] {
    return {
      capability_key: key,
      name,
      surface: 'api',
      entry_points: [`GET /${key.split(':')[2] ?? 'x'}`],
      criticality: 'medium',
      intended_behavior: 'does the thing',
      acceptance_criteria: ['the thing happens'],
      provenance: 'auto',
      provenance_actor: 'system',
      provenance_at: FIXED_NOW.toISOString(),
    };
  }

  /**
   * Run `6439d01a` (2026-08-17) mapped 69 capabilities against a live target,
   * tested every one of them, spent $7.35 of its $8.00 ceiling over ninety
   * minutes, and then lost the entire assessment to
   * `POST /internal/runs/{id}/results` responding 400. Both of the properties
   * that endpoint rejects on are properties of the capability map, knowable
   * the moment comprehension returns.
   */
  const DUPLICATED: CapabilityMap = {
    product_summary: 'A product whose comprehension listed one capability twice.',
    detected_stack: {},
    capabilities: [
      capability('api:budget:view-budget', 'View Budget'),
      capability('api:budget:set-budget', 'Set Budget'),
      capability('api:budget:view-budget', 'View Budget'),
    ],
  };

  function pipelineOver(map: CapabilityMap, testedKeys: readonly string[]): FakeQueryFn {
    let calls = 0;
    return ((): Query => {
      calls += 1;
      if (calls === 1) {
        return queryFromMessages([COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01, map)]);
      }
      return queryFromMessages([testingResultMessage(0.02, [...testedKeys])]);
    });
  }

  it('says in the provisioning event that an anonymous run is signed out', async () => {
    // Run dc3cc5d4 (2026-08-27) measured 98 example-math capabilities logged out
    // and this event said only "Target environment ready at <url>." The
    // sign-in redirects then surfaced solely inside per-capability blocked
    // reasons, where they read as the product's failure rather than the run's.
    const map: CapabilityMap = {
      product_summary: 'A product behind a login the run never attempted.',
      detected_stack: {},
      capabilities: [capability('api:budget:view-budget', 'View Budget')],
    };
    const eventSink = new MemoryEventSink();
    await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(pipelineOver(map, ['api:budget:view-budget'])),
        environmentProvider: readyProvider(),
        eventSink,
      }),
    );

    const ready = eventSink.events.find((e) => e.phase === 'provisioning' && e.eventType === 'phase_completed');
    expect(ready?.message).toContain('signed out');
    expect(ready?.message).toContain('logged-out visitor');
  });

  it('names the identity a credentialed run holds, so it is not read as anonymous', async () => {
    const map: CapabilityMap = {
      product_summary: 'A product the run signed in to.',
      detected_stack: {},
      capabilities: [capability('api:budget:view-budget', 'View Budget')],
    };
    const eventSink = new MemoryEventSink();
    await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(pipelineOver(map, ['api:budget:view-budget'])),
        environmentProvider: {
          kind: 'mode-b',
          provision: () => Promise.resolve({ ...READY_TARGET_ENV, authState: { kind: 'credentialed', loginVerified: true } }),
          teardown: () => Promise.resolve(),
        },
        eventSink,
      }),
    );

    const ready = eventSink.events.find((e) => e.phase === 'provisioning' && e.eventType === 'phase_completed');
    expect(ready?.message).toContain('signed in with the configured test account');
    expect(ready?.message).not.toContain('signed out');
  });

  /**
   * The line asserted above was true and unhelpful on offermettle's run
   * 6d283fc0 (2026-09-07): provisioning really had signed in, and 27 dimension
   * rows were still blocked on being redirected to the sign-in screen.
   *
   * A bearer token is only half of a login. An application that keeps its
   * access token in memory and renews it from an httpOnly cookie never reads a
   * bearer off a header the run added, so a Chromium started with an empty jar
   * boots the app, refreshes against nothing, and renders the logon screen.
   * The other half is the cookie the login set, and the pipeline was starting
   * the run's jar at empty instead of at what provisioning had already
   * obtained — the one link in the chain nothing covered, since the phases at
   * the far end were seeding `sessionCookies` correctly the whole time.
   */
  it('starts the run holding the cookies provisioning logged in with', async () => {
    const map: CapabilityMap = {
      product_summary: 'A product the run signed in to.',
      detected_stack: {},
      capabilities: [capability('api:budget:view-budget', 'View Budget')],
    };
    const loginCookie = {
      name: 'refresh_token',
      value: 'cookie-only-a-browser-can-use',
      domain: '127.0.0.1',
      hostOnly: true,
      path: '/',
      secure: false,
      httpOnly: true,
    };
    const knownSecrets: string[] = [];
    await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(pipelineOver(map, ['api:budget:view-budget'])),
        environmentProvider: {
          kind: 'mode-b',
          provision: () => Promise.resolve({ ...READY_TARGET_ENV, authState: { kind: 'credentialed', loginVerified: true } }),
          sessionCookies: () => [loginCookie],
          teardown: () => Promise.resolve(),
        },
        knownSecrets,
      }),
    );

    // Read from the provider after provisioning, and registered for redaction
    // on the same terms as the bearer token — a cookie the run carries into a
    // browser is a credential, and screenshots are evidence.
    expect(knownSecrets).toContain('cookie-only-a-browser-can-use');
  });

  it('collapses a duplicated capability key before provisioning, not at hand-off', async () => {
    const eventSink = new MemoryEventSink();
    const { handoff } = await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(pipelineOver(DUPLICATED, ['api:budget:view-budget', 'api:budget:set-budget'])),
        environmentProvider: readyProvider(),
        eventSink,
      }),
    );

    const keys = handoff.capability_map.capabilities.map((c) => c.capability_key);
    expect(keys).toHaveLength(new Set(keys).size);
    expect(keys).toEqual(['api:budget:view-budget', 'api:budget:set-budget']);

    // Visible, and attributed to comprehension — the phase that produced it.
    expect(handoff.comprehension_notes.some((note) => note.includes('api:budget:view-budget'))).toBe(true);

    // Before provisioning: the repair must land while the run still costs
    // nothing, which is the whole point.
    const degraded = eventSink.events.findIndex((e) => e.eventType === 'phase_degraded' && e.phase === 'comprehension');
    const provisioning = eventSink.events.findIndex((e) => e.phase === 'provisioning');
    expect(degraded).toBeGreaterThanOrEqual(0);
    expect(degraded).toBeLessThan(provisioning);
  });

  it('reports a capability the testing phase never assessed as blocked rather than dropping it', async () => {
    const map: CapabilityMap = {
      product_summary: 'A product the testing phase only partly reached.',
      detected_stack: {},
      capabilities: [capability('api:budget:view-budget', 'View Budget'), capability('api:quotes:list-quotes', 'List Quotes')],
    };

    const { handoff } = await runPipeline(
      baseConfig({
        // Only one of the two capabilities comes back with a result.
        sdkClient: sdkClientFrom(pipelineOver(map, ['api:budget:view-budget'])),
        environmentProvider: readyProvider(),
        eventSink: new MemoryEventSink(),
      }),
    );

    // Every mapped capability has at least one dimension result — the property
    // `validateResultsReferences` rejects the whole hand-off for lacking.
    for (const capa of handoff.capability_map.capabilities) {
      expect(handoff.dimension_results.some((r) => r.capability_key === capa.capability_key)).toBe(true);
    }

    // The testing phase's own `not_covered:` backfill already handles a
    // capability inside a batch that produced nothing, so this asserts the
    // invariant rather than which layer supplied it: whatever the path, the
    // capability is present, blocked, and carries a reason.
    const unassessed = handoff.dimension_results.filter((r) => r.capability_key === 'api:quotes:list-quotes');
    expect(unassessed.length).toBeGreaterThan(0);
    for (const result of unassessed) {
      expect(result.confidence).toBe('blocked');
      expect(result.blocked_reason).toBeTruthy();
    }
  });
});


// ---------------------------------------------------------------------------
// The run's sandbox reaches every call site that executes repository code.
//
// ADR 0038 names three: the agent's `Bash` tool, `run_command`'s capture, and
// recall's `<cli> --help` enumeration. The first two receive it through
// `ToolContext`; recall has its own `CliRunner` seam and is the one that can
// silently keep its module-level default. That matters more than it looks:
// recall runs the repository's own executable before the model is ever
// consulted, so it is the *earliest* repo-controlled code in a run, and the
// hand-off's `sandbox` disclosure speaks for the whole run. A call site that
// quietly bypasses the run's sandbox would make that disclosure a claim the
// run did not earn — exactly what #189's R4 forbids.
// ---------------------------------------------------------------------------

/**
 * A no-login product's identity is a private key (ADR 0044), and it is handed
 * to the run in cleartext by design — every batch's browser needs it in origin
 * storage. That makes registering it as a known secret the only thing standing
 * between it and a durable artifact: the recorder holds this array by
 * reference and re-reads it on every capture, so the first screenshot of a
 * page that displays the key would otherwise store it forever.
 *
 * `phases/testing.ts` announces it again when it seeds the session store; this
 * registration is what covers the phases that run before that.
 */
describe('runPipeline — a minted identity is a secret before any phase can capture it', () => {
  function providerWithIdentity(states: readonly StoredOriginState[]): EnvironmentProvider {
    return {
      kind: 'mode-b',
      provision: () => Promise.resolve(READY_TARGET_ENV),
      teardown: () => Promise.resolve(),
      identityState: () => states,
    };
  }

  it('registers every value the identity carries as a known secret', async () => {
    const knownSecrets: string[] = [];
    await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)]])),
        environmentProvider: providerWithIdentity([
          {
            origin: 'https://app.example.dev',
            localStorage: [
              { name: 'example-app.device.sk', value: 'PRIVATE-KEY-MATERIAL' },
              { name: 'example-app.device.id', value: 'device-00ff' },
            ],
          },
        ]),
        knownSecrets,
      }),
    );

    expect(knownSecrets).toContain('PRIVATE-KEY-MATERIAL');
    expect(knownSecrets).toContain('device-00ff');
  });

  it('skips empty values and does not register the same one twice', async () => {
    const knownSecrets: string[] = ['PRIVATE-KEY-MATERIAL'];
    await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)]])),
        environmentProvider: providerWithIdentity([
          {
            origin: 'https://app.example.dev',
            localStorage: [
              { name: 'example-app.device.sk', value: 'PRIVATE-KEY-MATERIAL' },
              { name: 'theme', value: '' },
            ],
          },
        ]),
        knownSecrets,
      }),
    );

    expect(knownSecrets.filter((secret) => secret === 'PRIVATE-KEY-MATERIAL')).toHaveLength(1);
    expect(knownSecrets).not.toContain('');
  });

  it('leaves the set alone for a run that minted no identity', async () => {
    const knownSecrets: string[] = [];
    await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)]])),
        environmentProvider: readyProvider(),
        knownSecrets,
      }),
    );

    expect(knownSecrets).toEqual([]);
  });
});

describe('runPipeline — the sandbox reaches the recall CLI call site', () => {
  it('hands the run’s sandbox to recall’s CLI runner, not a module-level default', async () => {
    const seen: (Sandbox | undefined)[] = [];
    const recordingCliRunner: CliRunner = (_args, options) => {
      seen.push(options.sandbox);
      return Promise.resolve({ stdout: 'Commands:\n  add\n', stderr: '', exitCode: 0 });
    };
    const sandbox = new LocalProcessSandbox();

    await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(
          fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)]]),
        ),
        runRecall: true,
        sandbox,
        recallCli: { command: process.execPath, args: ['/dev/null'], runner: recordingCliRunner },
      }),
    );

    expect(seen.length).toBeGreaterThan(0);
    // Identity, not shape: two LocalProcessSandbox instances are
    // indistinguishable by their fields, and the whole point is that this
    // call site executes through the *one* the run was given (AR-1).
    expect(seen[0]).toBe(sandbox);
  });
});

// ---------------------------------------------------------------------------
// Releasing what provisioning acquired
// ---------------------------------------------------------------------------

describe('runPipeline — the target environment is released after testing', () => {
  function providerRecording(teardown: () => Promise<void>): { provider: EnvironmentProvider; calls: number[] } {
    const calls: number[] = [];
    return {
      calls,
      provider: {
        kind: 'mode-b',
        provision: () => Promise.resolve(READY_TARGET_ENV),
        teardown: () => {
          calls.push(1);
          return teardown();
        },
      },
    };
  }

  it('calls teardown once the batches are done', async () => {
    // This call did not exist. Mode B's `teardown()` was a documented no-op for
    // as long as provisioning acquired nothing, so its absence on this path
    // cost nothing and nobody noticed — right up until a provider started
    // holding a whole Chromium open for a product whose identity cannot leave
    // the browser that minted it.
    const { provider, calls } = providerRecording(() => Promise.resolve());

    await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(1.2)]])),
        environmentProvider: provider,
        maxBudgetUsd: 1,
        budgetEnforcement: 'stop',
      }),
    );

    expect(calls).toHaveLength(1);
  });

  it('releases only after the assessment phase, which drives the target too', async () => {
    // The placement this asserts changed when D5 shipped. Teardown went in
    // after the testing loop, when the only consumer of the target was D1/D2
    // and the comment said so out loud — "the assessment phase reads results
    // and drives no browser". D5 measures a rendered page, so for a run whose
    // identity is retained, tearing down before it would have handed the
    // visual producer a closed browser and scored the product's every
    // interface unreachable.
    const order: string[] = [];
    const provider: EnvironmentProvider = {
      kind: 'mode-b',
      provision: () => Promise.resolve(READY_TARGET_ENV),
      teardown: () => {
        order.push('teardown');
        return Promise.resolve();
      },
    };
    const probe: AssessmentProducer = {
      dimension: 'visual',
      label: 'D5 · Visual',
      availability: () => {
        order.push('assessment');
        return { available: false, reason: 'probe: this producer exists to observe when it was consulted.' };
      },
      buildPrompt: () => 'never dispatched',
    };

    await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.1)]])),
        environmentProvider: provider,
        assessmentProducers: [probe],
        maxBudgetUsd: 50,
      }),
    );

    expect(order).toEqual(['assessment', 'teardown']);
  });

  it('completes the run when the environment will not release', async () => {
    const { provider } = providerRecording(() => Promise.reject(new Error('chromium is already gone')));

    const { handoff } = await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(fakeQuerySequence([[COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(1.2)]])),
        environmentProvider: provider,
        maxBudgetUsd: 1,
        budgetEnforcement: 'stop',
      }),
    );

    // A run that produced findings must still report them. An environment the
    // platform could not tidy up is a platform problem, and hiding it would be
    // worse than saying so — so it is said, in the notes, and nowhere near the
    // run's status.
    expect(handoff.testing_notes.some((note) => note.includes('could not be released cleanly'))).toBe(true);
  });
});


// ---------------------------------------------------------------------------
// A producer can finish with results and still have been cut short. The
// assessment phase keeps what a timed-out session had already emitted; this is
// the pipeline's half of that — saying so, rather than publishing the short
// count as though the target were the reason for it.
// ---------------------------------------------------------------------------

describe('runPipeline — a salvaged assessment producer', () => {
  const MARKER = 'PRODUCER_PROMPT_MARKER';

  const salvageProducer: AssessmentProducer = {
    dimension: 'documentation',
    label: 'D4 · Documentation',
    availability: () => ({ available: true }),
    buildPrompt: () => MARKER,
  };

  function assessmentResultThenHang(): Query {
    async function* generator(): AsyncGenerator<SDKMessage, void> {
      yield {
        type: 'result',
        subtype: 'success',
        uuid: 'a0000000-0000-0000-0000-000000000001',
        session_id: 'test-assessment-session',
        is_error: false,
        num_turns: 2,
        duration_ms: 1000,
        total_cost_usd: 0.05,
        structured_output: {
          dimension_results: [
            {
              capability_key: SMALL_MAP.capabilities[0]?.capability_key,
              dimension: 'documentation',
              score: 4,
              confidence: 'tested',
              rationale: 'The README documents this endpoint with an example.',
              scenarios_run: 1,
            },
          ],
          findings: [],
        },
      } as unknown as SDKMessage;
      // Still working when the deadline lands — the shape the salvage exists for.
      await new Promise<void>(() => {
        /* never resolves */
      });
    }
    return generator() as unknown as Query;
  }

  it('reports the dimension as both assessed and cut short', async () => {
    const eventSink = new MemoryEventSink();
    await runPipeline(
      baseConfig({
        eventSink,
        sdkClient: sdkClientFrom((params: { prompt: string; options: RunnerQueryConfig }): Query =>
          params.prompt.includes(MARKER)
            ? assessmentResultThenHang()
            : queryFromMessages([COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01)]),
        ),
        environmentProvider: { kind: 'mode-b', provision: () => Promise.resolve(READY_TARGET_ENV), teardown: () => Promise.resolve() },
        assessmentProducers: [salvageProducer],
        assessmentTimeoutMs: 30,
        maxBudgetUsd: 50,
      }),
    );

    const completed = eventSink.events.find((e) => e.eventType === 'phase_completed' && e.phase === 'assessment');
    expect(completed?.message).toContain('D4 · Documentation');

    // Without this the run publishes "1 of N assessed" and nothing else, and
    // a reader cannot tell a dimension the clock truncated from one the
    // target genuinely offered nothing for.
    const degraded = eventSink.events.find((e) => e.eventType === 'phase_degraded' && e.phase === 'assessment');
    expect(degraded?.message).toContain('cut short');
    expect(degraded?.message).toContain('timebox');
  });
});

// ---------------------------------------------------------------------------
// The session outliving the store that holds it.
//
// A `TargetSessionStore` lives for one testing batch, then for the assessment
// phase, and each was built empty. Against a product whose session is a cookie
// that meant the run signed in, signed itself out at the next batch boundary,
// and then graded the login screen: example-math
// 3050122550b5ff39df0792cfcc375010 exercised five capabilities behind the
// login in testing and D5 reported `blocked — Redirected to login screen` on
// all five, 31 across the run.
// ---------------------------------------------------------------------------

describe('runPipeline — the session the run establishes survives every phase boundary', () => {
  const ASSESSMENT_MARKER = 'SESSION_PRODUCER_MARKER';

  /** A producer that does one thing: issue a request, so the jar it was handed is observable. */
  const probingProducer: AssessmentProducer = {
    dimension: 'documentation',
    label: 'D4 · Documentation',
    availability: () => ({ available: true }),
    buildPrompt: () => ASSESSMENT_MARKER,
    tools: (context) => context.httpTools ?? [],
  };

  /**
   * Records the `Cookie` header on every outgoing request and mints a session
   * on `/login`, so "who was this request made as" is readable per path.
   */
  function recordingFetch(): { fetchImpl: typeof fetch; cookieOn: (path: string) => string | null } {
    const seen = new Map<string, string | null>();
    const fetchImpl = ((input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      seen.set(url.pathname, new Headers(init?.headers).get('cookie'));
      const headers = new Headers({ 'content-type': 'application/json' });
      if (url.pathname === '/login') headers.append('set-cookie', 'sid=a-live-session; Path=/');
      return Promise.resolve(new Response('{}', { status: 200, headers }));
    }) as unknown as typeof fetch;
    return { fetchImpl, cookieOn: (path) => seen.get(path) ?? null };
  }

  it('carries the cookie it was given into the next batch and into assessment', async () => {
    const { fetchImpl, cookieOn } = recordingFetch();
    let testingCalls = 0;

    /** Calls `http_request` on the path given, then returns the phase's structured result. */
    function requestThen(options: RunnerQueryConfig, path: string, result: SDKMessage): Query {
      const http = (options.extraTools ?? []).find((tool) => tool.name === 'http_request');
      async function* generator(): AsyncGenerator<SDKMessage, void> {
        if (http !== undefined) {
          await http.run({ method: 'GET', path }, { cwd: '.', bashTimeoutMs: 1_000, maxOutputChars: 10_000 });
        }
        yield result;
      }
      return generator() as unknown as Query;
    }

    const sequenced = ((params: { prompt: string; options: RunnerQueryConfig }): Query => {
      if (params.prompt.includes(ASSESSMENT_MARKER)) {
        return requestThen(params.options, '/assessment', assessmentResult());
      }
      if (params.options.extraTools?.some((tool) => tool.name === 'http_request') !== true) {
        return queryFromMessages([COMPREHENSION_SYSTEM_INIT, comprehensionResultMessage(0.01, SMALL_MAP)]);
      }
      testingCalls += 1;
      const key = SMALL_MAP.capabilities[testingCalls - 1]?.capability_key ?? 'api:widgets:create';
      // Batch 1 signs in; batch 2 must not have to.
      return requestThen(params.options, testingCalls === 1 ? '/login' : '/batch-two', testingResultMessage(0.02, [key]));
    }) as FakeQueryFn;

    await runPipeline(
      baseConfig({
        sdkClient: sdkClientFrom(sequenced),
        environmentProvider: readyProvider(),
        assessmentProducers: [probingProducer],
        testingBatchSize: 1,
        fetchImpl,
        maxBudgetUsd: 50,
      }),
    );

    // The request that established the session was itself anonymous.
    expect(cookieOn('/login')).toBeNull();
    // Batch 2 built a new store and would have started anonymous.
    expect(cookieOn('/batch-two')).toContain('sid=a-live-session');
    // And the phase that grades how the product looks is looking at it signed in.
    expect(cookieOn('/assessment')).toContain('sid=a-live-session');
  });

  function assessmentResult(): SDKMessage {
    return {
      type: 'result',
      subtype: 'success',
      uuid: 'a0000000-0000-0000-0000-000000000002',
      session_id: 'test-assessment-session',
      is_error: false,
      num_turns: 2,
      duration_ms: 1000,
      total_cost_usd: 0.05,
      structured_output: {
        dimension_results: SMALL_MAP.capabilities.map((capability) => ({
          capability_key: capability.capability_key,
          dimension: 'documentation',
          score: 4,
          confidence: 'tested',
          rationale: 'The README documents this endpoint with an example.',
          scenarios_run: 1,
        })),
        findings: [],
      },
    } as unknown as SDKMessage;
  }
});
