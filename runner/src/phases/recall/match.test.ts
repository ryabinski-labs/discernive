/**
 * Regression coverage for `dedupeEnumeratedItems` — QA follow-up to FR-1.8.
 *
 * `dedupeEnumeratedItems` unions any two `EnumeratedItem`s that share *any*
 * `matchKeys` entry. `makeHttpItem` gives every method-specific item both a
 * method-scoped key ("GET /tasks") and a path-only key ("/tasks") so it can
 * match a Capability Map entry_point that omitted a method. But that same
 * path-only key is *also* shared by every other method on the same path, so
 * two independently-real endpoints — "GET /tasks" and "POST /tasks" — union
 * into a single group via that shared key and only one survives dedup. This
 * silently drops real, distinct entry points (any path with >1 HTTP method,
 * which is most REST APIs) from `enumerated`/`misses` — a direct violation
 * of AC2 ("every documented operation is enumerated") and AC3, and it is
 * exactly what makes `recall.test.ts`'s AC2 test and its
 * "enumerates nested chi.Route groups" test fail.
 */
import { describe, expect, it } from 'vitest';
import { buildMappedKeys, dedupeEnumeratedItems, isMapped, makeCliItem, makeGraphqlItem, makeHttpItem } from './match.js';
import type { Capability, CapabilityMap } from '../../schemas/index.js';

describe('dedupeEnumeratedItems — distinct HTTP methods on the same path', () => {
  it('does not collapse GET and POST on the same path into one item', () => {
    const items = [
      makeHttpItem('route_table', 'GET', '/tasks', 'routes.go:1'),
      makeHttpItem('route_table', 'POST', '/tasks', 'routes.go:2'),
    ];
    const deduped = dedupeEnumeratedItems(items);
    expect(deduped.map((i) => i.identifier).sort()).toEqual(['GET /tasks', 'POST /tasks']);
  });

  it('does not collapse GET and DELETE on the same parameterized path into one item', () => {
    const items = [
      makeHttpItem('openapi', 'GET', '/tasks/{id}', 'openapi.yaml#GET /tasks/{id}'),
      makeHttpItem('openapi', 'DELETE', '/tasks/{id}', 'openapi.yaml#DELETE /tasks/{id}'),
    ];
    const deduped = dedupeEnumeratedItems(items);
    expect(deduped.map((i) => i.identifier).sort()).toEqual(['DELETE /tasks/:param', 'GET /tasks/:param']);
  });

  it('still collapses the SAME method+path rediscovered by two different sources into one corroborated item', () => {
    const items = [
      makeHttpItem('route_table', 'GET', '/healthz', 'routes.go:6'),
      makeHttpItem('crawl', 'GET', '/healthz', 'https://app.example.test/healthz'),
    ];
    const deduped = dedupeEnumeratedItems(items);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]?.identifier).toBe('GET /healthz');
    expect(deduped[0]?.evidence).toContain('independently corroborated');
  });
});

/**
 * The other half of the same trade-off. Keying dedup narrowly on method+path
 * keeps distinct verbs apart (above), but it also stopped a method-*unknown*
 * discovery from ever meeting the method-known one for the same page, so a
 * single route found by two sources was counted as two entry points.
 *
 * Live run dd0d91df (example-math, 2026-08-13) reported 43 comprehension misses;
 * 10 were this double-count — a Vue Router path with no method alongside the
 * crawl's `GET` of the same path. Both land in the recall denominator, so the
 * reported recall (62.93%) understated the Capability Map by roughly ten
 * points, and the report listed each page twice as separately missed surface.
 */
