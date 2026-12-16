import { LocalProcessSandbox } from '../../sandbox/local-process.js';
import { Buffer } from 'node:buffer';
import { stat } from 'node:fs/promises';
import { activeModelApiKey, loadEnvConfig } from '../../config/env.js';
import { ConfigError, UsageError } from '../../errors.js';
import type { CommandSpec } from '../types.js';
import { runPipeline } from '../../pipeline.js';
import type { EventSink, HandoffPayload, PipelineEventInput } from '../../pipeline.js';
import { AuditLog } from '../../sdk/client.js';
import type { SdkClient } from '../../sdk/client.js';
import { createGeminiSdkClient } from '../../sdk/gemini/client.js';
import { createRepoSource } from '../../repo/registry.js';
import type { RepoSource } from '../../repo/types.js';
import { createFixtureSdkClient } from '../../record/fixture-sdk-client.js';
import { resolveProjectReplayFixtures } from '../../record/fixture-project.js';
import { readFixture } from '../../record/fixture.js';
import { EvidenceRecorder } from '../../evidence/recorder.js';
import { ResultsTransportClient } from '../../transport/results-client.js';
import { EventTransportClient } from '../../transport/client.js';
import { HMACHTTP } from '../../transport/hmac-http.js';
import { createEnvironmentProvider } from '../../env/registry.js';
import { createModelOnboardingAgent } from '../../env/onboarding.js';
import { mustRedactBeforeWrite } from '../../redact/redact.js';
import { reidentifyEvidence, reidentifyNote, remapCitations } from '../../evidence/reidentify.js';
import type { EnvironmentProvider } from '../../env/types.js';
import type { ModeBCredentials } from '../../env/readiness.js';
import type { MailboxReader } from '../../env/mailbox.js';
import { AgentDraftMailbox } from '../../env/mailbox.js';

/**
 * Resolves `--project`/`--repo-kind` into a `RepoSource`, without preparing
 * it (the pipeline's intake phase calls `prepare()` — see pipeline.ts).
 *
 * `repoKind` uses the dispatcher wire vocabulary (`"local_path"`, `"url"`,
 * or `"snapshot"`) rather than `runner/src/repo/types.ts`'s corresponding
 * `RepoSourceKind` values. This is the one place that translates it to the
 * `RepoSource` registry.
 *
 * `repoKind === 'url'` builds a `shallow-clone` source: `project` is a
 * `git clone`-able URL (`https://...`, `ssh://...`, or a `file://...` remote
 * in tests), never stat()'d as a local directory — there is nothing on this
 * host to stat before the clone runs.
 * `repoKind === 'snapshot'` builds the control-plane snapshot source: project
 * is the run id used in the authenticated source endpoint, never a local
 * directory. Anything else builds a `local-path` source exactly as before.
 */
export function resolveRepoSource(project: string, repoKind: string | undefined): RepoSource {
  if (repoKind === 'url') {
    return createRepoSource({ kind: 'shallow-clone', url: project });
  }
  if (repoKind === 'snapshot') {
    return createRepoSource({ kind: 'snapshot', runId: project });
  }
  return createRepoSource({ kind: 'local-path', sourcePath: project });
}

/**
 * The per-phase ceilings one run's `--max-budget-usd`, `--max-turns`, and
 * `--timebox-minutes` become.
 *
 * Each model-driven phase gets the *whole* run ceiling rather than a share of
 * it, because the phases are sequential and a run that spends its budget in
 * comprehension should fail comprehension's own ceiling, not silently shorten
 * testing's. `pipeline.ts`'s `BudgetGovernor` is what stops a run from
 * spending the whole ceiling twice: it records each phase's `total_cost_usd`
 * as the phase returns and refuses to dispatch a further testing batch once
 * cumulative spend has reached 80% of the run budget — which degrades to
 * `blocked (budget)` capabilities rather than killing the run (PRD FR-8.2).
 *
 * Budget is the ceiling this used to drop on the floor. Turns and timeouts
 * were already forwarded per-phase; `comprehensionMaxBudgetUsd` and
 * `testingMaxBudgetUsd` were left unset, so `runComprehensionPhase` and
 * `runTestingPhase` each fell back to their own module-level default ($3 and
 * $8) and the budget the run was actually dispatched with reached only the
 * governor — never the `maxBudgetUsd` handed to the SDK, which is what does
 * the stopping. The two were decoupled in both directions: a run dispatched
 * at $8 gave comprehension $3, and a run dispatched at $2 let testing spend
 * $8.
 *
 * The first direction is the damaging one. The SDK's budget stop is not a
 * transient error, so `withTransientRetry` does not retry it: hitting it
 * throws out of comprehension, leaves the capability map empty, and fails the
 * entire run at pipeline.ts's "produced no capabilities" guard — no
 * capability map, no findings, no report, and nothing in the timeline naming
 * a budget as the cause.
 */
export function phaseCeilings(config: {
  readonly maxBudgetUsd: number;
  readonly maxTurns?: number;
  readonly timeboxMinutes?: number;
}): {
  readonly comprehensionMaxBudgetUsd: number;
  readonly testingMaxBudgetUsd: number;
  readonly comprehensionMaxTurns: number | undefined;
  readonly testingMaxTurns: number | undefined;
  readonly comprehensionTimeoutMs: number | undefined;
  readonly testingTimeoutMs: number | undefined;
  readonly assessmentPhaseTimeoutMs: number | undefined;
} {
  const phaseTimeoutMs = config.timeboxMinutes === undefined ? undefined : config.timeboxMinutes * 60_000;
  return {
    comprehensionMaxBudgetUsd: config.maxBudgetUsd,
    testingMaxBudgetUsd: config.maxBudgetUsd,
    comprehensionMaxTurns: config.maxTurns,
    testingMaxTurns: config.maxTurns,
    comprehensionTimeoutMs: phaseTimeoutMs,
    testingTimeoutMs: phaseTimeoutMs,
    // The third phase that drives the target, and until now the only one this
    // function did not reach. Its producers fell back to flat constants sized
    // for a much smaller scope, so `--timebox-minutes 90` bounded comprehension
    // and testing and left assessment on 600s: example-math run 840d9a82 gave the
    // testing phase 5400s for 95 capabilities, which it used 2083s of, and gave
    // three of five assessment producers 600s for the same 95, all three of
    // which published nothing.
    //
    // Sent as a phase total rather than as `timeoutMs`, which pins every
    // dimension to one number and would flatten D5's measured 2x. See
    // `assessmentTimeboxes`.
    assessmentPhaseTimeoutMs: phaseTimeoutMs,
  };
}

