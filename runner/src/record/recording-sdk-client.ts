/**
 * `createRecordingSdkClient` — wraps a real `SdkClient` (`sdk/client.ts`) so
 * that the single `run()` call a phase function makes is captured to a
 * fixture directory via `recordQuery` (`recorder.ts`) before the live
 * `Query` is handed back to the caller unchanged.
 *
 * This is what lets `record-command.ts` record the *actual* pipeline
 * instead of a bespoke, un-schema-bound prompt: `runComprehensionPhase`/
 * `runTestingPhase` (`phases/comprehension.ts`, `phases/testing.ts` — the
 * same functions `pipeline.ts`'s `runPipeline` dispatches) call
 * `sdkClient.run(prompt, config)` exactly as they do in a live run, with
 * their own real `structuredOutputSchema` already baked into `config` —
 * this wrapper only observes that call and records it; it never changes
 * the prompt, the options, or the messages the caller sees.
 *
 * One instance records exactly one `run()` call to one `fixtureDir` — a
 * second call on the same instance would overwrite the first recording, so
 * `record-command.ts` constructs one instance per phase (comprehension,
 * testing), each pointed at its own fixture directory.
 */
import type { CapturedEvidence } from '../evidence/recorder.js';
import type { Query } from '../sdk/protocol.js';
import type { RunnerQueryConfig, SdkClient } from '../sdk/client.js';
import { computeOptionsHash } from './options-hash.js';
import { recordQuery } from './recorder.js';

export interface RecordingSdkClientConfig {
  /** Directory this call's fixture is written to, e.g. "runner/fixtures/pipeline/target-api/comprehension". */
  readonly fixtureDir: string;
  readonly fixtureId: string;
  readonly project: string;
  readonly runId: string;
  /** skills/bundle.json's bundle_version at record time. */
  readonly bundleVersion: string;
  /** Literal secret values to redact from the written fixture on top of the unconditional shape-pattern layer — see recorder.ts. */
  readonly knownSecrets?: readonly string[];
  /** Reads the phase's captured artifacts once its stream has drained — see `RecordQueryOptions.capturedEvidence`. */
  readonly capturedEvidence?: () => readonly CapturedEvidence[];
}

/**
 * Builds an `SdkClient` that forwards `run()` to `inner` and records the
 * resulting live `Query` to `config.fixtureDir`. `options_hash` is computed
 * per call from the exact `RunnerQueryConfig` the phase function passed in,
 * so a recorded fixture's `meta.json` always fingerprints the session config
 * it was actually recorded against.
 *
 * **The hash basis changed when the Claude SDK was dropped.** It used to
 * fingerprint the assembled `Options` object `buildQueryOptions` produced —
 * a Claude-specific shape that no longer exists — and now fingerprints
 * `RunnerQueryConfig` itself, which is what every runtime actually consumes.
 * The two are not comparable: an `options_hash` on a fixture recorded before
 * this change and one recorded after will differ even for an identical
 * session. Nothing in the repository recomputes a committed fixture's hash to
 * compare it, so this invalidates no fixture; it does mean the field is only
 * meaningful within one side of that boundary.
 */
export function createRecordingSdkClient(inner: SdkClient, config: RecordingSdkClientConfig): SdkClient {
  return {
    mode: inner.mode,
    run(prompt: string, queryConfig: RunnerQueryConfig): Query {
      const optionsHash = computeOptionsHash(queryConfig);
      const liveQuery = inner.run(prompt, queryConfig);
      const recorded = recordQuery(liveQuery, {
        fixtureDir: config.fixtureDir,
        fixtureId: config.fixtureId,
        project: config.project,
        runId: config.runId,
        bundleVersion: config.bundleVersion,
        optionsHash,
        knownSecrets: config.knownSecrets,
        ...(config.capturedEvidence === undefined ? {} : { capturedEvidence: config.capturedEvidence }),
      });
      return recorded as unknown as Query;
    },
  };
}
