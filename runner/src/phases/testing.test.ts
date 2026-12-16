import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Query, SDKMessage } from '../sdk/protocol.js';
import { AuditLog, createSdkClientFrom } from '../sdk/client.js';
import type { RunnerQueryConfig, SdkClient } from '../sdk/client.js';
import { readFixture } from '../record/fixture.js';
import { LocalPathRepoSource } from '../repo/local-path.js';
import { EvidenceRecorder } from '../evidence/recorder.js';
import type { AgentTool, ToolContext } from '../sdk/agent-tool.js';
import { downgradeUnevidencedResults } from '../evidence/attribution.js';
import type { RepoSource } from '../repo/types.js';
import type { Capability, CapabilityMap, DimensionResult, Finding } from '../schemas/index.js';
import type { ProvisionedTargetEnv, ProvisioningFailure } from '../env/types.js';
import type { StoredCookie, StoredOriginState } from '../tools/target-session.js';
import type { MailboxReader } from '../env/mailbox.js';
import { validateDimensionResult, validateFinding } from './testing-output-schema.js';
import {
  admitDimensionResult,
  admitFinding,
  ALLOWED_DIMENSIONS,
  DEFAULT_TIMEOUT_MS,
  describeSessionEnd,
  ensureFullCoverage,
  orderForSessionSafety,
  extractBlockedCheckpoints,
  extractCheckpointFindings,
  repairUnprovenReproducedSource,
  extractTestingNotes,
  runTestingPhase,
  targetMailHosts,
  type DroppedItem,
  type TestingPhaseConfig,
} from './testing.js';
import { SUPPLIED_PROVENANCE } from '../mobile/artifact.js';
import type { MobileSession, MobileSessionConfig } from '../mobile/session.js';
import { BringUpClock } from '../mobile/bringup-clock.js';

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

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TARGET_API_DIR = join(REPO_ROOT, 'samples', 'target-api');
const CLI_REPO_DIR = fileURLToPath(new URL('./testdata/cli-repo', import.meta.url));
const GROUND_TRUTH_PATH = join(REPO_ROOT, 'samples', 'ground-truth', 'target-api.json');
const FIXTURE_DIR = join(fileURLToPath(new URL('../../fixtures', import.meta.url)), 'testing', 'target-api');

const FIXED_NOW = new Date('2026-08-06T12:00:00.000Z');

interface GroundTruth {
  readonly product_summary: string;
  readonly detected_stack: CapabilityMap['detected_stack'];
  readonly capabilities: Capability[];
  readonly planted_defects: readonly {
    readonly capability_key: string;
    readonly dimension: string;
    readonly expected_severity: string;
    readonly summary: string;
  }[];
}

function loadGroundTruth(): GroundTruth {
  return JSON.parse(readFileSync(GROUND_TRUTH_PATH, 'utf8')) as GroundTruth;
}

function capabilityMapFromGroundTruth(gt: GroundTruth): CapabilityMap {
  return { product_summary: gt.product_summary, detected_stack: gt.detected_stack, capabilities: gt.capabilities };
}

/**
 * Resolves a recorded `capability_key` to the ground-truth capability it
 * names, via that capability's committed `aliases` list — the same explicit,
 * verbatim table `backend/cmd/harness/identity.go` resolves through, and
 * never a fuzzy or case-folding match.
 *
 * The committed fixture below was recorded before ADR 0032 fixed a canonical
 * verb table, so it says `api:reports:daily-report` where
 * `samples/ground-truth/target-api.json` now canonically says
 * `api:reports:view-daily-report`. Asserting on raw string equality would
 * report that as a planted defect the runner failed to find, which is exactly
 * the identity artifact ADR 0033 exists to stop measuring — the run found the
 * defect and spelled the capability the way the product's handler does.
 */
function resolveToGroundTruth(gt: GroundTruth, capabilityKey: string): string {
  for (const capability of gt.capabilities) {
    if (capability.capability_key === capabilityKey) return capabilityKey;
    if ((capability.aliases ?? []).includes(capabilityKey)) return capability.capability_key;
  }
  return capabilityKey;
}

/** Wraps a fixed message array as a `Query`-shaped async generator — same pattern `comprehension.test.ts` uses, no network call. */
function queryFromMessages(messages: readonly SDKMessage[]): Query {
  async function* generator(): AsyncGenerator<SDKMessage, void> {
    for (const message of messages) {
      await Promise.resolve();
      yield message;
    }
  }
  return generator() as unknown as Query;
}

function fakeQueryReturning(messages: readonly SDKMessage[]): FakeQueryFn {
  return ((_params: { prompt: string; options: RunnerQueryConfig }): Query => queryFromMessages(messages));
}

async function loadTargetApiFixtureMessages(): Promise<SDKMessage[]> {
  const fixture = await readFixture(FIXTURE_DIR);
  return fixture.messages as unknown as SDKMessage[];
}

const READY_TARGET_ENV: ProvisionedTargetEnv = {
  status: 'ready',
  baseUrl: 'http://127.0.0.1:28080',
  authState: { kind: 'anonymous', loginVerified: false },
  nonProductionAttestation: { signedBy: 'demo@example.com', signedAt: '2026-08-06T00:00:00.000Z', statement: 'This is a non-production test deployment.' },
  readinessChecks: [{ kind: 'http', ok: true, detail: '200 OK from /healthz', durationMs: 12 }],
};

function makeRepoSource(): RepoSource {
  return new LocalPathRepoSource({ sourcePath: TARGET_API_DIR });
}

// ---------------------------------------------------------------------------
// AC1 — evidence is mandatory, enforced at the schema layer
// ---------------------------------------------------------------------------

describe('validateFinding — evidence mandatory at the schema layer (AC1)', () => {
  const VALID_FINDING: Finding = {
    capability_key: 'api:orders:list-orders',
    dimension: 'functional',
    severity: 'high',
    title: 'A well-formed finding',
    user_impact: 'Some user impact.',
    location: { kind: 'endpoint', value: 'GET /v1/orders' },
    expected_behavior: 'Expected.',
    observed_behavior: 'Observed.',
    evidence: [{ kind: 'api_response', ref: 'evidence/x.json' }],
    recommendation: { summary: 'Fix it.', location: 'internal/api/orders.go' },
  };

  it('accepts a finding with at least one evidence item and a recommendation naming a location', () => {
    expect(validateFinding(VALID_FINDING)).toEqual({ valid: true });
  });

  it('rejects a finding with an empty evidence array — the schema layer, not post-hoc code', () => {
    const violating = { ...VALID_FINDING, evidence: [] };
    const result = validateFinding(violating);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.join(' ')).toMatch(/evidence/i);
    }
  });

  it('rejects a finding with no evidence field at all', () => {
    const withoutEvidence: Record<string, unknown> = { ...VALID_FINDING };
    delete withoutEvidence.evidence;
    const result = validateFinding(withoutEvidence);
    expect(result.valid).toBe(false);
  });

  it('rejects a finding missing a recommendation', () => {
    const withoutRecommendation: Record<string, unknown> = { ...VALID_FINDING };
    delete withoutRecommendation.recommendation;
    const result = validateFinding(withoutRecommendation);
    expect(result.valid).toBe(false);
  });

  it('rejects a recommendation with no location', () => {
    const violating = { ...VALID_FINDING, recommendation: { summary: 'Fix it, somewhere.' } };
    const result = validateFinding(violating);
    expect(result.valid).toBe(false);
  });
});

describe('admitFinding — drops schema-invalid candidates rather than downgrading them (AC1)', () => {
  it('drops a finding with no evidence and records why, admitting nothing', () => {
    const dropped: DroppedItem[] = [];
    const violating = { capability_key: 'api:orders:list-orders', dimension: 'functional', severity: 'high', title: 't', user_impact: 'u', location: { kind: 'endpoint', value: 'x' }, expected_behavior: 'e', observed_behavior: 'o', evidence: [], recommendation: { summary: 's', location: 'l' } };
    const admitted = admitFinding(violating, dropped);
    expect(admitted).toBeNull();
    expect(dropped).toHaveLength(1);
    expect(dropped[0]?.kind).toBe('finding');
    expect(dropped[0]?.reason).toMatch(/evidence/i);
  });
});

describe('admitFinding — an unproven `reproduced` claim costs the claim, not the finding (FR-3.3)', () => {
  // Gemini's responseJsonSchema does not enforce finding.schema.json's
  // if/then, so it answers `source: "reproduced"` and writes no steps. Before
  // this repair that cost the whole finding: target-web-post-rule named all
  // seven of its sample's planted defects and reported findings: [].
  const unproven = {
    capability_key: 'api:notes:list-notes',
    dimension: 'functional',
    severity: 'high',
    title: 'Pagination drops the last item',
    user_impact: 'Users never see their most recent note.',
    location: { kind: 'endpoint', value: 'GET /api/notes' },
    expected_behavior: 'All notes are returned.',
    observed_behavior: 'The last note is missing.',
    evidence: [{ kind: 'api_response', ref: 'abc123' }],
    recommendation: { summary: 'Fix the slice bounds.', location: 'internal/web/notes.go:53' },
    source: 'reproduced',
  };

  it('is rejected by the schema untouched — the repair is what saves it, not a loose schema', () => {
    expect(validateFinding(unproven).valid).toBe(false);
  });

  it('admits the finding with the claim removed, and drops nothing', () => {
    const dropped: DroppedItem[] = [];
    const admitted = admitFinding(unproven, dropped);
    expect(dropped).toHaveLength(0);
    expect(admitted).not.toBeNull();
    expect(admitted && 'source' in admitted).toBe(false);
    expect(admitted?.title).toBe('Pagination drops the last item');
  });

  it('names every repair in notes, so a downgraded provenance is never silent', () => {
    const notes: string[] = [];
    admitFinding(unproven, [], notes);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^provenance_unproven:/);
    expect(notes[0]).toContain('Pagination drops the last item');
    expect(notes[0]).toContain('api:notes:list-notes');
  });

  it('leaves a finding that did write its steps exactly as it is', () => {
    const notes: string[] = [];
    const proven = { ...unproven, reproduction_steps: ['seed 3 notes', 'GET /api/notes', 'observe 2'] };
    const admitted = admitFinding(proven, [], notes);
    expect(notes).toHaveLength(0);
    expect(admitted?.source).toBe('reproduced');
  });

  it('does not rescue a present-but-invalid reproduction_steps — that is bad data, not missing data', () => {
    const dropped: DroppedItem[] = [];
    const empty = { ...unproven, reproduction_steps: [] };
    expect(admitFinding(empty, dropped)).toBeNull();
    expect(dropped).toHaveLength(1);
  });

  it('leaves every other source alone, including unconfirmed', () => {
    for (const source of ['unconfirmed', 'specialist', 'simulated_persona', 'static_analysis']) {
      const notes: string[] = [];
      const admitted = admitFinding({ ...unproven, source }, [], notes);
      expect(notes).toHaveLength(0);
      expect(admitted?.source).toBe(source);
    }
  });

  it('repairs only findings — the sibling conditionals must keep their triggers', () => {
    // Dropping `confidence: "blocked"` would turn an untested dimension into a
    // tested one, and dropping `provenance: "user_removed"` would resurrect a
    // capability a human deleted. Both are the trigger carrying the meaning.
    expect(repairUnprovenReproducedSource({ confidence: 'blocked' })).toEqual({ confidence: 'blocked' });
    expect(repairUnprovenReproducedSource({ provenance: 'user_removed' })).toEqual({ provenance: 'user_removed' });
  });
});

// ---------------------------------------------------------------------------
// AC2 — only functional/reliability are emitted, across all corpus fixtures
// ---------------------------------------------------------------------------

describe('ALLOWED_DIMENSIONS / admission — only functional and reliability are emitted (AC2)', () => {
  it('ALLOWED_DIMENSIONS is exactly {functional, reliability}', () => {
    expect([...ALLOWED_DIMENSIONS].sort()).toEqual(['functional', 'reliability']);
  });

  it('drops a schema-valid finding whose dimension is outside functional/reliability', () => {
    const dropped: DroppedItem[] = [];
    const outOfScope = {
      capability_key: 'api:customers:list-customers',
      dimension: 'security',
      severity: 'low',
      title: 't',
      user_impact: 'u',
      location: { kind: 'file', value: 'x' },
      expected_behavior: 'e',
      observed_behavior: 'o',
      evidence: [{ kind: 'log', ref: 'x.log' }],
      recommendation: { summary: 's', location: 'l' },
    };
    // Schema-valid on its own — dimension is part of the shared, forward-compatible enum.
    expect(validateFinding(outOfScope)).toEqual({ valid: true });
    const admitted = admitFinding(outOfScope, dropped);
    expect(admitted).toBeNull();
    expect(dropped).toHaveLength(1);
    expect(dropped[0]?.reason).toMatch(/security/);
    expect(dropped[0]?.reason).toMatch(/functional, reliability/);
  });

  it('drops a schema-valid dimension_result whose dimension is outside functional/reliability', () => {
    const dropped: DroppedItem[] = [];
    const outOfScope = { capability_key: 'api:orders:list-orders', dimension: 'performance', score: 4, confidence: 'tested', rationale: 'r' };
    expect(validateDimensionResult(outOfScope)).toEqual({ valid: true });
    expect(admitDimensionResult(outOfScope, dropped)).toBeNull();
    expect(dropped).toHaveLength(1);
  });

  it('every emitted dimension across every committed testing/ corpus fixture is functional or reliability', async () => {
    const messages = await loadTargetApiFixtureMessages();
    const gt = loadGroundTruth();
    const auditLog = new AuditLog(() => 'FIXED_TIMESTAMP');
    const sdkClient = sdkClientFrom(fakeQueryReturning(messages));
    const repoSource = makeRepoSource();

    const result = await runTestingPhase({
      capabilityMap: capabilityMapFromGroundTruth(gt),
      targetEnv: READY_TARGET_ENV,
      repoSource,
      sdkClient,
      auditLog,
      now: () => FIXED_NOW,
    });

    for (const finding of [...result.findings, ...result.unconfirmed_observations]) {
      expect(['functional', 'reliability']).toContain(finding.dimension);
    }
    for (const dimensionResult of result.dimension_results) {
      expect(['functional', 'reliability']).toContain(dimensionResult.dimension);
    }
    // The fixture deliberately includes an out-of-scope (security) finding candidate — prove it was dropped, not silently passed through.
    expect(result.dropped.some((d) => d.reason.includes('security'))).toBe(true);

    await repoSource.dispose();
  });
});

// ---------------------------------------------------------------------------
// AC3 — unreproducible observations are unconfirmed, never scored
// ---------------------------------------------------------------------------

describe('runTestingPhase — unconfirmed observations are excluded from the scored finding list (AC3)', () => {
  it('routes a source: unconfirmed finding to unconfirmed_observations, never findings', async () => {
    const messages = await loadTargetApiFixtureMessages();
    const gt = loadGroundTruth();
    const auditLog = new AuditLog(() => 'FIXED_TIMESTAMP');
    const sdkClient = sdkClientFrom(fakeQueryReturning(messages));
    const repoSource = makeRepoSource();

    const result = await runTestingPhase({
      capabilityMap: capabilityMapFromGroundTruth(gt),
      targetEnv: READY_TARGET_ENV,
      repoSource,
      sdkClient,
      auditLog,
      now: () => FIXED_NOW,
    });

    expect(result.unconfirmed_observations.length).toBeGreaterThan(0);
    for (const observation of result.unconfirmed_observations) {
      expect(observation.source).toBe('unconfirmed');
    }
    // Never present in the scored list — by capability_key+title, not just by count.
    const scoredKeys = new Set(result.findings.map((f) => `${f.capability_key}::${f.title}`));
    for (const observation of result.unconfirmed_observations) {
      expect(scoredKeys.has(`${observation.capability_key}::${observation.title}`)).toBe(false);
    }
    for (const finding of result.findings) {
      expect(finding.source).not.toBe('unconfirmed');
    }

    await repoSource.dispose();
  });
});

// ---------------------------------------------------------------------------
// AC4 — a capability that cannot be exercised is blocked, with a
// machine-readable reason, and never appears with a passing result.
// ---------------------------------------------------------------------------

describe('runTestingPhase — provisioning failure blocks every capability up front (AC4)', () => {
  it('never invokes the sdk client and blocks every capability with the provisioning failure reason', async () => {
    const gt = loadGroundTruth();
    const capabilityMap = capabilityMapFromGroundTruth(gt);
    const auditLog = new AuditLog(() => 'FIXED_TIMESTAMP');
    const runSpy = vi.fn();
    const sdkClient = { mode: 'live' as const, run: runSpy };
    const repoSource = makeRepoSource();
    const failure: ProvisioningFailure = {
      status: 'provisioning_failed',
      reason: 'tcp_unreachable',
      message: 'Connection refused on 127.0.0.1:28080.',
      readinessChecks: [{ kind: 'tcp', ok: false, detail: 'ECONNREFUSED', durationMs: 30 }],
    };

    const result = await runTestingPhase({
      capabilityMap,
      targetEnv: failure,
      repoSource,
      sdkClient,
      auditLog,
      now: () => FIXED_NOW,
    });

    expect(runSpy).not.toHaveBeenCalled();
    expect(result.findings).toEqual([]);
    expect(result.unconfirmed_observations).toEqual([]);
    expect(result.dimension_results).toHaveLength(capabilityMap.capabilities.length * 2);
    for (const dimensionResult of result.dimension_results) {
      expect(dimensionResult.confidence).toBe('blocked');
      expect(dimensionResult.blocked_reason).toBeDefined();
      expect(dimensionResult.blocked_reason?.split(':')[0]).toBe('tcp_unreachable');
      // Never a passing score alongside a blocked confidence.
      expect(dimensionResult.score).toBe(0);
    }
  });
});

