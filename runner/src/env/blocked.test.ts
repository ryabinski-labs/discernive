import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { AnySchema, ValidateFunction } from 'ajv';
import { beforeAll, describe, expect, it } from 'vitest';
import { blockAllCapabilities, blockUnassessedCapabilities, formatBlockedReason, SCORED_DIMENSIONS } from './blocked.js';
import type { ProvisioningFailure } from './types.js';

/**
 * Validates every `DimensionResult` `blockAllCapabilities` produces
 * against the real `dimension_result.schema.json` — the same schema
 * `runner/src/schemas/schemas.test.ts` validates the wire contract
 * against — so this stays honest about acceptance criterion 2 ("every
 * capability is marked blocked with a machine-readable reason") rather
 * than only asserting against the hand-typed `DimensionResult` interface.
 */
let validateDimensionResult: ValidateFunction;

beforeAll(() => {
  const schemaUrl = new URL('../schemas/dimension_result.schema.json', import.meta.url);
  const schema = JSON.parse(readFileSync(fileURLToPath(schemaUrl), 'utf8')) as AnySchema;
  const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
  validateDimensionResult = ajv.compile(schema);
});

const timeoutFailure: ProvisioningFailure = {
  status: 'provisioning_failed',
  reason: 'provisioning_timeout',
  message: 'Provisioning did not complete within the 120000ms timebox.',
  readinessChecks: [{ kind: 'dns', ok: true, detail: 'resolved', durationMs: 5 }],
};

describe('blockAllCapabilities — acceptance criterion 2', () => {
  it('produces one blocked DimensionResult per (capability, scored dimension) pair — every capability, none skipped', () => {
    const capabilities = [{ capability_key: 'web:/login:sign-in' }, { capability_key: 'api:/orders:create-order' }, { capability_key: 'cli:deploy:deploy-command' }];

    const results = blockAllCapabilities(capabilities, timeoutFailure);

    expect(results).toHaveLength(capabilities.length * SCORED_DIMENSIONS.length);
    for (const capability of capabilities) {
      const forCapability = results.filter((r) => r.capability_key === capability.capability_key);
      expect(forCapability.map((r) => r.dimension).sort()).toEqual([...SCORED_DIMENSIONS].sort());
      for (const result of forCapability) {
        expect(result.confidence).toBe('blocked');
      }
    }
  });

  it('every result carries a machine-readable blocked_reason (the ProvisioningFailureReason code, not just prose)', () => {
    const results = blockAllCapabilities([{ capability_key: 'web:/login:sign-in' }], timeoutFailure);

    for (const result of results) {
      expect(result.blocked_reason).toBeDefined();
      expect(result.blocked_reason).toContain('provisioning_timeout');
      // Machine-readable: a caller can split on ":" and switch on the first token.
      expect(result.blocked_reason?.split(':')[0]).toBe('provisioning_timeout');
    }
  });

  it('carries the reason code for every ProvisioningFailureReason value, not just provisioning_timeout', () => {
    const reasons: ProvisioningFailure['reason'][] = ['invalid_configuration', 'dns_unresolved', 'tcp_unreachable', 'http_non_2xx_3xx', 'login_smoke_failed', 'provisioning_timeout'];

    for (const reason of reasons) {
      const failure: ProvisioningFailure = { status: 'provisioning_failed', reason, message: `failed: ${reason}`, readinessChecks: [] };
      const [result] = blockAllCapabilities([{ capability_key: 'web:/x:y' }], failure);
      expect(result?.blocked_reason?.startsWith(`${reason}:`)).toBe(true);
    }
  });

  it('returns an empty array, not a throw, for an empty capability list — the run still hands off cleanly', () => {
    expect(blockAllCapabilities([], timeoutFailure)).toEqual([]);
  });

  it('every produced result validates against the real dimension_result.schema.json (not just the hand-typed interface)', () => {
    const results = blockAllCapabilities([{ capability_key: 'web:/login:sign-in' }, { capability_key: 'api:/orders:create-order' }], timeoutFailure);

    for (const result of results) {
      const ok = validateDimensionResult(result);
      expect(ok, JSON.stringify(validateDimensionResult.errors)).toBe(true);
    }
  });

  it('a blocked result without blocked_reason would fail schema validation — proving the schema actually enforces the invariant this function relies on', () => {
    const results = blockAllCapabilities([{ capability_key: 'web:/login:sign-in' }], timeoutFailure);
    const [result] = results;
    if (result === undefined) throw new Error('expected at least one result');
    const withoutReason: Record<string, unknown> = { ...result };
    delete withoutReason.blocked_reason;
    expect(validateDimensionResult(withoutReason)).toBe(false);
  });
});

describe('formatBlockedReason', () => {
  it('prefixes the machine-readable reason code before the human-readable message', () => {
    expect(formatBlockedReason(timeoutFailure)).toBe(`provisioning_timeout: ${timeoutFailure.message}`);
  });
});

describe('blockUnassessedCapabilities — a gap in the run is stated, not fatal', () => {
  const caps = [
    { capability_key: 'api:budget:view-budget' },
    { capability_key: 'api:budget:set-budget' },
    { capability_key: 'api:quotes:list-quotes' },
  ];

  const assessed = [
    {
      capability_key: 'api:budget:view-budget',
      dimension: 'functional' as const,
      score: 5,
      confidence: 'tested' as const,
      rationale: 'exercised',
      scenarios_run: 2,
    },
  ];

  it('fills every capability the testing phase never reported on', () => {
    const filled = blockUnassessedCapabilities(caps, assessed);

    // Two unassessed capabilities × the scored dimensions, plus the one real result.
    expect(filled).toHaveLength(assessed.length + 2 * SCORED_DIMENSIONS.length);
    const keys = new Set(filled.map((r) => r.capability_key));
    expect(keys).toEqual(new Set(caps.map((c) => c.capability_key)));
  });

  it('never rewrites a result the run did produce', () => {
    const filled = blockUnassessedCapabilities(caps, assessed);
    const original = filled.find((r) => r.capability_key === 'api:budget:view-budget');

    expect(original).toEqual(assessed[0]);
  });

  it('blames the run, not the product', () => {
    const filled = blockUnassessedCapabilities(caps, assessed);
    const added = filled.find((r) => r.capability_key === 'api:quotes:list-quotes');

    expect(added?.confidence).toBe('blocked');
    expect(added?.score).toBe(0);
    expect(added?.blocked_reason).toContain('not_assessed:');
    // A customer must not read a platform gap as a defect in their product.
    expect(added?.blocked_reason).toContain('not an observation about the product');
  });

  it('is a no-op when every capability was assessed', () => {
    const everything = caps.flatMap((c) =>
      SCORED_DIMENSIONS.map((dimension) => ({
        capability_key: c.capability_key,
        dimension,
        score: 5,
        confidence: 'tested' as const,
        rationale: 'exercised',
        scenarios_run: 1,
      })),
    );

    expect(blockUnassessedCapabilities(caps, everything)).toHaveLength(everything.length);
  });
});