/**
 * `runner run --project <path> --run-id <id>` — executes the phase pipeline
 * (`pipeline.ts`'s `runPipeline`: intake -> comprehension -> provisioning ->
 * recall -> testing -> hand-off; §8.4 of docs/PRD.md) against a checked-out
 * project and posts the signed hand-off to the control plane.
 *
 * **Replay mode.** Whenever the active provider's model credential is not set
 * — `GEMINI_API_KEY`, per `config/env.ts`'s `activeModelApiKey` — or `--replay`
 * is passed explicitly — this command drives `runPipeline` with an
 * `SdkClient` backed by recorded fixtures (`record/fixture-sdk-client.ts`)
 * instead of a live model call, resolved by the project directory's own
 * basename (`record/fixture-project.ts`; see `fixtures/pipeline/target-api/comprehension/`
 * for the shipped `samples/target-api` fixture's comprehension phase, and
 * `fixtures/testing/target-api/` — the legacy layout `runner record` no
 * longer writes but `fixture-project.ts` still falls back to — for its
 * testing phase). This is a first-class execution mode, not a test-only shim: it
 * is how a run completes fully offline, with zero API spend, for CI and for
 * every sample target this platform ships (docs/CONVENTIONS.md "Testing":
 * "No test makes a live model call" — extended here to the CLI itself).
 * `--replay` with no matching fixture set for the project is a `UsageError`,
 * not a silent fallback to a live call.
 */