describe('runTestingPhase — a BLOCKED checkpoint blocks a capability with a machine-readable reason (AC4)', () => {
  const CAPABILITY_MAP: CapabilityMap = {
    product_summary: 'Two-capability toy product.',
    detected_stack: {},
    capabilities: [
      {
        capability_key: 'api:admin:rotate-secret',
        name: 'Rotate secret',
        surface: 'api',
        entry_points: ['POST /admin/rotate-secret'],
        criticality: 'medium',
        intended_behavior: 'Rotates an internal secret.',
        acceptance_criteria: ['POST /admin/rotate-secret rotates the secret.'],
        provenance: 'auto',
        provenance_actor: 'system',
        provenance_at: '2026-08-06T00:00:00.000Z',
      },
      {
        capability_key: 'api:public:ping',
        name: 'Ping',
        surface: 'api',
        entry_points: ['GET /ping'],
        criticality: 'low',
        intended_behavior: 'Returns pong.',
        acceptance_criteria: ['GET /ping returns pong.'],
        provenance: 'auto',
        provenance_actor: 'system',
        provenance_at: '2026-08-06T00:00:00.000Z',
      },
    ],
  };

  function messageWithText(text: string): SDKMessage {
    return {
      type: 'assistant',
      uuid: 'a1',
      session_id: 's1',
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    } as unknown as SDKMessage;
  }

  const pingFinding: Finding = {
    capability_key: 'api:public:ping',
    dimension: 'functional',
    severity: 'low',
    title: 'Ping is fine, just documenting a low-severity nit.',
    user_impact: 'None.',
    location: { kind: 'endpoint', value: 'GET /ping' },
    expected_behavior: 'Returns pong.',
    observed_behavior: 'Returns pong, with a stray trailing space.',
    evidence: [{ kind: 'api_response', ref: 'evidence/ping.json' }],
    recommendation: { summary: 'Trim the response body.', location: 'handlers/ping.go' },
    source: 'reproduced',
    reproduction_steps: ['GET /ping', 'Observe trailing space.'],
  };

  const resultMessage: SDKMessage = {
    type: 'result',
    subtype: 'success',
    uuid: 'r1',
    session_id: 's1',
    is_error: false,
    num_turns: 5,
    duration_ms: 1000,
    total_cost_usd: 0.1,
    structured_output: {
      dimension_results: [
        { capability_key: 'api:public:ping', dimension: 'functional', score: 5, confidence: 'tested', rationale: 'Works.' },
        { capability_key: 'api:public:ping', dimension: 'reliability', score: 5, confidence: 'tested', rationale: 'Works.' },
        // Deliberately no dimension_result at all for api:admin:rotate-secret — it was flagged BLOCKED instead.
      ],
      findings: [pingFinding],
    },
  } as unknown as SDKMessage;

  it('a capability the agent flags BLOCKED is emitted blocked for both scored dimensions, never with a passing result', async () => {
    const messages: SDKMessage[] = [
      messageWithText('BLOCKED: {"capability_key":"api:admin:rotate-secret","reason":"No admin credentials were supplied for this run; the endpoint requires an admin bearer token."}'),
      resultMessage,
    ];
    const auditLog = new AuditLog(() => 'FIXED_TIMESTAMP');
    const sdkClient = sdkClientFrom(fakeQueryReturning(messages));
    const repoSource = makeRepoSource();

    const result = await runTestingPhase({
      capabilityMap: CAPABILITY_MAP,
      targetEnv: READY_TARGET_ENV,
      repoSource,
      sdkClient,
      auditLog,
      now: () => FIXED_NOW,
    });

    expect(result.status).toBe('completed');
    // Full coverage: every capability x scored dimension appears exactly once.
    expect(result.dimension_results).toHaveLength(4);

    const blockedResults = result.dimension_results.filter((r) => r.capability_key === 'api:admin:rotate-secret');
    expect(blockedResults).toHaveLength(2);
    for (const r of blockedResults) {
      expect(r.confidence).toBe('blocked');
      expect(r.blocked_reason).toBeDefined();
      expect(r.blocked_reason?.split(':')[0]).toBe('blocked_by_agent');
      expect(r.blocked_reason).toMatch(/admin bearer token/);
      // Never a passing result alongside blocked confidence.
      expect(r.score).toBe(0);
    }

    const pingResults = result.dimension_results.filter((r) => r.capability_key === 'api:public:ping');
    expect(pingResults).toHaveLength(2);
    for (const r of pingResults) {
      expect(r.confidence).toBe('tested');
    }

    await repoSource.dispose();
  });

  it('backfills a generic, machine-readable blocked reason when neither the model nor a BLOCKED checkpoint covered a slot', async () => {
    const messages: SDKMessage[] = [resultMessage];
    const auditLog = new AuditLog(() => 'FIXED_TIMESTAMP');
    const sdkClient = sdkClientFrom(fakeQueryReturning(messages));
    const repoSource = makeRepoSource();

    const result = await runTestingPhase({
      capabilityMap: CAPABILITY_MAP,
      targetEnv: READY_TARGET_ENV,
      repoSource,
      sdkClient,
      auditLog,
      now: () => FIXED_NOW,
    });

    const rotateResults = result.dimension_results.filter((r) => r.capability_key === 'api:admin:rotate-secret');
    expect(rotateResults).toHaveLength(2);
    for (const r of rotateResults) {
      expect(r.confidence).toBe('blocked');
      expect(r.blocked_reason?.split(':')[0]).toBe('not_covered');
    }

    await repoSource.dispose();
  });
});

/**
 * Regression cover for run `b503c448` (2026-08-25): 62 capabilities mapped,
 * all 62 blocked, and the only explanation on record was "the session ended
 * without producing a structured testing output" — which does not say
 * whether the model declined to answer or the session died. The phase held
 * the answer in `messages` and threw it away.
 */
/**
 * Regression cover for example-math run `f6fab4ad` (2026-08-24): five of its
 * eight coverage gaps read "SPA session cookie cleared during logout test".
 */
describe('orderForSessionSafety — a log-out is exercised after what needs the session', () => {
  const caps: Capability[] = [
    {
      capability_key: 'web:dashboard:view-dashboard',
      name: 'View dashboard',
      surface: 'web',
      entry_points: ['/x'],
      criticality: 'medium',
      intended_behavior: 'b',
      acceptance_criteria: ['a'],
      provenance: 'auto',
      provenance_actor: 'system',
      provenance_at: '2026-08-06T00:00:00.000Z',
    },
    {
      capability_key: 'web:auth:log-out',
      name: 'Sign out',
      surface: 'web',
      entry_points: ['/x'],
      criticality: 'medium',
      intended_behavior: 'b',
      acceptance_criteria: ['a'],
      provenance: 'auto',
      provenance_actor: 'system',
      provenance_at: '2026-08-06T00:00:00.000Z',
    },
    {
      capability_key: 'web:quotes:list-quotes',
      name: 'List quotes',
      surface: 'web',
      entry_points: ['/x'],
      criticality: 'medium',
      intended_behavior: 'b',
      acceptance_criteria: ['a'],
      provenance: 'auto',
      provenance_actor: 'system',
      provenance_at: '2026-08-06T00:00:00.000Z',
    },
  ];

  it('moves session-ending capabilities to the end', () => {
    expect(orderForSessionSafety(caps).map((c) => c.capability_key)).toEqual([
      'web:dashboard:view-dashboard',
      'web:quotes:list-quotes',
      'web:auth:log-out',
    ]);
  });

  it('recognises the spellings ADR 0032 folds into log-out, not just the canonical one', () => {
    for (const key of ['web:auth:logout', 'web:auth:sign-out', 'web:auth:logout-user']) {
      const ordered = orderForSessionSafety([
        { ...caps[1]!, capability_key: key },
        caps[0]!,
      ]);
      expect(ordered.map((c) => c.capability_key)).toEqual([caps[0]!.capability_key, key]);
    }
  });

  it('is a stable partition — a batch with no session-ending capability is returned untouched', () => {
    const ordinary = [caps[0]!, caps[2]!];
    expect(orderForSessionSafety(ordinary)).toBe(ordinary);
  });

  it('does not drop or duplicate anything', () => {
    const ordered = orderForSessionSafety(caps);
    expect(ordered).toHaveLength(caps.length);
    expect(new Set(ordered.map((c) => c.capability_key)).size).toBe(caps.length);
  });
});

