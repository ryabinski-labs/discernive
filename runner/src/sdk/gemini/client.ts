/**
 * Gemini-backed implementation of `SdkClient` (`../client.ts`).
 *
 * This is the replacement for `@anthropic-ai/claude-agent-sdk`'s `query()`.
 * That function was not a model API — it was an agent runtime, and swapping
 * providers means re-implementing what it did rather than re-pointing a
 * base URL. Specifically, `query()` owned:
 *
 *   1. the multi-turn tool loop (call model → run tools → feed results back),
 *   2. the built-in `Read`/`Glob`/`Grep`/`Bash` tools (now `./builtin-tools.ts`),
 *   3. `maxTurns` / `maxBudgetUsd` enforcement and USD accounting (now `./pricing.ts`),
 *   4. `outputFormat: { type: 'json_schema' }` structured output,
 *   5. the `PreToolUse` / `canUseTool` gates,
 *   6. the emitted `SDKMessage` stream every consumer reads.
 *
 * Of those, (5) is the one piece that carries over unchanged: `evaluateToolCall`
 * in `../client.ts` is a pure function of (tool name, input, repo path) with no
 * Anthropic coupling, so the security policy — the part where being wrong is
 * expensive — is the same code under both providers, not a reimplementation of
 * it. `AuditLog` is likewise reused as-is.
 *
 * **The emitted stream is deliberately SDKMessage-shaped.** `pipeline.ts`,
 * `phases/comprehension.ts`, `phases/testing.ts`, and `record/` all read a
 * narrow, duck-typed subset — `{type:'assistant', message:{content:[{type:'text',…}]}}`
 * and `{type:'result', subtype, total_cost_usd, structured_output}` — so
 * matching that shape lets the provider change without touching a single
 * consumer. That is the strangler seam: this file is swappable, everything
 * downstream of it is not aware a swap happened.
 */
import { GoogleGenAI } from '@google/genai';
import type { Content, FunctionCall, GenerateContentResponse, Part } from '@google/genai';
import { randomUUID } from 'node:crypto';
import { resolve as resolvePath } from 'node:path';
import type { Query, SDKMessage } from '../protocol.js';
import { evaluateToolCall } from '../client.js';
import type { AuditLog, RunnerQueryConfig, SdkClient } from '../client.js';
import {
  BUILTIN_TOOLS,
  DEFAULT_BASH_TIMEOUT_MS,
  DEFAULT_MAX_OUTPUT_CHARS,
  truncate,
} from './builtin-tools.js';
import type { BuiltinTool, ToolContext, ToolResult } from './builtin-tools.js';
import { asToolResult } from './builtin-tools.js';
import { priceUsage } from './pricing.js';
import type { TokenUsage } from './pricing.js';

/**
 * The model each phase asks for, by what the phase needs rather than by name.
 *
 * A phase should not hard-code `gemini-2.5-pro`: it knows what kind of work
 * it is doing, not which model id is currently the right price/depth trade.
 * Naming the tier keeps that decision in one place and keeps the phases
 * provider-neutral — the Claude runtime ignores this field today and could
 * map it to its own tiers later without touching a phase.
 *
 * - `deep` — reasoning-depth-bound work. Comprehension reads an unfamiliar
 *   codebase and enumerates its capabilities, and under-enumerating there
 *   does not look like a failure: it silently shrinks the denominator every
 *   downstream score is computed against, so the run reports a high grade
 *   over a map that missed half the product.
 * - `fast` — many shallow tool calls against a running target, where depth
 *   buys little and volume costs a lot. Testing is the phase that burns the
 *   most tokens, so this is where the migration's cost saving actually lands.
 */
import { MODEL_CHAIN, type ModelTier } from '../../config/models.js';
export type { ModelTier };
export { MODEL_CHAIN };

/** The model a tier asks for first. The rest of its chain is the degrade path — see `MODEL_CHAIN`. */
export const MODEL_FOR_TIER: Readonly<Record<ModelTier, string>> = {
  deep: MODEL_CHAIN.deep[0] as string,
  fast: MODEL_CHAIN.fast[0] as string,
};

/**
 * Errors that mean "this model id is not callable with this key", as opposed
 * to "this call failed".
 *
 * Matched on text because the SDK surfaces the API's 404 as a message rather
 * than a typed condition. Deliberately narrow: a rate limit, a quota refusal
 * or a transient 503 must *not* land here, because falling back on those would
 * silently move a run to a weaker model over a condition that was going to
 * clear on its own — and the whole reason the chain exists is that a change of
 * model is a change in what the run can measure.
 */
function isModelUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    /\b404\b/.test(message) ||
    /NOT_FOUND/i.test(message) ||
    /no longer available/i.test(message) ||
    /is not found|not found for API version|does not exist/i.test(message)
  );
}

/**
 * Errors that mean the request never reached the API, as opposed to the API
 * answering with a refusal.
 *
 * The distinction is what makes retrying safe: a transport failure leaves the
 * conversation exactly as it was — `generate` threw before anything could be
 * appended to `contents` — so re-issuing the same request is not a second
 * attempt at a rejected thing, it is the first attempt at a thing that never
 * happened. A 400, a 429 or a safety refusal is the opposite and must surface.
 *
 * Node's fetch collapses most of these into the bare message "fetch failed"
 * with the real condition on `error.cause`, so the cause chain is walked too.
 * Deliberately narrow, for the same reason `isModelUnavailable` is: anything
 * matched here is retried at real cost, and a refusal that lands in this set
 * would be retried until the bound instead of being reported.
 */
