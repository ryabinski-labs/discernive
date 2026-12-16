/**
 * The message and session protocol every runtime in this package speaks.
 *
 * These types were previously imported from `@anthropic-ai/claude-agent-sdk`.
 * They are declared here now because the runner no longer depends on that
 * package: `sdk/gemini/client.ts` is the only runtime that executes a live
 * session, and a protocol owned by a vendor whose SDK is no longer installed
 * is not a protocol this package can compile against.
 *
 * **This is a narrowing, and a deliberate one.** The SDK's `SDKMessage` was a
 * union of ~37 variants; the runner has only ever consumed four —
 * `assistant`, `system`/`init`, `system`/`model_degraded`, and `result` — plus
 * `user`, which it forwards without reading. Declaring the four it reads,
 * rather than transcribing all 37, keeps this file a description of what the
 * runner actually depends on. Every variant carries an open index signature,
 * so a recorded fixture or a future runtime may carry fields beyond these
 * without failing to typecheck, and `record/fixture-schema.ts` continues to
 * validate the on-disk shape independently.
 *
 * **The vocabulary is unchanged on purpose.** Field names (`session_id`,
 * `total_cost_usd`, `subtype`, `structured_output`) and the `result` subtype
 * values are exactly what the retired SDK emitted, because the committed
 * fixture corpus under `runner/fixtures/` was recorded through it and is
 * replayed by `record/replay-source.ts` unchanged. Renaming any of these
 * would invalidate fixtures that cost real money to capture, for no gain.
 */

/** One text block inside an assistant message's content array. */
export interface AssistantTextBlock {
  readonly type: 'text';
  readonly text: string;
  readonly [key: string]: unknown;
}

/** A tool-use or other non-text content block, forwarded but never read here. */
export interface OpaqueContentBlock {
  readonly type: string;
  readonly [key: string]: unknown;
}

export type ContentBlock = AssistantTextBlock | OpaqueContentBlock;

/** A model turn. `phases/comprehension.ts` reads `message.content`'s text blocks off these to recover `CAPABILITY_FOUND` checkpoints. */
export interface SDKAssistantMessage {
  readonly type: 'assistant';
  readonly uuid: string;
  readonly session_id: string;
  readonly message: {
    readonly role: 'assistant';
    readonly content: readonly ContentBlock[];
    readonly [key: string]: unknown;
  };
  readonly [key: string]: unknown;
}

/** A tool result or user turn. Recorded and replayed verbatim; no field is read. */
export interface SDKUserMessage {
  readonly type: 'user';
  readonly uuid: string;
  readonly session_id: string;
  readonly message: {
    readonly role: 'user';
    readonly [key: string]: unknown;
  };
  readonly [key: string]: unknown;
}

/**
 * Session opener. `record/recorder.ts`'s `extractModel` reads `model` off
 * exactly this message to stamp a fixture's `meta.json`, which is what lets a
 * reader tell which runtime and which model produced a recording.
 */
export interface SDKInitMessage {
  readonly type: 'system';
  readonly subtype: 'init';
  readonly uuid: string;
  readonly session_id: string;
  readonly model: string;
  readonly cwd: string;
  readonly tools: readonly string[];
  readonly [key: string]: unknown;
}

/**
 * The tier's preferred model was unreachable and the session fell back.
 * Emitted into the stream rather than logged so the fact survives into the
 * recorded fixture and the run transcript — it changes what the phase was
 * capable of measuring.
 */
export interface SDKModelDegradedMessage {
  readonly type: 'system';
  readonly subtype: 'model_degraded';
  readonly uuid: string;
  readonly session_id: string;
  readonly preferred_model: string;
  readonly model: string;
  readonly reason: string;
  readonly [key: string]: unknown;
}

export type SDKSystemMessage = SDKInitMessage | SDKModelDegradedMessage;

/**
 * Terminal message subtypes. `pipeline.ts`'s `terminationReasonFor` maps
 * `error_max_turns` and `error_max_budget_usd` onto its own termination
 * reasons, and `record/structured-output.ts` accepts `structured_output` only
 * from a `success`.
 */
export type ResultSubtype = 'success' | 'error_max_turns' | 'error_max_budget_usd' | 'error_during_execution';

/** Exactly one of these ends a session. `pipeline.ts` accumulates `total_cost_usd` across every session a phase dispatches. */
export interface SDKResultMessage {
  readonly type: 'result';
  readonly subtype: ResultSubtype;
  readonly uuid: string;
  readonly session_id: string;
  readonly total_cost_usd: number;
  readonly num_turns: number;
  readonly is_error: boolean;
  /** Present only on a `success` — a truncated answer must not be indistinguishable from a complete one. */
  readonly structured_output?: unknown;
  /** Free-text error detail on a non-`success` result. */
  readonly result?: string;
  readonly [key: string]: unknown;
}

/** One event in a session's stream, live or replayed. */
export type SDKMessage = SDKAssistantMessage | SDKUserMessage | SDKSystemMessage | SDKResultMessage;

/**
 * Result of interrupting a session.
 *
 * `still_queued` is retained from the retired SDK's shape so that
 * `record/replay-source.ts`'s stub and any future runtime agree on what an
 * interrupt resolves to. The Gemini runtime has no queue, so it resolves
 * `undefined`; nothing in this package reads the field.
 */
export interface SDKControlInterruptResponse {
  readonly still_queued: string[];
  readonly cancelled?: string[];
}

/**
 * Session permission mode. Only `'default'` is ever set — the runner's tool
 * policy is enforced by `sdk/client.ts`'s `evaluateToolCall`, not by a mode —
 * but `Query.setPermissionMode` is part of the interface `replay-source.ts`
 * stubs, so the type is declared rather than dropped.
 */
export type PermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan';

/**
 * A live or replayed session: an async generator of `SDKMessage` plus the
 * control methods a caller may invoke mid-stream.
 *
 * `interrupt()` is the only one the runner calls (`phases/comprehension.ts`
 * uses it to cut a session at its wall-clock timebox). `setPermissionMode` is
 * declared because implementations already provide it and dropping it from
 * the interface would silently permit an implementation that cannot honour a
 * mode change a future phase asks for.
 */
export interface Query extends AsyncGenerator<SDKMessage, void> {
  interrupt(): Promise<SDKControlInterruptResponse | undefined>;
  setPermissionMode(mode: PermissionMode): Promise<void>;
}
