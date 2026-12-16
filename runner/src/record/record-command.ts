import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { CommandSpec } from '../cli/types.js';
import { loadEnvConfig, requireActiveModelApiKey } from '../config/env.js';
import type { EnvConfig } from '../config/env.js';
import { UsageError } from '../errors.js';
import { AuditLog } from '../sdk/client.js';
import type { SDKMessage } from '../sdk/protocol.js';
import type { SdkClient } from '../sdk/client.js';
import { createGeminiSdkClient } from '../sdk/gemini/client.js';
import { loadBundle } from '../skills.js';
import { LocalPathRepoSource } from '../repo/local-path.js';
import type { RepoSource } from '../repo/types.js';
import { createEnvironmentProvider } from '../env/registry.js';
import type { EnvironmentProvider, ProvisioningFailure, TargetEnv } from '../env/types.js';
import { extractCheckpointCapabilities, runComprehensionPhase } from '../phases/comprehension.js';
import type { ComprehensionPhaseResult } from '../phases/comprehension.js';
import { runTestingPhase } from '../phases/testing.js';
import type { TestingPhaseResult } from '../phases/testing.js';
import { createRecordingSdkClient } from './recording-sdk-client.js';
import { EvidenceRecorder } from '../evidence/recorder.js';
import type { SessionAuthorization } from '../tools/http-capture.js';

/**
 * `runner record` — regenerates a fixture from an explicit live model run.
 * Never invoked by tests or CI (see `make record` in the root Makefile);
 * spends real API credit and requires the credential for whichever provider
 * `RUNNER_MODEL_PROVIDER` selects (`GEMINI_API_KEY` by default).
 *
 * Unlike an earlier version of this command, this one drives the *actual*
 * phase pipeline against `--project` — `runComprehensionPhase` then, when a
 * target environment is configured, `runTestingPhase` (`phases/comprehension.ts`,
 * `phases/testing.ts` — the same functions `pipeline.ts`'s `runPipeline`
 * dispatches), each bound to its own real `structuredOutputSchema`. A bare
 * `client.run(prompt)` call with no phase and no schema is not a recording
 * of this platform's pipeline; it is an arbitrary prompt/response pair.
 *
 * Each phase's `sdkClient.run()` call is wrapped, individually, by
 * `createRecordingSdkClient` (`recording-sdk-client.ts`), which records the
 * live `SDKMessage` stream to its own fixture directory via `recordQuery`
 * (`recorder.ts`) — `<fixturesDir>/pipeline/<fixture>/comprehension/` and
 * `<fixturesDir>/pipeline/<fixture>/testing/`, the single convention
 * `record/fixture-project.ts` prefers when resolving fixtures for replay
 * (its legacy `<fixturesDir>/comprehension/<fixture>/` and
 * `<fixturesDir>/testing/<fixture>/` fallbacks exist only so fixtures
 * committed before this convention landed keep replaying — this command
 * never writes there). Secrets are redacted before write exactly as
 * `recordQuery` has always done (docs/CONVENTIONS.md hard invariant 8).
 *
 * The testing phase only records when a target environment is configured
 * (`TARGET_BASE_URL` + attestation env vars — the same knobs `runner run`
 * reads, see `cli/commands/run-command.ts`): testing needs somewhere real
 * to test against, and recording one against a `provisioning_failed`
 * target would just capture "every capability blocked," not a real
 * testing session. `runner record --project <path> --fixture <id>` with
 * no target configured still records comprehension and exits 0.
 */
