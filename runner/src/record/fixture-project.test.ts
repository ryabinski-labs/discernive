import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Query, SDKMessage } from '../sdk/protocol.js';
import { AuditLog } from '../sdk/client.js';
import type { RunnerQueryConfig, SdkClient } from '../sdk/client.js';
import { LocalPathRepoSource } from '../repo/local-path.js';
import type { EnvironmentProvider, ProvisionedTargetEnv } from '../env/types.js';
import { runRecordCommand } from './record-command.js';
import { resolveProjectReplayFixtures } from './fixture-project.js';

/**
 * fix-fixture-paths AC2: a fixture recorded by `runner record` must be
 * discoverable by the exact same-name resolution `runner run --project`
 * uses to pick replay fixtures. This is a round-trip test — write via
 * `runRecordCommand`, then read back via `resolveProjectReplayFixtures` on
 * the *same* temp `fixturesDir` — not two assertions against
 * independently-hardcoded path strings, so a future change to either side
 * of the write/read contract fails this test instead of silently
 * diverging again (which is exactly how this bug shipped: record-command.ts
 * wrote testing fixtures to `testing/<fixture>` while fixture-project.ts's
 * primary lookup expected `pipeline/<fixture>/testing`).
 */

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TARGET_API_DIR = join(REPO_ROOT, 'samples', 'target-api');

const READY_TARGET_ENV: ProvisionedTargetEnv = {
  status: 'ready',
  baseUrl: 'http://127.0.0.1:24481',
  authState: { kind: 'anonymous', loginVerified: false },
  nonProductionAttestation: {
    signedBy: 'test@example.com',
    signedAt: '2026-08-07T00:00:00.000Z',
    statement: 'Non-production recording session.',
  },
  readinessChecks: [],
};

function queryFromMessages(messages: readonly SDKMessage[]): Query {
  async function* generator(): AsyncGenerator<SDKMessage, void> {
    for (const message of messages) {
      await Promise.resolve(); // a real Query yields asynchronously; mirror that rather than a sync generator
      yield message;
    }
  }
  return generator() as unknown as Query;
}

const COMPREHENSION_MESSAGES: SDKMessage[] = [
  {
    type: 'system',
    subtype: 'init',
    model: 'claude-opus-4-6-20261101',
    cwd: TARGET_API_DIR,
    tools: [],
    mcp_servers: [],
  } as unknown as SDKMessage,
  {
    type: 'result',
    subtype: 'success',
    uuid: '00000000-0000-0000-0000-000000000101',
    session_id: 'fixture-project-roundtrip-comprehension',
    is_error: false,
    num_turns: 1,
    duration_ms: 500,
    total_cost_usd: 0.01,
    structured_output: {
      product_summary: 'A minimal API for testing the fixture round trip.',
      detected_stack: {},
      capabilities: [
        {
          capability_key: 'health_check',
          name: 'Health check',
          surface: 'api',
          criticality: 'low',
          intended_behavior: 'Returns 200 OK.',
          acceptance_criteria: ['GET /healthz returns 200'],
          entry_points: ['src/index.ts'],
        },
      ],
    },
  } as unknown as SDKMessage,
];

const TESTING_MESSAGES: SDKMessage[] = [
  {
    type: 'system',
    subtype: 'init',
    model: 'claude-opus-4-6-20261101',
    cwd: TARGET_API_DIR,
    tools: [],
    mcp_servers: [],
  } as unknown as SDKMessage,
  {
    type: 'result',
    subtype: 'success',
    uuid: '00000000-0000-0000-0000-000000000102',
    session_id: 'fixture-project-roundtrip-testing',
    is_error: false,
    num_turns: 1,
    duration_ms: 800,
    total_cost_usd: 0.02,
    structured_output: { dimension_results: [], findings: [] },
  } as unknown as SDKMessage,
];