describe('the task prompt — session-ending capabilities are listed last and said to be last', () => {
  function fakeQueryCapturing(capture: { prompt?: string }): FakeQueryFn {
    return (params: { prompt: string; options: RunnerQueryConfig }): Query => {
      capture.prompt = params.prompt;
      return queryFromMessages([]);
    };
  }

  function webCap(key: string, name: string): Capability {
    return {
      capability_key: key,
      name,
      surface: 'web',
      entry_points: ['/x'],
      criticality: 'medium',
      intended_behavior: 'b',
      acceptance_criteria: ['a'],
      provenance: 'auto',
      provenance_actor: 'system',
      provenance_at: '2026-08-06T00:00:00.000Z',
    };
  }

  it('renders the log-out after the capability that needs the session, and explains why', async () => {
    const capture: { prompt?: string } = {};
    const repoSource = makeRepoSource();
    await runTestingPhase({
      capabilityMap: {
        product_summary: 'p',
        detected_stack: {},
        capabilities: [webCap('web:auth:log-out', 'Sign out'), webCap('web:dashboard:view-dashboard', 'View dashboard')],
      },
      targetEnv: READY_TARGET_ENV,
      repoSource,
      sdkClient: sdkClientFrom(fakeQueryCapturing(capture)),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    const prompt = capture.prompt ?? '';
    expect(prompt).toContain('## Session-ending capabilities');
    expect(prompt.indexOf('web:dashboard:view-dashboard')).toBeLessThan(prompt.indexOf('web:auth:log-out'));

    await repoSource.dispose();
  });

  it('says nothing about session-ending capabilities when the batch has none', async () => {
    const capture: { prompt?: string } = {};
    const repoSource = makeRepoSource();
    await runTestingPhase({
      capabilityMap: {
        product_summary: 'p',
        detected_stack: {},
        capabilities: [webCap('web:dashboard:view-dashboard', 'View dashboard')],
      },
      targetEnv: READY_TARGET_ENV,
      repoSource,
      sdkClient: sdkClientFrom(fakeQueryCapturing(capture)),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    expect(capture.prompt ?? '').not.toContain('## Session-ending capabilities');

    await repoSource.dispose();
  });
});

describe('describeSessionEnd — the terminal result is reported, not discarded', () => {
  function resultOf(fields: Record<string, unknown>): SDKMessage {
    return {
      type: 'result',
      uuid: 'r1',
      session_id: 's1',
      duration_ms: 1000,
      ...fields,
    } as unknown as SDKMessage;
  }

  it('names the subtype, turn count and cost of the terminal result', () => {
    const described = describeSessionEnd([
      resultOf({ subtype: 'error_during_execution', is_error: true, num_turns: 3, total_cost_usd: 0.3612 }),
    ]);
    expect(described).toMatch(/error_during_execution/);
    expect(described).toMatch(/3 turn\(s\)/);
    expect(described).toMatch(/\$0\.3612/);
  });

  it('distinguishes a session that answered nothing from one that died', () => {
    const succeeded = describeSessionEnd([resultOf({ subtype: 'success', is_error: false, num_turns: 40, total_cost_usd: 1 })]);
    const died = describeSessionEnd([resultOf({ subtype: 'error_during_execution', is_error: true, num_turns: 3, total_cost_usd: 1 })]);
    expect(succeeded).not.toEqual(died);
    expect(succeeded).toMatch(/success/);
  });

  it('carries the SDK error detail, truncated', () => {
    const described = describeSessionEnd([
      resultOf({ subtype: 'error_during_execution', is_error: true, num_turns: 1, total_cost_usd: 0, result: 'upstream returned 529 overloaded' }),
    ]);
    expect(described).toMatch(/upstream returned 529 overloaded/);
  });

  it('returns null when the stream carried no result message at all', () => {
    expect(describeSessionEnd([])).toBeNull();
  });
});

describe('runTestingPhase — a session that produced no structured output says why', () => {
  const CAPABILITY_MAP: CapabilityMap = {
    product_summary: 'One-capability toy product.',
    detected_stack: {},
    capabilities: [
      {
        capability_key: 'api:public:ping',
        name: 'Ping',
        surface: 'api',
        entry_points: ['GET /ping'],
        criticality: 'low',
        intended_behavior: 'Returns pong.',
        acceptance_criteria: ['GET /ping returns pong.'],
        provenance: 'auto',
        provenance_actor: 'system',
        provenance_at: '2026-08-06T00:00:00.000Z',
      },
    ],
  };

  it('puts the terminal subtype into the degrade reason instead of only the symptom', async () => {
    const died: SDKMessage = {
      type: 'result',
      subtype: 'error_during_execution',
      uuid: 'r1',
      session_id: 's1',
      is_error: true,
      num_turns: 3,
      duration_ms: 1000,
      total_cost_usd: 0.3612,
      result: 'the model stream closed unexpectedly',
    } as unknown as SDKMessage;

    const repoSource = makeRepoSource();
    const result = await runTestingPhase({
      capabilityMap: CAPABILITY_MAP,
      targetEnv: READY_TARGET_ENV,
      repoSource,
      sdkClient: sdkClientFrom(fakeQueryReturning([died])),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    expect(result.status).toBe('degraded');
    expect(result.degraded_reason).toMatch(/error_during_execution/);
    expect(result.degraded_reason).toMatch(/3 turn\(s\)/);
    expect(result.degraded_reason).toMatch(/the model stream closed unexpectedly/);
    // The symptom is still stated — the cause is added, not substituted.
    expect(result.degraded_reason).toMatch(/without producing a structured testing output/);
    // Coverage is still complete: degrading never drops a slot.
    expect(result.dimension_results).toHaveLength(2);

    await repoSource.dispose();
  });

  it('says so plainly when no terminal result was ever received', async () => {
    const repoSource = makeRepoSource();
    const result = await runTestingPhase({
      capabilityMap: CAPABILITY_MAP,
      targetEnv: READY_TARGET_ENV,
      repoSource,
      sdkClient: sdkClientFrom(fakeQueryReturning([])),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    expect(result.status).toBe('degraded');
    expect(result.degraded_reason).toMatch(/no terminal result message was received after 0 message\(s\)/);

    await repoSource.dispose();
  });
});

describe('runTestingPhase — timebox degrade (never throws, coverage still complete)', () => {
  it('degrades on timeout, recovers checkpoint findings, and still backfills full dimension_results coverage', async () => {
    const findingLine = 'FINDING_FOUND: ' + JSON.stringify({
      capability_key: 'api:orders:list-orders',
      dimension: 'functional',
      severity: 'high',
      title: 'Pagination is broken.',
      user_impact: 'Users miss the first page of orders.',
      location: { kind: 'endpoint', value: 'GET /v1/orders' },
      expected_behavior: 'page=1 returns the first page.',
      observed_behavior: 'page=1 skips the first page.',
      evidence: [{ kind: 'api_response', ref: 'evidence/x.json' }],
      recommendation: { summary: 'Fix the offset.', location: 'internal/api/orders.go' },
      source: 'reproduced',
      reproduction_steps: ['seed orders', 'GET page=1', 'observe skip'],
    });
    const checkpointMessage = {
      type: 'assistant',
      uuid: 'a1',
      session_id: 's1',
      message: { role: 'assistant', content: [{ type: 'text', text: findingLine }] },
    } as unknown as SDKMessage;
    const lateResultMessage = {
      type: 'result',
      subtype: 'success',
      uuid: 'r1',
      session_id: 's1',
      is_error: false,
      num_turns: 1,
      duration_ms: 1,
      total_cost_usd: 0.01,
      structured_output: { dimension_results: [], findings: [] },
    } as unknown as SDKMessage;

    async function* hangingGenerator(): AsyncGenerator<SDKMessage, void> {
      yield checkpointMessage;
      await new Promise((resolve) => setTimeout(resolve, 300));
      yield lateResultMessage;
    }
    const fakeQuery = ((_params: { prompt: string; options: RunnerQueryConfig }): Query => hangingGenerator() as unknown as Query) as FakeQueryFn;

    const gt = loadGroundTruth();
    const capabilityMap = capabilityMapFromGroundTruth(gt);
    const auditLog = new AuditLog(() => 'FIXED_TIMESTAMP');
    const sdkClient = sdkClientFrom(fakeQuery);
    const repoSource = makeRepoSource();

    const result = await runTestingPhase({
      capabilityMap,
      targetEnv: READY_TARGET_ENV,
      repoSource,
      sdkClient,
      auditLog,
      now: () => FIXED_NOW,
      timeoutMs: 30,
    });

    expect(result.status).toBe('degraded');
    expect(result.degraded_reason).toMatch(/timebox/i);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.capability_key).toBe('api:orders:list-orders');

    // Never silently missing coverage even in a degraded run.
    expect(result.dimension_results).toHaveLength(capabilityMap.capabilities.length * 2);
    const listOrdersFunctional = result.dimension_results.find((r) => r.capability_key === 'api:orders:list-orders' && r.dimension === 'functional');
    expect(listOrdersFunctional?.confidence).toBe('blocked');
    expect(listOrdersFunctional?.blocked_reason?.split(':')[0]).toBe('timebox');

    await repoSource.dispose();
  });

  it('DEFAULT_TIMEOUT_MS is 20 minutes', () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(20 * 60_000);
  });

  it('dispatches on the deep tier — the phase that decides whether a capability works must not run on the cheap model', async () => {
    // Nothing pinned this before, which is how it stayed 'fast' through the
    // provider migration. Under Anthropic both tiers resolved to the same
    // model so the setting was invisible; under Gemini 'fast' is
    // gemini-2.5-flash, which returned 0 findings against samples carrying 5
    // planted defects and, in one recording, 0 dimension_results at all —
    // terminating `success` each time. A future cost pass that flips this back
    // has to delete this test and read why first.
    const gt = loadGroundTruth();
    const auditLog = new AuditLog(() => 'FIXED_TIMESTAMP');
    const repoSource = makeRepoSource();
    const runSpy = vi.fn((_prompt: string, _config: RunnerQueryConfig): Query => queryFromMessages([]));

    await runTestingPhase({
      capabilityMap: capabilityMapFromGroundTruth(gt),
      targetEnv: READY_TARGET_ENV,
      repoSource,
      sdkClient: { mode: 'live' as const, run: runSpy },
      auditLog,
      now: () => FIXED_NOW,
    });

    expect(runSpy).toHaveBeenCalled();
    const config = runSpy.mock.calls[0]?.[1] as { modelTier?: string } | undefined;
    expect(config?.modelTier).toBe('deep');

    await repoSource.dispose();
  });
});

// ---------------------------------------------------------------------------
// AC5 — replaying the target-api fixture reproduces the committed golden
// finding set exactly, and every ground-truth defect is matched or missed.
// ---------------------------------------------------------------------------

/** The task prompt a recorded `query` call was dispatched with. */
function promptOf(call: readonly unknown[] | undefined): string {
  const arg = call?.[0] as { prompt?: unknown } | undefined;
  return typeof arg?.prompt === 'string' ? arg.prompt : '';
}

describe('runTestingPhase — replaying the committed target-api fixture (AC5)', () => {
  // A production target used to be blocked wholesale, which made every
  // production run return score 0 / coverage 0 and a report that had to
  // refuse itself. The restriction that justified it — "no structural
  // action-level control, so do not rely on a prompt" — is now enforced in
  // three places (`http-capture.ts` method allowlist, `browser.ts`
  // withholding click/fill, `sdk/client.ts` denying mutating shell
  // commands), so the environment name alone no longer blocks the phase.
  it('tests a production target that carries the non-destructive-only policy', async () => {
    const gt = loadGroundTruth();
    const query = vi.fn(fakeQueryReturning([]));
    const repoSource = makeRepoSource();
    const result = await runTestingPhase({
      capabilityMap: capabilityMapFromGroundTruth(gt),
      targetEnv: { ...READY_TARGET_ENV, targetEnvironment: 'production', nonDestructiveOnly: true },
      repoSource,
      sdkClient: sdkClientFrom(query),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    expect(query).toHaveBeenCalled();
    expect(result.degraded_reason).not.toContain('production_policy');
    for (const dimension of result.dimension_results) {
      expect(dimension.blocked_reason ?? '').not.toContain('production_policy');
    }
    await repoSource.dispose();
  });

  // Example disproved two claims of run e315b7bb that were one mistake: a
  // High filed against a correct 429 carrying a Retry-After, and a Critical
  // filed against a flow the run never authenticated its way into. Neither
  // response describes the product.
  //
  // backend/internal/runs/turned_away.go stops either from moving a score.
  // This is what stops the turns being spent writing them, and it is not
  // conditional on the product's shape — every target can refuse a caller.
  it('tells every session that a refusal is not a defect', async () => {
    const gt = loadGroundTruth();
    const query = vi.fn(fakeQueryReturning([]));
    const repoSource = makeRepoSource();
    await runTestingPhase({
      capabilityMap: capabilityMapFromGroundTruth(gt),
      targetEnv: READY_TARGET_ENV,
      repoSource,
      sdkClient: sdkClientFrom(query),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    const prompt = promptOf(query.mock.calls[0]);
    expect(prompt).toContain('## A refusal is not a defect');
    expect(prompt).toContain('429');
    expect(prompt).toContain('Retry-After');
    // The half that must survive any later edit: the opposite finding is real
    // and this policy must not talk a session out of filing it.
    expect(prompt).toContain('identity it issued itself');
    await repoSource.dispose();
  });

  // The session is told this in the prompt, but the guarantee is that the
  // tools cannot mutate regardless of what the model does with it.
  it('puts the non-destructive action policy in the prompt for a production target', async () => {
    const gt = loadGroundTruth();
    const query = vi.fn(fakeQueryReturning([]));
    const repoSource = makeRepoSource();
    await runTestingPhase({
      capabilityMap: capabilityMapFromGroundTruth(gt),
      targetEnv: { ...READY_TARGET_ENV, targetEnvironment: 'production', nonDestructiveOnly: true },
      repoSource,
      sdkClient: sdkClientFrom(query),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    const prompt = promptOf(query.mock.calls[0]);
    expect(prompt).toContain('non-destructive inspection only');
    // The load-bearing instruction: "not tested" must not arrive as a low
    // score, because that reads as a defect in the customer's product.
    expect(prompt).toContain('BLOCKED:');
    expect(prompt).toMatch(/do not emit a\s+dimension_result for it at all/);

    // A non-production target must not be handed the restriction.
    const query2 = vi.fn(fakeQueryReturning([]));
    await runTestingPhase({
      capabilityMap: capabilityMapFromGroundTruth(gt),
      targetEnv: { ...READY_TARGET_ENV, nonDestructiveOnly: false },
      repoSource,
      sdkClient: sdkClientFrom(query2),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });
    expect(promptOf(query2.mock.calls[0])).not.toContain('Action policy: non-destructive inspection only\n\nThis target runs');

    await repoSource.dispose();
  });

  // Fail-closed backstop: `env/mode-b.ts` refuses to provision a production
  // target without the policy, so this state should be unreachable — but the
  // gate keys on the missing control rather than trusting that upstream.
  it('blocks a production target that arrives without the non-destructive-only policy', async () => {
    const gt = loadGroundTruth();
    const query = vi.fn(fakeQueryReturning([]));
    const repoSource = makeRepoSource();
    const result = await runTestingPhase({
      capabilityMap: capabilityMapFromGroundTruth(gt),
      targetEnv: { ...READY_TARGET_ENV, targetEnvironment: 'production', nonDestructiveOnly: false },
      repoSource,
      sdkClient: sdkClientFrom(query),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    expect(query).not.toHaveBeenCalled();
    expect(result.findings).toEqual([]);
    expect(result.dimension_results.every((dimension) => dimension.confidence === 'blocked')).toBe(true);

    // The target provisioned and was reachable — we declined to exercise it.
    // Reporting that as `invalid_configuration`, or as a provisioning
    // failure, tells the customer their settings are broken when the
    // settings are correct and the restriction is ours.
    for (const dimension of result.dimension_results) {
      expect(dimension.blocked_reason).toContain('production_policy:');
      expect(dimension.blocked_reason).not.toContain('invalid_configuration');
      expect(dimension.rationale).not.toContain('provisioning failed');
      expect(dimension.rationale).toContain('by policy');
    }
    // The reason has to survive to the caller that decides what the run says.
    expect(result.degraded_reason).toContain('production_policy');
    await repoSource.dispose();
  });

  // The combination the two gates disagreed on, and the one no test covered.
  //
  // `production_authorization` is the second route to a testable production
  // target, and `exec_executor.go` sends `TARGET_NON_DESTRUCTIVE_ONLY=false`
  // *because* a project is authorized — so this is not an exotic state, it is
  // what every authorized project looks like. `env/mode-b.ts` provisioned it
  // happily while the gate above still keyed on `nonDestructiveOnly` alone,
  // and a real run mapped 49 capabilities, blocked all 49, and scored 0.
  //
  // Asserting `query` was called is the load-bearing half: the previous
  // behaviour returned before the model was ever reached.
  it('tests an authorized production target even though it carries no non-destructive-only policy', async () => {
    const gt = loadGroundTruth();
    const query = vi.fn(fakeQueryReturning([]));
    const repoSource = makeRepoSource();
    const result = await runTestingPhase({
      capabilityMap: capabilityMapFromGroundTruth(gt),
      targetEnv: {
        ...READY_TARGET_ENV,
        targetEnvironment: 'production',
        nonDestructiveOnly: false,
        productionAuthorized: true,
      },
      repoSource,
      sdkClient: sdkClientFrom(query),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    expect(query).toHaveBeenCalled();
    expect(result.degraded_reason ?? '').not.toContain('production_policy');
    for (const dimension of result.dimension_results) {
      expect(dimension.blocked_reason ?? '').not.toContain('production_policy');
    }
    // Authorization is the operator permitting writes, so the session must
    // not also be told it is inspecting read-only — that instruction is what
    // makes a capability behind a POST report itself as BLOCKED.
    expect(promptOf(query.mock.calls[0])).not.toContain('non-destructive inspection only');
    await repoSource.dispose();
  });

  it('reproduces the committed golden finding set exactly', async () => {
    const messages = await loadTargetApiFixtureMessages();
    const gt = loadGroundTruth();
    const golden = JSON.parse(readFileSync(join(FIXTURE_DIR, 'golden.json'), 'utf8')) as {
      findings: Finding[];
      unconfirmed_observations: Finding[];
      dimension_results: DimensionResult[];
      dropped_count: number;
    };
    const auditLog = new AuditLog(() => 'FIXED_TIMESTAMP');
    const sdkClient = sdkClientFrom(fakeQueryReturning(messages));
    const repoSource = makeRepoSource();

    const result = await runTestingPhase({
      capabilityMap: capabilityMapFromGroundTruth(gt),
      targetEnv: READY_TARGET_ENV,
      repoSource,
      sdkClient,
      auditLog,
      now: () => FIXED_NOW,
    });

    expect(result.status).toBe('completed');
    expect(result.degraded_reason).toBeNull();
    expect(result.findings).toEqual(golden.findings);
    expect(result.unconfirmed_observations).toEqual(golden.unconfirmed_observations);
    expect(result.dimension_results).toEqual(golden.dimension_results);
    expect(result.dropped).toHaveLength(golden.dropped_count);

    await repoSource.dispose();
  });

  it('every ground-truth defect is either matched by a finding or explicitly recorded as missed', async () => {
    const messages = await loadTargetApiFixtureMessages();
    const gt = loadGroundTruth();
    const auditLog = new AuditLog(() => 'FIXED_TIMESTAMP');
    const sdkClient = sdkClientFrom(fakeQueryReturning(messages));
    const repoSource = makeRepoSource();

    const result = await runTestingPhase({
      capabilityMap: capabilityMapFromGroundTruth(gt),
      targetEnv: READY_TARGET_ENV,
      repoSource,
      sdkClient,
      auditLog,
      now: () => FIXED_NOW,
    });

    const matched: string[] = [];
    const missed: { capability_key: string; dimension: string; reason: string }[] = [];
    for (const defect of gt.planted_defects) {
      const found = result.findings.find(
        (f) => resolveToGroundTruth(gt, f.capability_key) === defect.capability_key && f.dimension === defect.dimension,
      );
      if (found) {
        matched.push(defect.capability_key);
      } else if (!ALLOWED_DIMENSIONS.has(defect.dimension)) {
        // Explicitly recorded as missed: this phase only scores D1/D2 — a
        // documentation (D4) defect is out of scope here by design, not
        // silently dropped without explanation.
        missed.push({ capability_key: defect.capability_key, dimension: defect.dimension, reason: `dimension "${defect.dimension}" is out of scope for the D1/D2 testing phase` });
      } else {
        missed.push({ capability_key: defect.capability_key, dimension: defect.dimension, reason: 'no matching finding was produced' });
      }
    }

    // Every functional/reliability planted defect is matched.
    const inScopeDefects = gt.planted_defects.filter((d) => ALLOWED_DIMENSIONS.has(d.dimension));
    expect(matched.sort()).toEqual(inScopeDefects.map((d) => d.capability_key).sort());
    // The one out-of-scope (documentation) defect is explicitly recorded as missed, not silently absent.
    expect(missed).toHaveLength(gt.planted_defects.length - inScopeDefects.length);
    for (const m of missed) {
      expect(ALLOWED_DIMENSIONS.has(m.dimension)).toBe(false);
    }

    await repoSource.dispose();
  });
});

// ---------------------------------------------------------------------------
// Checkpoint extraction unit coverage
// ---------------------------------------------------------------------------

describe('extractCheckpointFindings / extractBlockedCheckpoints / extractTestingNotes', () => {
  function textMessage(text: string): SDKMessage {
    return { type: 'assistant', uuid: 'a', session_id: 's', message: { role: 'assistant', content: [{ type: 'text', text }] } } as unknown as SDKMessage;
  }

  it('parses FINDING_FOUND / BLOCKED / NOTE lines out of the stream, dropping malformed ones with a note', () => {
    const notes: string[] = [];
    const messages = [
      textMessage(
        [
          'NOTE: Stripe not detected; payment testing out of scope.',
          'FINDING_FOUND: {"capability_key":"api:a:b","dimension":"functional"}',
          'FINDING_FOUND: not valid json at all',
          'BLOCKED: {"capability_key":"api:c:d","reason":"no credentials"}',
          'BLOCKED: {"capability_key":"api:e:f"}',
        ].join('\n'),
      ),
    ];

    const findings = extractCheckpointFindings(messages, notes);
    expect(findings).toEqual([{ capability_key: 'api:a:b', dimension: 'functional' }]);
    expect(notes.some((n) => n.includes('not valid JSON'))).toBe(true);

    const blocked = extractBlockedCheckpoints(messages, notes);
    expect(blocked.get('api:c:d')).toEqual({ capability_key: 'api:c:d', reason: 'no credentials' });
    expect(blocked.has('api:e:f')).toBe(false);
    expect(notes.some((n) => n.includes('missing capability_key/reason'))).toBe(true);

    const testingNotes = extractTestingNotes(messages);
    expect(testingNotes).toEqual(['Stripe not detected; payment testing out of scope.']);
  });
});

// ---------------------------------------------------------------------------
// ensureFullCoverage unit coverage
// ---------------------------------------------------------------------------

describe('ensureFullCoverage', () => {
  const caps: Capability[] = [
    { capability_key: 'api:a:b', name: 'A', surface: 'api', entry_points: ['GET /a/b'], criticality: 'low', intended_behavior: 'x', acceptance_criteria: ['x'], provenance: 'auto', provenance_actor: 'system', provenance_at: 't' },
  ];

  it('produces exactly one result per capability per scored dimension, none skipped', () => {
    const results = ensureFullCoverage(caps, [], new Map(), () => 'not_covered: reason');
    expect(results).toHaveLength(2);
    expect(results.map((r) => r.dimension).sort()).toEqual(['functional', 'reliability']);
    for (const r of results) {
      expect(r.confidence).toBe('blocked');
    }
  });

  it('prefers a produced result over a checkpoint or a backfill', () => {
    const produced: DimensionResult[] = [{ capability_key: 'api:a:b', dimension: 'functional', score: 5, confidence: 'tested', rationale: 'ok' }];
    const results = ensureFullCoverage(caps, produced, new Map([['api:a:b', { capability_key: 'api:a:b', reason: 'blocked anyway' }]]), () => 'not_covered: reason');
    const functional = results.find((r) => r.dimension === 'functional');
    expect(functional?.confidence).toBe('tested');
    const reliability = results.find((r) => r.dimension === 'reliability');
    expect(reliability?.confidence).toBe('blocked');
    expect(reliability?.blocked_reason?.split(':')[0]).toBe('blocked_by_agent');
  });
});

// ---------------------------------------------------------------------------
// FR-2.1 — credentials reach the agent by name, never by value
// ---------------------------------------------------------------------------

describe('testing phase — injected credentials in the task prompt (FR-2.1)', () => {
  function fakeQueryCapturingPrompt(messages: readonly SDKMessage[], capture: { prompt?: string }): FakeQueryFn {
    return ((params: { prompt: string; options: RunnerQueryConfig }): Query => {
      capture.prompt = params.prompt;
      return queryFromMessages(messages);
    });
  }

  // The agent needs to know a credential exists and where to read it. It
  // must not be handed the value: the prompt is written to the transcript
  // and to any fixture recorded from the session, so a value inlined here
  // outlives the run in artifacts the redactor never sees.
  it('names the credential environment variables without carrying their values', async () => {
    const messages = await loadTargetApiFixtureMessages();
    const capture: { prompt?: string } = {};
    const sdkClient = sdkClientFrom(fakeQueryCapturingPrompt(messages, capture));
    const repoSource = makeRepoSource();

    await runTestingPhase({
      capabilityMap: capabilityMapFromGroundTruth(loadGroundTruth()),
      targetEnv: READY_TARGET_ENV,
      repoSource,
      sdkClient,
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
      credentialNames: ['TARGET_QA_USERNAME', 'TARGET_QA_PASSWORD'],
    });

    const prompt = capture.prompt ?? '';
    expect(prompt).toContain('## Test credentials');
    expect(prompt).toContain('TARGET_QA_USERNAME');
    expect(prompt).toContain('TARGET_QA_PASSWORD');
    expect(prompt).toMatch(/Never print, echo, log, or include their values/);

    await repoSource.dispose();
  });

  it('says nothing about credentials when the project configured none', async () => {
    const messages = await loadTargetApiFixtureMessages();
    const capture: { prompt?: string } = {};
    const sdkClient = sdkClientFrom(fakeQueryCapturingPrompt(messages, capture));
    const repoSource = makeRepoSource();

    await runTestingPhase({
      capabilityMap: capabilityMapFromGroundTruth(loadGroundTruth()),
      targetEnv: READY_TARGET_ENV,
      repoSource,
      sdkClient,
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    expect(capture.prompt ?? '').not.toContain('## Test credentials');

    await repoSource.dispose();
  });
});

// ---------------------------------------------------------------------------
// Target-facing tools follow the batch's surface
// ---------------------------------------------------------------------------

/**
 * The browser is offered only when the batch actually contains a web surface,
 * and only when a recorder is configured to hold what it captures. Both halves
 * matter and neither is visible in the phase's return value: the tools are
 * handed to the session, so the only place to observe them is the
 * `RunnerQueryConfig` the phase assembles.
 *
 * Getting this wrong is silent in both directions. Withheld from a web batch,
 * the run can still reach the product over HTTP but cannot photograph it —
 * every capability testable, none evidenced visually, which is the report with
 * no interface screenshots in it. Offered to an API-only batch, four tools sit
 * in front of a model that has nothing to point them at.
 *
 * Constructing the tools starts no Chromium: the browser session is lazy, so a
 * batch that is offered the tools and never calls them never launches one.
 */
describe('runTestingPhase — the browser tools are gated on the batch surface', () => {
  const BROWSER_TOOL_NAMES = ['browser_open', 'browser_screenshot'];

  function capabilityOnSurface(gt: GroundTruth, surface: Capability['surface']): CapabilityMap {
    const first = gt.capabilities[0];
    if (first === undefined) {
      throw new Error('ground truth has no capabilities');
    }
    const [, group, verbNoun] = first.capability_key.split(':');
    return {
      product_summary: gt.product_summary,
      detected_stack: gt.detected_stack,
      capabilities: [{ ...first, surface, capability_key: `${surface}:${group ?? 'group'}:${verbNoun ?? 'verb-noun'}` }],
    };
  }

  async function extraToolNamesFor(surface: Capability['surface'], repoDir?: string): Promise<string[]> {
    const messages = await loadTargetApiFixtureMessages();
    const captured: RunnerQueryConfig[] = [];
    const sdkClient = sdkClientFrom((params) => {
      captured.push(params.options);
      return queryFromMessages(messages);
    });
    // `run_command`'s entry point is detected from the repository's own
    // package.json "bin", so which repo is mounted decides whether the tool
    // can exist at all — the same detection recall enumerates the CLI with.
    const repoSource = repoDir === undefined ? makeRepoSource() : new LocalPathRepoSource({ sourcePath: repoDir });
    try {
      await runTestingPhase({
        capabilityMap: capabilityOnSurface(loadGroundTruth(), surface),
        targetEnv: READY_TARGET_ENV,
        repoSource,
        sdkClient,
        auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
        recorder: new EvidenceRecorder([], () => FIXED_NOW),
        now: () => FIXED_NOW,
      });
    } finally {
      await repoSource.dispose();
    }
    expect(captured.length).toBeGreaterThan(0);
    return (captured[0]?.extraTools ?? []).map((tool) => tool.name);
  }

  it('offers them to a batch that contains a web surface', async () => {
    const names = await extraToolNamesFor('web');
    for (const expected of BROWSER_TOOL_NAMES) {
      expect(names).toContain(expected);
    }
    // The recording HTTP tool is not surface-gated — it is how any finding
    // gets an artifact behind its evidence ref.
    expect(names).toContain('http_request');
  });

  it('withholds them from an API-only batch, which still gets the HTTP tool', async () => {
    const names = await extraToolNamesFor('api');
    for (const withheld of BROWSER_TOOL_NAMES) {
      expect(names).not.toContain(withheld);
    }
    expect(names).toContain('http_request');
  });

  // The CLI equivalent, and the gap #212 closed. `http_request` needs a base
  // URL and the browser needs a rendered page, so a command-line product could
  // be exercised through `Bash` and evidenced by nothing — which is why
  // target-cli runs cite `test_output` 14 times across the corpus, every one
  // of them naming an artifact that does not exist.
  it('offers the CLI capture tool to a batch that contains a cli surface', async () => {
    const names = await extraToolNamesFor('cli', CLI_REPO_DIR);
    expect(names).toContain('run_command');
  });

  it('withholds the CLI capture tool from a batch with no cli surface', async () => {
    expect(await extraToolNamesFor('api', CLI_REPO_DIR)).not.toContain('run_command');
    expect(await extraToolNamesFor('web', CLI_REPO_DIR)).not.toContain('run_command');
  });

  // Surface alone is not enough: the tool needs an entry point to point at,
  // and a repository that declares none gets no tool rather than one that
  // fails on every call.
  it('withholds it from a cli batch whose repository declares no entry point', async () => {
    expect(await extraToolNamesFor('cli')).not.toContain('run_command');
  });
});

// ---------------------------------------------------------------------------
// A batch whose browser never rendered anything (issue #178)
// ---------------------------------------------------------------------------

/**
 * The gap this closes: `../tools/browser.ts` answers a launch failure with a
 * string for the model and never throws, and the pipeline's degrade path is
 * reachable only from a thrown phase error — so a browser that failed on every
 * call looked, from the pipeline's side, like a phase that completed. Run
 * 923aa872 lost 13 capabilities and both JS-rendered dimensions that way and
 * reported grade A.
 *
 * These tests drive the real tool the phase assembles, because the wiring is
 * the thing under test: a fake that only reported a failure would prove the
 * assertion, not the seam.
 */
describe('runTestingPhase — a browser that never rendered anything degrades the batch', () => {
  const TOOL_CONTEXT = { cwd: '.', bashTimeoutMs: 1_000, maxOutputChars: 10_000 };

  function mapWith(surfaces: readonly Capability['surface'][]): CapabilityMap {
    return {
      product_summary: 'A product with an interface and an API.',
      detected_stack: {},
      capabilities: surfaces.map((surface) => ({
        capability_key: `${surface}:checkout:place-order`,
        name: `Place an order (${surface})`,
        surface,
        entry_points: [surface === 'web' ? '/checkout' : 'POST /v1/orders'],
        criticality: 'high' as const,
        intended_behavior: 'An order can be placed.',
        acceptance_criteria: ['An order can be placed.'],
        provenance: 'auto' as const,
        provenance_actor: 'system',
        provenance_at: '2026-08-06T00:00:00.000Z',
      })),
    };
  }

  /** Every capability reported as tested and passing — the claim a blind run must not be allowed to make. */
  function allPassing(map: CapabilityMap): SDKMessage {
    return {
      type: 'result',
      subtype: 'success',
      uuid: 'r1',
      session_id: 's1',
      is_error: false,
      num_turns: 5,
      duration_ms: 1000,
      total_cost_usd: 0.1,
      structured_output: {
        dimension_results: map.capabilities.flatMap((capability) =>
          ['functional', 'reliability'].map((dimension) => ({
            capability_key: capability.capability_key,
            dimension,
            score: 5,
            confidence: 'tested',
            rationale: 'The checkout page renders and the order is placed.',
            scenarios_run: 3,
          })),
        ),
        findings: [],
      },
    } as unknown as SDKMessage;
  }

  /** A session that calls one browser tool and then reports everything as passing. */
  function queryDriving(tool: string, args: Record<string, unknown>, map: CapabilityMap): FakeQueryFn {
    return ({ options }) => {
      const browserTool = (options.extraTools ?? []).find((candidate) => candidate.name === tool);
      async function* generator(): AsyncGenerator<SDKMessage, void> {
        if (browserTool !== undefined) await browserTool.run(args, TOOL_CONTEXT);
        yield allPassing(map);
      }
      return generator() as unknown as Query;
    };
  }

  async function runWith(config: {
    map: CapabilityMap;
    launchBrowser: () => Promise<never>;
    tool?: string;
    args?: Record<string, unknown>;
  }) {
    const repoSource = makeRepoSource();
    try {
      return await runTestingPhase({
        capabilityMap: config.map,
        targetEnv: READY_TARGET_ENV,
        repoSource,
        sdkClient: sdkClientFrom(
          queryDriving(config.tool ?? 'browser_screenshot', config.args ?? { summary: 'Checkout' }, config.map),
        ),
        auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
        recorder: new EvidenceRecorder([], () => FIXED_NOW),
        launchBrowser: config.launchBrowser,
        now: () => FIXED_NOW,
      });
    } finally {
      await repoSource.dispose();
    }
  }

  it('degrades the phase and blocks every web capability, instead of scoring the model’s account of a page it never saw', async () => {
    const map = mapWith(['web', 'api']);
    const result = await runWith({
      map,
      launchBrowser: () => Promise.reject(new Error("Executable doesn't exist at /usr/bin/chromium")),
    });

    expect(result.status).toBe('degraded');
    expect(result.degraded_reason).toContain('browser_unavailable');
    expect(result.degraded_reason).toContain("Executable doesn't exist");
    // Said in the run's own notes too, so a reader of the report does not have
    // to infer it from a chip.
    expect(result.testing_notes.some((note) => note.includes('browser_unavailable'))).toBe(true);

    const web = result.dimension_results.filter((r) => r.capability_key === 'web:checkout:place-order');
    expect(web).toHaveLength(2);
    for (const dimension of web) {
      // Hard invariant 6 does the rest: blocked is excluded from scores and
      // reported as a coverage gap, so the grade stops claiming this ground.
      expect(dimension.confidence).toBe('blocked');
      expect(dimension.blocked_reason).toContain('browser_unavailable');
      expect(dimension.score).toBe(0);
      // The model's rationale described a rendered page. It is replaced, not
      // shown beside a blocked verdict.
      expect(dimension.rationale).not.toContain('renders');
    }

    // The API capability shared the batch and keeps its result: it has no
    // browser to lose, and `http_request` worked.
    const api = result.dimension_results.filter((r) => r.capability_key === 'api:checkout:place-order');
    expect(api).toHaveLength(2);
    for (const dimension of api) {
      expect(dimension.confidence).toBe('tested');
      expect(dimension.score).toBe(5);
    }
  });

  it('leaves a batch with no web surface untouched — a CLI or API target has no browser to lose', async () => {
    const map = mapWith(['api', 'cli']);
    const launchBrowser = vi.fn(() => Promise.reject(new Error('should never be called')));
    const result = await runWith({ map, launchBrowser: launchBrowser });

    // The browser is never even constructed for such a batch, so there is
    // nothing to fail — the degrade must not fire on its absence.
    expect(launchBrowser).not.toHaveBeenCalled();
    expect(result.status).toBe('completed');
    expect(result.degraded_reason).toBeNull();
    for (const dimension of result.dimension_results) {
      expect(dimension.confidence).toBe('tested');
    }
  });

  it('does not degrade when the browser works and one page fails to load — that is a finding, not a blind run', async () => {
    const page = {
      url: () => 'about:blank',
      title: () => Promise.resolve('Checkout'),
      setDefaultTimeout: () => undefined,
      goto: () => Promise.reject(new Error('net::ERR_CONNECTION_REFUSED')),
    };
    const context = {
      newPage: () => Promise.resolve(page),
      clearCookies: () => Promise.resolve(),
      addCookies: () => Promise.resolve(),
      cookies: () => Promise.resolve([]),
      route: () => Promise.resolve(),
    };
    const map = mapWith(['web']);
    const result = await runWith({
      map,
      launchBrowser: (() =>
        Promise.resolve({ newContext: () => Promise.resolve(context), close: () => Promise.resolve() })) as never,
      tool: 'browser_open',
      args: { path: '/checkout' },
    });

    expect(result.status).toBe('completed');
    expect(result.degraded_reason).toBeNull();
    for (const dimension of result.dimension_results) {
      expect(dimension.confidence).toBe('tested');
    }
  });
});

// A batch whose app was never reached on a device (issue #246)
// ---------------------------------------------------------------------------

/**
 * The gap this closes, and why it is not the same gap as #178's.
 *
 * `mobile` has been a legal `surface` since the capability map schema was
 * written, and `comprehension.ts`'s `CAPABILITY_FOUND` protocol offers it to
 * the model in as many words. Nothing else in the runner knew the value
 * existed: no recall source can enumerate an app, no tool can drive one, and —
 * the part that turns a missing feature into a broken invariant — ADR 0027's
 * guard was written as a filter on `surface === 'web'`, so `mobile` fell
 * straight through it.
 *
 * `evidence/attribution.ts` does not catch what falls through, and says so
 * itself: a run that captured one artifact keeps every other capability's
 * `tested` claim. So a repository with a Vue front end and an Android app
 * published its mobile capabilities as *observed*, at the full rollup
 * multiplier, from a session that read `MainActivity.kt` and never started a
 * device. `blocksMobileEvenWhenAnotherSurfaceCaptured` below is that exact
 * composition, and it is the test that matters.
 */
describe('runTestingPhase — an app that was never reached on a device degrades the batch', () => {
  function entryPointFor(surface: Capability['surface']): string {
    if (surface === 'web') return '/checkout';
    if (surface === 'mobile') return 'com.example.app.CheckoutActivity';
    if (surface === 'cli') return 'shop order place';
    return 'POST /v1/orders';
  }

  function mobileMapWith(surfaces: readonly Capability['surface'][]): CapabilityMap {
    return {
      product_summary: 'A product with an app, an interface and an API.',
      detected_stack: {},
      capabilities: surfaces.map((surface, index) => ({
        capability_key: `${surface}:checkout:place-order-${String(index)}`,
        name: `Place an order (${surface})`,
        surface,
        entry_points: [entryPointFor(surface)],
        criticality: 'high' as const,
        intended_behavior: 'An order can be placed.',
        acceptance_criteria: ['An order can be placed.'],
        provenance: 'auto' as const,
        provenance_actor: 'system',
        provenance_at: '2026-08-06T00:00:00.000Z',
      })),
    };
  }

  /**
   * Every capability reported as tested and passing — including the app's,
   * which is precisely the claim a run that never installed anything must not
   * be allowed to make.
   */
  function allPassingFor(map: CapabilityMap): SDKMessage {
    return {
      type: 'result',
      subtype: 'success',
      uuid: 'r1',
      session_id: 's1',
      is_error: false,
      num_turns: 5,
      duration_ms: 1000,
      total_cost_usd: 0.1,
      structured_output: {
        dimension_results: map.capabilities.flatMap((capability) =>
          ['functional', 'reliability'].map((dimension) => ({
            capability_key: capability.capability_key,
            dimension,
            score: 5,
            confidence: 'tested',
            rationale: 'The checkout screen renders and the order is placed.',
            scenarios_run: 3,
          })),
        ),
        findings: [],
      },
    } as unknown as SDKMessage;
  }

  async function runWith(config: { map: CapabilityMap; mobile?: { launchFailure: () => string | null } }) {
    const repoSource = makeRepoSource();
    // The file's own helper — one fixed message, no network call, no browser.
    const query: FakeQueryFn = () => queryFromMessages([allPassingFor(config.map)]);
    try {
      return await runTestingPhase({
        capabilityMap: config.map,
        targetEnv: READY_TARGET_ENV,
        repoSource,
        sdkClient: sdkClientFrom(query),
        auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
        recorder: new EvidenceRecorder([], () => FIXED_NOW),
        now: () => FIXED_NOW,
        // No real bring-up: these cases are about what the *guard* does with a
        // runtime it was handed, and a unit test must never build an app or
        // boot an emulator. `mobile/session.test.ts` covers the bring-up.
        startMobile: null,
        ...(config.mobile === undefined ? {} : { mobile: config.mobile }),
      });
    } finally {
      await repoSource.dispose();
    }
  }

  // SC-M00-a
  it('degrades the phase when a mobile capability is in the batch and no runtime exists to reach it', async () => {
    const result = await runWith({ map: mobileMapWith(['mobile']) });

    expect(result.status).toBe('degraded');
    expect(result.degraded_reason).toContain('mobile_unavailable');
    // The distinction is worth keeping: this reader learns the platform cannot
    // yet reach an app, not that this product's app is broken.
    expect(result.degraded_reason).toContain('no mobile runtime is configured');
    expect(result.testing_notes.some((note) => note.includes('mobile_unavailable'))).toBe(true);
  });

  // SC-M00-b
  it('blocks every mobile capability and leaves the web capabilities that did render untouched', async () => {
    const map = mobileMapWith(['mobile', 'mobile', 'mobile', 'web', 'web']);
    // No browser call: a browser nobody asked for a page has not failed, so
    // `launchFailure()` is null and the web surface is not in question here.
    // What is in question is whether blocking one surface leaks into another.
    const result = await runWith({ map });

    const mobile = result.dimension_results.filter((r) => r.capability_key.startsWith('mobile:'));
    expect(mobile).toHaveLength(6);
    for (const dimension of mobile) {
      expect(dimension.confidence).toBe('blocked');
      expect(dimension.blocked_reason).toContain('mobile_unavailable');
      expect(dimension.score).toBe(0);
      // The model's rationale described a rendered screen. It is replaced, not
      // shown beside a blocked verdict.
      expect(dimension.rationale).not.toContain('renders');
    }

    // The web capabilities keep what they earned. Blocking a surface must
    // never be contagious — `blockSurface` touches only its own surface's
    // keys, which is the property that made parameterising it safe.
    const web = result.dimension_results.filter((r) => r.capability_key.startsWith('web:'));
    expect(web).toHaveLength(4);
    for (const dimension of web) {
      expect(dimension.confidence).toBe('tested');
      expect(dimension.score).toBe(5);
    }
  });

  // SC-M00-c
  it('leaves a batch with no mobile surface completely untouched', async () => {
    const map = mobileMapWith(['api', 'cli']);
    const result = await runWith({ map });

    expect(result.status).toBe('completed');
    expect(result.degraded_reason).toBeNull();
    expect(result.testing_notes.some((note) => note.includes('mobile_unavailable'))).toBe(false);
    for (const dimension of result.dimension_results) {
      expect(dimension.confidence).toBe('tested');
      expect(dimension.blocked_reason ?? '').not.toContain('mobile_unavailable');
    }
  });

  // SC-M00-d
  it('does not degrade when a runtime reached a device — a failure on one screen is a finding, not a degrade', async () => {
    const map = mobileMapWith(['mobile', 'api']);
    const result = await runWith({ map, mobile: { launchFailure: () => null } });

    expect(result.status).toBe('completed');
    expect(result.degraded_reason).toBeNull();
    for (const dimension of result.dimension_results) {
      expect(dimension.confidence).toBe('tested');
    }
  });

  // SC-M00-d, the other half: a runtime that never reached a device still degrades
  it('carries the runtime’s own reason when one exists and never reached a device', async () => {
    const map = mobileMapWith(['mobile']);
    const result = await runWith({
      map,
      mobile: { launchFailure: () => 'the emulator did not report sys.boot_completed within 180s' },
    });

    expect(result.status).toBe('degraded');
    expect(result.degraded_reason).toContain('mobile_unavailable');
    expect(result.degraded_reason).toContain('sys.boot_completed');
  });

  // SC-M00-e
  it('states a reason on every blocked mobile result, which is what a coverage gap is built from', async () => {
    const result = await runWith({ map: mobileMapWith(['mobile']) });

    // Hard invariant 6 excludes `blocked` from scores and reports it as a
    // coverage gap; ADR 0031 renders the reason beside it. Both read these
    // three fields, so a blocked result missing any of them becomes an
    // unexplained hole in the report rather than a stated one.
    for (const dimension of result.dimension_results) {
      expect(dimension.confidence).toBe('blocked');
      expect(dimension.score).toBe(0);
      expect(dimension.blocked_reason).toBeTruthy();
      expect(dimension.blocked_reason).toContain('mobile_unavailable');
    }
  });

  // SC-M00-f — the live defect, composed end to end
  it('blocks the app even when another surface captured artifacts, which is what let this through before', async () => {
    const map = mobileMapWith(['mobile', 'web']);
    const result = await runWith({ map });

    const mobile = result.dimension_results.filter((r) => r.capability_key.startsWith('mobile:'));
    expect(mobile.length).toBeGreaterThan(0);

    // Three artifacts captured on another surface — the web half of a run over
    // a repo that ships both. `attribution.ts` therefore downgrades nothing:
    // by its own stated ceiling, "a run that captured one artifact keeps every
    // other capability's `tested` claim". That is exactly the composition that
    // used to publish an unvisited app as observed, so the block has to
    // survive it rather than depend on the run having captured nothing.
    const afterAttribution = downgradeUnevidencedResults(result.dimension_results, 3);
    expect(afterAttribution.downgraded).toBe(0);

    const mobileAfter = afterAttribution.results.filter((r) => r.capability_key.startsWith('mobile:'));
    for (const dimension of mobileAfter) {
      expect(dimension.confidence).toBe('blocked');
      expect(dimension.confidence).not.toBe('tested');
      expect(dimension.confidence).not.toBe('inferred');
    }
  });

  // SC-M03-c (tdd/mobile-app-surface.tdd.yaml, REQ-M03 / FR-M3, P2) — an
  // operator can actually supply an artifact, and the run says so.
  //
  // SC-M03-a and SC-M03-b are green and cover `prepareArtifact` directly: an
  // .aab becomes a universal APK, and a supplied binary carries
  // SUPPLIED_PROVENANCE. Both pass over a function nothing called with a
  // supplied path. `MobileSessionConfig.suppliedArtifactPath` existed,
  // `startMobileSession` branched on it, and no caller ever set it — so FR-M3
  // was two passing unit tests over a feature no run could reach.
  //
  // The seam here is the one the phase already exposes for bring-up. What is
  // asserted is the config the phase hands `startMobileSession`, not a value
  // this test threaded through itself, and the note text comes from the real
  // SUPPLIED_PROVENANCE constant rather than a copy — a copy would keep
  // passing after the sentence a reader depends on had changed.
  it('hands an operator-supplied artifact path to the mobile bring-up, and its provenance reaches the notes', async () => {
    const map = mobileMapWith(['mobile']);
    const repoSource = makeRepoSource();
    const query: FakeQueryFn = () => queryFromMessages([allPassingFor(map)]);

    let handed: MobileSessionConfig | undefined;
    const spyStartMobile: NonNullable<TestingPhaseConfig['startMobile']> = (sessionConfig: MobileSessionConfig) => {
      handed = sessionConfig;
      return Promise.resolve({
        // A runtime that reached nothing: this test is about what the phase
        // passes in and what comes back out in the notes, and giving it a
        // working device would put a bring-up in a unit test.
        runtime: { launchFailure: () => 'no device in this test' },
        tools: [],
        notes: [SUPPLIED_PROVENANCE],
        close: () => Promise.resolve([]),
      } as unknown as MobileSession);
    };

    try {
      const result = await runTestingPhase({
        capabilityMap: map,
        targetEnv: READY_TARGET_ENV,
        repoSource,
        sdkClient: sdkClientFrom(query),
        auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
        recorder: new EvidenceRecorder([], () => FIXED_NOW),
        now: () => FIXED_NOW,
        startMobile: spyStartMobile,
        suppliedArtifactPath: '/artifacts/operator-supplied.aab',
      });

      expect(handed, 'the mobile bring-up was never started').toBeDefined();
      expect(handed?.suppliedArtifactPath).toBe('/artifacts/operator-supplied.aab');

      // The other half of the oracle. `mobile: ` is the prefix the phase adds
      // to every note the session reports, so asserting on the sentence inside
      // it keeps this from passing on a note the phase wrote itself.
      expect(result.testing_notes.some((note) => note.includes(SUPPLIED_PROVENANCE))).toBe(true);
    } finally {
      await repoSource.dispose();
    }
  });

  // The inverse, and the reason it is a separate test: a run that supplied
  // nothing must not acquire an empty path. `startMobileSession` branches on
  // `!== undefined`, so an empty string would skip the build and then refuse
  // the artifact — turning "no artifact was supplied" into "the supplied
  // artifact was refused", which is a different and false sentence.
  it('leaves the supplied path absent when the operator supplied nothing', async () => {
    const map = mobileMapWith(['mobile']);
    const repoSource = makeRepoSource();
    const query: FakeQueryFn = () => queryFromMessages([allPassingFor(map)]);

    let handed: MobileSessionConfig | undefined;
    const spyStartMobile: NonNullable<TestingPhaseConfig['startMobile']> = (sessionConfig: MobileSessionConfig) => {
      handed = sessionConfig;
      return Promise.resolve({
        runtime: { launchFailure: () => 'no device in this test' },
        tools: [],
        notes: [],
        close: () => Promise.resolve([]),
      } as unknown as MobileSession);
    };

    try {
      await runTestingPhase({
        capabilityMap: map,
        targetEnv: READY_TARGET_ENV,
        repoSource,
        sdkClient: sdkClientFrom(query),
        auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
        recorder: new EvidenceRecorder([], () => FIXED_NOW),
        now: () => FIXED_NOW,
        startMobile: spyStartMobile,
      });

      expect(handed).toBeDefined();
      expect(handed).not.toHaveProperty('suppliedArtifactPath');
    } finally {
      await repoSource.dispose();
    }
  });

  // SC-M09-a (tdd/mobile-app-surface.tdd.yaml, REQ-M09 / NFR-M3, P0) — reaching
  // the ceiling reports an overrun rather than truncating coverage.
  //
  // The guard that actually bites lives one layer down, in
  // `mobile/session.test.ts`: there a bring-up ten times over its ceiling still
  // hands back `device_tap` and a null `launchFailure`, which is what stops the
  // tempting wrong fix — a `'stop'` enforcement that halts bring-up and lets
  // ADR 0040 block every mobile capability as `mobile_unavailable`. What is
  // asserted here is the half that layer cannot see: that the measured excess
  // survives the phase boundary as a number, and that nothing about passing the
  // ceiling turns into a blocked verdict on the way.
  //
  // The excess is computed by a real `BringUpClock` inside the stub rather than
  // typed into the expectation. A hand-written number would keep passing if the
  // phase rewrote, rounded or dropped the field it was handed.
  it('reports the bring-up overrun and blocks nothing when the ceiling is passed', async () => {
    const map = mobileMapWith(['mobile', 'web']);
    const repoSource = makeRepoSource();
    const query: FakeQueryFn = () => queryFromMessages([allPassingFor(map)]);

    const clock = new BringUpClock({ ceilingMs: 600_000 });
    clock.record('build', 900_000);
    clock.record('boot', 120_000);
    clock.record('install', 40_000);

    let handedToBringUp: MobileSessionConfig | undefined;
    const overrunSession: NonNullable<TestingPhaseConfig['startMobile']> = (sessionConfig: MobileSessionConfig) => {
      handedToBringUp = sessionConfig;
      return Promise.resolve({
        // A device was reached. That is the point: the ceiling was passed and
        // the run went on to test the app anyway.
        runtime: { launchFailure: () => null },
        tools: [],
        notes: [clock.overrunNotice()],
        bringUp: clock.report(),
        close: () => Promise.resolve([]),
      } as unknown as MobileSession);
    };

    try {
      const result = await runTestingPhase({
        capabilityMap: map,
        targetEnv: READY_TARGET_ENV,
        repoSource,
        sdkClient: sdkClientFrom(query),
        auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
        recorder: new EvidenceRecorder([], () => FIXED_NOW),
        now: () => FIXED_NOW,
        startMobile: overrunSession,
      });

      // The bring-up clock is the phase's own clock, adapted — not a second
      // one. Two `now` seams a test can set to disagree is how an elapsed time
      // and a `ran_at` come to describe different runs.
      expect(handedToBringUp?.now?.()).toBe(FIXED_NOW.getTime());

      // Clause 2 of the oracle: the overrun is reported, with the excess the
      // clock measured — 1 060 000 ms of bring-up against a 600 000 ms ceiling.
      expect(result.mobile_bringup?.ceiling_reached).toBe(true);
      expect(result.mobile_bringup?.overrun_ms).toBe(460_000);
      expect(result.mobile_bringup?.elapsed_ms).toBe(1_060_000);
      expect(result.mobile_bringup?.stages).toEqual({ build: 900_000, boot: 120_000, install: 40_000 });
      expect(result.mobile_bringup?.enforcement).toBe('continue');

      // Clause 1: every capability still measured, and not one of them blocked
      // for a reason about the clock or the money.
      expect(result.dimension_results).toHaveLength(map.capabilities.length * 2);
      const truncated = result.dimension_results.filter(
        (dimensionResult) =>
          dimensionResult.confidence === 'blocked' && /^(budget|timebox|timeout)\b/i.test(dimensionResult.blocked_reason ?? ''),
      );
      expect(truncated, 'a capability was blocked for reaching a ceiling').toEqual([]);

      // And the sentence a reader sees, from the clock's own text rather than a copy.
      expect(result.testing_notes.some((note) => note.includes('passing the stated'))).toBe(true);
    } finally {
      await repoSource.dispose();
    }
  });

  // The other half of "upstream of the timebox": a bring-up that ran long must
  // not eat the model's clock. `drainWithTimeout` starts its own deadline when
  // the drain begins, after bring-up, so this holds today — and it is exactly
  // the property a well-meaning change would break by starting the phase
  // timebox at phase start instead. Locked here because the failure it would
  // cause is the one NFR-M3 forbids: every unproduced capability coming back
  // `blocked (timebox)` because the emulator was slow.
  it('leaves the testing timebox intact after a bring-up that ran past its ceiling', async () => {
    const map = mobileMapWith(['mobile']);
    const repoSource = makeRepoSource();
    const query: FakeQueryFn = () => queryFromMessages([allPassingFor(map)]);

    const clock = new BringUpClock({ ceilingMs: 1_000 });
    clock.record('build', 3_600_000);

    const slowSession: NonNullable<TestingPhaseConfig['startMobile']> = () =>
      Promise.resolve({
        runtime: { launchFailure: () => null },
        tools: [],
        notes: [],
        bringUp: clock.report(),
        close: () => Promise.resolve([]),
      } as unknown as MobileSession);

    try {
      const result = await runTestingPhase({
        capabilityMap: map,
        targetEnv: READY_TARGET_ENV,
        repoSource,
        sdkClient: sdkClientFrom(query),
        auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
        recorder: new EvidenceRecorder([], () => FIXED_NOW),
        now: () => FIXED_NOW,
        // An hour of bring-up against a five-second phase timebox. If the two
        // clocks were one, nothing here could be measured at all.
        timeoutMs: 5_000,
        startMobile: slowSession,
      });

      expect(result.status).toBe('completed');
      expect(result.degraded_reason).toBeNull();
      expect(result.dimension_results.every((dimensionResult) => dimensionResult.confidence !== 'blocked')).toBe(true);
    } finally {
      await repoSource.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// ADR 0044 — a self-provisioned identity stops at its own origin
// ---------------------------------------------------------------------------

describe('runTestingPhase — capabilities the minted identity cannot reach (ADR 0044)', () => {
  const APP = 'https://app.example.dev';
  const API = 'https://mbx.example.dev';

  const SELF_PROVISIONED_ENV: ProvisionedTargetEnv = {
    ...READY_TARGET_ENV,
    baseUrl: APP,
    apiBaseUrl: API,
    authState: { kind: 'self_provisioned', loginVerified: true, detail: `${APP} carries the identity key(s) example-app.device.sk` },
  };

  const IDENTITY_STATE = [{ origin: APP, localStorage: [{ name: 'example-app.device.sk', value: 'a1b2c3' }] }];

  function capability(key: string, surface: Capability['surface'], entryPoints: [string, ...string[]]): Capability {
    return {
      capability_key: key,
      name: key,
      intended_behavior: 'it works',
      acceptance_criteria: ['it works'],
      criticality: 'high',
      surface,
      entry_points: entryPoints,
      provenance: 'auto',
      provenance_actor: 'system',
      provenance_at: '2026-08-25T00:00:00.000Z',
    };
  }

  const MAP: CapabilityMap = {
    product_summary: 'an end-to-end encrypted mailbox',
    detected_stack: { languages: ['go', 'typescript'], auth_mechanism: 'none' },
    capabilities: [
      capability('web:inbox:read-thread', 'web', ['/inbox']),
      capability('api:mailbox:fetch-messages', 'api', ['POST /v1/fetch']),
    ],
  };

  // The prompt is where the waste happens. A capability listed here is one the
  // model will spend turns on, and every one of those turns ends in a request
  // it could never have signed.
  it('does not put an unreachable capability in the prompt, and keeps the reachable one', async () => {
    const query = vi.fn(fakeQueryReturning([]));
    const repoSource = makeRepoSource();
    await runTestingPhase({
      capabilityMap: MAP,
      targetEnv: SELF_PROVISIONED_ENV,
      identityState: IDENTITY_STATE,
      repoSource,
      sdkClient: sdkClientFrom(query),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    const prompt = promptOf(query.mock.calls[0]);
    expect(prompt).toContain('web:inbox:read-thread');
    expect(prompt).not.toContain('api:mailbox:fetch-messages');

    await repoSource.dispose();
  });

  it('blocks the unreachable capability with a reason that names the origin and the platform', async () => {
    const repoSource = makeRepoSource();
    const result = await runTestingPhase({
      capabilityMap: MAP,
      targetEnv: SELF_PROVISIONED_ENV,
      identityState: IDENTITY_STATE,
      repoSource,
      sdkClient: sdkClientFrom(fakeQueryReturning([])),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    const api = result.dimension_results.filter((r) => r.capability_key === 'api:mailbox:fetch-messages');
    expect(api).toHaveLength(2);
    for (const dimension of api) {
      expect(dimension.confidence).toBe('blocked');
      expect(dimension.blocked_reason).toContain('identity_out_of_reach');
      expect(dimension.blocked_reason).toContain(API);
      // The sentence that keeps a reader from acting on it as a product bug.
      expect(dimension.blocked_reason).toContain('limit of the platform');
    }

    await repoSource.dispose();
  });

  // Every capability still gets a slot. The rule reports a gap; it must never
  // shrink the denominator, or the run reads as complete coverage of a smaller
  // product than the one it was pointed at.
  it('still emits a result for every capability in the map, reachable or not', async () => {
    const repoSource = makeRepoSource();
    const result = await runTestingPhase({
      capabilityMap: MAP,
      targetEnv: SELF_PROVISIONED_ENV,
      identityState: IDENTITY_STATE,
      repoSource,
      sdkClient: sdkClientFrom(fakeQueryReturning([])),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    expect(new Set(result.dimension_results.map((r) => r.capability_key))).toEqual(
      new Set(['web:inbox:read-thread', 'api:mailbox:fetch-messages']),
    );
    expect(result.testing_notes.some((note) => note.includes('identity_out_of_reach'))).toBe(true);
    // A boundary the run knew about and stopped at is a coverage gap, not a
    // failure — so it must not be what degrades the phase. (This batch does
    // degrade, for the unrelated reason that the fake stream returns nothing;
    // the assertion is that the identity rule contributed no part of it.)
    expect(result.degraded_reason ?? '').not.toContain('identity_out_of_reach');

    await repoSource.dispose();
  });

  it('tells the model in the prompt that http_request cannot be authenticated here', async () => {
    const query = vi.fn(fakeQueryReturning([]));
    const repoSource = makeRepoSource();
    await runTestingPhase({
      capabilityMap: MAP,
      targetEnv: SELF_PROVISIONED_ENV,
      identityState: IDENTITY_STATE,
      repoSource,
      sdkClient: sdkClientFrom(query),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    const prompt = promptOf(query.mock.calls[0]);
    expect(prompt).toContain('this product has no accounts');
    expect(prompt).toContain('A rejected unsigned request is not a defect');
    // The regression that made the prompt itself ask for the false negative.
    expect(prompt).not.toContain('anonymous — no test credentials were supplied');
    expect(prompt).toContain('self-provisioned identity');

    await repoSource.dispose();
  });

  // An anonymous or credentialed run must be untouched by all of this — the
  // rule fires on a minted identity, not on the presence of an API origin.
  /**
   * The coverage the run was silently losing.
   *
   * A deferred capability is admitted only if its own endpoint answered a
   * page-context request — the strict rule from `deferredCapabilityReached`,
   * and the right one. But the run knew which capabilities were in that
   * position and never told the model, so whether a reachable capability got
   * counted depended on the model deciding to try. Twenty-one API capabilities
   * on one production run came back as coverage gaps, and the report cannot
   * distinguish "the endpoint refused us" from "nobody called it".
   */
  async function promptWithDeferredReach(): Promise<string> {
    const capture: { prompt?: string } = {};
    const repoSource = makeRepoSource();
    try {
      await runTestingPhase({
        capabilityMap: MAP,
        targetEnv: SELF_PROVISIONED_ENV,
        identityState: IDENTITY_STATE,
        repoSource,
        // The recorder is what makes page requests permitted, which is what
        // makes the off-origin capability deferred rather than dropped.
        recorder: new EvidenceRecorder([], () => FIXED_NOW),
        sdkClient: sdkClientFrom((params: { prompt: string; options: RunnerQueryConfig }): Query => {
          capture.prompt = params.prompt;
          return queryFromMessages([]);
        }),
        auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
        now: () => FIXED_NOW,
      });
    } finally {
      await repoSource.dispose();
    }
    return capture.prompt ?? '';
  }

  it('names the capability that can only be reached through the page, and the origin it is on', async () => {
    const prompt = await promptWithDeferredReach();

    expect(prompt).toContain('## Capabilities that must be reached through the page');
    expect(prompt).toContain('`api:mailbox:fetch-messages`');
    expect(prompt).toContain(API);
  });

  it('says a call to a neighbouring endpoint does not count for it', async () => {
    // The admission rule is per-capability, and a model that does not know
    // that will call one endpoint on the host and assume the rest followed.
    const prompt = await promptWithDeferredReach();

    expect(prompt).toContain("call `browser_request` against that capability's own endpoint");
    expect(prompt).toContain('does not count for it');
  });

  it('says an uncalled capability becomes a coverage gap attributed to the run', async () => {
    const prompt = await promptWithDeferredReach();

    expect(prompt).toContain('reported as a coverage gap attributed to this run');
    // The distinction the report itself cannot draw, which is why the prompt
    // has to.
    expect(prompt).toContain('the wrong one when nobody tried');
  });

  it('says nothing about deferred reach when nothing was deferred', async () => {
    // The regression that would matter: a section addressed to an empty list
    // tells a model to go call endpoints that do not exist.
    const capture: { prompt?: string } = {};
    const repoSource = makeRepoSource();
    try {
      await runTestingPhase({
        capabilityMap: {
          ...MAP,
          capabilities: [capability('web:inbox:read-thread', 'web', ['/inbox'])],
        },
        targetEnv: SELF_PROVISIONED_ENV,
        identityState: IDENTITY_STATE,
        repoSource,
        recorder: new EvidenceRecorder([], () => FIXED_NOW),
        sdkClient: sdkClientFrom((params: { prompt: string; options: RunnerQueryConfig }): Query => {
          capture.prompt = params.prompt;
          return queryFromMessages([]);
        }),
        auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
        now: () => FIXED_NOW,
      });
    } finally {
      await repoSource.dispose();
    }

    expect(capture.prompt ?? '').not.toContain('## Capabilities that must be reached through the page');
  });

  it('blocks nothing when the run is anonymous', async () => {
    const query = vi.fn(fakeQueryReturning([]));
    const repoSource = makeRepoSource();
    const result = await runTestingPhase({
      capabilityMap: MAP,
      targetEnv: { ...READY_TARGET_ENV, baseUrl: APP, apiBaseUrl: API },
      repoSource,
      sdkClient: sdkClientFrom(query),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    expect(promptOf(query.mock.calls[0])).toContain('api:mailbox:fetch-messages');
    for (const dimension of result.dimension_results) {
      expect(dimension.blocked_reason ?? '').not.toContain('identity_out_of_reach');
    }

    await repoSource.dispose();
  });

  // End to end against the recorded corpus: every capability in it is `api`,
  // so with the identity on the web origin the whole batch is out of reach.
  // The fixture's findings are real, model-authored findings — and every one
  // of them would land on the customer's report as a defect in a product this
  // run never authenticated against.
  it('drops findings raised against capabilities it never tested, and records why', async () => {
    const messages = await loadTargetApiFixtureMessages();
    const gt = loadGroundTruth();
    const repoSource = makeRepoSource();

    const result = await runTestingPhase({
      capabilityMap: capabilityMapFromGroundTruth(gt),
      targetEnv: SELF_PROVISIONED_ENV,
      identityState: IDENTITY_STATE,
      repoSource,
      sdkClient: sdkClientFrom(fakeQueryReturning(messages)),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    expect(result.findings).toEqual([]);
    expect(result.unconfirmed_observations).toEqual([]);
    // Dropped, not vanished.
    expect(result.dropped.some((d) => d.reason.includes('identity_out_of_reach'))).toBe(true);
    for (const dimension of result.dimension_results) {
      expect(dimension.confidence).toBe('blocked');
    }

    await repoSource.dispose();
  });
});

// ---------------------------------------------------------------------------
// The mailbox is offered only when the run actually has one
// ---------------------------------------------------------------------------

/**
 * `await_email` is what makes a passwordless login a capability rather than a
 * blocked one. Provisioning already reads this inbox to get *past* such a
 * login, which reaches the capabilities behind it; it does nothing for the
 * capability whose subject is the emailed link itself. Until the model could
 * read the mail in the middle, `web:auth:verify-magic-link` came back
 * `blocked` with a reason describing the runner's missing tool as though it
 * were a property of the product.
 *
 * Both directions are silent in the phase's return value, so the assertions
 * are on the `RunnerQueryConfig` the phase assembles. Offered to a run with no
 * inbox, the tool advertises something the run cannot do and the model spends
 * turns waiting for mail nobody can read; withheld from a run that has one,
 * the login is unreachable for no reason.
 */
// ADR 0051, item 4. Example's relay is net.Listen("tcp") on :9090 — only
// /metrics and /healthz are HTTP on it — and their invite path is an SES
// Lambda with no endpoint at all. Run e315b7bb probed both over HTTPS and
// filed three High findings about APIs that do not exist. The cost is what
// makes this worth a gate rather than a caveat in a prompt: an unreachable
// capability left in the batch spends a full producer turn per dimension, and
// spends it inventing a failure.
describe('runTestingPhase — a non-HTTP capability is blocked before the batch is built (ADR 0051)', () => {
  const APP = 'https://app.example.dev';

  function capability(key: string, surface: Capability['surface'], entryPoints: [string, ...string[]], extra: Partial<Capability> = {}): Capability {
    return {
      capability_key: key,
      name: key,
      intended_behavior: 'it works',
      acceptance_criteria: ['it works'],
      criticality: 'high',
      surface,
      entry_points: entryPoints,
      provenance: 'auto',
      provenance_actor: 'system',
      provenance_at: '2026-08-25T00:00:00.000Z',
      ...extra,
    };
  }

  const MAP: CapabilityMap = {
    product_summary: 'an end-to-end encrypted mailbox',
    detected_stack: { languages: ['go', 'typescript'], auth_mechanism: 'none' },
    capabilities: [
      capability('web:inbox:read-thread', 'web', ['/inbox']),
      capability('api:relay:forward-envelope', 'api', ['relay.example.dev:9090'], { protocol: 'non_http' }),
      capability('api:invites:send-invite', 'api', ['server/internal/invites/lambda.go'], { protocol: 'non_http' }),
    ],
  };

  const ENV: ProvisionedTargetEnv = { ...READY_TARGET_ENV, baseUrl: APP };

  // The prompt is the bill. A capability named here is turns spent.
  it('keeps a non-HTTP capability out of the prompt entirely', async () => {
    const query = vi.fn(fakeQueryReturning([]));
    const repoSource = makeRepoSource();
    await runTestingPhase({
      capabilityMap: MAP,
      targetEnv: ENV,
      repoSource,
      sdkClient: sdkClientFrom(query),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    const prompt = promptOf(query.mock.calls[0]);
    expect(prompt).toContain('web:inbox:read-thread');
    expect(prompt).not.toContain('api:relay:forward-envelope');
    expect(prompt).not.toContain('api:invites:send-invite');

    await repoSource.dispose();
  });

  it('blocks it with a reason that describes the product, not the runner', async () => {
    const repoSource = makeRepoSource();
    const result = await runTestingPhase({
      capabilityMap: MAP,
      targetEnv: ENV,
      repoSource,
      sdkClient: sdkClientFrom(fakeQueryReturning([])),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    const relay = result.dimension_results.filter((r) => r.capability_key === 'api:relay:forward-envelope');
    expect(relay.length).toBeGreaterThan(0);
    for (const dimension of relay) {
      expect(dimension.confidence).toBe('blocked');
      // A blocked reason that names a missing runner tool reads as a platform
      // gap the operator should chase. This one is a fact about the service
      // and stays true however capable the runner gets.
      expect(dimension.blocked_reason).toContain('not served over HTTP');
    }

    await repoSource.dispose();
  });

  // The rule reports a gap. It must never shrink the denominator, or the run
  // reads as complete coverage of a smaller product than the one it was
  // pointed at.
  it('still emits a result for every capability in the map', async () => {
    const repoSource = makeRepoSource();
    const result = await runTestingPhase({
      capabilityMap: MAP,
      targetEnv: ENV,
      repoSource,
      sdkClient: sdkClientFrom(fakeQueryReturning([])),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    expect(new Set(result.dimension_results.map((r) => r.capability_key))).toEqual(
      new Set(['web:inbox:read-thread', 'api:relay:forward-envelope', 'api:invites:send-invite']),
    );

    await repoSource.dispose();
  });

  it('says in its notes how many capabilities were excluded and why, so the coverage gap is auditable', async () => {
    const repoSource = makeRepoSource();
    const result = await runTestingPhase({
      capabilityMap: MAP,
      targetEnv: ENV,
      repoSource,
      sdkClient: sdkClientFrom(fakeQueryReturning([])),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    expect(result.testing_notes.join(' ')).toMatch(/2 capability\/capabilities .*not served over HTTP/);

    await repoSource.dispose();
  });

  // A model-authored field must not fail a run, and must not silently drop a
  // capability either. An unrecognized protocol is measured over HTTP exactly
  // as it was before the field existed, and the fact that the claim was not
  // understood is disclosed rather than swallowed.
  it('measures an unrecognized protocol over HTTP and discloses that it did', async () => {
    const query = vi.fn(fakeQueryReturning([]));
    const repoSource = makeRepoSource();
    const result = await runTestingPhase({
      capabilityMap: {
        ...MAP,
        capabilities: [capability('api:relay:forward-envelope', 'api', ['POST /v1/forward'], { protocol: 'grpc' as Capability['protocol'] })],
      },
      targetEnv: ENV,
      repoSource,
      sdkClient: sdkClientFrom(query),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    expect(promptOf(query.mock.calls[0])).toContain('api:relay:forward-envelope');
    expect(result.testing_notes.join(' ')).toContain('grpc');

    await repoSource.dispose();
  });

  // The single-origin, all-HTTP product — which is nearly every product. It
  // must be byte-identical to the behaviour before this gate existed.
  it('changes nothing for a map where no capability names a protocol', async () => {
    const query = vi.fn(fakeQueryReturning([]));
    const repoSource = makeRepoSource();
    const result = await runTestingPhase({
      capabilityMap: { ...MAP, capabilities: [capability('web:inbox:read-thread', 'web', ['/inbox'])] },
      targetEnv: ENV,
      repoSource,
      sdkClient: sdkClientFrom(query),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    expect(promptOf(query.mock.calls[0])).toContain('web:inbox:read-thread');
    expect(result.testing_notes.join(' ')).not.toMatch(/not served over HTTP/);

    await repoSource.dispose();
  });
});

// ADR 0051, the prompt half. Widening the tool allowlist makes a third origin
// reachable; it does not make the model aim at it. Run e315b7bb's producers
// were told one base URL and one API base URL and had no way to learn that
// bootstrap, relay, publish and the invite path were anywhere else — so they
// asked mbx for all of them and wrote up the refusals.
describe('runTestingPhase — a capability states the origin it is served from (ADR 0051)', () => {
  const APP = 'https://app.example.dev';
  const API = 'https://mbx.example.dev';
  const BOOTSTRAP = 'https://bootstrap.example.dev';

  function capability(key: string, surface: Capability['surface'], entryPoints: [string, ...string[]], extra: Partial<Capability> = {}): Capability {
    return {
      capability_key: key,
      name: key,
      intended_behavior: 'it works',
      acceptance_criteria: ['it works'],
      criticality: 'high',
      surface,
      entry_points: entryPoints,
      provenance: 'auto',
      provenance_actor: 'system',
      provenance_at: '2026-08-25T00:00:00.000Z',
      ...extra,
    };
  }

  const ATTESTED: ProvisionedTargetEnv = { ...READY_TARGET_ENV, baseUrl: APP, apiBaseUrl: API, allowedOrigins: [BOOTSTRAP] };

  async function promptFor(capabilities: Capability[], targetEnv: ProvisionedTargetEnv): Promise<{ prompt: string; notes: string[] }> {
    const query = vi.fn(fakeQueryReturning([]));
    const repoSource = makeRepoSource();
    const result = await runTestingPhase({
      capabilityMap: {
        product_summary: 'an end-to-end encrypted mailbox',
        detected_stack: { languages: ['go'], auth_mechanism: 'none' },
        capabilities,
      },
      targetEnv,
      repoSource,
      sdkClient: sdkClientFrom(query),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });
    await repoSource.dispose();
    return { prompt: promptOf(query.mock.calls[0]), notes: result.testing_notes };
  }

  it('tells the producer where an attested off-default capability is served', async () => {
    const { prompt } = await promptFor([capability('api:discovery:read-params', 'api', ['GET /v1/params'], { origin: BOOTSTRAP })], ATTESTED);
    expect(prompt).toContain(BOOTSTRAP);
  });

  it('lists every attested origin, so a producer can tell a wrong-origin answer from a missing endpoint', async () => {
    const { prompt } = await promptFor([capability('api:discovery:read-params', 'api', ['GET /v1/params'], { origin: BOOTSTRAP })], ATTESTED);
    expect(prompt).toContain(API);
    expect(prompt).toContain(APP);
  });

  // The containment property, stated at the seam a reader will check. A model
  // may name an origin; only the operator may attest one.
  it('does not put an unattested origin in the prompt, and says it demoted it', async () => {
    const { prompt, notes } = await promptFor(
      [capability('api:relay:forward-envelope', 'api', ['POST /v1/forward'], { origin: 'http://169.254.169.254' })],
      ATTESTED,
    );
    expect(prompt).not.toContain('169.254.169.254');
    expect(notes.join(' ')).toContain('169.254.169.254');
    expect(notes.join(' ')).toContain('api:relay:forward-envelope');
  });

  it('says nothing extra for a capability that names no origin, which is most of them', async () => {
    const { prompt, notes } = await promptFor([capability('web:inbox:read-thread', 'web', ['/inbox'])], ATTESTED);
    expect(prompt).toContain('web:inbox:read-thread');
    expect(notes.join(' ')).not.toMatch(/demot|not among the origins/i);
  });
});

/**
 * Which hosts a run will believe mail from. The mailbox is the tenant's, so
 * this list is the whole of what separates one project's login mail from
 * another's — see `tools/mail-capture.ts`.
 */
describe('targetMailHosts', () => {
  it('takes the target\'s own host', () => {
    expect(targetMailHosts(READY_TARGET_ENV)).toEqual(['127.0.0.1']);
  });

  it('adds the API origin when the product splits it from the web one', () => {
    const hosts = targetMailHosts({ ...READY_TARGET_ENV, baseUrl: 'https://app.example.test', apiBaseUrl: 'https://api.example.test' });
    expect(hosts).toEqual(['app.example.test', 'api.example.test']);
  });

  it('adds every origin the operator attested, which is already the reach boundary', () => {
    const hosts = targetMailHosts({ ...READY_TARGET_ENV, baseUrl: 'https://app.example.test', allowedOrigins: ['https://admin.example.test'] });
    expect(hosts).toContain('admin.example.test');
  });

  it('deduplicates, so a same-origin product does not list its host twice', () => {
    const hosts = targetMailHosts({ ...READY_TARGET_ENV, baseUrl: 'https://a.test', apiBaseUrl: 'https://a.test/api' });
    expect(hosts).toEqual(['a.test']);
  });

  it('skips an origin that will not parse rather than letting it stand for every host', () => {
    const hosts = targetMailHosts({ ...READY_TARGET_ENV, baseUrl: 'https://a.test', allowedOrigins: ['not a url'] });
    expect(hosts).toEqual(['a.test']);
  });

  /**
   * Empty, not permissive. A run that cannot say what its target is has no
   * basis for claiming a credential out of a shared inbox.
   */
  it('attributes nothing for a target that failed to provision', () => {
    expect(targetMailHosts({ status: 'provisioning_failed', reason: 'provisioning_timeout', message: 'timed out', readinessChecks: [] })).toEqual([]);
  });
});

describe('runTestingPhase — the mailbox tool is gated on the run having a mailbox', () => {
  const SILENT_MAILBOX: MailboxReader = { messagesTo: () => Promise.resolve([]) };

  async function toolsAndPromptFor(
    extra: Partial<TestingPhaseConfig>,
  ): Promise<{ names: string[]; prompt: string; tools: readonly AgentTool[] }> {
    const messages = await loadTargetApiFixtureMessages();
    const captured: RunnerQueryConfig[] = [];
    const prompts: string[] = [];
    const sdkClient = sdkClientFrom((params) => {
      captured.push(params.options);
      prompts.push(params.prompt);
      return queryFromMessages(messages);
    });
    const repoSource = makeRepoSource();
    try {
      await runTestingPhase({
        capabilityMap: capabilityMapFromGroundTruth(loadGroundTruth()),
        targetEnv: READY_TARGET_ENV,
        repoSource,
        sdkClient,
        auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
        recorder: new EvidenceRecorder([], () => FIXED_NOW),
        now: () => FIXED_NOW,
        ...extra,
      });
    } finally {
      await repoSource.dispose();
    }
    const tools = captured[0]?.extraTools ?? [];
    return { names: tools.map((tool) => tool.name), prompt: prompts[0] ?? '', tools };
  }

  it('offers it, and the policy that explains it, when a reader and an address are both configured', async () => {
    const { names, prompt } = await toolsAndPromptFor({ mailbox: SILENT_MAILBOX, mailboxAddress: 'agent@inbox.example' });

    expect(names).toContain('await_email');
    expect(prompt).toContain('## Testing a flow that sends email');
    // The instruction that keeps a mailbox misconfiguration from being written
    // up as the product failing to send mail.
    expect(prompt).toContain('not a defect in the product');
  });

  /**
   * The wiring, not the rule. `tools/mail-capture.ts` has its own tests for
   * which mail is attributable; what this pins is that the phase hands the
   * tool the target's hosts at all. `targetHosts` is a required field, so the
   * compiler already proves the call site sets *something* — this proves it
   * sets the right thing, which no type can.
   */
  it('builds the tool with this target\'s hosts, so a neighbour\'s login mail is refused', async () => {
    const foreign = {
      receivedAt: new Date(FIXED_NOW.getTime() + 1_000),
      to: 'agent@inbox.example',
      subject: 'Sign in to Offermettle',
      bodyText: 'Sign in: https://offermettle.com/auth/verify?token=live-credential',
    };
    // Advances far enough per read that the tool's deadline passes on its
    // second look, so the refusal is observed without a real 3s poll sleep.
    let ticks = 0;
    const { tools } = await toolsAndPromptFor({
      mailbox: { messagesTo: () => Promise.resolve([foreign]) },
      mailboxAddress: 'agent@inbox.example',
      now: () => new Date(FIXED_NOW.getTime() + ticks++ * 5_000),
    });

    const awaitEmail = tools.find((tool) => tool.name === 'await_email');
    expect(awaitEmail).toBeDefined();
    const context: ToolContext = { cwd: '/repo', bashTimeoutMs: 1_000, maxOutputChars: 100_000 };
    // Shortest wait the tool allows, so the advancing clock passes the
    // deadline on the next look and nothing sleeps for real.
    const out = await awaitEmail!.run({ summary: 'the sign-in link', timeout_seconds: 1 }, context);

    expect(out).toContain('offermettle.com');
    expect(out).not.toContain('live-credential');
    expect(out).not.toContain('evidence_id');
  });

  it('withholds it when the run has no inbox at all', async () => {
    const { names, prompt } = await toolsAndPromptFor({});

    expect(names).not.toContain('await_email');
    expect(prompt).not.toContain('## Testing a flow that sends email');
  });

  /**
   * A reader with no address is not a usable mailbox: the tool binds one
   * address at construction rather than accepting one per call, because the
   * credential is this platform's and a model free to name any recipient could
   * read mail belonging to someone outside the run.
   */
  it('withholds it when there is a reader but no address to read', async () => {
    const { names } = await toolsAndPromptFor({ mailbox: SILENT_MAILBOX });
    expect(names).not.toContain('await_email');

    const blank = await toolsAndPromptFor({ mailbox: SILENT_MAILBOX, mailboxAddress: '   ' });
    expect(blank.names).not.toContain('await_email');
  });

  /**
   * Gated on the recorder like every other capture tool. A message that cannot
   * be recorded is a live credential handed to the model with no artifact
   * behind it, which is the one shape this tool must never take.
   */
  it('withholds it when nothing can record what it retrieves', async () => {
    const messages = await loadTargetApiFixtureMessages();
    const captured: RunnerQueryConfig[] = [];
    const sdkClient = sdkClientFrom((params) => {
      captured.push(params.options);
      return queryFromMessages(messages);
    });
    const repoSource = makeRepoSource();
    try {
      await runTestingPhase({
        capabilityMap: capabilityMapFromGroundTruth(loadGroundTruth()),
        targetEnv: READY_TARGET_ENV,
        repoSource,
        sdkClient,
        auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
        now: () => FIXED_NOW,
        mailbox: SILENT_MAILBOX,
        mailboxAddress: 'agent@inbox.example',
      });
    } finally {
      await repoSource.dispose();
    }

    expect((captured[0]?.extraTools ?? []).map((tool) => tool.name)).not.toContain('await_email');
  });
});

// ---------------------------------------------------------------------------
// ADR 0044 — and the half of it a page-context request reopens
// ---------------------------------------------------------------------------

describe('runTestingPhase — an off-origin capability is deferred, not blocked, when a page can carry the identity', () => {
  const APP = 'https://app.example.dev';
  const API = 'https://mbx.example.dev';

  const SELF_PROVISIONED_ENV: ProvisionedTargetEnv = {
    ...READY_TARGET_ENV,
    baseUrl: APP,
    apiBaseUrl: API,
    authState: { kind: 'self_provisioned', loginVerified: true, detail: `${APP} carries the identity key(s) example-app.device.sk` },
  };
  const IDENTITY_STATE = [{ origin: APP, localStorage: [{ name: 'example-app.device.sk', value: 'a1b2c3' }] }];

  function capability(key: string, surface: Capability['surface'], entryPoints: [string, ...string[]]): Capability {
    return {
      capability_key: key,
      name: key,
      intended_behavior: 'it works',
      acceptance_criteria: ['it works'],
      criticality: 'high',
      surface,
      entry_points: entryPoints,
      provenance: 'auto',
      provenance_actor: 'system',
      provenance_at: '2026-08-25T00:00:00.000Z',
    };
  }

  const MAP: CapabilityMap = {
    product_summary: 'an end-to-end encrypted mailbox',
    detected_stack: { languages: ['go', 'typescript'], auth_mechanism: 'none' },
    capabilities: [
      capability('web:inbox:read-thread', 'web', ['/inbox']),
      capability('api:mailbox:fetch-messages', 'api', ['POST /v1/fetch']),
    ],
  };

  /** A map with nothing to open a page on, so no page-context request is possible. */
  const API_ONLY_MAP: CapabilityMap = {
    ...MAP,
    capabilities: [capability('api:mailbox:fetch-messages', 'api', ['POST /v1/fetch'])],
  };

  /** A Playwright stand-in whose page answers a page-context fetch with `status`. */
  function launchBrowserAnswering(status: number) {
    const page = {
      url: () => `${APP}/inbox`,
      title: () => Promise.resolve('Inbox'),
      setDefaultTimeout: () => undefined,
      goto: () => Promise.resolve({ status: () => 200 }),
      evaluate: () =>
        Promise.resolve({
          status,
          statusText: status === 200 ? 'OK' : 'Unauthorized',
          headers: { 'content-type': 'application/json' },
          body: '{"messages":[]}',
          truncated: false,
        }),
      screenshot: () => Promise.resolve(Buffer.from('png')),
      locator: () => ({ count: () => Promise.resolve(0) }),
    };
    return () =>
      Promise.resolve({
        newContext: () =>
          Promise.resolve({
            newPage: () => Promise.resolve(page),
            clearCookies: () => Promise.resolve(),
            addCookies: () => Promise.resolve(),
            cookies: () => Promise.resolve([]),
            route: () => Promise.resolve(),
            addInitScript: () => Promise.resolve(),
            storageState: () => Promise.resolve({ origins: [] }),
          }),
        close: () => Promise.resolve(),
      } as never);
  }

  const FINDING_AGAINST_THE_API =
    'FINDING_FOUND: ' +
    JSON.stringify({
      capability_key: 'api:mailbox:fetch-messages',
      dimension: 'functional',
      severity: 'high',
      title: 'Fetching messages returns nothing.',
      user_impact: 'A delivered message is never seen.',
      location: { kind: 'endpoint', value: 'POST /v1/fetch' },
      expected_behavior: 'Queued messages are returned.',
      observed_behavior: 'The list is always empty.',
      evidence: [{ kind: 'api_response', ref: 'evidence/x.json' }],
      recommendation: { summary: 'Return the queue.', location: 'internal/mailbox/fetch.go' },
      source: 'reproduced',
      reproduction_steps: ['send a message', 'fetch', 'observe empty'],
    });

  function messageWith(text: string): SDKMessage {
    return {
      type: 'assistant',
      uuid: 'a1',
      session_id: 's1',
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    } as unknown as SDKMessage;
  }

  /**
   * Drives a run whose session calls `browser_request` for `paths` before
   * reporting, which is what settles the deferred capabilities. Calling the
   * tool out of the captured `extraTools` is the honest way to test this: the
   * witness only exists because a request was made, so a test that seeded the
   * ledger directly would be asserting on its own fixture.
   */
  async function runWith(options: {
    map?: CapabilityMap;
    launch?: ReturnType<typeof launchBrowserAnswering>;
    call?: readonly string[];
    messages?: readonly SDKMessage[];
  }) {
    const prompts: string[] = [];
    const toolNames: string[][] = [];
    const query: FakeQueryFn = (params: { prompt: string; options: RunnerQueryConfig }) => {
      prompts.push(params.prompt);
      const tools = params.options.extraTools ?? [];
      toolNames.push(tools.map((tool) => tool.name));
      const request = tools.find((tool) => tool.name === 'browser_request');
      const messages = options.messages ?? [];
      async function* generator(): AsyncGenerator<SDKMessage, void> {
        for (const path of options.call ?? []) {
          await request?.run({ method: 'POST', path }, undefined as never);
        }
        for (const message of messages) yield message;
      }
      return generator() as unknown as Query;
    };
    const repoSource = makeRepoSource();
    try {
      const result = await runTestingPhase({
        capabilityMap: options.map ?? MAP,
        targetEnv: SELF_PROVISIONED_ENV,
        identityState: IDENTITY_STATE,
        repoSource,
        sdkClient: sdkClientFrom(query),
        auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
        recorder: new EvidenceRecorder([], () => FIXED_NOW),
        ...(options.launch === undefined ? {} : { launchBrowser: options.launch }),
        now: () => FIXED_NOW,
      });
      return { result, prompt: prompts[0] ?? '', tools: toolNames[0] ?? [] };
    } finally {
      await repoSource.dispose();
    }
  }

  it('keeps the off-origin capability in the prompt and offers browser_request', async () => {
    const { prompt, tools } = await runWith({ launch: launchBrowserAnswering(200) });

    // The capability the old rule removed before the model ever saw it.
    expect(prompt).toContain('api:mailbox:fetch-messages');
    expect(tools).toContain('browser_request');
  });

  it('gives the model the policy for it, including what not calling an endpoint costs', async () => {
    const { prompt } = await runWith({ launch: launchBrowserAnswering(200) });

    expect(prompt).toContain('browser_request');
    expect(prompt).toContain('An endpoint you do not call is reported as not tested');
    // The two contradictory halves must not both be present — a prompt holding
    // both is one the model resolves by guessing, and the guess it makes is to
    // decline to try.
    expect(prompt).not.toContain('it cannot be authenticated by this run');
  });

  it('admits a finding against an endpoint that answered a page-context request', async () => {
    const { result } = await runWith({
      launch: launchBrowserAnswering(200),
      call: [`${API}/v1/fetch`],
      messages: [messageWith(FINDING_AGAINST_THE_API)],
    });

    expect(result.dropped.some((d) => d.reason.includes('identity_out_of_reach'))).toBe(false);
    const api = result.dimension_results.filter((r) => r.capability_key === 'api:mailbox:fetch-messages');
    expect(api.length).toBeGreaterThan(0);
    expect(api.every((r) => (r.blocked_reason ?? '').includes('identity_out_of_reach'))).toBe(false);
  });

  it('blocks the capability, and drops the finding, when nothing answered', async () => {
    // The default on the deferred path is still to block: the run may only be
    // generous where it has evidence.
    const { result } = await runWith({
      launch: launchBrowserAnswering(200),
      messages: [messageWith(FINDING_AGAINST_THE_API)],
    });

    expect(result.dropped.some((d) => d.reason.includes('identity_out_of_reach'))).toBe(true);
    const api = result.dimension_results.filter((r) => r.capability_key === 'api:mailbox:fetch-messages');
    for (const dimension of api) {
      expect(dimension.confidence).toBe('blocked');
      expect(dimension.blocked_reason).toContain('identity_out_of_reach');
      // The sentence that distinguishes "we declined to try" from "we tried".
      expect(dimension.blocked_reason).toContain("from inside the product's own page");
    }
  });

  it('blocks it when the endpoint refused the caller, and does not admit the finding', async () => {
    const { result } = await runWith({
      launch: launchBrowserAnswering(401),
      call: [`${API}/v1/fetch`],
      messages: [messageWith(FINDING_AGAINST_THE_API)],
    });

    expect(result.dropped.some((d) => d.reason.includes('identity_out_of_reach'))).toBe(true);
  });

  it('does not let a neighbouring endpoint on the same origin speak for it', async () => {
    const { result } = await runWith({
      launch: launchBrowserAnswering(200),
      call: [`${API}/healthz`],
      messages: [messageWith(FINDING_AGAINST_THE_API)],
    });

    expect(result.dropped.some((d) => d.reason.includes('identity_out_of_reach'))).toBe(true);
  });

  it('records which endpoints answered, so the coverage decision can be checked', async () => {
    const { result } = await runWith({ launch: launchBrowserAnswering(200), call: [`${API}/v1/fetch`] });

    expect(result.testing_notes.some((note) => note.includes(`${API}/v1/fetch`))).toBe(true);
  });

  it('falls back to blocking up front when the batch has no web surface to open a page on', async () => {
    // No page means no page-context request, so the old prediction is still the
    // only thing available — and the capability must not reach the prompt.
    const { result, prompt, tools } = await runWith({
      map: API_ONLY_MAP,
      launch: launchBrowserAnswering(200),
      messages: [messageWith(FINDING_AGAINST_THE_API)],
    });

    expect(tools).not.toContain('browser_request');
    expect(prompt).not.toContain('api:mailbox:fetch-messages');
    expect(result.dropped.some((d) => d.reason.includes('identity_out_of_reach'))).toBe(true);
    expect(
      result.dimension_results.every((r) => !(r.blocked_reason ?? '').includes("from inside the product's own page")),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// ADR 0044 — the identity that cannot leave the browser that minted it
// ---------------------------------------------------------------------------

describe('runTestingPhase — a borrowed context is used instead of a new browser', () => {
  const APP = 'https://app.example.dev';

  const SELF_PROVISIONED_ENV: ProvisionedTargetEnv = {
    ...READY_TARGET_ENV,
    baseUrl: APP,
    authState: { kind: 'self_provisioned', loginVerified: true, detail: 'minted' },
  };

  const MAP: CapabilityMap = {
    product_summary: 'an end-to-end encrypted mailbox',
    detected_stack: { languages: ['typescript'], auth_mechanism: 'none' },
    capabilities: [
      {
        capability_key: 'web:inbox:read-thread',
        name: 'read a thread',
        intended_behavior: 'it works',
        acceptance_criteria: ['it works'],
        criticality: 'high',
        surface: 'web',
        entry_points: ['/inbox'],
        provenance: 'auto',
        provenance_actor: 'system',
        provenance_at: '2026-08-25T00:00:00.000Z',
      },
    ],
  };

  /** The live context provisioning kept open, with the counters that prove it was reused. */
  function retainedHandle() {
    const counts = { newContext: 0, newPage: 0, pageClose: 0, browserClose: 0, contextClose: 0 };
    const page = {
      url: () => `${APP}/inbox`,
      title: () => Promise.resolve('Inbox'),
      setDefaultTimeout: () => undefined,
      goto: () => Promise.resolve({ status: () => 200 }),
      screenshot: () => Promise.resolve(Buffer.from('png')),
      locator: () => ({ count: () => Promise.resolve(0) }),
      close: () => {
        counts.pageClose += 1;
        return Promise.resolve();
      },
    };
    const context = {
      newPage: () => {
        counts.newPage += 1;
        return Promise.resolve(page);
      },
      clearCookies: () => Promise.resolve(),
      addCookies: () => Promise.resolve(),
      cookies: () => Promise.resolve([]),
      route: () => Promise.resolve(),
      addInitScript: () => Promise.resolve(),
      storageState: () => Promise.resolve({ origins: [] }),
      close: () => {
        counts.contextClose += 1;
        return Promise.resolve();
      },
    };
    const browser = {
      newContext: () => {
        counts.newContext += 1;
        return Promise.resolve(context);
      },
      close: () => {
        counts.browserClose += 1;
        return Promise.resolve();
      },
    };
    return { counts, handle: { browser, context, prepared: false, close: () => browser.close() } };
  }

  async function runWith(options: { identityBrowser?: unknown; open?: boolean } = {}) {
    const launch = vi.fn(() => Promise.reject(new Error('a run with a borrowed context must not launch Chromium')));
    const query: FakeQueryFn = (params: { prompt: string; options: RunnerQueryConfig }) => {
      const tools = params.options.extraTools ?? [];
      const open = tools.find((tool) => tool.name === 'browser_open');
      async function* generator(): AsyncGenerator<SDKMessage, void> {
        if (options.open !== false) await open?.run({ path: '/inbox' }, undefined as never);
        yield* [];
      }
      return generator() as unknown as Query;
    };
    const repoSource = makeRepoSource();
    try {
      await runTestingPhase({
        capabilityMap: MAP,
        targetEnv: SELF_PROVISIONED_ENV,
        identityState: [{ origin: APP, localStorage: [{ name: 'example-app.identity.me', value: 'cipher' }] }],
        repoSource,
        sdkClient: sdkClientFrom(query),
        auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
        recorder: new EvidenceRecorder([], () => FIXED_NOW),
        launchBrowser: launch,
        ...(options.identityBrowser === undefined ? {} : { identityBrowser: options.identityBrowser as never }),
        now: () => FIXED_NOW,
      });
      return { launch };
    } finally {
      await repoSource.dispose();
    }
  }

  it('renders in the borrowed context and never launches or re-partitions', async () => {
    const { counts, handle } = retainedHandle();

    const { launch } = await runWith({ identityBrowser: handle });

    // Launching would start a second Chromium with none of this identity in
    // it. Calling `newContext` on the lent browser is the subtler failure: it
    // succeeds, and hands the batch the empty storage partition the whole
    // mechanism exists to avoid.
    expect(launch).not.toHaveBeenCalled();
    expect(counts.newContext).toBe(0);
    expect(counts.newPage).toBe(1);
  });

  it('leaves the browser open when the batch ends', async () => {
    const { counts, handle } = retainedHandle();

    await runWith({ identityBrowser: handle });

    // The batch `finally` closes Chromium for every other run, and must not
    // here: the next batch needs this identity, and closing the context would
    // destroy it. `EnvironmentProvider.teardown()` owns the end of its life.
    expect(counts.browserClose).toBe(0);
    expect(counts.contextClose).toBe(0);
    expect(counts.pageClose).toBe(1);
  });

  it('still launches its own browser for a run with no borrowed context', async () => {
    // The overwhelming majority. This is the guard against the borrowed path
    // quietly becoming the only path.
    const { launch } = await runWith({});

    expect(launch).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The run's session, across a boundary that destroys the store holding it.
// ---------------------------------------------------------------------------

describe('runTestingPhase — the cookie jar is the run\'s, not the batch\'s', () => {
  const SESSION: StoredCookie = {
    name: 'sid',
    value: 'a-live-session',
    domain: '127.0.0.1',
    hostOnly: true,
    path: '/',
    secure: false,
    httpOnly: true,
  };

  it('hands back the session it ends holding, for the next batch and for assessment', async () => {
    // Each batch used to build its own store, so a cookie-session product was
    // signed in again from scratch every batch — turns spent re-authenticating
    // at best, and at worst a login the model could only perform through a
    // page this batch was not offered.
    const messages = await loadTargetApiFixtureMessages();
    const repoSource = makeRepoSource();
    try {
      const result = await runTestingPhase({
        capabilityMap: capabilityMapFromGroundTruth(loadGroundTruth()),
        targetEnv: READY_TARGET_ENV,
        repoSource,
        sdkClient: sdkClientFrom(fakeQueryReturning(messages)),
        auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
        recorder: new EvidenceRecorder([], () => FIXED_NOW),
        sessionCookies: [SESSION],
        now: () => FIXED_NOW,
      });

      expect(result.session_cookies).toContainEqual(SESSION);
    } finally {
      await repoSource.dispose();
    }
  });

  it('announces a carried cookie to this batch\'s redaction set', async () => {
    // The reason the jar is copied rather than one store shared across the
    // run. Both readers of a phase's secret list — the recorder for text and
    // the browser's DOM masking for pixels — are per phase, so a session
    // minted in batch 1 has to be announced again in batch 2 or the first
    // screenshot of a page displaying it is written in the clear.
    const messages = await loadTargetApiFixtureMessages();
    const recorder = new EvidenceRecorder([], () => FIXED_NOW);
    const repoSource = makeRepoSource();
    try {
      await runTestingPhase({
        capabilityMap: capabilityMapFromGroundTruth(loadGroundTruth()),
        targetEnv: READY_TARGET_ENV,
        repoSource,
        sdkClient: sdkClientFrom(fakeQueryReturning(messages)),
        auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
        recorder,
        sessionCookies: [SESSION],
        now: () => FIXED_NOW,
      });

      const captured = recorder.record({
        kind: 'api_response',
        contentType: 'text/plain',
        summary: 'a response that echoes the session cookie',
        body: 'Cookie: sid=a-live-session',
        call: { method: 'GET', path: '/me', status: 200 },
      });
      expect(captured.body).not.toContain('a-live-session');
    } finally {
      await repoSource.dispose();
    }
  });

  it('hands back nothing when provisioning failed and no session was ever built', async () => {
    // Passing the incoming jar straight through here would report a session
    // this batch never held, which is worse than reporting none.
    const repoSource = makeRepoSource();
    try {
      const result = await runTestingPhase({
        capabilityMap: capabilityMapFromGroundTruth(loadGroundTruth()),
        targetEnv: {
          status: 'provisioning_failed',
          reason: 'tcp_unreachable',
          message: 'Connection refused on 127.0.0.1:28080.',
          readinessChecks: [],
        },
        repoSource,
        sdkClient: { mode: 'live' as const, run: vi.fn() },
        auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
        sessionCookies: [SESSION],
        now: () => FIXED_NOW,
      });

      expect(result.session_cookies).toEqual([]);
    } finally {
      await repoSource.dispose();
    }
  });
});

// ---------------------------------------------------------------------------

describe('runTestingPhase — the storage half of the session travels too', () => {
  const STORED: StoredOriginState = {
    origin: 'http://127.0.0.1:28080',
    localStorage: [{ name: 'access_token', value: 'a-live-access-token' }],
  };

  it('hands back the storage it ends holding, for the next batch and for assessment', async () => {
    // The jar was only half of it. `tools/browser.ts` already syncs the
    // context's `localStorage` back into this phase's store on teardown for
    // every run, not only for a product that minted its own identity — and
    // then the store died with the batch, so a product whose access token
    // lives in storage was signed in once per batch and handed the assessment
    // phase nothing that would sign a request.
    const messages = await loadTargetApiFixtureMessages();
    const repoSource = makeRepoSource();
    try {
      const result = await runTestingPhase({
        capabilityMap: capabilityMapFromGroundTruth(loadGroundTruth()),
        targetEnv: READY_TARGET_ENV,
        repoSource,
        sdkClient: sdkClientFrom(fakeQueryReturning(messages)),
        auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
        recorder: new EvidenceRecorder([], () => FIXED_NOW),
        sessionOriginState: [STORED],
        now: () => FIXED_NOW,
      });

      expect(result.session_origin_state).toContainEqual(STORED);
    } finally {
      await repoSource.dispose();
    }
  });

  it('announces carried storage to this batch\'s redaction set', async () => {
    // Same argument as the cookie above, with more at stake: what travels here
    // is a bearer token or, for an E2E-encrypted product, a private key, and
    // the first screenshot of a page that reads it would otherwise write it
    // into a durable artifact.
    const messages = await loadTargetApiFixtureMessages();
    const recorder = new EvidenceRecorder([], () => FIXED_NOW);
    const repoSource = makeRepoSource();
    try {
      await runTestingPhase({
        capabilityMap: capabilityMapFromGroundTruth(loadGroundTruth()),
        targetEnv: READY_TARGET_ENV,
        repoSource,
        sdkClient: sdkClientFrom(fakeQueryReturning(messages)),
        auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
        recorder,
        sessionOriginState: [STORED],
        now: () => FIXED_NOW,
      });

      const captured = recorder.record({
        kind: 'api_response',
        contentType: 'text/plain',
        summary: 'a response that echoes the stored token',
        body: 'Authorization: Bearer a-live-access-token',
        call: { method: 'GET', path: '/me', status: 200 },
      });
      expect(captured.body).not.toContain('a-live-access-token');
    } finally {
      await repoSource.dispose();
    }
  });

  it('hands back nothing when provisioning failed and no session was ever built', async () => {
    // As with the jar: passing the incoming storage straight back would report
    // a session this batch never held.
    const repoSource = makeRepoSource();
    try {
      const result = await runTestingPhase({
        capabilityMap: capabilityMapFromGroundTruth(loadGroundTruth()),
        targetEnv: {
          status: 'provisioning_failed',
          reason: 'tcp_unreachable',
          message: 'Connection refused on 127.0.0.1:28080.',
          readinessChecks: [],
        },
        repoSource,
        sdkClient: { mode: 'live' as const, run: vi.fn() },
        auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
        sessionOriginState: [STORED],
        now: () => FIXED_NOW,
      });

      expect(result.session_origin_state).toEqual([]);
    } finally {
      await repoSource.dispose();
    }
  });
});

/**
 * A login that does not complete used to cost the whole product its report.
 *
 * offermettle's run 35984aab on 2026-09-06 is the case this is written from.
 * Its target was up — `https://offermettle.com` answered in about half a
 * second, and DNS, TCP and HTTP all passed — but the emailed sign-in link went
 * to an inbox with no account on the product, so no mail was ever sent.
 * Provisioning failed on that, and all 54 mapped capabilities were blocked:
 * the pricing page, the four public calculators, the blog reads, the lead
 * capture and the health check along with the portal and the documents. The
 * report carried no visual, usability, performance or security score either,
 * for a marketing site that was serving normally the entire time.
 *
 * So the run now continues signed out and tests what a signed-out visitor can
 * reach. The rule is deliberately narrow: a capability is exercised only where
 * its own map says `requires_session: "no"`. Everything else — including
 * everything the map is unsure about — is blocked with the login's own failure
 * quoted as the cause, because calling a gated endpoint with no session
 * produces a refusal of the caller, and a producer handed that refusal can
 * write it up as broken authentication in the customer's product. That is the
 * false negative ADR 0044 exists to remove.
 */
describe('runTestingPhase — a run whose login failed still tests the public surface', () => {
  const APP = 'https://offermettle.com';

  function capability(key: string, surface: Capability['surface'], entryPoints: [string, ...string[]], extra: Partial<Capability> = {}): Capability {
    return {
      capability_key: key,
      name: key,
      intended_behavior: 'it works',
      acceptance_criteria: ['it works'],
      criticality: 'high',
      surface,
      entry_points: entryPoints,
      provenance: 'auto',
      provenance_actor: 'system',
      provenance_at: '2026-09-06T00:00:00.000Z',
      ...extra,
    };
  }

  const PUBLIC_KEY = 'api:pricing:view-current';
  const GATED_KEY = 'api:cases:list-cases';
  const UNKNOWN_KEY = 'api:corrections:create-correction';
  const UNMARKED_KEY = 'web:portal:view-portal';

  const MAP: CapabilityMap = {
    product_summary: 'a job-offer review service',
    detected_stack: { languages: ['go', 'typescript'], auth_mechanism: 'magic_link' },
    capabilities: [
      capability(PUBLIC_KEY, 'api', ['GET /api/pricing/current'], { requires_session: 'no' }),
      capability(GATED_KEY, 'api', ['GET /api/cases'], { requires_session: 'yes' }),
      capability(UNKNOWN_KEY, 'api', ['POST /api/corrections'], { requires_session: 'unknown' }),
      capability(UNMARKED_KEY, 'web', ['/portal']),
    ],
  };

  const LOGIN_DETAIL =
    'Passwordless login failed: magic-link login timed out after 105s: no message carrying a "token" link ' +
    'arrived for the configured address across 35 mailbox polls.';

  const ENV: ProvisionedTargetEnv = {
    ...READY_TARGET_ENV,
    baseUrl: APP,
    authState: { kind: 'login_failed', loginVerified: false, detail: LOGIN_DETAIL },
  };

  it('puts the public capability in the prompt and leaves every other one out', async () => {
    const query = vi.fn(fakeQueryReturning([]));
    const repoSource = makeRepoSource();
    await runTestingPhase({
      capabilityMap: MAP,
      targetEnv: ENV,
      repoSource,
      sdkClient: sdkClientFrom(query),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    const prompt = promptOf(query.mock.calls[0]);
    expect(prompt).toContain(PUBLIC_KEY);
    // The prompt is the bill, and it is also the exposure: a gated capability
    // named here is turns spent on a request that will be refused.
    expect(prompt).not.toContain(GATED_KEY);
    expect(prompt).not.toContain(UNKNOWN_KEY);
    expect(prompt).not.toContain(UNMARKED_KEY);

    await repoSource.dispose();
  });

  /**
   * `unknown` and an omitted field are treated as needing a session, and the
   * asymmetry is the point. Blocking a public capability costs one
   * measurement in one run; attempting a gated one costs a fabricated
   * authentication defect in a customer's report.
   */
  it('treats an unknown or absent requires_session as needing one', async () => {
    const repoSource = makeRepoSource();
    const result = await runTestingPhase({
      capabilityMap: MAP,
      targetEnv: ENV,
      repoSource,
      sdkClient: sdkClientFrom(fakeQueryReturning([])),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    for (const key of [GATED_KEY, UNKNOWN_KEY, UNMARKED_KEY]) {
      const rows = result.dimension_results.filter((r) => r.capability_key === key);
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row.confidence).toBe('blocked');
        expect(row.blocked_reason).toContain('session_unavailable');
        // The one sentence in the whole report an operator can act on. It has
        // to reach the coverage gap, not stop at the pod log.
        expect(row.blocked_reason).toContain('mailbox polls');
      }
    }

    await repoSource.dispose();
  });

  // The denominator never shrinks: a run that dropped the gated capabilities
  // from its results would read as complete coverage of a smaller product
  // than the one it was pointed at.
  it('still emits a result for every capability in the map', async () => {
    const repoSource = makeRepoSource();
    const result = await runTestingPhase({
      capabilityMap: MAP,
      targetEnv: ENV,
      repoSource,
      sdkClient: sdkClientFrom(fakeQueryReturning([])),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    for (const key of [PUBLIC_KEY, GATED_KEY, UNKNOWN_KEY, UNMARKED_KEY]) {
      expect(result.dimension_results.some((r) => r.capability_key === key)).toBe(true);
    }
    expect(result.testing_notes.join(' ')).toMatch(/3 of 4 capability\/capabilities were not tested/);

    await repoSource.dispose();
  });

  /**
   * A project that configures no login at all is untouched. Nothing was
   * promised, so nothing is withheld, and its whole map is probed exactly as
   * it was before this rule existed — `requires_session` included, which is
   * why the assertion names a capability that does not carry it.
   */
  it('leaves a run that was never asked to log in probing its whole map', async () => {
    const query = vi.fn(fakeQueryReturning([]));
    const repoSource = makeRepoSource();
    await runTestingPhase({
      capabilityMap: MAP,
      targetEnv: { ...ENV, authState: { kind: 'anonymous', loginVerified: false } },
      repoSource,
      sdkClient: sdkClientFrom(query),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    const prompt = promptOf(query.mock.calls[0]);
    for (const key of [PUBLIC_KEY, GATED_KEY, UNKNOWN_KEY, UNMARKED_KEY]) {
      expect(prompt).toContain(key);
    }

    await repoSource.dispose();
  });

  // A signed-out run that finds a public capability refusing the caller has
  // found something: either the map is wrong or the product gates what it
  // documents as open. The prompt has to say so, or the model reads the
  // refusal as the expected outcome for a logged-out visitor and passes it.
  it('tells the model a refusal is a finding here, not the expected outcome', async () => {
    const query = vi.fn(fakeQueryReturning([]));
    const repoSource = makeRepoSource();
    await runTestingPhase({
      capabilityMap: MAP,
      targetEnv: ENV,
      repoSource,
      sdkClient: sdkClientFrom(query),
      auditLog: new AuditLog(() => 'FIXED_TIMESTAMP'),
      now: () => FIXED_NOW,
    });

    const prompt = promptOf(query.mock.calls[0]);
    expect(prompt).toContain('could not be completed');
    expect(prompt).toContain('treat a refusal of the caller as a finding');

    await repoSource.dispose();
  });
});