export const runCommand: CommandSpec = {
  name: 'run',
  summary: 'Execute the phase pipeline against a project.',
  flags: [
    {
      name: 'project',
      alias: 'p',
      description: 'Path to the checked-out project, a git URL with --repo-kind url, or source run id with --repo-kind snapshot',
      required: true,
      valuePlaceholder: '<path>',
    },
    {
      name: 'repo-kind',
      description: 'How to resolve --project: "local_path" (default), "url" (read-only shallow clone), or "snapshot" (authenticated control-plane archive)',
      valuePlaceholder: '<local_path|url|snapshot>',
    },
    {
      name: 'run-id',
      description: 'Run identifier assigned by the control plane',
      required: true,
      valuePlaceholder: '<id>',
    },
    {
      name: 'attempt',
      description:
        'Run attempt this process holds, from the control plane. Carried in every signed envelope; ' +
        'writes from a superseded attempt are rejected (issue #191). Omit to run unfenced.',
      valuePlaceholder: '<n>',
    },
    {
      name: 'max-budget-usd',
      description: 'Override the default per-run cost ceiling (RUNNER_MAX_BUDGET_USD)',
      valuePlaceholder: '<usd>',
    },
    {
      name: 'scope',
      description: 'Named scope preset limiting which capabilities are exercised (recorded on the run; scope-based capability filtering is a later task)',
      valuePlaceholder: '<preset>',
    },
    {
      name: 'max-turns',
      description: "Per-phase turn ceiling from the project's scope preset (PRD FR-8.1/FR-8.2)",
      valuePlaceholder: '<turns>',
    },
    {
      name: 'timebox-minutes',
      description: "Wall-clock timebox per phase from the project's scope preset (PRD NFR-1/NFR-2)",
      valuePlaceholder: '<minutes>',
    },
    {
      name: 'replay',
      description: 'Force fixture-replay mode (auto-enabled whenever GEMINI_API_KEY is unset). No network call to the model; no API spend.',
      isBoolean: true,
    },
  ],
  handler: async (parsed) => {
    const project = parsed.values.project as string;
    const repoKindRaw = parsed.values['repo-kind'] as string | undefined;
    const runId = parsed.values['run-id'] as string;
    const attemptRaw = parsed.values.attempt as string | undefined;
    const maxBudgetUsdRaw = parsed.values['max-budget-usd'] as string | undefined;
    const scope = parsed.values.scope as string | undefined;
    const maxTurnsRaw = parsed.values['max-turns'] as string | undefined;
    const timeboxMinutesRaw = parsed.values['timebox-minutes'] as string | undefined;
    const forceReplay = parsed.values.replay === true;

    // Built before any validation below runs, so a `run_failed` event can
    // be reported for *every* unrecoverable pre-pipeline failure — a bad
    // --project, an empty --run-id, an invalid --max-budget-usd, or a
    // replay mode with no matching fixture — not only ones that happen to
    // occur after `runPipeline` starts (docs/CONVENTIONS.md: an
    // API-created run whose clone or arg validation fails must not be left
    // "running" with an empty timeline).
    const env = loadEnvConfig();
    // Parsed before the validation block below because buildEventSink, which
    // needs it, is built before that block too. A malformed value is caught
    // there rather than here, so the failure travels the normal reporting
    // path instead of throwing past it.
    const attempt = parseAttempt(attemptRaw);
    const { eventSink, flushEvents, closeEvents } = buildEventSink(env, runId, attempt);

    // Declared out here, not inside the try, because the catch below is the
    // only place they are read and a `const` in the try body is not in scope
    // there. A run that fails never posts a hand-off, and the hand-off is
    // the only other thing that publishes what a run spent — so without
    // these a run that burned its whole comprehension ceiling and then died
    // reports no spend at all.
    let budgetSpentUsd = 0;
    let budgetMaxUsd: number | undefined;

    try {
      if (repoKindRaw !== undefined && repoKindRaw !== 'local_path' && repoKindRaw !== 'url' && repoKindRaw !== 'snapshot') {
        throw new UsageError(`--repo-kind must be "local_path", "url", or "snapshot"; got "${repoKindRaw}".`);
      }
      const isRemoteRepo = repoKindRaw === 'url' || repoKindRaw === 'snapshot';

      // A repo URL has nothing on this host to stat() — there is no local
      // directory yet, only something `resolveRepoSource`'s shallow-clone
      // source will `git clone --depth 1` on the pipeline's intake phase
      // (pipeline.ts calls `repoSource.prepare()`). A bad/unreachable URL
      // still surfaces during intake as a terminal run failure rather than
      // this command rejecting it up front. --project as a local directory keeps
      // exactly its previous eager validation, unchanged.
      if (!isRemoteRepo) {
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
      }

      // A malformed --attempt fails the run rather than quietly running
      // unfenced. Unfenced is not a graceful degradation here: for a run the
      // control plane has fenced, every event and the hand-off are rejected,
      // so the run executes to completion, spends its whole budget, and
      // delivers nothing — with no single failure to point at. Absent is
      // different and stays legal (a local run, or a dispatcher predating the
      // flag); it is a value that is present and wrong that has no good
      // reading.
      if (attemptRaw !== undefined && attempt === undefined) {
        throw new UsageError(`--attempt "${attemptRaw}" must be a positive integer.`);
      }
      if (runId.trim().length === 0) {
        throw new UsageError('--run-id must not be empty.');
      }

      let maxBudgetUsd: number | undefined;
      if (maxBudgetUsdRaw !== undefined) {
        maxBudgetUsd = Number(maxBudgetUsdRaw);
        if (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0) {
          throw new UsageError(`--max-budget-usd must be a positive number; got "${maxBudgetUsdRaw}".`);
        }
      }

      const maxTurns = parsePositiveInteger(maxTurnsRaw, '--max-turns');
      const timeboxMinutes = parsePositiveInteger(timeboxMinutesRaw, '--timebox-minutes');

      const effectiveBudget = maxBudgetUsd ?? env.maxBudgetUsd;
      budgetMaxUsd = effectiveBudget;
      // One budget, one turn ceiling and one timebox arrive per run; see
      // `phaseCeilings` for why each phase gets the whole of each rather than
      // a share, and for what went wrong while budget was the one this did
      // not forward.
      const ceilings = phaseCeilings({ maxBudgetUsd: effectiveBudget, maxTurns, timeboxMinutes });
      // An empty string is not "set" — docker-compose.yml's runner service
      // declares the key variables explicitly (`${GEMINI_API_KEY:-}`,
      // defaulting to "") so they're documented, which means the value is ""
      // rather than genuinely absent whenever the operator hasn't set one.
      // `=== undefined` alone would read empty-string as "live mode
      // configured" and attempt a real model call with no credential.
      // `activeModelApiKey` folds that rule in, and resolves the key for
      // whichever provider this run is configured to use.
      const modelApiKey = activeModelApiKey(env);
      // A deployment that exists to test real products must never quietly
      // substitute a fixture for the model. Replay is selected by the *absence*
      // of a credential, so on the production path the two failure modes an
      // operator most wants to hear about — the key was never written to the
      // secret, or the dispatcher's allowlist dropped it before it reached
      // here — both look exactly like a healthy offline run: every phase
      // completes, the hand-off posts, the report scores. This is not
      // hypothetical; discernive-production/runner-runtime carried no
      // GEMINI_API_KEY at the time this guard was written, so the next deploy
      // would have replayed every customer run and reported it as tested.
      //
      // Checked before anything else in the handler so it costs a run nothing,
      // and refused for `--replay` too: on a deployment declaring it needs a
      // live model, an explicit replay flag is a mistake rather than an intent.
      if (env.requireLiveModel && (forceReplay || modelApiKey === undefined)) {
        throw new ConfigError(
          forceReplay
            ? 'RUNNER_REQUIRE_LIVE_MODEL is set, so --replay is refused: this deployment must drive a live model, ' +
              'and a replayed run would report fixture results as if the product had been tested.'
            : 'RUNNER_REQUIRE_LIVE_MODEL is set but GEMINI_API_KEY is unset or blank, so this run would have ' +
              'silently replayed recorded fixtures and reported them as a real result. Refusing instead. Check that ' +
              'the key is present in the runtime secret, and that it is named in the dispatcher allowlist ' +
              '(backend/internal/dispatch/exec_executor.go runnerEnvironment) — a key set in the cluster but absent ' +
              'from that allowlist never reaches the runner.',
        );
      }
      const replayMode = forceReplay || modelApiKey === undefined;

      const auditLog = new AuditLog();
      const repoSource = resolveRepoSource(project, repoKindRaw);
      // One sandbox for this run and no other (AR-1, ADR 0038). Everything
      // that executes repository-supplied code goes through it, and the
      // hand-off states which implementation it was -- `local-process`
      // isolates nothing, and the run says so rather than letting a reader
      // assume otherwise. Constructed alongside `repoSource` so the `finally`
      // below can tear both down whatever happens in between.
      const sandbox = new LocalProcessSandbox();

      try {
        // Client selection happens here and nowhere else. Both branches
        // satisfy the same `SdkClient` interface, so everything downstream —
        // the pipeline, both phases, the recorder — is unaware whether it is
        // driving a live runtime or a fixture. `mode` is read off the client
        // itself rather than a parallel flag, so the hand-off's `run_mode`
        // cannot disagree with what actually ran.
        const replay = replayMode ? await buildReplaySdkClient(project, env.fixturesDir) : undefined;
        const sdkClient = replay?.sdkClient ?? createGeminiSdkClient();

        const postResults = buildPostHandoff(env, runId, attempt);
        // Events are FIFO but asynchronous. Drain every phase event before
        // results make the run terminal so the API does not reject and lose
        // the diagnostic timeline after completion.
        const postHandoff = async (payload: HandoffPayload) => {
          await flushEvents();
          await postResults(reidentifyAfterRedaction(mustRedactBeforeWrite(payload, knownSecrets)));
        };
        const environmentProvider = buildEnvironmentProvider(env, eventSink, {
          sdkClient,
          auditLog,
          mountedRepoPath: () => repoSource.rootPath,
          apiKey: replayMode ? undefined : modelApiKey,
        });
        // FR-2.1: every injected value is a known secret from here on, so
        // anything the runner is about to send or persist has it replaced
        // even if a model echoed it back into a finding or a transcript.
        const knownSecrets = Object.values(env.injectedCredentials).filter((value) => value.length > 0);
        // The tenant's AgentDraft mailbox key/baseline URL are platform
        // integration configuration, not target test credentials. The mailbox
        // tool reads them from the full injected map, but the Bash/run_command
        // tool environment must never carry them into repository code.
        const toolEnv = toolEnvironment(env.injectedCredentials);

        console.log(
          `runner run: starting run "${runId}" against "${project}" (repo_kind=${repoKindRaw ?? 'local_path'}, ` +
            `max_budget_usd=${String(effectiveBudget)}${scope !== undefined ? `, scope="${scope}"` : ''}` +
            `${maxTurns !== undefined ? `, max_turns=${String(maxTurns)}` : ''}` +
            `${timeboxMinutes !== undefined ? `, timebox_minutes=${String(timeboxMinutes)}` : ''}, mode=${sdkClient.mode}` +
            `${environmentProvider !== undefined ? `, target=${env.targetBaseUrl}` : ''}).`,
        );

        const { handoff } = await runPipeline({
          runId,
          repoSource,
          sdkClient,
          // Only in replay, and only when the fixtures carried artifacts. A
          // live run builds its own recorder and captures for real.
          ...(replay?.recorder === undefined ? {} : { recorder: replay.recorder }),
          auditLog,
          eventSink,
          maxBudgetUsd: effectiveBudget,
          budgetEnforcement: env.budgetEnforcement,
          // FR-M3. Spread rather than assigned, so a run with no operator
          // artifact hands the phase no property at all — an empty string
          // downstream means "an artifact was supplied", not "none was".
          ...(env.mobileArtifactPath === undefined ? {} : { suppliedArtifactPath: env.mobileArtifactPath }),
          onSpendRecorded: (spentUsd) => {
            budgetSpentUsd = spentUsd;
          },
          // Until now `--scope` reached this process and went no further than
          // the log line below, so Quick and Standard tested exactly the same
          // capabilities — while the project screen sold Quick as "a fast pass
          // over the highest-signal capabilities". `scope.ts` is what makes
          // that sentence true; these three are also what the hand-off stamps
          // as the configuration the run actually enforced.
          scopePreset: scope,
          // The recording HTTP tool captures real response bytes, so the run's
          // injected credentials must be strippable from them before anything
          // is hashed or stored — a target that echoes an Authorization header
          // back in an error body would otherwise put it in durable storage.
          knownSecrets,
          sandbox,
          maxTurns,
          timeboxMinutes,
          ...ceilings,
          // The credential for whichever provider this run selected, already
          // blank-normalized. In replay mode this is `undefined` and nothing
          // reads it, which is the point: a replayed run must not be able to
          // reach a live API even if a key happens to be present.
          apiKey: replayMode ? undefined : modelApiKey,
          env: toolEnv,
          credentialNames: Object.keys(toolEnv),
          // Withheld in replay for the same reason `apiKey` is: a replayed
          // run must not be able to reach a live service even when the
          // credential happens to be present. A fixture that recorded an
          // `await_email` call replays the recorded result; one that did not
          // simply never offers the tool.
          ...(replayMode ? {} : (testingMailbox(env.injectedCredentials) ?? {})),
          postHandoff,
          environmentProvider,
        });

        console.log(
          `runner run: finished run "${runId}" — status=${handoff.status}, termination_reason=${handoff.termination_reason}, ` +
            `findings=${String(handoff.findings.length)}, capabilities=${String(handoff.capability_map.capabilities.length)}.`,
        );
      } finally {
        // Removes the checked-out working copy `resolveRepoSource` created
        // (a `local-path` copy or a `shallow-clone` clone) regardless of how
        // the run ended — success, a degraded phase, or an exception below.
        // Safe to call even when `prepare()` never ran (e.g. an early
        // `buildReplaySdkClient` failure below): `dispose()` is a no-op on
        // an unprepared source.
        await repoSource.dispose();
        // AR-9: teardown on every exit path -- success, a degraded phase, a
        // timeout, or the exception below. `destroy()` is required to be safe
        // on a sandbox that never executed anything, so this is unconditional
        // rather than guarded on whether the pipeline got that far.
        await sandbox.destroy();
      }

      await flushEvents();
      closeEvents();

      return 0;
    } catch (error) {
      // Everything caught here is a pre-pipeline failure, a fatal intake or
      // comprehension prerequisite failure, a rejected results hand-off, or
      // an unexpected pipeline abort. The run must not be left
      // stranded "running" with nothing explaining why: report it, then
      // reraise unchanged so run-cli.ts's existing UsageError/error
      // handling (message + exit code) is unaffected.
      const reason = error instanceof Error ? error.message : String(error);
      await reportRunFailed(eventSink, flushEvents, closeEvents, `runner run: ${reason}`, budgetSpentUsd, budgetMaxUsd);
      throw error;
    }
  },
};

