import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Capability, CapabilityMap } from '../schemas/index.js';
import { LocalPathRepoSource } from '../repo/local-path.js';
import type { RepoSource } from '../repo/types.js';
import { runRecallPhase } from './recall.js';
import type { CliRunner, DegradedSource, FetchFn } from './recall/types.js';

const TESTDATA_DIR = fileURLToPath(new URL('./recall/testdata', import.meta.url));
const FIXED_NOW = new Date('2026-08-06T12:00:00.000Z');

function repoAt(dir: string): RepoSource {
  return new LocalPathRepoSource({ sourcePath: `${TESTDATA_DIR}/${dir}` });
}

function cap(overrides: Partial<Capability> & Pick<Capability, 'capability_key' | 'name' | 'surface'>): Capability {
  return {
    // Inert placeholder so the builder satisfies the now-required field; every
    // call site that cares about matching passes its own `entry_points`, and
    // this one is shaped so it can never collide with a discovered route.
    entry_points: ['GET /__recall_test_default__'],
    criticality: 'medium',
    intended_behavior: 'does the thing',
    acceptance_criteria: ['works'],
    provenance: 'auto',
    provenance_actor: 'system',
    provenance_at: FIXED_NOW.toISOString(),
    ...overrides,
  };
}

function emptyMap(capabilities: Capability[] = []): CapabilityMap {
  return { product_summary: 'fixture product', detected_stack: {}, capabilities };
}

describe('runRecallPhase — AC1: output shape', () => {
  it('returns exactly {enumerated, mapped, misses[], degraded_sources, ran_at, elapsed_ms} — never a precomputed ratio', async () => {
    const result = await runRecallPhase({
      repoSource: repoAt('api-repo'),
      capabilityMap: emptyMap(),
      now: () => FIXED_NOW,
    });

    expect(Object.keys(result).sort()).toEqual(['degraded_sources', 'elapsed_ms', 'enumerated', 'mapped', 'misses', 'ran_at'].sort());

    // No "recall"/ratio-shaped key anywhere in the payload — the ratio is
    // Go's to compute from enumerated/mapped (AC4). Deliberately checks
    // keys only, not a substring of the whole serialized payload: evidence
    // text can legitimately contain "operationId", which itself contains
    // the substring "ratio" ("ope-ratio-n") — a payload-wide substring
    // check would misfire on real, harmless evidence text.
    const allKeys = new Set<string>();
    const collectKeys = (value: unknown): void => {
      if (Array.isArray(value)) {
        value.forEach(collectKeys);
      } else if (value !== null && typeof value === 'object') {
        for (const [key, v] of Object.entries(value)) {
          allKeys.add(key.toLowerCase());
          collectKeys(v);
        }
      }
    };
    collectKeys(result);
    for (const key of allKeys) {
      expect(key).not.toContain('recall');
      expect(key).not.toBe('ratio');
      expect(key).not.toContain('_ratio');
    }
    // No aggregate-only miss-count field anywhere — misses.length is the only count.
    expect(result).not.toHaveProperty('miss_count');
    expect(result).not.toHaveProperty('missCount');

    expect(typeof result.enumerated).toBe('number');
    expect(typeof result.mapped).toBe('number');
    expect(result.enumerated).toBe(result.mapped + result.misses.length);
    for (const miss of result.misses) {
      expect(Object.keys(miss).sort()).toEqual(['evidence', 'identifier', 'source']);
      expect(['route_table', 'crawl', 'openapi', 'graphql', 'cli_help']).toContain(miss.source);
      expect(miss.identifier.length).toBeGreaterThan(0);
      expect(miss.evidence.length).toBeGreaterThan(0);
    }
  });
});

