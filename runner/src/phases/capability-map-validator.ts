/**
 * Ajv2020 validator for `capability_map.schema.json`, shared by the
 * comprehension phase (which validates every structured output before
 * calling the run "completed" rather than "degraded") and its tests. Mirrors
 * the compile pattern `runner/src/schemas/schemas.test.ts` already uses —
 * see that file's comment for why `ajv-formats` is pulled in via
 * `createRequire` instead of a normal import.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { AnySchema, ValidateFunction } from 'ajv';

const require = createRequire(import.meta.url);
const addFormats = require('ajv-formats') as (ajv: Ajv2020) => void;

const SCHEMA_PATH = fileURLToPath(new URL('../schemas/capability_map.schema.json', import.meta.url));

/** The raw JSON Schema this module validates against — also what `structuredOutputSchema` binds the SDK's `outputFormat: { type: 'json_schema' }` call to (docs/CONVENTIONS.md hard invariant 2). */
export const CAPABILITY_MAP_SCHEMA: Record<string, unknown> = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')) as Record<string, unknown>;

const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
addFormats(ajv);
const validateFn: ValidateFunction = ajv.compile(CAPABILITY_MAP_SCHEMA as AnySchema);

export type CapabilityMapValidation = { readonly valid: true } | { readonly valid: false; readonly errors: readonly string[] };

/** Validates `candidate` against the committed `capability_map.schema.json` (draft 2020-12). */
export function validateCapabilityMap(candidate: unknown): CapabilityMapValidation {
  const ok = validateFn(candidate);
  if (ok) {
    return { valid: true };
  }
  const errors = (validateFn.errors ?? []).map((error) => `${error.instancePath || '(root)'} ${error.message ?? ''}`.trim());
  return { valid: false, errors };
}
