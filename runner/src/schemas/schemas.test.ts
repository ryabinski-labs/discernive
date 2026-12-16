import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { AnySchema, ValidateFunction } from 'ajv';
import { beforeAll, describe, expect, it } from 'vitest';
import type { CapabilityMap, DimensionResult, Finding } from './index.js';

// ajv-formats and ajv's own default export are typed as pure ESM (`export
// default X`) but ship as CJS, which trips "not constructable"/"not
// callable" under this project's moduleResolution: NodeNext + strict
// esModuleInterop (a known dual-package hazard — see ajv-validator/ajv#2047).
// Ajv2020 has a real named export so it imports cleanly above; ajv-formats
// only has a default export, so it's pulled in via createRequire and typed
// by hand instead of fighting the interop resolution.
const require = createRequire(import.meta.url);
const addFormats = require('ajv-formats') as (ajv: Ajv2020) => void;

/**
 * Validates the three canonical Appendix A/B/C JSON Schemas (draft 2020-12)
 * against committed samples, and asserts that the invariants called out in
 * docs/CONVENTIONS.md hard invariant 2 (evidence minItems 1, recommendation
 * required, additionalProperties: false everywhere) are actually enforced —
 * not just documented.
 */

function loadJson<T>(relativePath: string): T {
  const url = new URL(relativePath, import.meta.url);
  const raw = readFileSync(fileURLToPath(url), 'utf8');
  return JSON.parse(raw) as T;
}

interface Schema {
  readonly $id?: string;
}

const capabilityMapSchema = loadJson<Schema>('./capability_map.schema.json');
const findingSchema = loadJson<Schema>('./finding.schema.json');
const dimensionResultSchema = loadJson<Schema>('./dimension_result.schema.json');

// Kept loosely typed (not the generated interfaces) because the rejection
// tests below deliberately construct invalid payloads — unknown properties,
// truncated tuples — that the generated types correctly refuse to type-check.
// See the "generated types" describe block for the typed, compile-time-checked
// read of these same samples.
const capabilityMapSample = loadJson<Record<string, unknown>>('./samples/capability_map.sample.json');
const findingSample = loadJson<Record<string, unknown>>('./samples/finding.sample.json');
const dimensionResultSample = loadJson<Record<string, unknown>>('./samples/dimension_result.sample.json');

let validateCapabilityMap: ValidateFunction;
let validateFinding: ValidateFunction;
let validateDimensionResult: ValidateFunction;

beforeAll(() => {
  // strictRequired is off because the if/then blocks below require a
  // property (exclusion_reason, blocked_reason) that is declared in the
  // parent schema's `properties`, not re-declared inside `then` — valid,
  // idiomatic draft 2020-12; Ajv's strict mode just wants it local.
  const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
  addFormats(ajv);
  validateCapabilityMap = ajv.compile(capabilityMapSchema as AnySchema);
  validateFinding = ajv.compile(findingSchema as AnySchema);
  validateDimensionResult = ajv.compile(dimensionResultSchema as AnySchema);
});

/** Deep-clones so a mutation in one test can never leak into another. */
function clone<T>(value: T): T {
  return structuredClone(value);
}