/**
 * Parses an optional positive-integer CLI flag, rejecting anything else as
 * a usage error rather than silently falling back to "no ceiling" — a
 * mistyped `--max-turns` must not quietly produce an unbounded run.
 */
function parsePositiveInteger(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new UsageError(`${flag} must be a positive integer; got "${raw}".`);
  }
  return value;
}

/** Bounds how long `reportRunFailed` waits for the `run_failed` event to actually deliver before giving up and closing the transport (AC3) — long enough for a healthy control plane's first attempt (and typically its first retry) to land, short enough that a control plane which never responds cannot hang the CLI. */
const RUN_FAILED_FLUSH_TIMEOUT_MS = 1_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Reports an unrecoverable pre-pipeline (or pipeline-abort) failure as a
 * single `run_failed` event with a human-readable `reason`, then
 * unconditionally closes the event transport.
 *
 * Delivery is best-effort (this task's AC3): `flushEvents()` is raced
 * against a bounded timeout rather than awaited outright, because
 * `EventTransportClient` never gives up on a *retryable* delivery failure
 * (transport/client.ts's doc comment — it keeps rescheduling retry bursts
 * forever) and would otherwise hang this command indefinitely against a
 * dead or unreachable control plane. `closeEvents()` always runs
 * afterwards regardless of which side of the race won — it clears any
 * pending retry timer (`EventTransportClient.close()`), which is what lets
 * the process exit even though `index.ts` never calls `process.exit()`
 * directly. This function itself never throws: a failure to report the
 * failure must never mask the original error the caller is already about
 * to reraise.
 */
async function reportRunFailed(
  eventSink: EventSink,
  flushEvents: () => Promise<void>,
  closeEvents: () => void,
  reason: string,
  budgetSpentUsd: number,
  budgetMaxUsd: number | undefined,
): Promise<void> {
  try {
    // The ceiling is only known once the flags and env have been read, so a
    // failure before that (a bad --repo-kind, an empty --run-id) reports
    // neither number rather than a $0.00 ceiling that was never in force.
    // Where it is known, both travel together: a spend without the ceiling it
    // was measured against is not something a run screen can render.
    const budget = budgetMaxUsd === undefined ? {} : { budgetSpentUsd, budgetMaxUsd };
    eventSink.send({ eventType: 'run_failed', message: reason, ...budget });
    await Promise.race([flushEvents(), delay(RUN_FAILED_FLUSH_TIMEOUT_MS)]);
  } catch {
    // Best-effort — swallow. The caller reports the original error.
  } finally {
    closeEvents();
  }
}

/**
 * Builds the `EventSink` `runPipeline` reports every phase start/end and
 * per-capability line through (PipelineConfig's AC3). Always logs to
 * stdout (container logs / a developer's terminal); additionally forwards
 * every event to `POST /internal/runs/{id}/events` via `EventTransportClient`
 * — the same signed-envelope client `heartbeat` uses — whenever
 * `CONTROL_PLANE_URL` is configured, which is what makes
 * `GET /runs/{id}/events` show human-readable phase lines for a real
 * dispatcher-executed run rather than only the single `run_enqueued` event
 * a bare enqueue produces. With no control plane configured, a bare
 * `runner run` still completes fully offline (AC1) — nothing here makes a
 * network call in that case.
 */
/**
 * Parses `--attempt` to the number the run was claimed with, or `undefined`
 * when the flag is absent (unfenced) or its value is not a positive integer.
 * The caller distinguishes those two cases — absent is legal, present-and-
 * unparseable is a usage error.
 */
function parseAttempt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const parsedAttempt = Number(raw);
  if (!Number.isSafeInteger(parsedAttempt) || parsedAttempt <= 0) return undefined;
  return parsedAttempt;
}

