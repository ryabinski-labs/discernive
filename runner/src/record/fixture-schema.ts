import type { CapturedEvidence } from '../evidence/recorder.js';
import { Ajv } from 'ajv';
import type { ErrorObject, Schema } from 'ajv';

/**
 * One recorded `SDKMessage`-shaped event, one per line of `messages.ndjson`.
 * Every SDK message variant carries a `type` discriminant; that's the only
 * thing validated at this shell stage — per-type schemas (matching the
 * SDK's full `SDKMessage` union) would duplicate the SDK's own `sdk.d.ts`
 * and are intentionally not re-declared here.
 */
export interface RecordedMessage {
  readonly type: string;
  readonly [key: string]: unknown;
}

/**
 * `meta.json` — everything about a recorded run that isn't itself an
 * `SDKMessage`: what produced it, what it cost, and enough of a fingerprint
 * of the `query()` options to tell whether a fixture is stale against the
 * code that recorded it. `fixture_version` is bumped on any breaking change
 * to either this shape or the `messages.ndjson` line shape.
 */
export interface FixtureMeta {
  readonly fixture_version: 1;
  /** Directory name this fixture lives under, e.g. "example-run" for fixtures/example-run/. */
  readonly fixture_id: string;
  /** Path (repo-relative) to the project the run was recorded against. */
  readonly project: string;
  readonly run_id: string;
  /** Model id from the recorded `system`/`init` message, e.g. "claude-opus-4-6-20261101". */
  readonly model: string;
  /** skills/bundle.json's bundle_version at record time — see runner/src/skills.ts. */
  readonly bundle_version: string;
  /** sha256 of the canonicalized `query()` Options this run was recorded with — see options-hash.ts. Lets a later run detect that the options shape changed since this fixture was captured. */
  readonly options_hash: string;
  /** Cumulative `total_cost_usd` from the run's final `result` message. */
  readonly cost_usd: number;
  readonly message_count: number;
  readonly started_at: string;
  readonly completed_at: string;
  /**
   * Provenance of this fixture's `messages.ndjson`. `'live'` means
   * `recorder.ts` wrote it from a real `SDKMessage` stream produced by an
   * actual model call — `options_hash`, `cost_usd`, timestamps and message
   * bodies are all measured, not typed. `'synthetic'` means a human or
   * script hand-authored the messages (e.g. to exercise a code path a live
   * capture hasn't reached yet); every derived number in the file
   * (`options_hash`, `cost_usd`, `message_count`, timestamps) is illustrative
   * only and must never be reported as a measurement (docs/m0-gates.md
   * NFR-16 in particular). `recorder.ts` is the only writer allowed to set
   * `'live'`, and only after draining a real stream — never as a default.
   */
  readonly capture: 'live' | 'synthetic';
}

const RECORDED_MESSAGE_SCHEMA: Schema = {
  type: 'object',
  properties: {
    type: { type: 'string', minLength: 1 },
  },
  required: ['type'],
  additionalProperties: true,
};

const FIXTURE_META_SCHEMA: Schema = {
  type: 'object',
  properties: {
    fixture_version: { const: 1 },
    fixture_id: { type: 'string', minLength: 1 },
    project: { type: 'string', minLength: 1 },
    run_id: { type: 'string', minLength: 1 },
    model: { type: 'string', minLength: 1 },
    bundle_version: { type: 'string', minLength: 1 },
    options_hash: { type: 'string', minLength: 1 },
    cost_usd: { type: 'number', minimum: 0 },
    message_count: { type: 'integer', minimum: 0 },
    started_at: { type: 'string', minLength: 1 },
    completed_at: { type: 'string', minLength: 1 },
    capture: { enum: ['live', 'synthetic'] },
  },
  required: [
    'fixture_version',
    'fixture_id',
    'project',
    'run_id',
    'model',
    'bundle_version',
    'options_hash',
    'cost_usd',
    'message_count',
    'started_at',
    'completed_at',
    'capture',
  ],
  additionalProperties: false,
};

const ajv = new Ajv({ allErrors: true });
const validateRecordedMessage = ajv.compile(RECORDED_MESSAGE_SCHEMA);
const validateFixtureMeta = ajv.compile(FIXTURE_META_SCHEMA);

export type ValidationResult = { valid: true } | { valid: false; errors: string[] };

function toResult(validator: { errors?: ErrorObject[] | null }, ok: boolean): ValidationResult {
  if (ok) {
    return { valid: true };
  }
  const errors = (validator.errors ?? []).map((error) => `${error.instancePath || '(root)'} ${error.message ?? ''}`.trim());
  return { valid: false, errors };
}

/** Validates a parsed JSON value as a `RecordedMessage` (one `messages.ndjson` line). */
export function checkRecordedMessage(candidate: unknown): ValidationResult {
  return toResult(validateRecordedMessage, validateRecordedMessage(candidate) === true);
}

/** Validates a parsed JSON value as `FixtureMeta` (the whole of `meta.json`). */
export function checkFixtureMeta(candidate: unknown): ValidationResult {
  return toResult(validateFixtureMeta, validateFixtureMeta(candidate) === true);
}

/** A fully loaded fixture: validated meta plus its ordered message stream. */
export interface RunFixture {
  readonly meta: FixtureMeta;
  readonly messages: readonly RecordedMessage[];
  /**
   * The artifacts the recording run's capture tools produced, when the
   * fixture carries an `evidence.json`.
   *
   * Undefined and empty are different answers and both are real. Undefined
   * means the fixture predates evidence persistence — nobody recorded whether
   * anything was captured. Empty means a recorder was present and produced
   * nothing, which is a finding about that run rather than a gap in the
   * fixture format.
   */
  readonly evidence?: readonly CapturedEvidence[];
}
