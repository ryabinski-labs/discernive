import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Query, SDKMessage } from '../sdk/protocol.js';
import { AuditLog } from '../sdk/client.js';
import type { RunnerQueryConfig, SdkClient } from '../sdk/client.js';
import { LocalPathRepoSource } from '../repo/local-path.js';
import type { EnvironmentProvider, ProvisionedTargetEnv } from '../env/types.js';
import { readFixture } from './fixture.js';
import { recordedSessionFailure, runRecordCommand } from './record-command.js';

/**
 * This task's acceptance criteria:
 *   1. `runner record` invokes `runPipeline` (or the same phase functions it
 *      dispatches) — asserted here against a stubbed `SdkClient`: both a
 *      comprehension and a testing dispatch occur, each carrying a
 *      non-undefined `structuredOutputSchema`.
 *   2. The recorded fixture contains the full `SDKMessage` stream for each
 *      phase, with a `meta.json` per phase — asserted by reading both
 *      recorded fixtures back and comparing message counts to what the
 *      stubbed client yielded.
 *   3. The `// Drain the wrapper` comment and the drain loop are gone —
 *      asserted by scanning the command's own source.
 */

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TARGET_API_DIR = join(REPO_ROOT, 'samples', 'target-api');

const READY_TARGET_ENV: ProvisionedTargetEnv = {
  status: 'ready',
  baseUrl: 'http://127.0.0.1:24480',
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
    type: 'assistant',
    uuid: '00000000-0000-0000-0000-000000000001',
    session_id: 'record-command-comprehension',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'text',
          text:
            'CAPABILITY_FOUND: {"capability_key":"health_check","name":"Health check","surface":"api",' +
            '"criticality":"low","intended_behavior":"Returns 200 OK.","acceptance_criteria":["GET /healthz returns 200"],' +
            '"entry_points":["src/index.ts"]}',
        },
      ],
    },
  } as unknown as SDKMessage,
  {
    type: 'result',
    subtype: 'success',
    uuid: '00000000-0000-0000-0000-000000000002',
    session_id: 'record-command-comprehension',
    is_error: false,
    num_turns: 1,
    duration_ms: 500,
    total_cost_usd: 0.01,
    structured_output: {
      product_summary: 'A minimal API for testing the recorder.',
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
    uuid: '00000000-0000-0000-0000-000000000012',
    session_id: 'record-command-testing',
    is_error: false,
    num_turns: 1,
    duration_ms: 800,
    total_cost_usd: 0.02,
    structured_output: { dimension_results: [], findings: [] },
  } as unknown as SDKMessage,
];