describe('runRecallPhase — AC2: OpenAPI enumeration + undocumented-operation crawl discovery', () => {
  it('enumerates every documented OpenAPI operation, and separately finds a route the OpenAPI doc omits via crawl', async () => {
    // Capability Map covers 3 of the 4 documented operations, so
    // "DELETE /tasks/:param" is expected back as an openapi-sourced miss.
    const capabilityMap = emptyMap([
      cap({ capability_key: 'api:/tasks:list-tasks', name: 'List tasks', surface: 'api', entry_points: ['GET /tasks'] }),
      cap({ capability_key: 'api:/tasks:create-task', name: 'Create task', surface: 'api', entry_points: ['POST /tasks'] }),
      cap({ capability_key: 'api:/tasks/id:get-task', name: 'Get task', surface: 'api', entry_points: ['GET /tasks/{id}'] }),
    ]);

    const html = '<html><body><a href="/tasks">Tasks</a><a href="/tasks/export">Export</a></body></html>';
    const fetchFn: FetchFn = ((input: string | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/') || url.endsWith('/tasks') || url.endsWith('/tasks/export')) {
        return Promise.resolve(new Response(html, { status: 200, headers: { 'content-type': 'text/html' } }));
      }
      return Promise.resolve(new Response('', { status: 404 }));
    }) as unknown as FetchFn;

    const result = await runRecallPhase({
      repoSource: repoAt('api-repo'),
      capabilityMap,
      crawl: { baseUrl: 'https://app.example.test', fetchFn, maxDepth: 1 },
      cli: { runner: alwaysFailCliRunner },
      now: () => FIXED_NOW,
    });

    const openapiMisses = result.misses.filter((m) => m.source === 'openapi');
    expect(openapiMisses.map((m) => m.identifier)).toContain('DELETE /tasks/:param');

    // /tasks/export is reachable by crawl but appears nowhere in
    // openapi.yaml (undocumented) and nowhere in the Capability Map — it
    // must show up as an individually-named crawl miss.
    const crawlMisses = result.misses.filter((m) => m.source === 'crawl');
    expect(crawlMisses.some((m) => m.identifier === 'GET /tasks/export')).toBe(true);

    // Every documented operation was enumerated (mapped or a miss) — none
    // silently dropped.
    const allIdentifiers = new Set([...result.misses.map((m) => m.identifier)]);
    // The 3 mapped ones don't appear in misses; confirm mapped count covers them.
    expect(result.mapped).toBeGreaterThanOrEqual(3);
    expect(allIdentifiers.has('GET /tasks')).toBe(false); // mapped, not a miss
  });

  it('does not follow a target redirect to a different origin', async () => {
    const fetchFn: FetchFn = ((_input: string | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      return Promise.resolve(new Response('', { status: 302, headers: { location: 'http://169.254.169.254/' } }));
    }) as unknown as FetchFn;

    const result = await runRecallPhase({
      repoSource: repoAt('api-repo'),
      capabilityMap: emptyMap(),
      crawl: { baseUrl: 'https://app.example.test', fetchFn },
      cli: { runner: alwaysFailCliRunner },
      now: () => FIXED_NOW,
    });

    expect(result.degraded_sources.some((source) => source.source === 'crawl' && source.reason.includes('unreachable'))).toBe(true);
  });
});

const alwaysFailCliRunner: CliRunner = () => Promise.reject(new Error('no cli in this fixture'));

describe('runRecallPhase — AC3: CLI --help subcommand enumeration', () => {
  it('enumerates every subcommand, including nested ones, from --help output', async () => {
    const result = await runRecallPhase({
      repoSource: repoAt('cli-repo'),
      capabilityMap: emptyMap(),
      now: () => FIXED_NOW,
    });

    const cliMisses = result.misses.filter((m) => m.source === 'cli_help').map((m) => m.identifier);
    expect(cliMisses).toEqual(
      expect.arrayContaining(['cli:add', 'cli:list', 'cli:remove', 'cli:list active', 'cli:list archived']),
    );
  });

  it('maps a CLI subcommand already present in the Capability Map, and reports the rest as misses', async () => {
    const capabilityMap = emptyMap([cap({ capability_key: 'cli:add:add-task', name: 'Add task', surface: 'cli', entry_points: ['add'] })]);
    const result = await runRecallPhase({ repoSource: repoAt('cli-repo'), capabilityMap, now: () => FIXED_NOW });
    const misses = result.misses.filter((m) => m.source === 'cli_help').map((m) => m.identifier);
    expect(misses).not.toContain('cli:add');
    expect(misses).toContain('cli:remove');
  });
});

describe('runRecallPhase — AC5: per-source degradation never fails the phase', () => {
  it('records a DegradedSource and still returns a full result when crawl has no base URL configured', async () => {
    const result = await runRecallPhase({
      repoSource: repoAt('api-repo'),
      capabilityMap: emptyMap(),
      cli: { runner: alwaysFailCliRunner },
      now: () => FIXED_NOW,
    });

    expect(result.degraded_sources).toEqual(
      expect.arrayContaining<DegradedSource>([{ source: 'crawl', reason: 'no base URL supplied' }]),
    );
    // still produced a real result from the other sources
    expect(result.enumerated).toBeGreaterThan(0);
  });

  it('records a DegradedSource when the CLI runner throws, without throwing itself', async () => {
    const throwingRunner: CliRunner = () => Promise.reject(new Error('spawn ENOENT'));
    const result = await runRecallPhase({
      repoSource: repoAt('api-repo'),
      capabilityMap: emptyMap(),
      cli: { command: 'nonexistent-cli', runner: throwingRunner },
      now: () => FIXED_NOW,
    });
    expect(result.degraded_sources.some((d) => d.source === 'cli_help' && d.reason.includes('ENOENT'))).toBe(true);
  });

  it('records a DegradedSource when the crawl fetch rejects for every page, without throwing', async () => {
    const failingFetch: FetchFn = () => Promise.reject(new Error('network unreachable'));
    const result = await runRecallPhase({
      repoSource: repoAt('api-repo'),
      capabilityMap: emptyMap(),
      crawl: { baseUrl: 'https://unreachable.example.test', fetchFn: failingFetch },
      cli: { runner: alwaysFailCliRunner },
      now: () => FIXED_NOW,
    });
    expect(result.degraded_sources.some((d) => d.source === 'crawl')).toBe(true);
  });

  it('degrades cli_help when no bin field/entry point can be auto-detected, and still scores the other sources', async () => {
    const result = await runRecallPhase({
      repoSource: repoAt('go-repo'),
      capabilityMap: emptyMap(),
      now: () => FIXED_NOW,
    });
    expect(result.degraded_sources.some((d) => d.source === 'cli_help')).toBe(true);
    const routeMisses = result.misses.filter((m) => m.source === 'route_table');
    expect(routeMisses.length).toBeGreaterThan(0);
  });
});