function isTransportError(error: unknown): boolean {
  const messages: string[] = [];
  let current: unknown = error;
  for (let depth = 0; current !== undefined && current !== null && depth < 5; depth += 1) {
    if (current instanceof Error) {
      messages.push(current.message);
      const code = (current as NodeJS.ErrnoException).code;
      if (code !== undefined) messages.push(code);
      current = current.cause;
      continue;
    }
    // Only primitives are stringified. An arbitrary object would render as
    // "[object Object]", which cannot match any pattern below and would just
    // pad the haystack.
    if (typeof current === 'string') messages.push(current);
    else if (typeof current === 'number' || typeof current === 'boolean') messages.push(String(current));
    break;
  }
  const joined = messages.join(' | ');
  return (
    /fetch failed/i.test(joined) ||
    /socket hang up|network error|premature close/i.test(joined) ||
    /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|ERR_STREAM_PREMATURE_CLOSE|UND_ERR_(?:CONNECT_TIMEOUT|SOCKET|HEADERS_TIMEOUT|BODY_TIMEOUT))\b/.test(
      joined,
    )
  );
}

/**
 * Errors where the API answered, but its answer was "not now" rather than a
 * judgement about the request.
 *
 * Retrying is safe for the same reason it is for a transport failure, and for
 * a stronger one: a 503 means nothing was sampled, nothing was charged, and
 * `generate` threw before anything could be appended to `contents`. The
 * request is not being re-asked, it is being asked for the first time.
 *
 * This is a narrower set than "5xx". A 500 INTERNAL can mean the request
 * itself is what the server cannot process, in which case retrying it three
 * times just fails three times; only conditions that name their own
 * transience are listed. 429 is deliberately absent: `RESOURCE_EXHAUSTED` is
 * a quota decision, not a capacity blip, and retrying into it spends real
 * money to be refused again.
 *
 * Not folded into `isModelUnavailable`, whose own comment already excludes
 * "a transient 503" — falling back to a weaker model over a condition that
 * clears on its own would quietly change what the run can measure. The right
 * response to a capacity blip is the same request again, not a smaller model.
 */
function isTransientServiceError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return (
    /\b503\b/.test(message) ||
    /UNAVAILABLE/.test(message) ||
    /currently experiencing high demand/i.test(message) ||
    /(?:model|server) is overloaded/i.test(message)
  );
}

/** Why a failed request is worth re-issuing, or `null` if it is not. */
type TransientCause = 'transport' | 'service';

/**
 * Classifies a `generate` failure as re-issuable or not.
 *
 * Both arms share one retry budget on purpose: the budget exists to bound how
 * long a session may spend not making progress, and a run that alternates
 * between a flapping socket and an overloaded backend is not making progress
 * either way.
 */
function transientCause(error: unknown): TransientCause | null {
  if (isTransportError(error)) return 'transport';
  if (isTransientServiceError(error)) return 'service';
  return null;
}

/**
 * The tier assumed when a caller names none.
 *
 * `deep`, deliberately. An unspecified tier must never silently buy the
 * cheaper model: the way a too-small model fails here is by producing less,
 * and producing less is indistinguishable from a product that had less to
 * find. Paying more than necessary is visible on a bill; measuring less than
 * you claimed is not visible at all.
 */
export const DEFAULT_MODEL_TIER: ModelTier = 'deep';

/** Default model for a live run — the `deep` tier's model. */
export const DEFAULT_GEMINI_MODEL = MODEL_FOR_TIER[DEFAULT_MODEL_TIER];

/** Injectable so no test makes a live model call — see docs/CONVENTIONS.md "Testing". */
export interface GeminiClientDeps {
  /** Constructs the underlying SDK client. Tests substitute a stub. */
  readonly createClient: (apiKey: string) => GeminiLike;
  /**
   * Pins one model for every call, overriding the per-run tier. For tests and
   * for an operator who needs a specific model; absent is the normal case.
   */
  readonly model?: string;
  /** Overridable for deterministic message ids in tests. */
  readonly uuid: () => string;
  /**
   * Waits before a retry. Injectable so the retry bound can be tested without
   * a test actually waiting for it — every test substitutes an instant stub.
   */
  readonly sleep: (ms: number) => Promise<void>;
}

/** The slice of `GoogleGenAI` this runtime actually uses, named so a test can implement it without the whole SDK. */
export interface GeminiLike {
  readonly models: {
    generateContent(request: {
      model: string;
      contents: Content[];
      config?: Record<string, unknown>;
    }): Promise<GenerateContentResponse>;
  };
}

/**
 * Extra provider-neutral tools layered on top of the built-in four — the
 * runner's in-process MCP tools (`tools/http-capture.ts`'s `http_request`,
 * `tools/browser.ts`'s navigate/screenshot) once they are adapted.
 *
 * Passed in rather than imported so this module keeps knowing nothing about
 * the target environment, mirroring how `RunnerQueryConfig.mcpServers` was
 * threaded through under the SDK.
 */
export interface GeminiRunOptions {
  readonly extraTools?: readonly BuiltinTool[];
}

// ---------------------------------------------------------------------------
// Message construction — the SDKMessage-shaped stream
// ---------------------------------------------------------------------------

function assistantMessage(text: string, sessionId: string, uuid: string): SDKMessage {
  return {
    type: 'assistant',
    uuid,
    session_id: sessionId,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  } as unknown as SDKMessage;
}

/**
 * The `system`/`init` message the SDK opens a session with.
 *
 * Emitted here for one concrete reason: `record/recorder.ts`'s
 * `extractModel` reads `model` off exactly this message to stamp a fixture's
 * `meta.json`. A runtime that never emits it records every fixture as
 * `"model": "unknown"`, so nothing on disk would distinguish a Gemini
 * recording from a Claude one — and the first person to wonder which runtime
 * a fixture came from would have no way to find out.
 *
 * `tools` carries the names actually available to this session, which is the
 * other thing a fixture reader needs: a replayed stream that never calls
 * `browser_screenshot` looks identical whether the tool was withheld by
 * policy or simply never used.
 */
