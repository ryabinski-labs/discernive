/**
 * `createFixtureSdkClient` — an `SdkClient` (see `sdk/client.ts`) that serves
 * one recorded fixture directory's `SDKMessage` stream per `run()` call, in
 * order, via `createReplaySource` — never a live model call. This is what
 * lets `runner run` complete a full `runPipeline` execution offline with
 * `ANTHROPIC_API_KEY` unset (docs/CONVENTIONS.md "Testing": "No test makes a
 * live model call," extended here to a first-class runtime mode, not just
 * tests).
 *
 * `runPipeline` calls `sdkClient.run()` once per phase dispatch — once for
 * comprehension, then once per testing batch (by default, one batch for the
 * whole capability map) — so `fixtureDirs` is consumed in that same order:
 * `fixtureDirs[0]` backs the comprehension call, `fixtureDirs[1]` backs the
 * first testing dispatch, and so on. Fewer fixtures than calls throws with a
 * clear message rather than hanging or silently replaying nothing; more
 * fixtures than calls is harmless (unused entries are simply never read).
 */
import type { Query, SDKMessage } from '../sdk/protocol.js';
import { createReplaySource } from './replay-source.js';
import type { SdkClient } from '../sdk/client.js';

export interface FixtureSdkClientOptions {
  /** Called synchronously the moment a fixture directory is actually about to be read — useful for a caller that wants to log/echo which fixture backed which dispatch. */
  readonly onDispatch?: (dir: string, callIndex: number) => void;
}

/**
 * Builds an `SdkClient` backed by `fixtureDirs`, consumed one per `run()`
 * call. No filesystem I/O happens until a call is actually made (and even
 * then, only once the returned `Query` is iterated) — constructing the
 * client itself is synchronous and side-effect free.
 */
export function createFixtureSdkClient(fixtureDirs: readonly string[], options: FixtureSdkClientOptions = {}): SdkClient {
  let callIndex = 0;

  return {
    mode: 'replay',
    run(): Query {
      const dir = fixtureDirs[callIndex];
      const thisCall = callIndex;
      callIndex += 1;

      async function* generator(): AsyncGenerator<SDKMessage, void> {
        if (dir === undefined) {
          throw new Error(
            `createFixtureSdkClient: run() was called ${String(thisCall + 1)} time(s), but only ` +
              `${String(fixtureDirs.length)} fixture(s) were configured for replay — the pipeline dispatched ` +
              'more phase calls than this run has recorded fixtures for.',
          );
        }
        options.onDispatch?.(dir, thisCall);
        const source = await createReplaySource(dir);
        yield* source.query;
      }

      return generator() as unknown as Query;
    },
  };
}
