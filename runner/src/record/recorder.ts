/**
 * The recording wrapper: wraps a live `Query` (an async generator of
 * `SDKMessage`) and captures every message it yields into a fixture on
 * disk, while passing every message through to the caller unchanged. This
 * is the only place a live run's `SDKMessage` stream is written to
 * `runner/fixtures/<fixture-id>/` — `runner record` (record-command.ts) is
 * its only caller.
 *
 * Redaction happens on the copy that gets persisted, never on the stream
 * handed back to the caller — a live recording session still needs to see
 * real data to behave correctly; only the artifact this platform commits
 * to the repository is scrubbed (docs/CONVENTIONS.md hard invariant 8).
 */
import type { CapturedEvidence } from '../evidence/recorder.js';
import type { Query, SDKMessage } from '../sdk/protocol.js';
import type { RecordedMessage } from './fixture-schema.js';
import { writeFixture } from './fixture.js';

export interface RecordQueryOptions {
  /** Directory this fixture is written to, e.g. "runner/fixtures/comprehension-basic". */
  readonly fixtureDir: string;
  readonly fixtureId: string;
  readonly project: string;
  readonly runId: string;
  /** skills/bundle.json's bundle_version at record time. */
  readonly bundleVersion: string;
  /** sha256 of the canonicalized query() Options — see options-hash.ts. */
  readonly optionsHash: string;
  /**
   * Literal secret values known to belong to this recording run (an
   * ANTHROPIC_API_KEY, any user-supplied env var/secret injected into the
   * sandbox) — redacted from the written fixture on top of the
   * unconditional shape-pattern layer. Never itself written anywhere.
   */
  readonly knownSecrets?: readonly string[];
  /** Injectable for deterministic tests; defaults to the real clock. */
  readonly clock?: () => string;
  /**
   * The artifacts this phase's capture tools produced, read once the stream
   * has fully drained.
   *
   * A thunk rather than an array because the tools run *during* the drain:
   * the recorder is empty when this wrapper is constructed and holds
   * everything by the time the fixture is written. Passing the array up front
   * would persist a snapshot of nothing.
   *
   * Omitted when the phase had no recorder at all, which is how a fixture
   * that never had capture tools stays distinguishable from one whose tools
   * captured nothing.
   */
  readonly capturedEvidence?: () => readonly CapturedEvidence[];
}

/** Extracts the model id from the recorded `system`/`init` message, or "unknown" if the stream never carried one (e.g. a run that errored before init). */
function extractModel(messages: readonly RecordedMessage[]): string {
  const init = messages.find((message) => message.type === 'system' && message.subtype === 'init');
  const model = init?.model;
  return typeof model === 'string' && model.length > 0 ? model : 'unknown';
}

/** Extracts `total_cost_usd` from the last `result` message, or 0 if the stream never reached one. */
function extractCostUsd(messages: readonly RecordedMessage[]): number {
  const results = messages.filter((message) => message.type === 'result');
  const last = results[results.length - 1];
  const cost = last?.total_cost_usd;
  return typeof cost === 'number' && Number.isFinite(cost) ? cost : 0;
}

/**
 * Wraps `query` — a live `Query` — so that every `SDKMessage` it yields is
 * (a) yielded onward to the caller unchanged, and (b) captured for the
 * fixture written to `opts.fixtureDir` once the stream ends. The fixture
 * write happens only after the generator is fully drained (`for await`
 * completes) — a recording session that crashes partway through writes
 * nothing rather than a truncated, invalid fixture.
 */
export async function* recordQuery(query: Query, opts: RecordQueryOptions): AsyncGenerator<SDKMessage, void> {
  const captured: RecordedMessage[] = [];
  const startedAt = (opts.clock ?? (() => new Date().toISOString()))();

  for await (const message of query) {
    captured.push(message);
    yield message;
  }

  const completedAt = (opts.clock ?? (() => new Date().toISOString()))();

  await writeFixture(
    opts.fixtureDir,
    {
      meta: {
        fixture_version: 1,
        fixture_id: opts.fixtureId,
        project: opts.project,
        run_id: opts.runId,
        model: extractModel(captured),
        bundle_version: opts.bundleVersion,
        options_hash: opts.optionsHash,
        cost_usd: extractCostUsd(captured),
        message_count: captured.length,
        started_at: startedAt,
        completed_at: completedAt,
        // recordQuery only ever runs against a real, drained SDKMessage
        // stream (see module doc) — 'live' is a statement of fact here,
        // never a default. Nothing else in this codebase is permitted to
        // write 'live'.
        capture: 'live',
      },
      messages: captured,
      ...(opts.capturedEvidence === undefined ? {} : { evidence: opts.capturedEvidence() }),
    },
    opts.knownSecrets ?? [],
  );
}