function initMessage(args: {
  readonly sessionId: string;
  readonly uuid: string;
  readonly model: string;
  readonly cwd: string;
  readonly toolNames: readonly string[];
}): SDKMessage {
  return {
    type: 'system',
    subtype: 'init',
    uuid: args.uuid,
    session_id: args.sessionId,
    model: args.model,
    cwd: args.cwd,
    tools: [...args.toolNames],
  } as unknown as SDKMessage;
}

/**
 * Announces that the tier's preferred model was unreachable and the run fell
 * back to another one.
 *
 * A `system` message rather than a log line, because the fact has to survive
 * where the run is read from: it goes into the recorded fixture and the run
 * transcript alongside the `init` message that names the model actually used.
 * A degrade that exists only in a container's stderr is a degrade nobody sees,
 * and this one changes what the phase was capable of measuring.
 */
function modelDegradedMessage(args: {
  readonly sessionId: string;
  readonly uuid: string;
  readonly preferred: string;
  readonly used: string;
  readonly reason: string;
}): SDKMessage {
  return {
    type: 'system',
    subtype: 'model_degraded',
    uuid: args.uuid,
    session_id: args.sessionId,
    preferred_model: args.preferred,
    model: args.used,
    reason: args.reason,
  } as unknown as SDKMessage;
}

/** Terminal message subtypes, matching the SDK's own vocabulary so `pipeline.ts`'s `terminationReasonFor` keeps working unchanged. */
export type ResultSubtype = 'success' | 'error_max_turns' | 'error_max_budget_usd' | 'error_during_execution';

function resultMessage(args: {
  readonly subtype: ResultSubtype;
  readonly costUsd: number;
  readonly sessionId: string;
  readonly uuid: string;
  readonly numTurns: number;
  readonly structuredOutput?: unknown;
  readonly errorText?: string;
}): SDKMessage {
  const message: Record<string, unknown> = {
    type: 'result',
    subtype: args.subtype,
    uuid: args.uuid,
    session_id: args.sessionId,
    total_cost_usd: args.costUsd,
    num_turns: args.numTurns,
    is_error: args.subtype !== 'success',
  };
  // Only a successful call carries structured output, matching
  // `record/structured-output.ts`, which skips any result whose subtype is
  // not 'success'. Attaching it to a budget-terminated result would make a
  // truncated answer indistinguishable from a complete one.
  if (args.subtype === 'success' && args.structuredOutput !== undefined) {
    message.structured_output = args.structuredOutput;
  }
  if (args.errorText !== undefined) {
    message.result = args.errorText;
  }
  return message as unknown as SDKMessage;
}

// ---------------------------------------------------------------------------
// Usage accounting
// ---------------------------------------------------------------------------

