/**
 * Extracts every structured output a recorded (or replayed) message stream
 * produced — the `structured_output` field the SDK attaches to a
 * successful `result` message when `outputFormat: { type: 'json_schema' }`
 * was set for that `query()` call (docs/CONVENTIONS.md hard invariant 2:
 * "Runner output crosses the boundary only through
 * `outputFormat: { type: 'json_schema' }`"). This is the boundary
 * `replay`'s golden test asserts is byte-identical between what a fixture
 * recorded and what replaying it reproduces.
 */
import type { RecordedMessage } from './fixture-schema.js';

/** One `result` message's structured output, in stream order. */
export interface StructuredOutputEntry {
  readonly uuid: unknown;
  readonly session_id: unknown;
  readonly structured_output: unknown;
}

/**
 * Returns every `structured_output` carried by a `result`/`success`
 * message in `messages`, in stream order. Pure function of its input — the
 * same message list always produces the same output list, which is what
 * makes replay's output deterministic and diffable against a golden file.
 */
export function extractStructuredOutputs(messages: readonly RecordedMessage[]): StructuredOutputEntry[] {
  const outputs: StructuredOutputEntry[] = [];
  for (const message of messages) {
    if (message.type !== 'result' || message.subtype !== 'success') {
      continue;
    }
    if (!('structured_output' in message) || message.structured_output === undefined) {
      continue;
    }
    outputs.push({
      uuid: message.uuid,
      session_id: message.session_id,
      structured_output: message.structured_output,
    });
  }
  return outputs;
}