export const recordCommand: CommandSpec = {
  name: 'record',
  summary: 'Capture a new fixture from a live model run (spends API credit; never run in CI).',
  flags: [
    {
      name: 'project',
      alias: 'p',
      description: 'Path to the checked-out project to run against (mounted read-only)',
      required: true,
      valuePlaceholder: '<path>',
    },
    {
      name: 'fixture',
      alias: 'f',
      description: 'Fixture id to write under fixtures/pipeline/<id>/comprehension and fixtures/pipeline/<id>/testing, e.g. "target-api"',
      required: true,
      valuePlaceholder: '<id>',
    },
    {
      name: 'run-id',
      description: 'Run identifier to stamp into the fixture (defaults to the fixture id)',
      valuePlaceholder: '<id>',
    },
    {
      name: 'max-budget-usd',
      description: 'Per-phase cost ceiling in USD passed to query() for both phases (default: each phase\'s own default)',
      valuePlaceholder: '<usd>',
    },
    {
      name: 'max-turns',
      description: 'Per-phase loop ceiling passed to query() for both phases (default: each phase\'s own default)',
      valuePlaceholder: '<n>',
    },
  ],
  handler: async (parsed) => {
    const project = parsed.values.project as string;
    const fixtureId = parsed.values.fixture as string;
    const runId = (parsed.values['run-id'] as string | undefined) ?? fixtureId;
    const maxBudgetUsdRaw = parsed.values['max-budget-usd'] as string | undefined;
    const maxTurnsRaw = parsed.values['max-turns'] as string | undefined;

    try {
      const info = await stat(project);
      if (!info.isDirectory()) {
        throw new UsageError(`--project "${project}" is not a directory.`);
      }
    } catch (error) {
      if (error instanceof UsageError) {
        throw error;
      }
      throw new UsageError(`--project "${project}" does not exist or is not readable.`);
    }

    let maxBudgetUsd: number | undefined;
    if (maxBudgetUsdRaw !== undefined) {
      maxBudgetUsd = Number(maxBudgetUsdRaw);
      if (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0) {
        throw new UsageError(`--max-budget-usd must be a positive number; got "${maxBudgetUsdRaw}".`);
      }
    }
    let maxTurns: number | undefined;
    if (maxTurnsRaw !== undefined) {
      maxTurns = Number(maxTurnsRaw);
      if (!Number.isInteger(maxTurns) || maxTurns <= 0) {
        throw new UsageError(`--max-turns must be a positive integer; got "${maxTurnsRaw}".`);
      }
    }

    const env = loadEnvConfig();
    const apiKey = requireActiveModelApiKey(env);
    const bundle = await loadBundle();

    const repoSource = new LocalPathRepoSource({ sourcePath: project });
    const auditLog = new AuditLog();
    // One runtime, so no selection to make. A fixture is a recording of a
    // provider's message stream, and recording through a runtime other than
    // the one live runs use would produce fixtures that replay a shape live
    // runs no longer emit — the replay suite would stay green while telling
    // you nothing about the runtime actually in use.
    const sdkClient = createGeminiSdkClient();
    const environmentProvider = buildEnvironmentProviderForRecord(env);

    console.log(
      `runner record: recording fixture "${fixtureId}" for project "${project}" ` +
        `via the ${env.modelProvider} runtime (run_id=${runId}` +
        `${
          environmentProvider !== undefined
            ? `, target=${env.targetBaseUrl ?? ''}`
            : ', no TARGET_BASE_URL configured — the testing phase will not be recorded'
        }).`,
    );

    const result = await runRecordCommand({
      repoSource,
      sdkClient,
      auditLog,
      fixturesDir: env.fixturesDir,
      fixtureId,
      project,
      runId,
      bundleVersion: bundle.version,
      knownSecrets: [apiKey],
      environmentProvider,
      comprehensionMaxBudgetUsd: maxBudgetUsd,
      comprehensionMaxTurns: maxTurns,
      testingMaxBudgetUsd: maxBudgetUsd,
      testingMaxTurns: maxTurns,
      apiKey,
    });

    console.log(
      `runner record: comprehension recorded ${String(result.comprehension.message_count)} message(s) ` +
        `(status=${result.comprehension.status}) to "${result.comprehensionFixtureDir}".`,
    );
    if (result.testing !== undefined && result.testingFixtureDir !== undefined) {
      console.log(
        `runner record: testing recorded ${String(result.testing.message_count)} message(s) ` +
          `(status=${result.testing.status}) to "${result.testingFixtureDir}".`,
      );
    } else if (result.targetEnvFailure !== undefined) {
      // A target *was* configured and never came up. That is a failed
      // recording, not a degraded one: `runner record` exists to produce a
      // fixture pair, and exiting 0 here reports a comprehension-only
      // directory as success. Recording a corpus is a loop of these — a
      // silent 0 turns one misconfigured base URL into N paid runs that
      // each look fine and none of which can be scored.
      //
      // `runRecordCommand` itself still degrades rather than throws (a live
      // pipeline run must reach hand-off with its capabilities marked
      // blocked); the exit code is this command's judgement, not the
      // phase's.
      const failure = result.targetEnvFailure;
      console.error(
        `runner record: testing phase was not recorded — provisioning failed ` +
          `(reason=${failure.reason}): ${failure.message}`,
      );
      for (const check of failure.readinessChecks) {
        console.error(`runner record:   readiness check ${check.kind}: ${check.ok ? 'ok' : 'FAILED'} — ${check.detail}`);
      }
      return 1;
    } else {
      console.log(`runner record: testing phase was not recorded (target_env_status=${result.targetEnvStatus}).`);
    }

    const failedPhases: string[] = [];
    for (const [phase, dir] of [
      ['comprehension', result.comprehensionFixtureDir],
      ['testing', result.testingFixtureDir],
    ] as const) {
      if (dir === undefined) continue;
      const failure = await recordedSessionFailure(dir, phase);
      if (failure !== undefined) {
        console.error(`runner record: ${phase} session did not succeed — ${failure}`);
        failedPhases.push(phase);
      }
    }
    if (failedPhases.length > 0) {
      console.error(
        `runner record: fixture "${fixtureId}" was written but ${failedPhases.join(' and ')} did not complete. ` +
          'Re-record before committing it.',
      );
      return 1;
    }

    return 0;
  },
};