function usageOf(response: GenerateContentResponse): TokenUsage {
  const usage = response.usageMetadata;
  return {
    inputTokens: usage?.promptTokenCount ?? 0,
    outputTokens: (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
    cachedInputTokens: usage?.cachedContentTokenCount ?? 0,
  };
}

function textOf(response: GenerateContentResponse): string {
  const parts = response.candidates?.[0]?.content?.parts ?? [];
  return parts
    .map((part: Part) => (typeof part.text === 'string' ? part.text : ''))
    .filter((text) => text !== '')
    .join('\n');
}

function functionCallsOf(response: GenerateContentResponse): FunctionCall[] {
  const parts = response.candidates?.[0]?.content?.parts ?? [];
  return parts.map((part: Part) => part.functionCall).filter((call): call is FunctionCall => call !== undefined);
}

// ---------------------------------------------------------------------------
// Finish reasons
// ---------------------------------------------------------------------------

/**
 * The finish reasons that mean the model said everything it meant to say.
 *
 * Everything else Gemini can return — `MAX_TOKENS`, `SAFETY`, `RECITATION`,
 * `PROHIBITED_CONTENT`, `MALFORMED_FUNCTION_CALL`, `OTHER`, and the rest —
 * means the answer stopped before the model was finished with it.
 *
 * An absent reason is treated as complete because a stub, a proxy or an older
 * API version can legitimately omit the field, and refusing to proceed without
 * it would fail every such call rather than the truncated ones.
 */
const COMPLETE_FINISH_REASONS: ReadonlySet<string> = new Set(['STOP', 'FINISH_REASON_UNSPECIFIED']);

/** The one truncating finish reason the tool loop can recover from by asking again. */
export const MALFORMED_FUNCTION_CALL = 'MALFORMED_FUNCTION_CALL';

/**
 * How many times one turn may be re-issued after `MALFORMED_FUNCTION_CALL`.
 *
 * This reason is not like the others. `MAX_TOKENS` and the safety reasons mean
 * the model's answer itself was cut short, and asking again with the same
 * history reproduces it. `MALFORMED_FUNCTION_CALL` means the API could not
 * parse one tool call the model emitted: the model is fine, the conversation
 * is unchanged — nothing was appended to `contents`, because there was no
 * usable part to append — and the next sample of the same request usually
 * parses. Aborting instead discards the whole session, which for a testing
 * phase is fifty-odd turns of real HTTP evidence thrown away over one
 * unparseable argument blob, and degrades the phase to whatever its
 * checkpoints happened to carry.
 *
 * Bounded, because a request that is malformed every time is a real defect and
 * must surface as one rather than burn the turn and budget ceilings retrying.
 */
const MAX_MALFORMED_CALL_RETRIES = 2;

/**
 * How many times a request may be re-issued after a transient failure.
 *
 * Same shape of argument as `MAX_MALFORMED_CALL_RETRIES`, for causes that are
 * even further from the model: neither a dropped socket nor a 503 sampled a
 * response, charged for one, or appended anything to the conversation.
 * Aborting the session over either discards work that was already paid for.
 * Both happened during the Gemini re-record on 2026-08-15 and both cost real
 * fixtures: `target-web/run-5` lost a 15-turn comprehension phase and a 9-turn
 * testing phase, $0.58, to one socket error apiece; `target-web/run-3` then
 * lost its comprehension phase to a single 503 "experiencing high demand" and
 * produced a fixture with an empty capability map.
 *
 * Bounded and higher than the malformed-call bound, because a blip clears in a
 * retry or two while a genuinely unreachable or genuinely saturated API must
 * still be reported as such rather than retried until the turn ceiling.
 */
const MAX_TRANSIENT_RETRIES = 3;

/**
 * How long to wait before re-issuing, growing 2s, 4s, 8s.
 *
 * A dropped socket would usually survive an instant retry, but a backend
 * answering "spikes in demand are usually temporary" will almost certainly
 * still be saturated a millisecond later, so retrying without a pause converts
 * the retry budget into three guaranteed failures. Both causes back off, since
 * waiting costs a session nothing it was going to use.
 */
function retryDelayMs(attempt: number): number {
  return 2000 * 2 ** (attempt - 1);
}

/** The transcript line that records a request re-issued after a transient failure. */
function transientRetryNote(cause: TransientCause, turns: number, attempt: number, detail: string): string {
  const what =
    cause === 'transport'
      ? `the request on turn ${String(turns)} did not reach Gemini (${detail})`
      : `Gemini answered the request on turn ${String(turns)} as temporarily unavailable (${detail})`;
  return (
    `RUNTIME_NOTE: ${what}. ` +
    'No response was sampled and the conversation is unchanged, so the request is being re-issued ' +
    `after ${String(retryDelayMs(attempt))}ms (retry ${String(attempt)} of ${String(MAX_TRANSIENT_RETRIES)}).`
  );
}

/** The transcript line that records a re-issued turn, so the retry is never invisible. */
function malformedCallRetryNote(turns: number, attempt: number): string {
  return (
    `RUNTIME_NOTE: Gemini returned finishReason=${MALFORMED_FUNCTION_CALL} on turn ${String(turns)}. ` +
    'The API could not parse the tool call, and nothing was appended to the conversation, so the turn ' +
    `is being re-issued unchanged (retry ${String(attempt)} of ${String(MAX_MALFORMED_CALL_RETRIES)}).`
  );
}

/** The finish reason if it means the answer was cut short, otherwise `null`. */
function truncatingFinishReason(response: GenerateContentResponse): string | null {
  const reason = response.candidates?.[0]?.finishReason;
  if (reason === undefined || reason === null) return null;
  const name = String(reason);
  return COMPLETE_FINISH_REASONS.has(name) ? null : name;
}

/** What a given finish reason means for the run, in the terms an operator reading a failed phase needs. */
function finishReasonHelp(reason: string): string {
  switch (reason) {
    case 'MAX_TOKENS':
      return 'The model hit its output limit mid-answer, so what came back is a prefix of what it was writing.';
    case 'SAFETY':
    case 'PROHIBITED_CONTENT':
    case 'BLOCKLIST':
    case 'SPII':
    case 'IMAGE_SAFETY':
      return 'The response was filtered, so what came back is not the answer the model produced.';
    case 'RECITATION':
      return 'The response was suppressed for reciting training data, so the answer is incomplete.';
    case MALFORMED_FUNCTION_CALL:
      return (
        'The model emitted a tool call the API could not parse, so the turn produced neither an answer nor a ' +
        `usable call, and re-issuing it ${String(MAX_MALFORMED_CALL_RETRIES)} time(s) did not help.`
      );
    default:
      return 'The API stopped the response before the model finished it.';
  }
}

/**
 * Turns a truncated response into the error text the failed phase reports.
 *
 * This exists because the alternative is the worst failure this runtime has.
 * The loop's exit condition is "the model made no tool calls", and a response
 * cut short by `MAX_TOKENS` or a safety filter makes no tool calls either — so
 * without this check a truncated turn is read as *the model is done exploring*,
 * the run proceeds to structured output over half a conversation, and
 * comprehension emits a capability map that is short by however much the model
 * had left to say. Nothing downstream can tell that map from a complete one:
 * the phase reports success, the score is computed against the shrunken
 * denominator, and the report renders the missing half as a product that did
 * not have it. A loud failure costs a re-run; this costs a wrong answer
 * delivered with a grade on it.
 */
function truncatedAnswerText(reason: string, where: string, turns: number): string {
  return (
    `Gemini stopped early during ${where} (turn ${String(turns)}): finishReason=${reason}. ` +
    `${finishReasonHelp(reason)} ` +
    'Refusing to treat a truncated response as a finished answer, because a short capability map is ' +
    'indistinguishable from a small product once it reaches the report.'
  );
}

/**
 * How many bytes of image a single session may hold in `contents`.
 *
 * A second ceiling above `MODEL_CONTEXT_IMAGE_LIMIT`, which bounds one image
 * and says nothing about how many accumulate. The two costs are different:
 * one image is captured once, and every image in `contents` is re-sent on
 * every later turn of the session.
 *
 * 6MB of raw bytes is roughly 8MB of base64 — comfortably inside a 20MB
 * provider request limit even alongside a long transcript, while still
 * carrying about fifteen full-size viewport captures or many more typical
 * ones. Exceeding it does not fail the session: the capture and the evidence
 * still happen, and the tool result says in words that the model has not seen
 * that rendering.
 */
const SESSION_IMAGE_BUDGET_BYTES = 6 * 1024 * 1024;

/**
 * Bytes a base64 payload will occupy, near enough for a budget. Base64 is 4
 * characters per 3 bytes; the padding this ignores is at most two bytes.
 */
function approximateInlineBytes(base64: string): number {
  return Math.floor((base64.length * 3) / 4);
}

// ---------------------------------------------------------------------------
// Structured-output conformance
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Resolves a local `#/...` JSON pointer against the root of the schema
 * RESOURCE it appears in. A `$ref` this runtime cannot resolve returns
 * `undefined`, which the caller treats as "no schema here" and leaves the
 * value untouched — an unresolvable reference must never be an excuse to
 * start deleting fields.
 *
 * "Resource", not "document", and the distinction is the whole bug this
 * comment exists for. `TESTING_OUTPUT_SCHEMA` embeds `finding.schema.json`
 * whole, keeping its own `$id` — which JSON Schema 2020-12 says opens a new
 * schema resource, so a `#/$defs/recommendation` inside it resolves against
 * the embedded finding schema, not against the wrapper. Resolving it against
 * the wrapper finds nothing, because the wrapper has no `$defs` at all.
 *
 * Every one of a finding's sub-objects is reached by `$ref` — `location`,
 * `evidence[]`, `recommendation`, `cause` — so with the wrong root, all four
 * came back `undefined` and dropEmptyOptionalStrings walked straight past
 * them. A `recommendation.target_behavior: ""` therefore survived to
 * `validateFinding`, which compiles the real schema, sees `minLength: 1`, and
 * rejects — and `admitFinding` drops the whole finding.
 *
 * That is precisely the failure dropEmptyOptionalStrings was written to
 * prevent, one level down and costing findings instead of capabilities.
 */
function resolveSchemaRef(root: unknown, schema: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(schema)) return undefined;
  const ref = schema.$ref;
  if (typeof ref !== 'string') return schema;
  if (!ref.startsWith('#/')) return undefined;

  let node: unknown = root;
  for (const rawSegment of ref.slice(2).split('/')) {
    const segment = rawSegment.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isPlainObject(node)) return undefined;
    node = node[segment];
  }
  return isPlainObject(node) ? node : undefined;
}

