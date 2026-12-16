/**
 * The replay source: reads a recorded fixture from disk and yields the
 * identical `SDKMessage` stream a live `query()` call would have produced,
 * with no network call — this is what makes `runner replay <fixture>` and
 * every vitest test in this package able to run with `ANTHROPIC_API_KEY`
 * unset (docs/CONVENTIONS.md "Testing": "No test makes a live model
 * call.").
 *
 * `createReplayQuery` shapes its return value as a `Query` (the SDK's own
 * `AsyncGenerator<SDKMessage, void>` plus control methods) so that once a
 * later task wires a real consumer of `SdkClient.run()`'s return value,
 * that same consumer can be driven by a replayed fixture without knowing
 * the difference — `createSdkClient`'s `deps.query` injection point (see
 * runner/src/sdk/client.ts) can supply a fake `query()` backed by this
 * function's generator, exactly as `sdk/client.test.ts` already does by
 * hand for its own fixture.
 */
import type { Query, SDKControlInterruptResponse, SDKMessage, PermissionMode } from '../sdk/protocol.js';
import { readFixture } from './fixture.js';
import type { FixtureMeta, RunFixture } from './fixture-schema.js';

/** Thrown by every `Query` control method during replay — none of them make sense against a fixture read from disk. */
export class ReplayNotSupportedError extends Error {
  constructor(method: string) {
    super(`"${method}" is not supported during fixture replay — there is no live session to control.`);
    this.name = 'ReplayNotSupportedError';
  }
}

async function* messageGenerator(messages: readonly SDKMessage[]): AsyncGenerator<SDKMessage, void> {
  for (const message of messages) {
    await Promise.resolve(); // a real Query yields asynchronously; mirror that rather than a sync generator — still zero network I/O
    yield message;
  }
}

/**
 * Wraps a plain `AsyncGenerator<SDKMessage, void>` as a `Query` by adding
 * stub control methods that all reject with `ReplayNotSupportedError`
 * rather than silently no-op-ing — a caller that tries to `interrupt()` a
 * replay should learn immediately that it's not a live session, not have
 * the call quietly do nothing.
 */
function asQuery(generator: AsyncGenerator<SDKMessage, void>): Query {
  const notSupported = (method: string) => () => Promise.reject(new ReplayNotSupportedError(method));
  return Object.assign(generator, {
    interrupt: (): Promise<SDKControlInterruptResponse | undefined> => Promise.reject(new ReplayNotSupportedError('interrupt')),
    setPermissionMode: (_mode: PermissionMode): Promise<void> => notSupported('setPermissionMode')(),
    setMcpPermissionModeOverride: notSupported('setMcpPermissionModeOverride'),
    setModel: notSupported('setModel'),
    setMaxThinkingTokens: notSupported('setMaxThinkingTokens'),
    mcpServerStatus: notSupported('mcpServerStatus'),
    supportedCommands: notSupported('supportedCommands'),
    supportedModels: notSupported('supportedModels'),
    accountStatus: notSupported('accountStatus'),
    stderr: notSupported('stderr'),
    rateLimitStatus: notSupported('rateLimitStatus'),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any) as Query;
}

/** A fixture loaded for replay: its validated `meta.json` plus a fresh `Query` yielding its `messages.ndjson` stream, unread. */
export interface ReplaySource {
  readonly meta: FixtureMeta;
  readonly fixture: RunFixture;
  readonly query: Query;
}

/**
 * Reads the fixture at `dir` (a directory containing `meta.json` and
 * `messages.ndjson`) and returns a `ReplaySource` — pure filesystem I/O,
 * no network call of any kind, no environment variable read. Each call
 * returns a fresh `Query` over the same in-memory message list, so calling
 * this twice for the same fixture and draining both independently yields
 * two byte-identical streams.
 */
export async function createReplaySource(dir: string): Promise<ReplaySource> {
  const fixture = await readFixture(dir);
  const messages = fixture.messages as unknown as readonly SDKMessage[];
  return { meta: fixture.meta, fixture, query: asQuery(messageGenerator(messages)) };
}