function buildEventSink(
  env: ReturnType<typeof loadEnvConfig>,
  runId: string,
  attempt: number | undefined,
): { eventSink: EventSink; flushEvents: () => Promise<void>; closeEvents: () => void } {
  const logLine = (event: PipelineEventInput) => {
    const line = event.phase !== undefined ? `[${event.phase}] ${event.message}` : event.message;
    console.log(`runner: ${line}`);
  };

  if (env.controlPlaneUrl === undefined || env.controlPlaneUrl.trim().length === 0) {
    return {
      eventSink: { send: logLine },
      flushEvents: () => Promise.resolve(),
      closeEvents: () => {},
    };
  }

  const transport = new HMACHTTP(new Uint8Array(Buffer.from(env.runnerHmacSecret, 'utf8')));
  const client = new EventTransportClient({
    baseUrl: env.controlPlaneUrl,
    runId,
    ...(attempt === undefined ? {} : { attempt }),
    transport,
    onDeliveryError: (event, error) => {
      // Mirrors docs/CONVENTIONS.md's runner error-handling rule: a
      // delivery failure degrades (the event is lost, logged locally) — it
      // never kills the run.
      console.log(`runner: event delivery failed for "${event.eventType}": ${error instanceof Error ? error.message : String(error)}`);
    },
  });

  return {
    eventSink: {
      send(event: PipelineEventInput) {
        logLine(event);
        client.send(event);
      },
    },
    flushEvents: () => client.flush(),
    closeEvents: () => client.close(),
  };
}

/**
 * Builds the fixture-backed `SdkClient` for `--replay`/no-API-key mode —
 * `createFixtureSdkClient` already produces the exact `SdkClient` shape
 * `runPipeline` consumes directly, so no adaptation to the live
 * `createSdkClient`'s Options-assembly path is needed (that machinery
 * exists to build a real `query()` call's options; replay never makes one).
 * Missing a comprehension fixture for the project is a `UsageError` (replay
 * cannot proceed at all without one); a missing testing fixture is fine —
 * `runPipeline` never dispatches a testing call when no environment provider
 * is configured, exactly matching the shipped `fixtures/pipeline/{api,cli,web}`
 * golden hand-offs, which have no testing fixture at all.
 */