/**
 * Drops optional string properties the model returned as `""` where the
 * schema requires at least one character.
 *
 * Gemini fills in every property it was shown, using an empty string for the
 * ones it has nothing to say about, and it does not enforce `minLength` while
 * doing so. Anthropic's runtime omitted them, so nothing downstream was ever
 * built to expect the difference.
 *
 * The cost of that mismatch is total, not cosmetic. A comprehension run
 * returned a good 15-capability map with `"exclusion_reason": ""` on every
 * entry — a field that only means anything when a human removes a capability.
 * `validateCapabilityMap` rejected all fifteen, the phase degraded to an empty
 * map, and the testing phase then opened with "Could you please provide the
 * Capabilities to test?" and reported zero dimensions and zero findings. A
 * fully-mapped product measured as a product with nothing in it, for one empty
 * string per capability.
 *
 * Deliberately narrow. A property is dropped only when all three hold: the
 * value is exactly `""`, the enclosing object's `required` list does not name
 * it, and its own subschema sets `minLength` of at least 1. A required field
 * that came back empty is left exactly as it is, so it still fails validation
 * loudly rather than being quietly conjured away — the point is to stop
 * discarding good data, not to start hiding bad data.
 */
export function dropEmptyOptionalStrings(value: unknown, schema: unknown, root: unknown): unknown {
  const resolved = resolveSchemaRef(root, schema);
  if (resolved === undefined) return value;

  // A subschema carrying its own `$id` is a new schema resource: every `#/`
  // ref beneath it resolves against IT, not against whatever document it was
  // embedded in. Recursing with the outer root instead is what made every
  // `$ref` inside an embedded finding.schema.json unresolvable.
  const scope = typeof resolved.$id === 'string' ? resolved : root;

  if (Array.isArray(value)) {
    const items = resolveSchemaRef(scope, resolved.items);
    if (items === undefined) return value;
    const itemScope = typeof items.$id === 'string' ? items : scope;
    return value.map((entry) => dropEmptyOptionalStrings(entry, items, itemScope));
  }

  if (!isPlainObject(value)) return value;
  const properties = resolved.properties;
  if (!isPlainObject(properties)) return value;
  const required = Array.isArray(resolved.required) ? resolved.required : [];

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const propertySchema = resolveSchemaRef(scope, properties[key]);
    if (propertySchema === undefined) {
      out[key] = entry;
      continue;
    }
    const minLength = propertySchema.minLength;
    if (
      entry === '' &&
      !required.includes(key) &&
      typeof minLength === 'number' &&
      minLength >= 1
    ) {
      continue;
    }
    out[key] = dropEmptyOptionalStrings(entry, propertySchema, scope);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The runtime
// ---------------------------------------------------------------------------

/**
 * Runs one session: prompt in, `SDKMessage`-shaped stream out.
 *
 * The loop terminates on whichever comes first — the model stopping its
 * function calls, `maxTurns`, or `maxBudgetUsd`. The budget is checked
 * *after* each call is priced and *before* the next is dispatched, because
 * Gemini bills for a call that has already returned: refusing to dispatch
 * the next one is the only enforcement point that can actually prevent
 * spend, and pretending the just-completed call was free would under-report
 * what the run cost.
 */
async function* runSession(
  prompt: string,
  config: RunnerQueryConfig,
  deps: GeminiClientDeps,
  options: GeminiRunOptions,
): AsyncGenerator<SDKMessage, void> {
  const sessionId = deps.uuid();
  const mountedRepoPath = resolvePath(config.mountedRepoPath);
  const cwd = config.cwd !== undefined ? resolvePath(config.cwd) : mountedRepoPath;

  // An explicit `deps.model` pins one model for every call and wins; otherwise
  // the phase's tier decides. Resolved per run rather than per client because
  // `run-command.ts` builds one client and drives every phase through it.
  //
  // A pinned model is a chain of one, on purpose: an operator who named a
  // model wants that model or a loud failure, not a quiet substitution.
  const tier = config.modelTier ?? DEFAULT_MODEL_TIER;
  const candidates: readonly string[] = deps.model !== undefined ? [deps.model] : MODEL_CHAIN[tier];
  const preferredModel = candidates[0] ?? MODEL_FOR_TIER[tier];

  const toolContext: ToolContext = {
    cwd,
    bashTimeoutMs: DEFAULT_BASH_TIMEOUT_MS,
    maxOutputChars: DEFAULT_MAX_OUTPUT_CHARS,
    // `RunnerQueryConfig.env` has always been documented as "base environment
    // the session's shell tool runs under -- explicit, not read from
    // `process.env` implicitly", and until now this runtime dropped it: the
    // credentials reached the shell only because `spawn` inherited the
    // runner's whole environment, which is the same accident that handed it
    // RUNNER_HMAC_SECRET. Threading it here is what makes the documented
    // channel real, and what keeps `describeCredentials`' promise to the
    // model true now that inheritance is gone.
    ...(config.env === undefined ? {} : { env: config.env }),
    ...(config.sandbox === undefined ? {} : { sandbox: config.sandbox }),
  };

  // Per-run tools arrive on the config (the target-facing http_request and
  // browser tools only exist once a target has been provisioned); the
  // constructor-level list stays for callers that have tools for every run.
  const tools = new Map<string, BuiltinTool>(BUILTIN_TOOLS);
  for (const extra of [...(options.extraTools ?? []), ...(config.extraTools ?? [])]) {
    tools.set(extra.name, extra);
  }

  const apiKey = config.apiKey;
  if (apiKey === undefined || apiKey === '') {
    yield resultMessage({
      subtype: 'error_during_execution',
      costUsd: 0,
      sessionId,
      uuid: deps.uuid(),
      numTurns: 0,
      errorText: 'No Gemini API key was supplied to the runner.',
    });
    return;
  }

  const client = deps.createClient(apiKey);

  // Resolved by the first call that succeeds, then fixed for the rest of the
  // run — including the structured-output call, which must be priced and
  // served by the same model the loop used.
  let resolvedModel: string | null = null;
  let degradedReason: string | null = null;

  /**
   * Dispatches one request, walking the tier's chain until a model answers.
   *
   * This is the preflight, done on the first *real* call rather than as a
   * separate probe. A probe would cost a request every run, and would still
   * race: a model can be retired between the probe and its use. Resolving on
   * the call that was going to happen anyway costs nothing and cannot be stale.
   *
   * It exists because `gemini-2.5-pro` was retired out from under this code
   * while still being listed by the ListModels endpoint. Before this, that
   * returned `error_during_execution` from every phase — a run that measured
   * nothing, reported nothing, and cost the customer a slot.
   */
  async function generate(request: {
    contents: Content[];
    config: Record<string, unknown>;
  }): Promise<{ response: GenerateContentResponse; model: string }> {
    if (resolvedModel !== null) {
      return { response: await client.models.generateContent({ model: resolvedModel, ...request }), model: resolvedModel };
    }

    let lastError: unknown;
    for (const candidate of candidates) {
      try {
        const response = await client.models.generateContent({ model: candidate, ...request });
        resolvedModel = candidate;
        if (candidate !== preferredModel) {
          degradedReason =
            `${preferredModel} is not callable with this API key ` +
            `(${lastError instanceof Error ? lastError.message : String(lastError)}); ` +
            `this session ran on ${candidate} instead. Measurement depth may differ from what the ${tier} tier specifies.`;
        }
        return { response, model: candidate };
      } catch (error) {
        if (!isModelUnavailable(error)) {
          throw error;
        }
        lastError = error;
      }
    }
    throw new Error(
      `no model in the "${tier}" tier is callable with this API key — tried ${candidates.join(', ')}. ` +
        `Last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }

  const toolNames = [...tools.keys()];
  let initEmitted = false;
  /** Emitted after the first successful call so `init` names the model that actually served the run, never one that turned out to be dead. */
  function* announceSession(model: string): Generator<SDKMessage, void> {
    if (initEmitted) return;
    initEmitted = true;
    yield initMessage({ sessionId, uuid: deps.uuid(), model, cwd, toolNames });
    if (degradedReason !== null) {
      yield modelDegradedMessage({
        sessionId,
        uuid: deps.uuid(),
        preferred: preferredModel,
        used: model,
        reason: degradedReason,
      });
    }
  }

  const contents: Content[] = [{ role: 'user', parts: [{ text: prompt }] }];
  const functionDeclarations = [...tools.values()].map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));

  let costUsd = 0;
  let turns = 0;
  // Cumulative size of the images this session is holding in `contents`. See
  // the attachment loop below.
  let imageBytesInSession = 0;
  let malformedCallRetries = 0;
  // Counted across the whole session, not per turn: a link that drops on three
  // separate turns is a failing link, and the bound exists to notice that.
  let transientRetries = 0;

  while (turns < config.maxTurns) {
    turns += 1;

    let response: GenerateContentResponse;
    let callModel: string;
    try {
      ({ response, model: callModel } = await generate({
        contents,
        config: {
          systemInstruction: config.systemPromptAppend,
          tools: [{ functionDeclarations }],
        },
      }));
    } catch (error) {
      const cause = transientCause(error);
      if (cause !== null && transientRetries < MAX_TRANSIENT_RETRIES) {
        transientRetries += 1;
        // `turns` is deliberately not rewound. The turn ceiling bounds how long
        // a session may run, and a re-issued request is more time spent, so
        // letting a flapping link buy free turns would defeat it.
        //
        // No budget check here, unlike the malformed-call retry below: this
        // failure happens before `costUsd` is touched, so the ceiling cannot
        // have been crossed since the previous turn's own check.
        yield assistantMessage(
          transientRetryNote(cause, turns, transientRetries, (error as Error).message),
          sessionId,
          deps.uuid(),
        );
        await deps.sleep(retryDelayMs(transientRetries));
        continue;
      }
      yield resultMessage({
        subtype: 'error_during_execution',
        costUsd,
        sessionId,
        uuid: deps.uuid(),
        numTurns: turns,
        errorText: `Gemini generateContent failed: ${(error as Error).message}`,
      });
      return;
    }

    yield* announceSession(callModel);

    costUsd += priceUsage(callModel, usageOf(response));

    const text = textOf(response);
    if (text !== '') {
      yield assistantMessage(text, sessionId, deps.uuid());
    }

    // After the partial text is emitted, so the truncated answer is still in
    // the transcript and the fixture — that prefix is the only evidence of
    // *where* the model ran out, and it is what makes the failure diagnosable
    // rather than merely reported.
    const truncatedBy = truncatingFinishReason(response);
    if (truncatedBy !== null) {
      if (truncatedBy === MALFORMED_FUNCTION_CALL && malformedCallRetries < MAX_MALFORMED_CALL_RETRIES) {
        malformedCallRetries += 1;
        // Visible in the transcript and therefore in the fixture: a session
        // that silently re-issued a turn is indistinguishable from one that
        // never needed to, and the retry is spend the operator paid for.
        yield assistantMessage(malformedCallRetryNote(turns, malformedCallRetries), sessionId, deps.uuid());
        if (costUsd >= config.maxBudgetUsd) {
          yield resultMessage({
            subtype: 'error_max_budget_usd',
            costUsd,
            sessionId,
            uuid: deps.uuid(),
            numTurns: turns,
            errorText: `Session stopped: $${costUsd.toFixed(4)} spent against a $${config.maxBudgetUsd.toFixed(2)} ceiling.`,
          });
          return;
        }
        continue;
      }
      yield resultMessage({
        subtype: 'error_during_execution',
        costUsd,
        sessionId,
        uuid: deps.uuid(),
        numTurns: turns,
        errorText: truncatedAnswerText(truncatedBy, 'the tool loop', turns),
      });
      return;
    }

    const calls = functionCallsOf(response);
    if (calls.length === 0) {
      // The model is done exploring. Structured output, if this call wants
      // it, is a separate constrained request — see below.
      break;
    }

    // Record the model's own turn before appending our tool results, so the
    // transcript Gemini sees on the next call is a valid alternating history.
    contents.push({ role: 'model', parts: response.candidates?.[0]?.content?.parts ?? [] });

    const responseParts: Part[] = [];
    for (const call of calls) {
      const name = call.name ?? '';
      const args = (call.args ?? {});
      const result = await dispatchTool(name, args, tools, toolContext, config.auditLog, sessionId, mountedRepoPath, cwd, config.nonDestructiveOnly);
      responseParts.push({ functionResponse: { name, response: { output: result.text } } });

      // Images ride in the same user turn, immediately after the
      // functionResponse they belong to. They cannot ride *inside* it: the
      // Gemini API types a functionResponse's payload as JSON, so an image
      // has to be its own part, and the ordering is what associates the two.
      //
      // Until this existed every tool returned a string, so the visual
      // producer graded renderings it had never seen — and a model that
      // cannot see a page does not say so, it says the page is fine. See
      // ToolImage's doc comment.
      //
      // The session budget below is the second ceiling this needs, and the
      // per-image one does not imply it. `contents` is append-only and re-sent
      // whole on every later turn, including the structured-output call that
      // is the only request whose value crosses the phase boundary — so an
      // attached image is paid for on every remaining turn, not once. D5 on a
      // 95-capability target gets ~456 turns and attaches up to two viewport
      // PNGs per `inspect_layout`; at 300KB each, forty of them put ~16MB of
      // base64 in every subsequent request. Gemini answers an oversized
      // request with 400, and `isTransientUpstreamError` classes 400 as
      // non-transient, so `withTransientRetry` does not retry: the batch
      // throws and every capability in it is blocked. Long before that, the
      // resident images are re-billed as input tokens on every turn.
      for (const image of result.images ?? []) {
        const bytes = approximateInlineBytes(image.data);
        if (imageBytesInSession + bytes > SESSION_IMAGE_BUDGET_BYTES) {
          // Said out loud, never dropped silently. A model that is not told an
          // image is missing describes the page anyway, which is the exact
          // failure attaching images was added to end. The model is the
          // consumer that acts on this, so the disclosure goes in the turn
          // rather than into a counter nothing reads.
          responseParts.push({
            text:
              `[The rendering this tool captured is stored as evidence but was NOT attached: this session has ` +
              `reached its ceiling for images held in context. You have not seen it. Report only what the ` +
              `measurements above establish, and do not describe this rendering.]`,
          });
          continue;
        }
        imageBytesInSession += bytes;
        responseParts.push({ inlineData: { mimeType: image.mimeType, data: image.data } });
      }
    }
    contents.push({ role: 'user', parts: responseParts });

    if (costUsd >= config.maxBudgetUsd) {
      yield resultMessage({
        subtype: 'error_max_budget_usd',
        costUsd,
        sessionId,
        uuid: deps.uuid(),
        numTurns: turns,
        errorText: `Session stopped: $${costUsd.toFixed(4)} spent against a $${config.maxBudgetUsd.toFixed(2)} ceiling.`,
      });
      return;
    }
  }

  if (turns >= config.maxTurns) {
    yield resultMessage({
      subtype: 'error_max_turns',
      costUsd,
      sessionId,
      uuid: deps.uuid(),
      numTurns: turns,
      errorText: `Session stopped after ${String(turns)} turns.`,
    });
    return;
  }

  // ---- Structured output -------------------------------------------------
  // Gemini cannot reliably combine function declarations with a response
  // schema in a single request, so the structured answer is a separate,
  // tool-free call against the conversation the loop just built. This also
  // makes the boundary explicit: exactly one request produces the value that
  // crosses it (docs/CONVENTIONS.md hard invariant 2).
  let structuredOutput: unknown;
  if (config.structuredOutputSchema !== undefined) {
    try {
      // Retried on a transient failure for the same reason the tool loop is,
      // and with more at stake: this is the one request whose value crosses the
      // boundary, so losing it discards every turn above it. Both causes have
      // done exactly that — `target-web/run-5`'s comprehension fixture came
      // back with nothing after 15 turns of real work when the socket dropped
      // here, and `target-web/run-3`'s came back with an empty capability map
      // after 8 turns when this call drew a 503.
      let final: GenerateContentResponse;
      let finalModel: string;
      for (;;) {
        try {
          ({ response: final, model: finalModel } = await generate({
            contents,
            config: {
              systemInstruction: config.systemPromptAppend,
              responseMimeType: 'application/json',
              responseJsonSchema: config.structuredOutputSchema,
            },
          }));
          break;
        } catch (error) {
          const cause = transientCause(error);
          if (cause === null || transientRetries >= MAX_TRANSIENT_RETRIES) throw error;
          transientRetries += 1;
          yield assistantMessage(
            transientRetryNote(cause, turns, transientRetries, (error as Error).message),
            sessionId,
            deps.uuid(),
          );
          await deps.sleep(retryDelayMs(transientRetries));
        }
      }
      costUsd += priceUsage(finalModel, usageOf(final));
      // Checked before parsing rather than left to `JSON.parse` to fail on its
      // own. Truncated JSON usually does fail to parse, but "Unexpected end of
      // JSON input" names the symptom and not the cause, and a schema whose
      // trailing fields are all optional can truncate into something that
      // parses — a structurally valid object missing exactly the findings the
      // model had not written yet.
      const truncatedBy = truncatingFinishReason(final);
      if (truncatedBy !== null) {
        throw new Error(truncatedAnswerText(truncatedBy, 'the structured-output call', turns));
      }
      structuredOutput = dropEmptyOptionalStrings(
        JSON.parse(textOf(final)),
        config.structuredOutputSchema,
        config.structuredOutputSchema,
      );
    } catch (error) {
      yield resultMessage({
        subtype: 'error_during_execution',
        costUsd,
        sessionId,
        uuid: deps.uuid(),
        numTurns: turns,
        errorText: `Structured output call failed: ${(error as Error).message}`,
      });
      return;
    }
  }

  yield resultMessage({
    subtype: 'success',
    costUsd,
    sessionId,
    uuid: deps.uuid(),
    numTurns: turns,
    structuredOutput,
  });
}

/**
 * Executes one tool call behind the same policy gate the SDK's
 * `PreToolUse` hook and `canUseTool` applied.
 *
 * Under the SDK those were two independent gates and this is one, which is
 * a real reduction in defense-in-depth — but the layer that was removed was
 * the *duplicate* of this check, not a different one. The coarse
 * `disallowedTools` layer is replaced by something stronger: the write
 * tools are not implemented in this runtime at all, so an unknown-tool call
 * has nothing to reach.
 *
 * Every call is audited, allowed or denied, exactly as before.
 */
async function dispatchTool(
  name: string,
  args: Record<string, unknown>,
  tools: ReadonlyMap<string, BuiltinTool>,
  toolContext: ToolContext,
  auditLog: AuditLog,
  sessionId: string,
  mountedRepoPath: string,
  cwd: string,
  nonDestructiveOnly: boolean | undefined,
): Promise<ToolResult> {
  const toolUseId = randomUUID();
  const decision = evaluateToolCall(name, args, { mountedRepoPath, cwd, nonDestructiveOnly });

  auditLog.append({
    source: 'PreToolUse',
    tool_name: name,
    tool_use_id: toolUseId,
    session_id: sessionId,
    decision: decision.decision,
    reason: decision.reason,
    resolved_path: decision.resolvedPath,
  });

  if (decision.decision === 'deny') {
    return { text: `Denied: ${decision.reason}` };
  }

  const tool = tools.get(name);
  if (tool === undefined) {
    // Loud rather than silent: a no-op response would read to the model as
    // "the tool ran and found nothing", which is the failure mode where a
    // capability gets scored against evidence that was never collected.
    return { text: `Error: no tool named "${name}" is available in this session. Available tools: ${[...tools.keys()].sort().join(', ')}.` };
  }

  try {
    return asToolResult(await tool.run(args, toolContext));
  } catch (error) {
    return { text: truncate(`Error running ${name}: ${(error as Error).message}`, toolContext.maxOutputChars) };
  }
}

/**
 * Creates the Gemini-backed `SdkClient`. Drop-in for `createSdkClient` —
 * same interface, same `mode: 'live'`, same `RunnerQueryConfig`, so
 * `run-command.ts` and `record-command.ts` swap one constructor call.
 */
export function createGeminiSdkClient(
  deps: Partial<GeminiClientDeps> = {},
  options: GeminiRunOptions = {},
): SdkClient {
  const resolved: GeminiClientDeps = {
    createClient: deps.createClient ?? ((apiKey) => new GoogleGenAI({ apiKey })),
    // Left undefined when unset, rather than defaulted to a model id here:
    // a value at this level would pin every phase to one model and make
    // `RunnerQueryConfig.modelTier` dead. The default lives at the tier.
    ...(deps.model === undefined ? {} : { model: deps.model }),
    uuid: deps.uuid ?? (() => randomUUID()),
    sleep:
      deps.sleep ??
      ((ms) =>
        new Promise((resolve) => {
          setTimeout(resolve, ms);
        })),
  };

  return {
    mode: 'live',
    run(prompt, config) {
      return runSession(prompt, config, resolved, options) as unknown as Query;
    },
  };
}