/**
 * Reads back the fixture this command just wrote and reports why its
 * session failed, or `undefined` if it succeeded.
 *
 * The exit code is this command's judgement, not the phase's — the same
 * split the `targetEnvFailure` branch above makes, and for the same reason.
 * `runRecordCommand` degrades rather than throws when a session dies
 * mid-stream: the pipeline recovers what it can from checkpoints and
 * reaches hand-off with the phase marked degraded, which is correct
 * behaviour for a live run. It is not correct behaviour for `record`,
 * whose whole output is a fixture other measurements are computed from.
 *
 * This was not hypothetical. Recording one 15-run corpus, four sessions
 * died on Gemini 503/429 capacity errors after exhausting their retries —
 * at turns 71, 49, 21 and 11 — and every one of them exited 0 and left a
 * fixture behind that replays to a run with no findings. A repeat-run
 * group holding those measures the model provider's availability, not this
 * product's reproducibility, and nothing in the corpus said so.
 *
 * Read from disk rather than from the phase result because the SDK's own
 * `result` message is the authority on whether the session ended cleanly,
 * and `recordQuery` has already written it verbatim by this point.
 */
/** Which phase's fixture is being judged — the two have different notions of "measured nothing". */
export type RecordedPhase = 'comprehension' | 'testing';

export async function recordedSessionFailure(
  fixtureDir: string,
  phase: RecordedPhase,
): Promise<string | undefined> {
  let raw: string;
  try {
    raw = await readFile(join(fixtureDir, 'messages.ndjson'), 'utf8');
  } catch (cause) {
    return `its messages.ndjson could not be read (${String(cause)})`;
  }
  const messages: SDKMessage[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      messages.push(JSON.parse(trimmed) as SDKMessage);
    } catch {
      continue;
    }
  }
  for (const message of messages) {
    if (typeof message !== 'object' || message === null) continue;
    const record = message as unknown as Record<string, unknown>;
    if (record.type !== 'result') continue;
    if (record.is_error === true || record.subtype !== 'success') {
      const detail = typeof record.result === 'string' && record.result.length > 0 ? record.result : '(no detail)';
      return `the session reported subtype "${String(record.subtype)}" after ${String(record.num_turns)} turn(s): ${detail}`;
    }
    return measurementFailure(phase, record, messages);
  }
  return 'its recorded stream carries no result message';
}