describe('runRecallPhase — route_table source (Go chi + Vue Router)', () => {
  it('enumerates nested chi.Route groups with correct joined prefixes', async () => {
    const result = await runRecallPhase({ repoSource: repoAt('go-repo'), capabilityMap: emptyMap(), now: () => FIXED_NOW });
    const identifiers = result.misses.filter((m) => m.source === 'route_table').map((m) => m.identifier);
    expect(identifiers).toEqual(
      expect.arrayContaining(['GET /healthz', 'GET /tasks', 'POST /tasks', 'GET /tasks/:param', 'DELETE /tasks/:param']),
    );
  });

  // Every enumerated item the Capability Map does not match is a recall miss,
  // so a fabricated route is not cosmetic: it pushes recall down and makes a
  // complete map look deficient. A live graded run against samples/target-api
  // invented all five of these out of two query reads, one header read and a
  // comment, scored 75% against an 80% floor, and stamped the report
  // low_confidence_map: true — having in fact missed nothing.
  it('does not mistake ordinary Get calls (query params, headers, comments) for routes', async () => {
    const result = await runRecallPhase({ repoSource: repoAt('go-repo'), capabilityMap: emptyMap(), now: () => FIXED_NOW });
    const identifiers = result.misses.filter((m) => m.source === 'route_table').map((m) => m.identifier);
    for (const phantom of ['GET /page', 'GET /page_size', 'GET /x-api-key', 'GET /idempotency-key']) {
      expect(identifiers).not.toContain(phantom);
    }
    // …while the real registrations in the same file are still enumerated, so
    // this cannot be satisfied by scanning less.
    expect(identifiers).toEqual(expect.arrayContaining(['GET /healthz', 'GET /tasks', 'POST /tasks']));
  });

  // A route registered inside a test file is not a product entry point. It
  // is scaffolding for an assertion, reachable only from the test binary,
  // and nothing a user can ever call. But every enumerated item the
  // Capability Map does not match counts as a recall miss, so counting one
  // inflates the denominator and makes a complete map look deficient —
  // exactly the phantom-route failure the `.Get("/...")` anchor above was
  // added to stop, one level up.
  //
  // Reported by Example against run e315b7bb: `/slow`, defined at
  // server/internal/httpx/httpx_test.go:197, was listed as a missed product
  // entry point and counted against the 66.7% recall figure used to argue
  // their map was incomplete.
  it('does not count routes registered inside _test.go files as product entry points', async () => {
    const result = await runRecallPhase({ repoSource: repoAt('go-repo'), capabilityMap: emptyMap(), now: () => FIXED_NOW });
    const identifiers = result.misses.filter((m) => m.source === 'route_table').map((m) => m.identifier);
    expect(identifiers).not.toContain('GET /slow');
    expect(identifiers).not.toContain('POST /test-only-fixture');
    // …while the product routes in the sibling non-test file are untouched,
    // so this cannot be satisfied by scanning less.
    expect(identifiers).toEqual(expect.arrayContaining(['GET /healthz', 'GET /tasks', 'POST /tasks']));
  });

  it('enumerates Vue Router route definitions', async () => {
    const result = await runRecallPhase({ repoSource: repoAt('vue-repo'), capabilityMap: emptyMap(), now: () => FIXED_NOW });
    const identifiers = result.misses.filter((m) => m.source === 'route_table').map((m) => m.identifier);
    expect(identifiers).toEqual(expect.arrayContaining(['/', '/settings/billing']));
  });
});