async function buildReplaySdkClient(project: string, fixturesDir: string): Promise<ReplaySetup> {
  const fixtures = await resolveProjectReplayFixtures(fixturesDir, project);
  if (fixtures.comprehension === undefined) {
    throw new UsageError(
      `No replay fixtures found for project "${project}" under "${fixturesDir}" — GEMINI_API_KEY is unset (or --replay ` +
        'was passed) but there is no recorded comprehension fixture to replay. Record one with `make record`, or set ' +
        'GEMINI_API_KEY to run live.',
    );
  }
  const fixtureDirs = [fixtures.comprehension, ...(fixtures.testing !== undefined ? [fixtures.testing] : [])];
  const sdkClient = createFixtureSdkClient(fixtureDirs, {
    onDispatch: (dir) => console.log(`runner run: replaying fixture "${dir}".`),
  });

  // Replay re-yields a recorded message stream; it never re-executes a tool.
  // So the recorder a replayed run would build for itself is empty, and every
  // finding citing a real artifact would reconcile to `captured: false` — the
  // run's own evidence, discarded at the boundary rather than by anything
  // that examined it. Seeding it from what `record` persisted is what makes a
  // replayed hand-off carry the same evidence the live run did.
  const recorder = await recorderFromFixtures(fixtureDirs);
  return recorder === undefined ? { sdkClient } : { sdkClient, recorder };
}

/** What replay mode contributes to the pipeline config: a fixture-backed client, and the evidence those fixtures carry. */
interface ReplaySetup {
  readonly sdkClient: SdkClient;
  readonly recorder?: EvidenceRecorder;
}

/**
 * Builds a recorder seeded with every artifact the given fixtures persisted,
 * or `undefined` when none of them carries an `evidence.json`.
 *
 * `undefined` rather than an empty recorder on purpose. A fixture recorded
 * before evidence persistence says nothing about what its run captured, and
 * handing the pipeline an empty recorder would state on its behalf that it
 * captured nothing — turning "we did not record this" into "there was nothing
 * to record", which is the substitution this whole change exists to stop.
 */
async function recorderFromFixtures(fixtureDirs: readonly string[]): Promise<EvidenceRecorder | undefined> {
  let recorder: EvidenceRecorder | undefined;
  for (const dir of fixtureDirs) {
    const fixture = await readFixture(dir);
    if (fixture.evidence === undefined) continue;
    recorder ??= new EvidenceRecorder();
    const { seeded, rejected } = recorder.hydrate(fixture.evidence);
    console.log(
      `runner run: seeded ${String(seeded)} captured artifact(s) from "${dir}"` +
        (rejected > 0 ? `; ${String(rejected)} rejected as not matching their own digest.` : '.'),
    );
  }
  return recorder;
}

/**
 * What `buildEnvironmentProvider` needs in order to hand the provider an
 * onboarding agent — the same model session machinery the phases use, which
 * this module already has in scope and `env/` deliberately does not.
 */
interface OnboardingWiring {
  readonly sdkClient: SdkClient;
  readonly auditLog: AuditLog;
  /** Lazy: the repo is not checked out when the provider is built. */
  readonly mountedRepoPath: () => string;
  readonly apiKey?: string;
}

/**
 * Builds the Mode B `EnvironmentProvider` `runPipeline` provisions the
 * target through, from `TARGET_BASE_URL`/`TARGET_ATTESTATION_*` (see
 * `config/env.ts`). Returns `undefined` when `TARGET_BASE_URL` is unset —
 * `runPipeline` treats that exactly as it always has (every capability
 * comes back `blocked`, PRD FR "degraded, never fatal"), so a bare
 * `runner run` with nothing configured keeps working. When set but the
 * attestation is incomplete, `createEnvironmentProvider`'s `ModeBEnvironmentProvider`
 * itself reports a `provisioning_failed` (`invalid_configuration`) result —
 * this function never throws for a bad attestation, only logs which knob is
 * missing so the operator can fix it.
 */
function buildEnvironmentProvider(
  env: ReturnType<typeof loadEnvConfig>,
  eventSink: EventSink,
  onboarding: OnboardingWiring,
): EnvironmentProvider | undefined {
  if (env.targetBaseUrl === undefined || env.targetBaseUrl.trim().length === 0) {
    return undefined;
  }
  if (env.targetAttestationSignedBy === undefined || env.targetAttestationSignedAt === undefined) {
    eventSink.send({
      eventType: 'provisioning_config_warning',
      message:
        `TARGET_BASE_URL is set ("${env.targetBaseUrl}") but TARGET_ATTESTATION_SIGNED_BY/TARGET_ATTESTATION_SIGNED_AT ` +
        'is not — provisioning will report invalid_configuration and every capability will be blocked.',
    });
  }
  return createEnvironmentProvider({
    kind: 'mode-b',
    baseUrl: env.targetBaseUrl,
    apiBaseUrl: env.targetApiBaseUrl,
    allowedOrigins: env.targetAllowedOrigins,
    attestation: {
      signedBy: env.targetAttestationSignedBy ?? '',
      signedAt: env.targetAttestationSignedAt ?? '',
      statement: env.targetAttestationStatement ?? '',
    },
    targetEnvironment: env.targetEnvironment,
    nonDestructiveOnly: env.targetNonDestructiveOnly,
    productionAuthorized: env.targetProductionAuthorized,
    credentials: modeBCredentials(env.injectedCredentials),
    unrecognizedCredentialNames: unusableLoginCredentialNames(env.injectedCredentials),
  },
  {
    // Only consulted for magic_link credentials; harmless (and undefined) for
    // every other run.
    mailbox: modeBMailbox(env.injectedCredentials),
    // Only consulted for self_provisioned credentials, and only when loading
    // the app mints nothing by itself. Wired unconditionally because whether a
    // product needs its first-run screen driven is not knowable until the run
    // has already loaded it and found empty storage.
    onboardingAgent: createModelOnboardingAgent({
      sdkClient: onboarding.sdkClient,
      auditLog: onboarding.auditLog,
      mountedRepoPath: onboarding.mountedRepoPath,
      ...(onboarding.apiKey === undefined ? {} : { apiKey: onboarding.apiKey }),
      nonDestructiveOnly: env.targetNonDestructiveOnly,
    }),
  });
}