/**
 * Reports why a session that ended cleanly nonetheless measured nothing.
 *
 * `subtype: "success"` describes how the conversation ended, not whether it
 * produced a result, and the two come apart: a recording of this repository's
 * own `target-api-post-rule/run-4` ran 43 turns, cost $0.85, reported success,
 * and returned `dimension_results: []` for a batch of 13 capabilities. Every
 * liveness check above passed it, so it entered the corpus and each re-record
 * pass then skipped it as healthy. An empty measurement reported as a
 * completed one is the failure mode this guard exists to catch, not a variant
 * of it.
 *
 * The check is deliberately phase-specific rather than a single "structured
 * output must be non-empty" rule, because the two phases are not symmetric.
 * Comprehension has a repair path: `phases/comprehension-reconcile.ts` rebuilds
 * an empty Capability Map from the run's own `CAPABILITY_FOUND:` checkpoints
 * and the pipeline proceeds, which is exactly what happened to
 * `target-web-post-rule/run-3` (0 serialised, 28 announced, 56 dimensions
 * subsequently tested). So comprehension is judged on the reconciled map — the
 * serialised list OR the checkpoint stream — using the same extractor the
 * pipeline itself calls, never on the raw serialisation alone. Testing has no
 * second source; nothing can reconstruct a dimension result that was never
 * produced, so an empty one there is a genuine failure.
 */
function measurementFailure(
  phase: RecordedPhase,
  result: Record<string, unknown>,
  messages: readonly SDKMessage[],
): string | undefined {
  const structured = (
    typeof result.structured_output === 'object' && result.structured_output !== null
      ? result.structured_output
      : {}
  ) as Record<string, unknown>;
  const turns = `after ${String(result.num_turns)} turn(s)`;
  if (phase === 'testing') {
    const dimensions = Array.isArray(structured.dimension_results) ? structured.dimension_results : [];
    if (dimensions.length === 0) {
      return `the session reported success but measured no dimension of any capability ${turns}`;
    }
    return undefined;
  }
  const serialized = Array.isArray(structured.capabilities) ? structured.capabilities : [];
  if (serialized.length > 0) return undefined;
  const announced = extractCheckpointCapabilities(messages, new Date(0).toISOString(), []);
  if (announced.length > 0) return undefined;
  return `the session reported success but enumerated no capability ${turns}, and announced none as a CAPABILITY_FOUND checkpoint either`;
}

/**
 * Builds the Mode B `EnvironmentProvider` the testing phase records
 * against, from `TARGET_BASE_URL`/`TARGET_ATTESTATION_*` — the same env
 * vars `cli/commands/run-command.ts`'s `buildEnvironmentProvider` reads.
 * Returns `undefined` when `TARGET_BASE_URL` is unset, in which case
 * `runRecordCommand` records comprehension only.
 */
function buildEnvironmentProviderForRecord(env: EnvConfig): EnvironmentProvider | undefined {
  if (env.targetBaseUrl === undefined || env.targetBaseUrl.trim().length === 0) {
    return undefined;
  }
  if (env.targetAttestationSignedBy === undefined || env.targetAttestationSignedAt === undefined) {
    console.log(
      `runner record: TARGET_BASE_URL is set ("${env.targetBaseUrl}") but TARGET_ATTESTATION_SIGNED_BY/` +
        'TARGET_ATTESTATION_SIGNED_AT is not — provisioning will report invalid_configuration and the testing phase ' +
        'will not be recorded.',
    );
  }
  return createEnvironmentProvider({
    kind: 'mode-b',
    baseUrl: env.targetBaseUrl,
    attestation: {
      signedBy: env.targetAttestationSignedBy ?? '',
      signedAt: env.targetAttestationSignedAt ?? '',
      statement: env.targetAttestationStatement ?? '',
    },
  });
}