describe('dedupeEnumeratedItems — a method-unknown path and a method-known one', () => {
  it('collapses a route-table path with no method into the crawl GET of the same path', () => {
    const items = [
      makeHttpItem('route_table', undefined, '/blog', 'router/index.ts:12'),
      makeHttpItem('crawl', 'GET', '/blog', 'https://example-math.test/blog'),
    ];
    const deduped = dedupeEnumeratedItems(items);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]?.identifier).toBe('GET /blog');
  });

  it('keeps the absorbed source as corroboration rather than discarding it', () => {
    const items = [
      makeHttpItem('route_table', undefined, '/pricing', 'router/index.ts:20'),
      makeHttpItem('crawl', 'GET', '/pricing', 'https://example-math.test/pricing'),
    ];
    const deduped = dedupeEnumeratedItems(items);
    expect(deduped[0]?.evidence).toContain('route_table');
  });

  // The regression the directional absorption exists to avoid: were the
  // method-unknown item simply unioned with everything sharing its path, GET
  // and POST would become transitively equal and one would vanish.
  it('does not let a method-unknown path merge two distinct verbs together', () => {
    const items = [
      makeHttpItem('route_table', undefined, '/tasks', 'router/index.ts:3'),
      makeHttpItem('openapi', 'GET', '/tasks', 'openapi.yaml#GET /tasks'),
      makeHttpItem('openapi', 'POST', '/tasks', 'openapi.yaml#POST /tasks'),
    ];
    const deduped = dedupeEnumeratedItems(items);
    expect(deduped.map((i) => i.identifier).sort()).toEqual(['GET /tasks', 'POST /tasks']);
  });

  it('keeps a method-unknown path that no method-known discovery covers', () => {
    const items = [
      makeHttpItem('route_table', undefined, '/app/settings', 'router/index.ts:31'),
      makeHttpItem('crawl', 'GET', '/pricing', 'https://example-math.test/pricing'),
    ];
    const deduped = dedupeEnumeratedItems(items);
    expect(deduped.map((i) => i.identifier).sort()).toEqual(['/app/settings', 'GET /pricing']);
  });

  // Absorption keys on the normalized path, so it must not reach across
  // different paths that merely share a prefix.
  it('does not absorb a path into a different path that shares a prefix', () => {
    const items = [
      makeHttpItem('route_table', undefined, '/blog/archive', 'router/index.ts:40'),
      makeHttpItem('crawl', 'GET', '/blog', 'https://example-math.test/blog'),
    ];
    const deduped = dedupeEnumeratedItems(items);
    expect(deduped).toHaveLength(2);
  });

  // Non-HTTP shapes share the code path and must be untouched by it.
  it('leaves CLI and GraphQL discoveries alone', () => {
    const items = [
      makeCliItem('cli_help', ['tasks', 'list'], '--help'),
      makeGraphqlItem('graphql', 'query', 'tasks', 'schema.graphql:4'),
      makeHttpItem('crawl', 'GET', '/tasks', 'https://app.test/tasks'),
    ];
    const deduped = dedupeEnumeratedItems(items);
    expect(deduped).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// The capability_key fallback in buildMappedKeys.
//
// `9ae3ab2` (2026-08-06) wrote the fallback when a capability_key's middle
// segment really was the entry point, so "web:/login:magic-link-signin"
// yielded a usable "/login". `aa44f5b` (2026-08-08) then constrained the key
// to surface:group:verb-noun and documented that a path "must never appear as
// the group segment", keeping the legacy shape only for maps captured before
// the constraint. From that commit the fallback stopped degrading and started
// fabricating: a compliant group name ("seats") expands into a CLI key and two
// GraphQL operation keys, none of which can collide with an HTTP route, so
// every capability that reached it was silently recorded as matching nothing.

function capabilityWithoutEntryPoints(key: string): Capability {
  return {
    capability_key: key,
    name: key,
    surface: 'api',
    // Deliberately absent to reproduce the map shape example-math run 085edab6
    // actually produced; the schema now rejects this, and buildMappedKeys must
    // not invent a match for it either.
    entry_points: undefined as unknown as [string, ...string[]],
    criticality: 'medium',
    intended_behavior: 'does the thing',
    acceptance_criteria: ['works'],
    provenance: 'auto',
    provenance_actor: 'system',
    provenance_at: '2026-08-16T00:00:00.000Z',
  };
}

function mapOf(...capabilities: Capability[]): CapabilityMap {
  return { product_summary: 'A product under test.', detected_stack: {}, capabilities };
}

describe('buildMappedKeys — capability_key fallback', () => {
  it('contributes no keys for a compliant group segment, rather than keys that cannot match', () => {
    const keys = buildMappedKeys(mapOf(capabilityWithoutEntryPoints('api:seats:list-seats')));
    expect([...keys], 'a plain group name is not an entry point and must not become one').toEqual([]);
  });

  it('still resolves the legacy path-shaped group segment kept for pre-aa44f5b maps', () => {
    const keys = buildMappedKeys(mapOf(capabilityWithoutEntryPoints('web:/login:magic-link-signin')));
    expect(keys.has('/login'), `expected "/login" among ${JSON.stringify([...keys])}`).toBe(true);
  });

  it('does not report a discovered route as mapped just because a group name resembles it', () => {
    const map = mapOf(capabilityWithoutEntryPoints('api:seats:list-seats'));
    const discovered = makeHttpItem('route_table', 'GET', '/app/seats', 'backend/internal/routes/seats.go:1');
    expect(isMapped(discovered, buildMappedKeys(map))).toBe(false);
  });

  it('matches on entry_points when the capability declares them', () => {
    const cap = { ...capabilityWithoutEntryPoints('api:seats:list-seats'), entry_points: ['GET /app/seats'] as [string, ...string[]] };
    const discovered = makeHttpItem('route_table', 'GET', '/app/seats', 'backend/internal/routes/seats.go:1');
    expect(isMapped(discovered, buildMappedKeys(mapOf(cap)))).toBe(true);
  });
});