/**
 * The two credential keys the project-configuration UI actually writes
 * (`username`, `password` — see NewProjectPage.vue), mapped onto the
 * `ModeBCredentials` shape the provider already understands. When both are
 * present the provider runs its login smoke check and resolves a
 * `credentialed` auth state instead of `anonymous`, which is the whole
 * point of configuring them: a product whose capabilities sit behind a
 * login is otherwise tested as an anonymous visitor and reports its own
 * front door as the only thing it could reach.
 *
 * Every other configured entry stays a plain injected env var. Returning
 * `undefined` for a partial pair is deliberate — a username with no
 * password cannot log in, and a half-configured credential should leave
 * the run visibly anonymous rather than fail a smoke check for a reason
 * that looks like the target's fault.
 *
 * Exported for tests, like `resolveRepoSource` above: the difference
 * between a credentialed and an anonymous run is the difference between
 * testing a product and testing its login page, and that mapping deserves
 * assertions that do not require booting the whole CLI.
 */
export function modeBCredentials(injected: Readonly<Record<string, string>>): ModeBCredentials | undefined {
  // A declared no-login product wins over everything below it, and is the one
  // branch that returns a credential carrying no secret. It is checked first
  // for the same reason passwordless is checked before password: a product can
  // have leftovers from another method configured, and only one of them
  // describes how this product actually works. Here the operator has stated
  // outright that it has none, which is more authoritative than any stale
  // field (ADR 0044).
  if (injected.login_method === 'self_provisioned') {
    const identityKeys = (injected.identity_keys ?? '')
      .split(',')
      .map((key) => key.trim())
      .filter((key) => key.length > 0);
    return {
      kind: 'self_provisioned',
      ...(injected.onboarding_path === undefined || injected.onboarding_path.trim().length === 0
        ? {}
        : { onboardingPath: injected.onboarding_path.trim() }),
      ...(identityKeys.length === 0 ? {} : { identityKeys }),
    };
  }

  // The edit form now writes login_method=magic_link, and it is the only
  // statement that a product signs in by emailed link: every path under it is
  // optional. The address comes from the tenant's AgentDraft integration (the
  // dispatcher merges it in); when none is connected the email is empty and
  // the provider fails provisioning with a message that says so.
  const optionalMagicLink = () => ({
    ...(injected.login_request_path === undefined ? {} : { requestPath: injected.login_request_path }),
    ...(injected.login_verify_path === undefined ? {} : { verifyPath: injected.login_verify_path }),
    ...(injected.login_refresh_path === undefined ? {} : { refreshPath: injected.login_refresh_path }),
    ...(injected.login_token_param === undefined ? {} : { tokenParam: injected.login_token_param }),
  });
  const email = injected.login_email;
  if (injected.login_method === 'magic_link') {
    return { kind: 'magic_link', email: email ?? '', ...optionalMagicLink() };
  }

  // A complete username/password pair is checked before a bare login_email.
  // login_email no longer says anything about this project: the dispatcher
  // merges the tenant's AgentDraft inbox into every run once the integration
  // is connected, so preferring it would send a password product's run to an
  // emailed-link endpoint that does not exist.
  const username = injected.username;
  const password = injected.password;
  if (username !== undefined && password !== undefined) {
    const loginPath = injected.login_path;
    return loginPath === undefined ? { username, password } : { username, password, loginPath };
  }

  // A bare login_email is a magic-link bundle saved before login_method was
  // written (or sealed with its own address before the tenant integration).
  if (email !== undefined && email.trim().length > 0) {
    return { kind: 'magic_link', email, ...optionalMagicLink() };
  }
  return undefined;
}

/**
 * Names of credentials the project configured that read as an attempt to
 * authenticate, but that `modeBCredentials` cannot turn into a login.
 *
 * Deliberately narrow. A project's credential map also carries plain env vars
 * the target itself needs, and failing a run because one of those is present
 * would refuse a product that genuinely has no login. So this reports only
 * keys that belong to one of the three login shapes and cannot complete it:
 * half a username/password pair, a mailbox or a magic-link path with no
 * address to send to, an unrecognised `login_method`. Each is an operator
 * mistake with a specific remedy, and each currently resolves to `anonymous`
 * without a word.
 *
 * Returns an empty array for a project with no login configured at all —
 * that run is legitimately anonymous, and `pipeline.ts` says so in the
 * provisioning event rather than failing it.
 */
export function unusableLoginCredentialNames(injected: Readonly<Record<string, string>>): readonly string[] {
  if (modeBCredentials(injected) !== undefined) {
    return [];
  }
  const set = (key: string): boolean => (injected[key] ?? '').trim().length > 0;
  const unusable: string[] = [];

  // `login_method` reached here without matching 'self_provisioned' or
  // 'magic_link' — the values modeBCredentials accepts — so it names a method
  // the platform has not implemented.
  if (set('login_method')) {
    unusable.push('login_method');
  }
  // A passwordless login with no address: the mailbox and the link's shape are
  // configured, but there is nobody to send the link to.
  for (const key of ['mailbox_api_key', 'mailbox_base_url', 'login_request_path', 'login_verify_path', 'login_refresh_path', 'login_token_param']) {
    if (set(key)) {
      unusable.push(key);
    }
  }
  // Half a pair. modeBCredentials returns undefined here on purpose (a
  // username with no password cannot log in); until now that was also silent.
  for (const key of ['username', 'password', 'login_path']) {
    if (set(key)) {
      unusable.push(key);
    }
  }
  // Self-provisioning details with no `login_method=self_provisioned` to
  // activate them.
  for (const key of ['identity_keys', 'onboarding_path']) {
    if (set(key)) {
      unusable.push(key);
    }
  }
  return unusable;
}