// ---------------------------------------------------------------------------
// Testable core — no CLI parsing, no process env reads. `record-command.test.ts`
// calls this directly with a stubbed `SdkClient` and an in-memory
// `EnvironmentProvider`, so the acceptance criteria ("a comprehension and a
// testing dispatch occur, each with a real structuredOutputSchema") are
// asserted with no network call and no live model call.
// ---------------------------------------------------------------------------

export interface RecordCommandConfig {
  readonly repoSource: RepoSource;
  /** Injected so no test makes a live model call (docs/CONVENTIONS.md "Testing"). */
  readonly sdkClient: SdkClient;
  readonly auditLog: AuditLog;
  /** Base fixtures directory (`RUNNER_FIXTURES_DIR`, default "fixtures"). */
  readonly fixturesDir: string;
  /** Fixture id — directory name under `fixturesDir/pipeline/<id>/comprehension` and `fixturesDir/pipeline/<id>/testing`. */
  readonly fixtureId: string;
  /** Path to the project the run is recorded against, stamped into every fixture's `meta.json`. */
  readonly project: string;
  readonly runId: string;
  /** skills/bundle.json's bundle_version at record time. */
  readonly bundleVersion: string;
  readonly knownSecrets?: readonly string[];
  /** Resolves the testing phase's target. `undefined` records comprehension only. */
  readonly environmentProvider?: EnvironmentProvider;
  readonly comprehensionMaxBudgetUsd?: number;
  readonly comprehensionMaxTurns?: number;
  readonly comprehensionTimeoutMs?: number;
  readonly testingMaxBudgetUsd?: number;
  readonly testingMaxTurns?: number;
  readonly testingTimeoutMs?: number;
  /** Provider-neutral model credential — see `RunnerQueryConfig.apiKey`. */
  readonly apiKey?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly systemPromptDir?: string;
}

export interface RecordCommandResult {
  readonly comprehension: ComprehensionPhaseResult;
  readonly comprehensionFixtureDir: string;
  /** `undefined` iff the testing phase was not recorded (no environment provider, or provisioning failed). */
  readonly testing: TestingPhaseResult | undefined;
  readonly testingFixtureDir: string | undefined;
  readonly targetEnvStatus: TargetEnv['status'] | 'not_configured';
  /**
   * Why provisioning failed, when it did — the reason code, the message and
   * every readiness check attempted.
   *
   * `targetEnvStatus` alone says only `provisioning_failed`, which is the
   * least useful half of what the provider computed. A recording that skips
   * testing because the base URL 404s and one that skips it because DNS never
   * resolved are the same status and completely different fixes, and the
   * caller cannot tell them apart without this. `undefined` whenever
   * provisioning did not fail.
   */
  readonly targetEnvFailure?: ProvisioningFailure;
}

/**
 * Drives comprehension then (when `config.environmentProvider` resolves a
 * ready target) testing, recording each phase's live `SDKMessage` stream to
 * its own fixture directory. Never throws for a provisioning failure —
 * that is recorded as `targetEnvStatus` and the testing phase is simply not
 * recorded, exactly as a real pipeline run would degrade rather than fail.
 */