describe('runRecallPhase — graphql source', () => {
  it('enumerates root Query and Mutation fields', async () => {
    const result = await runRecallPhase({ repoSource: repoAt('graphql-repo'), capabilityMap: emptyMap(), now: () => FIXED_NOW });
    const identifiers = result.misses.filter((m) => m.source === 'graphql').map((m) => m.identifier);
    expect(identifiers).toEqual(
      expect.arrayContaining(['graphql:query:tasks', 'graphql:query:task', 'graphql:mutation:createtask', 'graphql:mutation:deletetask']),
    );
  });
});

describe('runRecallPhase — cross-source dedup', () => {
  it('collapses a route independently found by both route_table and crawl into a single enumerated item', async () => {
    const html = '<html><body><a href="/healthz">health</a></body></html>';
    const fetchFn: FetchFn = () => Promise.resolve(new Response(html, { status: 200, headers: { 'content-type': 'text/html' } }));
    const result = await runRecallPhase({
      repoSource: repoAt('go-repo'),
      capabilityMap: emptyMap(),
      crawl: { baseUrl: 'https://app.example.test', fetchFn, maxDepth: 1 },
      now: () => FIXED_NOW,
    });
    const healthzMisses = result.misses.filter((m) => m.identifier === 'GET /healthz');
    expect(healthzMisses).toHaveLength(1);
    expect(healthzMisses[0]?.evidence).toContain('independently corroborated');
  });
});

describe('runRecallPhase — crawl does not enumerate a page\'s own sub-resources', () => {
  // A bundled SPA's index.html, verbatim in shape: the routes a user can
  // reach are `<a href>`, and everything the page needs in order to render
  // itself is `<link href>`. Before this, the crawl matched every `href`,
  // so all five sub-resources were enumerated as product surface, none
  // matched the Capability Map, and each one became a ComprehensionMiss
  // that pushed measured recall down.
  const INDEX_HTML = [
    '<html><head>',
    '<link rel="stylesheet" crossorigin href="/assets/index-a1b2c3.css">',
    '<link rel="modulepreload" crossorigin href="/assets/vendor-d4e5f6.js">',
    '<link rel="icon" href="/favicon.ico">',
    '<link rel="apple-touch-icon" href="/apple-touch-icon.png">',
    '<link rel="manifest" href="/site.webmanifest">',
    '</head><body>',
    '<a href="/pricing">Pricing</a>',
    '<a class="nav" href="/docs">Docs</a>',
    '</body></html>',
  ].join('');

  function serveIndex(): { fetchFn: FetchFn; requested: string[] } {
    const requested: string[] = [];
    const fetchFn: FetchFn = ((input: string | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      requested.push(new URL(url).pathname);
      // The SPA host answers 200 for every path, assets included — so
      // content-type is not what saves us here, and neither is a 404.
      const isAsset = /\.(css|js|ico|png|webmanifest)$/.test(new URL(url).pathname);
      return Promise.resolve(
        new Response(isAsset ? 'asset bytes' : INDEX_HTML, {
          status: 200,
          headers: { 'content-type': isAsset ? 'text/css' : 'text/html' },
        }),
      );
    }) as unknown as FetchFn;
    return { fetchFn, requested };
  }

  it('enumerates <a href> routes and no <link href> build assets', async () => {
    const { fetchFn } = serveIndex();
    const result = await runRecallPhase({
      repoSource: repoAt('api-repo'),
      capabilityMap: emptyMap(),
      crawl: { baseUrl: 'https://app.example.test', fetchFn, maxDepth: 2 },
      cli: { runner: alwaysFailCliRunner },
      now: () => FIXED_NOW,
    });

    const crawled = result.misses.filter((m) => m.source === 'crawl').map((m) => m.identifier);
    expect(crawled).toEqual(expect.arrayContaining(['GET /', 'GET /pricing', 'GET /docs']));
    for (const asset of ['/assets/index-a1b2c3.css', '/assets/vendor-d4e5f6.js', '/favicon.ico', '/apple-touch-icon.png', '/site.webmanifest']) {
      expect(crawled).not.toContain(`GET ${asset}`);
    }
  });

  it('does not spend the crawl page budget fetching sub-resources', async () => {
    // The reach cost, not just the arithmetic cost: every asset the crawl
    // followed consumed one of `maxPages`, so a bounded crawl ran out of
    // budget on stylesheets before it reached the routes it exists to find.
    const { fetchFn, requested } = serveIndex();
    await runRecallPhase({
      repoSource: repoAt('api-repo'),
      capabilityMap: emptyMap(),
      crawl: { baseUrl: 'https://app.example.test', fetchFn, maxDepth: 2 },
      cli: { runner: alwaysFailCliRunner },
      now: () => FIXED_NOW,
    });

    expect(requested.sort()).toEqual(['/', '/docs', '/pricing']);
  });
});