describe('runRecordCommand', () => {
  let fixturesDir: string;

  beforeEach(async () => {
    fixturesDir = await mkdtemp(join(tmpdir(), 'runner-record-command-'));
  });

  afterEach(async () => {
    await rm(fixturesDir, { recursive: true, force: true });
  });

  it('dispatches comprehension then testing against a stubbed SdkClient, each bound to a real structuredOutputSchema (AC1)', async () => {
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

    const result = await runRecordCommand({
      repoSource,
      sdkClient,
      auditLog,
      fixturesDir,
      fixtureId: 'record-command-test',
      project: TARGET_API_DIR,
      runId: 'record-command-test-run',
      bundleVersion: '1.0.0',
      knownSecrets: [],
      environmentProvider,
    });

    // AC1 — two real dispatches, each carrying its own real schema.
    expect(runSpy).toHaveBeenCalledTimes(2);
    const comprehensionCallConfig = runSpy.mock.calls[0]?.[1];
    const testingCallConfig = runSpy.mock.calls[1]?.[1];
    expect(comprehensionCallConfig?.structuredOutputSchema).toBeDefined();
    expect(testingCallConfig?.structuredOutputSchema).toBeDefined();
    // Comprehension and testing bind distinct schemas — not the same object reused twice.
    expect(comprehensionCallConfig?.structuredOutputSchema).not.toBe(testingCallConfig?.structuredOutputSchema);

    // AC2 — each phase's full message stream was recorded, with its own meta.json.
    expect(result.testing).toBeDefined();
    expect(result.testingFixtureDir).toBeDefined();

    const comprehensionFixture = await readFixture(result.comprehensionFixtureDir);
    expect(comprehensionFixture.messages).toHaveLength(COMPREHENSION_MESSAGES.length);
    expect(comprehensionFixture.meta.message_count).toBe(COMPREHENSION_MESSAGES.length);
    expect(comprehensionFixture.meta.capture).toBe('live');

    const testingFixtureDir = result.testingFixtureDir as string;
    const testingFixture = await readFixture(testingFixtureDir);
    expect(testingFixture.messages).toHaveLength(TESTING_MESSAGES.length);
    expect(testingFixture.meta.message_count).toBe(TESTING_MESSAGES.length);
    expect(testingFixture.meta.capture).toBe('live');

    // The two phases never collide on the same fixture directory.
    expect(result.comprehensionFixtureDir).not.toBe(testingFixtureDir);

    // AC1 (fix-fixture-paths) — recording writes under the single
    // `pipeline/<fixture>/{comprehension,testing}` convention
    // `resolveProjectReplayFixtures` (fixture-project.ts) prefers, not the
    // legacy top-level `testing/<fixture>` layout.
    expect(result.comprehensionFixtureDir).toBe(join(fixturesDir, 'pipeline', 'record-command-test', 'comprehension'));
    expect(testingFixtureDir).toBe(join(fixturesDir, 'pipeline', 'record-command-test', 'testing'));
  });

  it('records comprehension only when no environment provider is configured, without ever dispatching a testing call', async () => {
    const runSpy = vi.fn((_prompt: string, _config: RunnerQueryConfig): Query => queryFromMessages(COMPREHENSION_MESSAGES));
    const sdkClient: SdkClient = { mode: 'live', run: runSpy };
    const repoSource = new LocalPathRepoSource({ sourcePath: TARGET_API_DIR });
    const auditLog = new AuditLog(() => 'FIXED_TIMESTAMP');

    const result = await runRecordCommand({
      repoSource,
      sdkClient,
      auditLog,
      fixturesDir,
      fixtureId: 'record-command-test-no-target',
      project: TARGET_API_DIR,
      runId: 'record-command-test-no-target-run',
      bundleVersion: '1.0.0',
      knownSecrets: [],
    });

    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(result.testing).toBeUndefined();
    expect(result.testingFixtureDir).toBeUndefined();
    expect(result.targetEnvStatus).toBe('not_configured');
  });

  it('surfaces why provisioning failed rather than only that it did, so a corpus recording can be diagnosed', async () => {
    const runSpy = vi.fn((_prompt: string, _config: RunnerQueryConfig): Query => queryFromMessages(COMPREHENSION_MESSAGES));
    const sdkClient: SdkClient = { mode: 'live', run: runSpy };

    // The exact shape that cost a real recording: the target is up, but the
    // readiness check hits the origin root and target-api has no `/` route.
    const environmentProvider: EnvironmentProvider = {
      kind: 'mode-b',
      provision: () =>
        Promise.resolve({
          status: 'provisioning_failed',
          reason: 'http_non_2xx_3xx',
          message: 'http://localhost:7102 did not respond with HTTP 2xx/3xx: HTTP 404',
          readinessChecks: [
            { kind: 'dns', ok: true, detail: 'resolved to 127.0.0.1', durationMs: 1 },
            { kind: 'http', ok: false, detail: 'HTTP 404', durationMs: 2 },
          ],
        } as const),
      teardown: () => Promise.resolve(),
    };

    const repoSource = new LocalPathRepoSource({ sourcePath: TARGET_API_DIR });
    const auditLog = new AuditLog(() => 'FIXED_TIMESTAMP');

    const result = await runRecordCommand({
      repoSource,
      sdkClient,
      auditLog,
      fixturesDir,
      fixtureId: 'record-command-test-provisioning-failed',
      project: TARGET_API_DIR,
      runId: 'record-command-test-provisioning-failed-run',
      bundleVersion: '1.0.0',
      knownSecrets: [],
      environmentProvider,
    });

    // Still degrades rather than throws — a live pipeline run depends on that.
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(result.testing).toBeUndefined();
    expect(result.targetEnvStatus).toBe('provisioning_failed');

    // ...but the reason survives, which is the half a caller can act on.
    expect(result.targetEnvFailure?.reason).toBe('http_non_2xx_3xx');
    expect(result.targetEnvFailure?.message).toContain('HTTP 404');
    expect(result.targetEnvFailure?.readinessChecks).toHaveLength(2);
  });
});