export async function runRecordCommand(config: RecordCommandConfig): Promise<RecordCommandResult> {
  await config.repoSource.prepare();

  const comprehensionFixtureDir = join(config.fixturesDir, 'pipeline', config.fixtureId, 'comprehension');
  const comprehensionClient = createRecordingSdkClient(config.sdkClient, {
    fixtureDir: comprehensionFixtureDir,
    fixtureId: `${config.fixtureId}-comprehension`,
    project: config.project,
    runId: `${config.runId}-comprehension`,
    bundleVersion: config.bundleVersion,
    knownSecrets: config.knownSecrets,
  });

  const comprehension = await runComprehensionPhase({
    repoSource: config.repoSource,
    sdkClient: comprehensionClient,
    auditLog: config.auditLog,
    maxBudgetUsd: config.comprehensionMaxBudgetUsd,
    maxTurns: config.comprehensionMaxTurns,
    timeoutMs: config.comprehensionTimeoutMs,
    apiKey: config.apiKey,
    env: config.env,
    systemPromptDir: config.systemPromptDir,
  });

  if (config.environmentProvider === undefined) {
    return {
      comprehension,
      comprehensionFixtureDir,
      testing: undefined,
      testingFixtureDir: undefined,
      targetEnvStatus: 'not_configured',
    };
  }

  const targetEnv = await config.environmentProvider.provision();
  try {
    if (targetEnv.status !== 'ready') {
      return {
        comprehension,
        comprehensionFixtureDir,
        testing: undefined,
        testingFixtureDir: undefined,
        targetEnvStatus: targetEnv.status,
        targetEnvFailure: targetEnv,
      };
    }

    const testingFixtureDir = join(config.fixturesDir, 'pipeline', config.fixtureId, 'testing');

    // Built before the client, because the client needs to read it: see the
    // `capturedEvidence` thunk below.
    const evidenceRecorder = new EvidenceRecorder(config.knownSecrets ?? []);

    const testingClient = createRecordingSdkClient(config.sdkClient, {
      fixtureDir: testingFixtureDir,
      fixtureId: config.fixtureId,
      project: config.project,
      runId: `${config.runId}-testing`,
      bundleVersion: config.bundleVersion,
      knownSecrets: config.knownSecrets,
      // Read once the session's stream has drained, so it holds everything
      // the tools captured while the model was working.
      capturedEvidence: () => evidenceRecorder.all(),
    });

    // The recorder is what turns the target-facing tools on. `runTestingPhase`
    // gates `http_request` and the browser on `config.recorder !== undefined`,
    // and this command never passed one — so every fixture ever recorded,
    // under either provider, captured a session whose only tools were
    // Read/Glob/Grep/Bash. `mcp_servers: []` in every committed testing
    // fixture is that defect, on disk.
    //
    // The consequence is worse than a thin recording. A testing session with
    // no way to reach the target cannot exercise a single capability, so it
    // emits no dimension_results and no findings and still terminates
    // `success` — the phase reports completed, and the fixture looks like a
    // product with nothing wrong rather than a session that tested nothing.
    //
    // The recorder's artifacts used to be discarded here, on the reasoning
    // that what is captured is the message stream and an evidence_id in it
    // only has to be well-formed and stable, not resolvable. That reasoning
    // was wrong about which claim a fixture makes.
    //
    // Replay does not execute tools, so a replayed run's recorder is empty by
    // construction. Every finding in every replayed hand-off therefore
    // reconciled to `captured: false`, and every golden hand-off in this
    // repository carries `evidence: []` — across 36 recorded runs, 185 cited
    // refs, and not one resolvable artifact. That is not what those runs did;
    // it is what survived being recorded. The consequence is that the
    // capture -> persist -> serve path, which is the platform's entire claim
    // that its findings rest on artifacts, has never been exercised by a
    // single test that replays a real run.
    //
    // So the artifacts are written beside the stream (`evidence.json`) and
    // seeded back into the recorder on replay. `knownSecrets` still carries
    // the model credential so a screenshot of a page displaying it is masked
    // before encoding (hard invariant 8) — and because that redaction happens
    // before the digest, the persisted bytes still hash to their own id.

    const testing = await runTestingPhase({
      capabilityMap: comprehension.capability_map,
      targetEnv,
      recorder: evidenceRecorder,
      ...(config.knownSecrets === undefined ? {} : { knownSecrets: config.knownSecrets }),
      ...((): { session?: SessionAuthorization } => {
        const session = config.environmentProvider?.session?.();
        return session === undefined ? {} : { session };
      })(),
      repoSource: config.repoSource,
      sdkClient: testingClient,
      auditLog: config.auditLog,
      maxBudgetUsd: config.testingMaxBudgetUsd,
      maxTurns: config.testingMaxTurns,
      timeoutMs: config.testingTimeoutMs,
      apiKey: config.apiKey,
      env: config.env,
      systemPromptDir: config.systemPromptDir,
    });

    return { comprehension, comprehensionFixtureDir, testing, testingFixtureDir, targetEnvStatus: 'ready' };
  } finally {
    await config.environmentProvider.teardown();
  }
}
