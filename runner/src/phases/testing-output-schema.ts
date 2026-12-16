/**
 * Phase 3 (D1/D2 capability testing) structured-output boundary.
 *
 * docs/CONVENTIONS.md hard invariant 2: "Findings and DimensionResults leave
 * the model only through `outputFormat: { type: 'json_schema' }` ... bound
 * to `finding.schema.json` and `dimension_result.schema.json`." A single SDK
 * `query()` call binds to exactly one schema, so `TESTING_OUTPUT_SCHEMA`
 * wraps both canonical schemas — *unmodified, embedded whole, each keeping
 * its own `$id`* — as the `items` of two top-level arrays. Embedding a
 * schema by `$id` inside another is a first-class JSON Schema 2020-12
 * feature (it opens a new schema resource at that point), so every internal
 * `$ref` inside `finding.schema.json` (e.g. `#/$defs/location`) still
 * resolves correctly relative to its own embedded `$id`, not the wrapper's.
 *
 * This module intentionally does **not** `ajv.compile()` the wrapper
 * itself — `validateFinding`/`validateDimensionResult` below compile
 * `finding.schema.json`/`dimension_result.schema.json` directly (their own
 * files, their own `$id`, same pattern as `capability-map-validator.ts`),
 * which is both simpler (no risk of Ajv's schema-id registry colliding
 * between a standalone compile and an embedded copy of the same `$id`) and
 * a more literal reading of "bound to finding.schema.json and
 * dimension_result.schema.json": every Finding/DimensionResult `testing.ts`
 * accepts is validated against the real, unmodified schema file, not a
 * derived copy.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { AnySchema, ValidateFunction } from 'ajv';

const require = createRequire(import.meta.url);
const addFormats = require('ajv-formats') as (ajv: Ajv2020) => void;

function loadSchema(relativePath: string): Record<string, unknown> {
  const url = new URL(relativePath, import.meta.url);
  return JSON.parse(readFileSync(fileURLToPath(url), 'utf8')) as Record<string, unknown>;
}

/** The real, unmodified `finding.schema.json` — also what `TESTING_OUTPUT_SCHEMA` embeds. */
export const FINDING_SCHEMA: Record<string, unknown> = loadSchema('../schemas/finding.schema.json');
/** The real, unmodified `dimension_result.schema.json` — also what `TESTING_OUTPUT_SCHEMA` embeds. */
export const DIMENSION_RESULT_SCHEMA: Record<string, unknown> = loadSchema('../schemas/dimension_result.schema.json');

/**
 * The schema bound to this phase's single `query()` call via
 * `structuredOutputSchema` (`outputFormat: { type: 'json_schema' }`).
 * `dimension_results` is required (even an all-blocked run reports one
 * entry per capability/dimension — acceptance criterion 4); `findings` may
 * be an empty array (a capability can test clean).
 */
export const TESTING_OUTPUT_SCHEMA: Record<string, unknown> = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://schemas.testing-platform.dev/v1/testing_phase_output.schema.json',
  title: 'TestingPhaseOutput',
  description:
    "Phase 3 D1/D2 structured-output boundary. Every item embeds finding.schema.json / dimension_result.schema.json verbatim (own $id, own $defs) — see this file's module doc.",
  type: 'object',
  required: ['dimension_results', 'findings'],
  additionalProperties: false,
  properties: {
    dimension_results: { type: 'array', items: DIMENSION_RESULT_SCHEMA },
    findings: { type: 'array', items: FINDING_SCHEMA },
  },
};

const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
addFormats(ajv);
const validateFindingFn: ValidateFunction = ajv.compile(FINDING_SCHEMA as AnySchema);
const validateDimensionResultFn: ValidateFunction = ajv.compile(DIMENSION_RESULT_SCHEMA as AnySchema);

export type SchemaValidation = { readonly valid: true } | { readonly valid: false; readonly errors: readonly string[] };

function toResult(fn: ValidateFunction, candidate: unknown): SchemaValidation {
  const ok = fn(candidate);
  if (ok) {
    return { valid: true };
  }
  const errors = (fn.errors ?? []).map((error) => `${error.instancePath || '(root)'} ${error.message ?? ''}`.trim());
  return { valid: false, errors };
}

/**
 * Validates `candidate` against the real, committed `finding.schema.json`
 * (evidence `minItems: 1`, `recommendation` required, `additionalProperties:
 * false`) — this is "the schema layer", not post-hoc code (acceptance
 * criterion 1). A `Finding` that fails this is dropped by `testing.ts`, per
 * FR-3.2 ("dropped, not downgraded").
 */
export function validateFinding(candidate: unknown): SchemaValidation {
  return toResult(validateFindingFn, candidate);
}

/** Validates `candidate` against the real, committed `dimension_result.schema.json`. */
export function validateDimensionResult(candidate: unknown): SchemaValidation {
  return toResult(validateDimensionResultFn, candidate);
}