describe('resolveProjectReplayFixtures — round trip with a fixture `runner record` just wrote (AC2)', () => {
  let fixturesDir: string;

  beforeEach(async () => {
    fixturesDir = await mkdtemp(join(tmpdir(), 'runner-fixture-project-roundtrip-'));
  });

  afterEach(async () => {
    await rm(fixturesDir, { recursive: true, force: true });
  });

  it('resolves both the comprehension and testing directories runRecordCommand wrote for samples/target-api', async () => {
    let callCount = 0;
    const runSpy = vi.fn((_prompt: string, _config: RunnerQueryConfig): Query => {
      callCount += 1;
      return callCount === 1 ? queryFromMessages(COMPREHENSION_MESSAGES) : queryFromMessages(TESTING_MESSAGES);
    });
    const sdkClient: SdkClient = { mode: 'live', run: runSpy };
    const environmentProvider: EnvironmentProvider = {
      kind: 'mode-b',
      provision: () => Promise.resolve(READY_TARGET_ENV),
      teardown: () => Promise.resolve(),
    };
    const repoSource = new LocalPathRepoSource({ sourcePath: TARGET_API_DIR });
    const auditLog = new AuditLog(() => 'FIXED_TIMESTAMP');

    // Write: record a fixture for "target-api" into a temp fixtures dir,
    // exactly as `runner record --project samples/target-api --fixture
    // target-api` would (no live model call — sdkClient is stubbed).
    const recorded = await runRecordCommand({
      repoSource,
      sdkClient,
      auditLog,
      fixturesDir,
      fixtureId: 'target-api',
      project: TARGET_API_DIR,
      runId: 'fixture-project-roundtrip-run',
      bundleVersion: '1.0.0',
      knownSecrets: [],
      environmentProvider,
    });
    expect(recorded.testing).toBeDefined();
    expect(recorded.testingFixtureDir).toBeDefined();

    // Read: resolve replay fixtures for the same project against the same
    // fixturesDir — the exact lookup `runner run --project samples/target-api`
    // performs in replay mode.
    const resolved = await resolveProjectReplayFixtures(fixturesDir, TARGET_API_DIR);

    // The round trip, not two separately-hardcoded path assertions: what
    // was written is exactly what gets resolved back.
    expect(resolved.comprehension).toBe(recorded.comprehensionFixtureDir);
    expect(resolved.testing).toBe(recorded.testingFixtureDir);

    // Both land under the single `pipeline/<name>/{comprehension,testing}`
    // write convention this task adopted, not the legacy top-level layout.
    expect(resolved.comprehension).toBe(join(fixturesDir, 'pipeline', 'target-api', 'comprehension'));
    expect(resolved.testing).toBe(join(fixturesDir, 'pipeline', 'target-api', 'testing'));
  });
});

describe('resolveProjectReplayFixtures — legacy top-level layouts still resolve as a fallback (AC3)', () => {
  it('finds fixtures/comprehension/<name> and fixtures/testing/<name> when no pipeline/<name>/* directory exists', async () => {
    // This package's own committed fixtures/ dir carries exactly this
    // legacy layout for "api" (fixtures/comprehension/api,
    // fixtures/testing/ has no "api" entry, but fixtures/pipeline/api only
    // has a golden-handoff.json, no comprehension/testing subdirectory —
    // so comprehension resolves via the legacy fallback and testing is
    // correctly absent).
    const fixturesDir = fileURLToPath(new URL('../../fixtures', import.meta.url));

    const resolved = await resolveProjectReplayFixtures(fixturesDir, '/some/parent/api');

    expect(resolved.comprehension).toBe(join(fixturesDir, 'comprehension', 'api'));
    expect(resolved.testing).toBeUndefined();
  });

  it('finds a legacy fixtures/testing/<name> directory when pipeline/<name>/testing does not exist', async () => {
    // This used to exercise "target-api" directly, using the legacy
    // fixtures/testing/target-api directory this repo has shipped since
    // before the pipeline/<name>/{comprehension,testing} convention
    // landed. The live-capture-api-cli task committed a real, live
    // fixtures/pipeline/target-api/testing/ (docs/m0-capture-log.md),
    // which now correctly shadows that legacy directory for "target-api"
    // — resolveProjectReplayFixtures is supposed to prefer a real
    // canonical fixture over a stale legacy one, so that's the resolver
    // working as designed, not a bug to route around. This still needs a
    // project name that has ONLY the legacy fixtures/testing/<name>
    // fixture and no pipeline/<name>/testing to exercise the fallback
    // branch at all, so it moved to a dedicated synthetic fixture pair
    // (fixtures/pipeline/legacy-fallback-demo/comprehension/,
    // fixtures/testing/legacy-fallback-demo/) that will never collide
    // with a real captured project. fixtures/testing/target-api itself
    // is untouched and still exists — src/pipeline.test.ts's "target-api"
    // AC4 corpus case and src/phases/testing.test.ts still read it
    // directly by path, not through this resolver.
    const fixturesDir = fileURLToPath(new URL('../../fixtures', import.meta.url));

    const resolved = await resolveProjectReplayFixtures(fixturesDir, '/some/parent/legacy-fallback-demo');

    expect(resolved.comprehension).toBe(join(fixturesDir, 'pipeline', 'legacy-fallback-demo', 'comprehension'));
    expect(resolved.testing).toBe(join(fixturesDir, 'testing', 'legacy-fallback-demo'));
  });

  it('prefers the new pipeline/target-api/testing live fixture over the legacy fixtures/testing/target-api one', async () => {
    // The flip side of the case above, made explicit: now that both exist
    // for "target-api", the canonical pipeline/ path must win.
    const fixturesDir = fileURLToPath(new URL('../../fixtures', import.meta.url));

    const resolved = await resolveProjectReplayFixtures(fixturesDir, '/some/parent/target-api');

    expect(resolved.comprehension).toBe(join(fixturesDir, 'pipeline', 'target-api', 'comprehension'));
    expect(resolved.testing).toBe(join(fixturesDir, 'pipeline', 'target-api', 'testing'));
  });
});