/**
 * Credential names owned by the platform's own tenant mailbox integration.
 * They are needed by the runner's mailbox reader, never by the target code
 * executed through Bash or run_command.
 */
const PLATFORM_INTEGRATION_CREDENTIAL_NAMES = new Set(['mailbox_api_key', 'mailbox_base_url']);

/** Returns the run credentials that are safe to expose to target-facing tools. */
export function toolEnvironment(injected: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(injected)) {
    if (!PLATFORM_INTEGRATION_CREDENTIAL_NAMES.has(name)) {
      out[name] = value;
    }
  }
  return out;
}

/**
 * Builds the mailbox a passwordless login reads its email from.
 *
 * Returns undefined when no mailbox credential was injected, which
 * `ModeBEnvironmentProvider` turns into an `invalid_configuration` failure
 * rather than a quiet downgrade to an anonymous run — a run that was asked to
 * authenticate and did not must say so.
 */
export function modeBMailbox(injected: Readonly<Record<string, string>>): MailboxReader | undefined {
  const apiKey = injected.mailbox_api_key;
  if (apiKey === undefined || apiKey.trim().length === 0) {
    return undefined;
  }
  const baseUrl = injected.mailbox_base_url;
  return new AgentDraftMailbox({ apiKey, ...(baseUrl === undefined ? {} : { baseUrl }) });
}

/** What the testing phase needs to read the target's outbound mail — a reader, an address, and the link's token parameter. */
export interface TestingMailboxWiring {
  readonly mailbox: MailboxReader;
  readonly mailboxAddress: string;
  readonly mailTokenParam?: string;
}

/**
 * The same mailbox provisioning uses, wired into the testing phase as well.
 *
 * Provisioning reads this inbox to *get past* a passwordless login, which
 * makes the capabilities behind it reachable. That is not the same as testing
 * the login: a capability whose subject is the emailed link needs the model
 * itself to drive the flow, and until it could read the mail in the middle it
 * reported `blocked` with a reason describing the runner rather than the
 * product.
 *
 * Both keys are required, and for different reasons. Without
 * `mailbox_api_key` there is no inbox at all. Without `login_email` there is
 * no address the tool may read — and the tool binds one rather than accepting
 * one per call, because the mailbox credential is this platform's and a model
 * free to name any recipient could read mail belonging to someone outside the
 * run.
 */
export function testingMailbox(injected: Readonly<Record<string, string>>): TestingMailboxWiring | undefined {
  const mailbox = modeBMailbox(injected);
  const address = injected.login_email;
  if (mailbox === undefined || address === undefined || address.trim().length === 0) {
    return undefined;
  }
  const tokenParam = injected.login_token_param;
  return {
    mailbox,
    mailboxAddress: address.trim(),
    ...(tokenParam === undefined || tokenParam.trim().length === 0 ? {} : { mailTokenParam: tokenParam.trim() }),
  };
}

/**
 * Restores the invariant the redaction gate breaks: an artifact's id is the
 * digest of its own bytes.
 *
 * `mustRedactBeforeWrite` runs over the entire payload, `evidence[].body`
 * included, *after* the recorder derived each id from those bytes. Any body it
 * rewrites — and its `key_value_secret` shape matches `"token": "..."` in an
 * ordinary API response — no longer hashes to its own name, and the control
 * plane refuses it as content that does not match its digest. That is the
 * right call there and the wrong outcome: production run `29803e2d` lost 71 of
 * 92 captured artifacts to it, so a run that had its evidence reported almost
 * none of it.
 *
 * Renaming to the digest of the redacted bytes keeps the gate exactly as it
 * is, and makes the digest describe what a reader can actually download.
 * Citations move with the artifact, so a finding still resolves to its
 * exhibit; the count of what moved goes on the run, because an id in a log
 * line will otherwise not match the id on the stored artifact.
 */
function reidentifyAfterRedaction(payload: HandoffPayload): HandoffPayload {
  const { evidence, remap, tally } = reidentifyEvidence(payload.evidence);
  if (tally.changed === 0 && tally.merged === 0) return payload;
  const note = reidentifyNote(tally);
  return {
    ...payload,
    evidence,
    findings: remapCitations(payload.findings, remap),
    unconfirmed_observations: remapCitations(payload.unconfirmed_observations, remap),
    testing_notes: note === '' ? payload.testing_notes : [...payload.testing_notes, note],
  };
}

/**
 * Builds the `postHandoff` hook `runPipeline` calls exactly once, at the
 * very end of a run: signs and posts the `HandoffPayload` to
 * `POST /internal/runs/{id}/results` when `CONTROL_PLANE_URL` is configured
 * (docker-compose, a real dispatcher). With no control plane configured
 * (e.g. a bare local `runner run` against a sample with nothing listening),
 * this logs the hand-off summary to stdout and returns without making any
 * network call — a run must be able to complete fully offline (AC1).
 */
function buildPostHandoff(
  env: ReturnType<typeof loadEnvConfig>,
  runId: string,
  attempt: number | undefined,
): (payload: HandoffPayload) => Promise<void> {
  if (env.controlPlaneUrl === undefined || env.controlPlaneUrl.trim().length === 0) {
    return (payload: HandoffPayload) => {
      console.log(
        `runner run: CONTROL_PLANE_URL is not set — hand-off for run "${runId}" was not posted anywhere; ` +
          `summary: status=${payload.status}, findings=${String(payload.findings.length)}.`,
      );
      return Promise.resolve();
    };
  }

  const transport = new HMACHTTP(new Uint8Array(Buffer.from(env.runnerHmacSecret, 'utf8')));
  const client = new ResultsTransportClient({
    baseUrl: env.controlPlaneUrl,
    runId,
    ...(attempt === undefined ? {} : { attempt }),
    transport,
  });

  return async (payload: HandoffPayload) => {
    await client.post(payload);
    console.log(`runner run: posted signed hand-off for run "${runId}" to ${env.controlPlaneUrl}.`);
  };
}