describe('schema shape', () => {
  it('parses all three schemas as draft 2020-12 with a $schema of that draft', () => {
    for (const schema of [capabilityMapSchema, findingSchema, dimensionResultSchema]) {
      expect((schema as { $schema?: string }).$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    }
  });

  it('declares a unique, stable $id for each schema', () => {
    const ids = [capabilityMapSchema.$id, findingSchema.$id, dimensionResultSchema.$id];
    for (const id of ids) {
      expect(typeof id).toBe('string');
      expect(id).toMatch(/^https:\/\//);
    }
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('compiles all three schemas without error under Ajv2020', () => {
    expect(validateCapabilityMap).toBeTypeOf('function');
    expect(validateFinding).toBeTypeOf('function');
    expect(validateDimensionResult).toBeTypeOf('function');
  });

  it('names every property in snake_case across all three schemas', () => {
    const snakeCase = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
    const propertyNames: string[] = [];

    function collect(node: unknown): void {
      if (Array.isArray(node)) {
        for (const item of node) collect(item);
        return;
      }
      if (node === null || typeof node !== 'object') return;
      const obj = node as Record<string, unknown>;
      if (obj.properties && typeof obj.properties === 'object') {
        propertyNames.push(...Object.keys(obj.properties));
      }
      for (const value of Object.values(obj)) collect(value);
    }

    collect(capabilityMapSchema);
    collect(findingSchema);
    collect(dimensionResultSchema);

    expect(propertyNames.length).toBeGreaterThan(0);
    for (const name of propertyNames) {
      expect(name).toMatch(snakeCase);
    }
  });

  it('carries all seven PRD dimensions in the dimension enum, with a comment that this run only emits functional and reliability', () => {
    const sevenDimensions = ['functional', 'reliability', 'usability', 'documentation', 'visual', 'performance', 'security'];
    const findingDimension = (findingSchema as { properties: { dimension: { enum: string[]; $comment?: string } } })
      .properties.dimension;
    const dimensionResultDimension = (
      dimensionResultSchema as { properties: { dimension: { enum: string[]; $comment?: string } } }
    ).properties.dimension;

    expect(findingDimension.enum.sort()).toEqual([...sevenDimensions].sort());
    expect(dimensionResultDimension.enum.sort()).toEqual([...sevenDimensions].sort());
    expect(findingDimension.$comment).toMatch(/functional and reliability/);
    expect(dimensionResultDimension.$comment).toMatch(/functional and reliability/);
  });

  it('includes blocked in the dimension_result confidence enum', () => {
    const confidence = (dimensionResultSchema as { properties: { confidence: { enum: string[] } } }).properties
      .confidence;
    expect(confidence.enum).toContain('blocked');
  });

  it('includes unconfirmed in the finding source enum (FR-3.3)', () => {
    const source = (findingSchema as { properties: { source: { enum: string[] } } }).properties.source;
    expect(source.enum).toContain('unconfirmed');
  });
});

// -----------------------------------------------------------------------
// handoff.schema.json — the wire subset of HandoffPayload the control
// plane's POST /internal/runs/{id}/results decodes, plus this task's
// run_mode addition. Kept as its own Ajv instance/describe block rather
// than folded into "schema shape" above, which is deliberately scoped to
// the three canonical Appendix A/B/C schemas.
// -----------------------------------------------------------------------

const handoffSchema = loadJson<Schema>('./handoff.schema.json');
const handoffSample = loadJson<Record<string, unknown>>('./samples/handoff.sample.json');
let validateHandoff: ValidateFunction;

beforeAll(() => {
  const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
  addFormats(ajv);
  validateHandoff = ajv.compile(handoffSchema as AnySchema);
});

describe('handoff schema', () => {
  it('parses as draft 2020-12 with a $schema of that draft and a unique $id', () => {
    expect((handoffSchema as { $schema?: string }).$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(handoffSchema.$id).toMatch(/^https:\/\//);
  });

  it('declares run_mode as a required property with exactly the live/replay enum', () => {
    const doc = handoffSchema as { required: string[]; properties: { run_mode: { enum: string[] } } };
    expect(doc.required).toContain('run_mode');
    expect(doc.properties.run_mode.enum).toEqual(['live', 'replay']);
  });

  // The disclosure only works if it survives into what a reader sees, and the
  // schema is the contract anything downstream validates against. Declared
  // here for the same reason run_mode is: a field the contract does not name
  // is a field nothing is obliged to keep -- which is how the control plane
  // ended up dropping it (#236). `additionalProperties: true` means an
  // undeclared field passes silently, so nothing else would have caught this.
  it('declares sandbox as a required property carrying both kind and isolation', () => {
    const doc = handoffSchema as {
      required: string[];
      properties: { sandbox: { required: string[]; properties: Record<string, unknown> } };
    };
    expect(doc.required).toContain('sandbox');
    expect(doc.properties.sandbox.required).toEqual(['kind', 'isolation']);
  });

  it('accepts the committed handoff sample', () => {
    const valid = validateHandoff(handoffSample);
    expect(validateHandoff.errors, JSON.stringify(validateHandoff.errors)).toBeNull();
    expect(valid).toBe(true);
  });

  it('rejects a hand-off missing run_mode', () => {
    const bad = clone(handoffSample);
    delete bad.run_mode;
    expect(validateHandoff(bad)).toBe(false);
    expect(validateHandoff.errors?.some((e) => e.message?.includes('run_mode'))).toBe(true);
  });

  it('rejects a hand-off missing sandbox', () => {
    const bad = clone(handoffSample);
    delete bad.sandbox;
    expect(validateHandoff(bad)).toBe(false);
    expect(validateHandoff.errors?.some((e) => e.message?.includes('sandbox'))).toBe(true);
  });

  // A `kind` with no `isolation` is the shape that licenses a claim by
  // omission: a reader sees 'podman' and supplies the isolation themselves.
  it('rejects a sandbox that names an implementation without stating what it isolates', () => {
    const bad = clone(handoffSample);
    bad.sandbox = { kind: 'podman' };
    expect(validateHandoff(bad)).toBe(false);
  });

  it('rejects a run_mode outside the closed live/replay vocabulary', () => {
    const bad = clone(handoffSample);
    bad.run_mode = 'dry_run';
    expect(validateHandoff(bad)).toBe(false);
  });
});

describe('committed samples', () => {
  it('accepts the capability_map sample', () => {
    const valid = validateCapabilityMap(capabilityMapSample);
    expect(validateCapabilityMap.errors, JSON.stringify(validateCapabilityMap.errors)).toBeNull();
    expect(valid).toBe(true);
  });

  it('accepts the finding sample', () => {
    const valid = validateFinding(findingSample);
    expect(validateFinding.errors, JSON.stringify(validateFinding.errors)).toBeNull();
    expect(valid).toBe(true);
  });

  it('accepts the dimension_result sample', () => {
    const valid = validateDimensionResult(dimensionResultSample);
    expect(validateDimensionResult.errors, JSON.stringify(validateDimensionResult.errors)).toBeNull();
    expect(valid).toBe(true);
  });
});

describe('finding rejections', () => {
  it('rejects a finding with an empty evidence array', () => {
    const bad = clone(findingSample);
    bad.evidence = [];
    expect(validateFinding(bad)).toBe(false);
  });

  it('rejects a finding whose recommendation lacks location', () => {
    const bad = clone(findingSample);
    const recommendation = bad.recommendation as Record<string, unknown>;
    delete recommendation.location;
    expect(validateFinding(bad)).toBe(false);
  });

  it('rejects a finding with an empty recommendation.location', () => {
    const bad = clone(findingSample);
    (bad.recommendation as Record<string, unknown>).location = '';
    expect(validateFinding(bad)).toBe(false);
  });

  it('rejects a finding missing recommendation entirely', () => {
    const bad = clone(findingSample);
    delete bad.recommendation;
    expect(validateFinding(bad)).toBe(false);
  });

  it('rejects a finding carrying an unknown top-level property', () => {
    const bad = clone(findingSample);
    bad.unexpected_field = 'nope';
    expect(validateFinding(bad)).toBe(false);
  });

  it('rejects a finding carrying an unknown property inside a nested object', () => {
    const bad = clone(findingSample);
    (bad.location as Record<string, unknown>).unexpected = 'nope';
    expect(validateFinding(bad)).toBe(false);
  });

  it('rejects a finding with a confidence value outside the enum', () => {
    const bad = clone(findingSample);
    bad.confidence = 'blocked'; // valid for dimension_result, not for finding
    expect(validateFinding(bad)).toBe(false);
  });

  it('rejects a finding with a source value outside the enum', () => {
    const bad = clone(findingSample);
    bad.source = 'a-model-just-said-so';
    expect(validateFinding(bad)).toBe(false);
  });
});

// FR-3.3: "unreproducible is not a bug" — source = reproduced must carry a
// non-empty reproduction_steps; source = unconfirmed is exempt, since an
// unconfirmed finding by definition was never reproduced.
describe('finding reproduction_steps requirement (FR-3.3)', () => {
  it('rejects source reproduced with reproduction_steps absent', () => {
    const bad = clone(findingSample);
    bad.source = 'reproduced';
    delete bad.reproduction_steps;
    expect(validateFinding(bad)).toBe(false);
  });

  it('rejects source reproduced with an empty reproduction_steps array', () => {
    const bad = clone(findingSample);
    bad.source = 'reproduced';
    bad.reproduction_steps = [];
    expect(validateFinding(bad)).toBe(false);
  });

  it('accepts source unconfirmed with reproduction_steps absent', () => {
    const ok = clone(findingSample);
    ok.source = 'unconfirmed';
    delete ok.reproduction_steps;
    expect(validateFinding(ok), JSON.stringify(validateFinding.errors)).toBe(true);
  });
});

describe('capability_map rejections', () => {
  it('rejects a capability without provenance', () => {
    const bad = clone(capabilityMapSample);
    const capabilities = bad.capabilities as Array<Record<string, unknown>>;
    delete capabilities[0]!.provenance;
    expect(validateCapabilityMap(bad)).toBe(false);
  });

  it('rejects a capability carrying an unknown property', () => {
    const bad = clone(capabilityMapSample);
    const capabilities = bad.capabilities as Array<Record<string, unknown>>;
    capabilities[0]!.unexpected_field = 'nope';
    expect(validateCapabilityMap(bad)).toBe(false);
  });

  it('rejects a capability_map carrying an unknown top-level property', () => {
    const bad = clone(capabilityMapSample);
    bad.unexpected_field = 'nope';
    expect(validateCapabilityMap(bad)).toBe(false);
  });
});

// `entry_points` is the only field phase 1.8 can match a capability against.
// While it was optional, a comprehension map that omitted it validated
// cleanly and then reported a recall estimate of 0% — not a low recall, a
// measurement that never happened, which the report published alongside
// low_confidence_map as though it had. Observed on example-math run 085edab6:
// 48 of 48 capabilities arrived with no entry_points and all 83
// independently-discovered entry points were recorded as comprehension
// misses. The tool-call layer is where that is made impossible.
describe('entry_points is required and non-empty', () => {
  it('rejects a capability with no entry_points at all', () => {
    const bad = clone(capabilityMapSample);
    const capabilities = bad.capabilities as Array<Record<string, unknown>>;
    delete capabilities[0]!.entry_points;
    expect(validateCapabilityMap(bad)).toBe(false);
  });

  it('rejects a capability whose entry_points is an empty array', () => {
    const bad = clone(capabilityMapSample);
    const capabilities = bad.capabilities as Array<Record<string, unknown>>;
    capabilities[0]!.entry_points = [];
    expect(validateCapabilityMap(bad)).toBe(false);
  });

  it('rejects a capability whose only entry point is the empty string', () => {
    const bad = clone(capabilityMapSample);
    const capabilities = bad.capabilities as Array<Record<string, unknown>>;
    capabilities[0]!.entry_points = [''];
    expect(validateCapabilityMap(bad)).toBe(false);
  });

  it('accepts a source location, so background/scheduled capabilities can still comply', () => {
    const map = clone(capabilityMapSample);
    const capabilities = map.capabilities as Array<Record<string, unknown>>;
    capabilities[0]!.entry_points = ['backend/cmd/scheduler/main.go'];
    expect(validateCapabilityMap(map), JSON.stringify(validateCapabilityMap.errors)).toBe(true);
  });
});

// runner-stable-capability-keys: capability_key must take the single
// documented form surface:group:verb-noun — lowercase, hyphen-separated,
// no HTTP method, path, whitespace or slash anywhere the group/verb-noun
// segments could carry one. The route belongs in entry_points/location,
// never in the key's identity (docs/CONVENTIONS.md — the wire contract is
// enforced by `pattern`, not just documented).
describe('capability_key form (surface:group:verb-noun) — this task AC1', () => {
  function withCapabilityKey(key: string): Record<string, unknown> {
    const map = clone(capabilityMapSample);
    const capabilities = map.capabilities as Array<Record<string, unknown>>;
    capabilities[0]!.capability_key = key;
    return map;
  }

  it('accepts the documented surface:group:verb-noun form', () => {
    const valid = validateCapabilityMap(withCapabilityKey('web:notes:create-note'));
    expect(validateCapabilityMap.errors, JSON.stringify(validateCapabilityMap.errors)).toBeNull();
    expect(valid).toBe(true);
  });

  it.each([
    ['web:POST /api/auth/logout:account-logout', 'an HTTP method and request path used as the key itself'],
    ['Web:Notes:Create', 'uppercase surface/group/verb-noun segments'],
    ['web:notes:create note', 'whitespace inside the verb-noun segment'],
  ])('rejects "%s" (%s)', (key) => {
    expect(validateCapabilityMap(withCapabilityKey(key)), `expected "${key}" to fail capability_key pattern validation`).toBe(false);
  });
});

// ADR 0051 — a capability is served somewhere in particular. Before these
// two fields existed a capability had no way to say it lived on a different
// host or spoke something other than HTTP, so run e315b7bb probed Example's
// discovery, relay, blog and invite services at the one api_base_url and
// filed High findings against four services it never reached. `origin` is
// constrained to an absolute http(s) URL here rather than left free-form,
// because a bare host would be resolved by promotion and the promotion is
// exactly where a wrong host comes from.
describe('origin and protocol (ADR 0051)', () => {
  function withCapabilityFields(fields: Record<string, unknown>): Record<string, unknown> {
    const map = clone(capabilityMapSample);
    const capabilities = map.capabilities as Array<Record<string, unknown>>;
    Object.assign(capabilities[0]!, fields);
    return map;
  }

  it('accepts a capability that names its own origin', () => {
    const valid = validateCapabilityMap(withCapabilityFields({ origin: 'https://bootstrap.example.dev' }));
    expect(validateCapabilityMap.errors, JSON.stringify(validateCapabilityMap.errors)).toBeNull();
    expect(valid).toBe(true);
  });

  it('accepts an origin carrying an explicit port, which is how a non-default listener is written', () => {
    expect(validateCapabilityMap(withCapabilityFields({ origin: 'https://relay.example.dev:9090' }))).toBe(true);
  });

  // The project's own base_url is stored with one (`https://app.example.dev/`),
  // so a model copying an origin out of config writes it this way. Rejecting
  // it would fail a map over punctuation; `normalizeOrigin` strips it.
  it('accepts an origin written with a trailing slash', () => {
    expect(validateCapabilityMap(withCapabilityFields({ origin: 'https://app.example.dev/' }))).toBe(true);
  });

  it('rejects an origin carrying a path, which is an entry point and not an origin', () => {
    expect(validateCapabilityMap(withCapabilityFields({ origin: 'https://mbx.example.dev/v1/params' }))).toBe(false);
  });

  it.each([
    ['mbx.example.dev', 'a bare host — promoting this to an origin is where a wrong host would come from'],
    ['/v1/params', 'a path, which names no host at all'],
    ['ftp://files.example.dev', 'a scheme the runner cannot probe'],
    ['', 'the empty string, which must be omitted rather than written blank'],
  ])('rejects origin "%s" (%s)', (origin) => {
    expect(validateCapabilityMap(withCapabilityFields({ origin })), `expected origin "${origin}" to be rejected`).toBe(false);
  });

  it.each(['http', 'non_http'])('accepts protocol "%s"', (protocol) => {
    expect(validateCapabilityMap(withCapabilityFields({ protocol })), JSON.stringify(validateCapabilityMap.errors)).toBe(true);
  });

  it('rejects a protocol outside the enum, so an unrecognized value never reaches the runner as data', () => {
    expect(validateCapabilityMap(withCapabilityFields({ protocol: 'grpc' }))).toBe(false);
  });

  it('accepts a capability that names neither, which is every capability on a single-origin product', () => {
    const map = clone(capabilityMapSample);
    const capabilities = map.capabilities as Array<Record<string, unknown>>;
    expect(capabilities[0]).not.toHaveProperty('origin');
    expect(validateCapabilityMap(map)).toBe(true);
  });
});

describe('dimension_result rejections', () => {
  it('rejects a confidence value outside the enum', () => {
    const bad = clone(dimensionResultSample);
    bad.confidence = 'sort-of';
    expect(validateDimensionResult(bad)).toBe(false);
  });

  it('rejects confidence = blocked without a blocked_reason', () => {
    const bad = clone(dimensionResultSample);
    bad.confidence = 'blocked';
    expect(validateDimensionResult(bad)).toBe(false);
  });

  it('rejects a dimension_result carrying an unknown property', () => {
    const bad = clone(dimensionResultSample);
    bad.unexpected_field = 'nope';
    expect(validateDimensionResult(bad)).toBe(false);
  });
});

describe('generated types (runner/src/schemas/types.gen.ts)', () => {
  // Typed reads of the same committed samples used above. If a schema change
  // isn't matched by re-running `make generate`, these assignments stop
  // compiling — a compile-time check on top of the runtime Ajv checks above.
  it('the committed capability_map sample satisfies CapabilityMap', () => {
    const typed = loadJson<CapabilityMap>('./samples/capability_map.sample.json');
    expect(typed.capabilities.length).toBeGreaterThan(0);
    expect(typed.capabilities[0]?.capability_key).toBeTruthy();
  });

  it('the committed finding sample satisfies Finding', () => {
    const typed = loadJson<Finding>('./samples/finding.sample.json');
    expect(typed.evidence.length).toBeGreaterThan(0);
    expect(typed.recommendation.location).toBeTruthy();
  });

  it('the committed dimension_result sample satisfies DimensionResult', () => {
    const typed = loadJson<DimensionResult>('./samples/dimension_result.sample.json');
    expect(typed.capability_key).toBeTruthy();
    expect(typed.score).toBeGreaterThanOrEqual(0);
  });
});