describe('record-command.ts source (AC3)', () => {
  it('no longer contains the generic drain-and-discard loop', async () => {
    const source = await readFile(fileURLToPath(new URL('./record-command.ts', import.meta.url)), 'utf8');
    expect(source).not.toContain('Drain the wrapper');
    expect(source).not.toMatch(/for await \(const message of recorded\)\s*{\s*void message;/);
  });
});

describe('recordedSessionFailure — a paid run that died is not a fixture', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'recorded-session-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const write = async (lines: unknown[]): Promise<void> => {
    await writeFile(join(dir, 'messages.ndjson'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  };

  it('passes a session that ended cleanly', async () => {
    await write([
      { type: 'system', subtype: 'init' },
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 42,
        structured_output: { dimension_results: [{ capability_key: 'api:notes:list-notes' }] },
      },
    ]);
    await expect(recordedSessionFailure(dir, 'testing')).resolves.toBeUndefined();
  });

  it('fails a session the provider killed, and quotes the provider back', async () => {
    // The exact shape four runs of one corpus recorded: Gemini exhausted its
    // retries on a 503 and the command still exited 0.
    await write([
      { type: 'system', subtype: 'init' },
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        num_turns: 71,
        result: 'Gemini generateContent failed: {"error":{"code":503,"status":"UNAVAILABLE"}}',
      },
    ]);
    const failure = await recordedSessionFailure(dir, 'testing');
    expect(failure).toContain('error_during_execution');
    expect(failure).toContain('71 turn(s)');
    expect(failure).toContain('503');
  });

  it('fails a non-success subtype even when is_error was never set', async () => {
    await write([{ type: 'result', subtype: 'error_max_turns', num_turns: 200 }]);
    await expect(recordedSessionFailure(dir, 'testing')).resolves.toContain('error_max_turns');
  });

  it('fails a stream that carries no result message at all', async () => {
    await write([{ type: 'system', subtype: 'init' }]);
    await expect(recordedSessionFailure(dir, 'testing')).resolves.toContain('no result message');
  });

  it('fails when the fixture cannot be read rather than passing by default', async () => {
    await expect(recordedSessionFailure(join(dir, 'absent'), 'testing')).resolves.toContain('could not be read');
  });

  it('skips malformed lines rather than treating the whole stream as unreadable', async () => {
    await writeFile(
      join(dir, 'messages.ndjson'),
      'not json\n' +
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          structured_output: { dimension_results: [{ capability_key: 'api:notes:list-notes' }] },
        }) +
        '\n',
      'utf8',
    );
    await expect(recordedSessionFailure(dir, 'testing')).resolves.toBeUndefined();
  });

  it('agrees with a real committed fixture, so the parser matches the recorded shape', async () => {
    const committed = fileURLToPath(new URL('../../fixtures/pipeline/target-api/testing', import.meta.url));
    await expect(recordedSessionFailure(committed, 'testing')).resolves.toBeUndefined();
  });

  // A session can die without the provider ever saying so. `subtype: "success"`
  // reports how the conversation ended, not whether it measured anything, and
  // the two came apart on a real recording: target-api-post-rule/run-4 ran 43
  // turns, cost $0.85, reported success, and returned `dimension_results: []`
  // for a batch of 13 capabilities. The liveness checks above all passed it, so
  // it entered the corpus and every re-record pass skipped it as healthy.
  it('fails a testing session that reported success while measuring nothing', async () => {
    await write([
      { type: 'system', subtype: 'init' },
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 43,
        structured_output: { dimension_results: [], findings: [] },
      },
    ]);
    const failure = await recordedSessionFailure(dir, 'testing');
    expect(failure).toContain('measured no dimension');
    expect(failure).toContain('43 turn(s)');
  });

  it('fails a testing session whose structured output is missing entirely', async () => {
    await write([{ type: 'result', subtype: 'success', is_error: false, num_turns: 12 }]);
    await expect(recordedSessionFailure(dir, 'testing')).resolves.toContain('measured no dimension');
  });

  it('fails a comprehension session that enumerated nothing', async () => {
    await write([
      { type: 'result', subtype: 'success', is_error: false, num_turns: 6, structured_output: { capabilities: [] } },
    ]);
    await expect(recordedSessionFailure(dir, 'comprehension')).resolves.toContain('enumerated no capability');
  });

  // The counterpart, and the reason this check is phase-specific rather than a
  // single "structured output must be non-empty" rule. A comprehension run whose
  // final Capability Map serialises empty is not a failed run if it announced
  // capabilities as CAPABILITY_FOUND checkpoints along the way -- phases/
  // comprehension-reconcile.ts rebuilds the map from exactly those, and the run
  // proceeds. target-web-post-rule/run-3 is that fixture: 0 serialised, 28
  // announced, 56 dimensions tested. A guard that read only the serialisation
  // would condemn the artifact the product exists to repair.
  it('passes a comprehension session whose map serialised empty but whose checkpoints did not', async () => {
    await write([
      {
        type: 'assistant',
        message: {
          content: [
            {
              type: 'text',
              text:
                'CAPABILITY_FOUND: {"capability_key":"web:notes:list-notes","name":"List notes","surface":"web","criticality":"high","entry_points":["/notes"],"intended_behavior":"It does what its name says.","acceptance_criteria":["The page renders without error."]}\n' +
                'CAPABILITY_FOUND: {"capability_key":"web:notes:create-note","name":"Create note","surface":"web","criticality":"high","entry_points":["/notes/new"],"intended_behavior":"It does what its name says.","acceptance_criteria":["The page renders without error."]}',
            },
          ],
        },
      },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 8, structured_output: { capabilities: [] } },
    ]);
    await expect(recordedSessionFailure(dir, 'comprehension')).resolves.toBeUndefined();
  });

  it('agrees with the real fixture whose map serialised empty and whose checkpoints did not', async () => {
    const committed = fileURLToPath(
      new URL('../../fixtures/pipeline/target-web-post-rule/run-3/comprehension', import.meta.url),
    );
    await expect(recordedSessionFailure(committed, 'comprehension')).resolves.toBeUndefined();
  });
});
