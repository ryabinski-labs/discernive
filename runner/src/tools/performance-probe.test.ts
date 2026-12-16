/**
 * The measurement is the dimension, and the reporting of a missing measurement
 * is half of it.
 *
 * D6 reports numbers that are used to grade a product, so the arithmetic —
 * CLS session windows, total blocking time, what counts as uncompressed, which
 * resources the browser refuses to size — has to be right, and nothing
 * downstream can tell a wrong number from a right one. But the failure mode
 * this dimension is most exposed to is not a wrong number. It is a *missing*
 * one rendered as a good one: a browser that produced no layout-shift entries
 * reported as CLS 0.000 "good", or a page weight that silently excludes every
 * cross-origin resource. Roughly half the assertions here are about that.
 *
 * `measurePerformanceInPage` runs in the page, so these tests install a
 * synthetic `globalThis.performance` answering exactly the surface the probe
 * declares it uses. Whether Playwright can carry the function across the
 * serialisation boundary at all, and whether real Chromium actually surfaces
 * these entry types, is settled against a real browser in the live probe.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  CLS_GOOD,
  CLS_POOR,
  CLS_SESSION_GAP_MS,
  CLS_SESSION_MAX_MS,
  COMPRESSIBLE_FLOOR_BYTES,
  DEFAULT_PERFORMANCE_VIEWPORT,
  FCP_GOOD_MS,
  FCP_POOR_MS,
  formatPerformanceReport,
  LCP_GOOD_MS,
  LCP_POOR_MS,
  LONG_TASK_MS,
  MAX_RESOURCES_LISTED,
  MAX_RESOURCES_SCANNED,
  measurePerformanceInPage,
  TBT_GOOD_MS,
  TBT_POOR_MS,
  TTFB_GOOD_MS,
  TTFB_POOR_MS,
  type PerformanceMeasurement,
  type PerformanceProbeLimits,
} from './performance-probe.js';

// ---------------------------------------------------------------------------
// A synthetic Performance timeline
// ---------------------------------------------------------------------------

const ORIGIN = 'https://target.test';

interface FakeEntry {
  name?: string;
  entryType?: string;
  startTime?: number;
  duration?: number;
  [key: string]: unknown;
}

interface TimelineSpec {
  navigation?: FakeEntry[];
  paint?: FakeEntry[];
  'largest-contentful-paint'?: FakeEntry[];
  'layout-shift'?: FakeEntry[];
  longtask?: FakeEntry[];
  resource?: FakeEntry[];
  /** Entry types the browser throws on rather than returning nothing for. */
  unsupported?: string[];
}

const LIMITS: PerformanceProbeLimits = {
  lcpGoodMs: LCP_GOOD_MS,
  lcpPoorMs: LCP_POOR_MS,
  clsGood: CLS_GOOD,
  clsPoor: CLS_POOR,
  fcpGoodMs: FCP_GOOD_MS,
  fcpPoorMs: FCP_POOR_MS,
  ttfbGoodMs: TTFB_GOOD_MS,
  ttfbPoorMs: TTFB_POOR_MS,
  tbtGoodMs: TBT_GOOD_MS,
  tbtPoorMs: TBT_POOR_MS,
  longTaskMs: LONG_TASK_MS,
  maxListed: MAX_RESOURCES_LISTED,
  maxResources: MAX_RESOURCES_SCANNED,
  compressibleFloorBytes: COMPRESSIBLE_FLOOR_BYTES,
  clsSessionGapMs: CLS_SESSION_GAP_MS,
  clsSessionMaxMs: CLS_SESSION_MAX_MS,
  viewportLabel: DEFAULT_PERFORMANCE_VIEWPORT.label,
  cacheState: 'cleared',
  // The unit fake delivers synchronously, so nothing here waits on it; the
  // real window is proved in the live probe.
  observerFlushMs: 0,
};

const restore: [string, unknown, boolean][] = [];

/** Saves and restores rather than deleting: `performance` is a real Node global and vitest is still using it. */
function install(key: string, value: unknown): void {
  const globals = globalThis as unknown as Record<string, unknown>;
  restore.push([key, globals[key], key in globals]);
  globals[key] = value;
}

afterEach(() => {
  const globals = globalThis as unknown as Record<string, unknown>;
  for (const [key, previous, existed] of restore.splice(0).reverse()) {
    if (existed) globals[key] = previous;
    else delete globals[key];
  }
});

function entriesFor(spec: TimelineSpec, type: string): FakeEntry[] {
  const raw = (spec as Record<string, FakeEntry[] | undefined>)[type] ?? [];
  return raw.map((entry) => ({ name: '', entryType: type, startTime: 0, duration: 0, ...entry }));
}

async function measure(spec: TimelineSpec, overrides: Partial<PerformanceProbeLimits> = {}): Promise<PerformanceMeasurement> {
  const unsupported = new Set(spec.unsupported ?? []);
  install('performance', {
    getEntriesByType(type: string): FakeEntry[] {
      if (unsupported.has(type)) throw new TypeError(`unsupported entry type: ${type}`);
      return entriesFor(spec, type);
    },
  });
  // Chromium hands largest-contentful-paint, layout-shift and longtask ONLY to
  // an observer, never to getEntriesByType — see `observed` in the probe. The
  // fake reproduces that split rather than papering over it, so a test here
  // exercises the same path the browser does.
  install(
    'PerformanceObserver',
    class {
      constructor(private readonly callback: (list: { getEntries(): FakeEntry[] }) => void) {}
      observe({ type }: { type: string; buffered: boolean }): void {
        if (unsupported.has(type)) throw new TypeError(`unsupported entry type: ${type}`);
        const found = entriesFor(spec, type);
        if (found.length > 0) this.callback({ getEntries: () => found });
      }
      disconnect(): void {
        // Nothing to release.
      }
    },
  );
  install('document', { title: 'Target' });
  install('location', { href: `${ORIGIN}/checkout`, origin: ORIGIN });
  install('innerWidth', DEFAULT_PERFORMANCE_VIEWPORT.width);
  install('innerHeight', DEFAULT_PERFORMANCE_VIEWPORT.height);
  return measurePerformanceInPage({ ...LIMITS, ...overrides });
}

function vital(measurement: PerformanceMeasurement, metric: string) {
  const found = measurement.vitals.find((sample) => sample.metric === metric);
  if (found === undefined) throw new Error(`no vital named ${metric}`);
  return found;
}

/** A minimally plausible navigation, so a test about one metric does not have to state the rest. */
const NAVIGATION: FakeEntry[] = [{ responseStart: 300, domContentLoadedEventEnd: 900, loadEventEnd: 1_400 }];
const PAINT: FakeEntry[] = [{ name: 'first-paint', startTime: 400 }, { name: 'first-contentful-paint', startTime: 600 }];

function resource(overrides: FakeEntry = {}): FakeEntry {
  return {
    name: `${ORIGIN}/assets/app.js`,
    initiatorType: 'script',
    duration: 120,
    transferSize: 40_000,
    encodedBodySize: 39_000,
    decodedBodySize: 120_000,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Core Web Vitals
// ---------------------------------------------------------------------------

describe('the vitals the report is graded against', () => {
  it('reads TTFB from responseStart and rates it against the published threshold', async () => {
    const good = await measure({ navigation: [{ responseStart: TTFB_GOOD_MS - 1, domContentLoadedEventEnd: 900, loadEventEnd: 1_000 }] });
    expect(vital(good, 'ttfb').value).toBe(TTFB_GOOD_MS - 1);
    expect(vital(good, 'ttfb').rating).toBe('good');

    const poor = await measure({ navigation: [{ responseStart: TTFB_POOR_MS + 1, domContentLoadedEventEnd: 900, loadEventEnd: 1_000 }] });
    expect(vital(poor, 'ttfb').rating).toBe('poor');

    const middling = await measure({ navigation: [{ responseStart: TTFB_GOOD_MS + 1, domContentLoadedEventEnd: 900, loadEventEnd: 1_000 }] });
    expect(vital(middling, 'ttfb').rating).toBe('needs_improvement');
  });

  it('takes FCP from the paint entry of that name and ignores first-paint', async () => {
    const measurement = await measure({ navigation: NAVIGATION, paint: PAINT });
    expect(vital(measurement, 'fcp').value).toBe(600);
    expect(vital(measurement, 'fcp').rating).toBe('good');
  });

  it('takes the LAST largest-contentful-paint entry, because LCP is reported repeatedly as bigger elements paint', async () => {
    const measurement = await measure({
      navigation: NAVIGATION,
      'largest-contentful-paint': [
        { startTime: 800, renderTime: 800, loadTime: 0, size: 100 },
        { startTime: 2_900, renderTime: 2_900, loadTime: 0, size: 9_000 },
      ],
    });
    expect(vital(measurement, 'lcp').value).toBe(2_900);
    expect(vital(measurement, 'lcp').rating).toBe('needs_improvement');
  });

  it('falls back to loadTime when renderTime is zero, which is what a cross-origin image gives', async () => {
    const measurement = await measure({
      navigation: NAVIGATION,
      'largest-contentful-paint': [{ startTime: 0, renderTime: 0, loadTime: 4_500, size: 9_000 }],
    });
    expect(vital(measurement, 'lcp').value).toBe(4_500);
    expect(vital(measurement, 'lcp').rating).toBe('poor');
  });

  it('reports the load event as unmeasured rather than zero when it had not fired', async () => {
    const measurement = await measure({ navigation: [{ responseStart: 300, domContentLoadedEventEnd: 900, loadEventEnd: 0 }] });
    expect(vital(measurement, 'load').value).toBeNull();
    expect(vital(measurement, 'load').detail).toContain('had not fired');
  });
});

// ---------------------------------------------------------------------------
// CLS — the published algorithm, not a sum
// ---------------------------------------------------------------------------

describe('cumulative layout shift', () => {
  it('sums shifts inside one session window', async () => {
    const measurement = await measure({
      navigation: NAVIGATION,
      'layout-shift': [
        { startTime: 100, value: 0.05, hadRecentInput: false },
        { startTime: 400, value: 0.06, hadRecentInput: false },
        { startTime: 700, value: 0.04, hadRecentInput: false },
      ],
    });
    expect(vital(measurement, 'cls').value).toBeCloseTo(0.15, 5);
    expect(vital(measurement, 'cls').rating).toBe('needs_improvement');
  });

  it('starts a new window after a gap, and reports the WORST window rather than the total', async () => {
    // A naive sum would be 0.30 and rate poor. The published metric is the
    // largest window, which here is 0.18 — quoting Google's threshold against
    // a number that is not Google's metric is the failure this guards.
    const measurement = await measure({
      navigation: NAVIGATION,
      'layout-shift': [
        { startTime: 100, value: 0.1, hadRecentInput: false },
        { startTime: 500, value: 0.08, hadRecentInput: false },
        { startTime: 500 + CLS_SESSION_GAP_MS + 1, value: 0.12, hadRecentInput: false },
      ],
    });
    expect(vital(measurement, 'cls').value).toBeCloseTo(0.18, 5);
  });

  it('closes a window that has run longer than the maximum even with no gap', async () => {
    const shifts = [];
    for (let at = 0; at <= CLS_SESSION_MAX_MS + 500; at += 500) {
      shifts.push({ startTime: at, value: 0.02, hadRecentInput: false });
    }
    const measurement = await measure({ navigation: NAVIGATION, 'layout-shift': shifts });
    const naiveSum = shifts.length * 0.02;
    expect(vital(measurement, 'cls').value).toBeLessThan(naiveSum);
  });

  it('excludes shifts that followed a user input, and reports a genuine zero when they are all that happened', async () => {
    const measurement = await measure({
      navigation: NAVIGATION,
      'layout-shift': [{ startTime: 100, value: 0.9, hadRecentInput: true }],
    });
    expect(vital(measurement, 'cls').value).toBe(0);
    expect(vital(measurement, 'cls').rating).toBe('good');
  });

  it('reports no entries at all as UNMEASURED, not as a clean zero', async () => {
    // The distinction this dimension lives or dies on: a browser that does not
    // surface layout-shift entries looks exactly like a page that never
    // shifted, and reporting the second is a perfect score for the first.
    const measurement = await measure({ navigation: NAVIGATION });
    expect(vital(measurement, 'cls').value).toBeNull();
    expect(vital(measurement, 'cls').rating).toBe('unrated');
    expect(vital(measurement, 'cls').detail).toContain('does not establish');
  });

  it('survives a browser that throws on navigation timing, and reports it unmeasured', async () => {
    // `entries()` swallows the throw for the same reason the observer does: a
    // browser that does not know an entry type has measured nothing, and
    // nothing is not zero.
    const measurement = await measure({ navigation: NAVIGATION, unsupported: ['navigation', 'paint', 'resource'] });
    expect(vital(measurement, 'ttfb').value).toBeNull();
    expect(vital(measurement, 'fcp').value).toBeNull();
    expect(measurement.resources.count).toBe(0);
    expect(formatPerformanceReport(measurement)).toContain('UNMEASURED');
  });

  it('survives a browser that throws on the entry type rather than returning nothing', async () => {
    const measurement = await measure({ navigation: NAVIGATION, unsupported: ['layout-shift', 'longtask'] });
    expect(vital(measurement, 'cls').value).toBeNull();
    expect(vital(measurement, 'tbt').value).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Long tasks and total blocking time
// ---------------------------------------------------------------------------

describe('main-thread work', () => {
  it('counts only the excess over the long-task threshold toward blocking time', async () => {
    const measurement = await measure({
      navigation: NAVIGATION,
      paint: PAINT,
      longtask: [
        { startTime: 700, duration: 120 },
        { startTime: 900, duration: 80 },
      ],
    });
    expect(vital(measurement, 'tbt').value).toBe(120 - LONG_TASK_MS + (80 - LONG_TASK_MS));
    expect(measurement.longTasks.count).toBe(2);
    expect(measurement.longTasks.longestMs).toBe(120);
    expect(measurement.longTasks.totalMs).toBe(200);
  });

  it('ignores long tasks that ran before first contentful paint, as the published metric does', async () => {
    const measurement = await measure({
      navigation: NAVIGATION,
      paint: PAINT,
      longtask: [
        { startTime: 100, duration: 400 },
        { startTime: 800, duration: 90 },
      ],
    });
    expect(vital(measurement, 'tbt').value).toBe(90 - LONG_TASK_MS);
    // The task itself is still counted and reported: it happened, and only its
    // contribution to this particular metric is excluded.
    expect(measurement.longTasks.count).toBe(2);
  });

  it('reports no long-task entries as unobserved rather than as zero blocking', async () => {
    const measurement = await measure({ navigation: NAVIGATION, paint: PAINT });
    expect(vital(measurement, 'tbt').value).toBeNull();
    expect(measurement.longTasks.observed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Resources — where the denominator lives
// ---------------------------------------------------------------------------

describe('resources', () => {
  it('does not count a cross-origin resource the browser refuses to size, and says how many it did not count', async () => {
    const measurement = await measure({
      navigation: NAVIGATION,
      resource: [
        resource({ transferSize: 10_000, encodedBodySize: 9_000, decodedBodySize: 30_000 }),
        { name: 'https://cdn.other.test/lib.js', initiatorType: 'script', duration: 90, transferSize: 0, encodedBodySize: 0, decodedBodySize: 0 },
      ],
    });
    expect(measurement.resources.count).toBe(2);
    expect(measurement.resources.opaque).toBe(1);
    expect(measurement.resources.transferBytes).toBe(10_000);

    const report = formatPerformanceReport(measurement);
    expect(report).toContain('1 of 2 resources are cross-origin without Timing-Allow-Origin');
    expect(report).toContain('the real page weight is higher than the figure stated');
  });

  it('separates a cache hit from an untimeable resource, which look identical on transferSize alone', async () => {
    const measurement = await measure({
      navigation: NAVIGATION,
      resource: [
        resource({ name: `${ORIGIN}/assets/cached.css`, initiatorType: 'css', transferSize: 0, encodedBodySize: 8_000, decodedBodySize: 24_000 }),
      ],
    });
    expect(measurement.resources.fromCache).toBe(1);
    expect(measurement.resources.opaque).toBe(0);
  });

  it('finds a compressible file shipped with no content encoding, by the encoded body rather than the transfer size', async () => {
    const measurement = await measure({
      navigation: NAVIGATION,
      resource: [
        // Chromium adds a header estimate to transferSize, so transfer is
        // LARGER than decoded here. A test written against transfer === decoded
        // would call this compressed.
        resource({ name: `${ORIGIN}/assets/vendor.js`, transferSize: 400_300, encodedBodySize: 400_000, decodedBodySize: 400_000 }),
      ],
    });
    expect(measurement.uncompressed).toHaveLength(1);
    expect(measurement.uncompressed[0]?.url).toBe('/assets/vendor.js');
  });

  it('leaves a genuinely compressed file, a cached one, and a small one alone', async () => {
    const measurement = await measure({
      navigation: NAVIGATION,
      resource: [
        resource({ name: `${ORIGIN}/a.js`, transferSize: 40_000, encodedBodySize: 39_000, decodedBodySize: 200_000 }),
        resource({ name: `${ORIGIN}/b.js`, transferSize: 0, encodedBodySize: 90_000, decodedBodySize: 90_000 }),
        resource({ name: `${ORIGIN}/c.js`, transferSize: 900, encodedBodySize: 800, decodedBodySize: 800 }),
      ],
    });
    expect(measurement.uncompressed).toHaveLength(0);
  });

  it('does not call an image uncompressed, because a PNG is already compressed', async () => {
    const measurement = await measure({
      navigation: NAVIGATION,
      resource: [
        resource({ name: `${ORIGIN}/hero.png`, initiatorType: 'img', transferSize: 900_000, encodedBodySize: 900_000, decodedBodySize: 900_000 }),
      ],
    });
    expect(measurement.uncompressed).toHaveLength(0);
  });

  it('surfaces the fetch and XHR calls the page made as their own bucket', async () => {
    const measurement = await measure({
      navigation: NAVIGATION,
      resource: [
        resource({ name: `${ORIGIN}/api/cart`, initiatorType: 'fetch', duration: 1_840 }),
        resource({ name: `${ORIGIN}/api/user`, initiatorType: 'xmlhttprequest', duration: 210 }),
        resource(),
      ],
    });
    expect(measurement.apiCalls.map((sample) => sample.url)).toEqual(['/api/cart', '/api/user']);
  });

  it('counts render-blocking resources', async () => {
    const measurement = await measure({
      navigation: NAVIGATION,
      resource: [
        resource({ renderBlockingStatus: 'blocking' }),
        resource({ name: `${ORIGIN}/late.js`, renderBlockingStatus: 'non-blocking' }),
      ],
    });
    expect(measurement.resources.renderBlocking).toBe(1);
  });

  it('stops at the resource ceiling and says the totals below it are lower bounds', async () => {
    const many = Array.from({ length: MAX_RESOURCES_SCANNED + 5 }, (_unused, index) =>
      resource({ name: `${ORIGIN}/a/${String(index)}.js`, transferSize: 1_000, encodedBodySize: 900, decodedBodySize: 3_000 }),
    );
    const measurement = await measure({ navigation: NAVIGATION, resource: many });
    expect(measurement.resources.truncated).toBe(true);
    expect(measurement.resources.count).toBe(MAX_RESOURCES_SCANNED + 5);
    expect(measurement.resources.transferBytes).toBe(MAX_RESOURCES_SCANNED * 1_000);
    expect(formatPerformanceReport(measurement)).toContain('the totals above are lower bounds');
  });

  it('keeps a resource whose name is not a parseable URL rather than throwing mid-measurement', async () => {
    // Chromium reports some resources by a name `new URL` refuses. Losing a
    // whole measurement to one of those would cost the dimension for a
    // resource nobody was asking about.
    const measurement = await measure({
      navigation: NAVIGATION,
      resource: [resource({ name: 'not a url at all', duration: 40, transferSize: 2_000, encodedBodySize: 1_500, decodedBodySize: 6_000 })],
    });
    expect(measurement.slowest[0]?.url).toBe('not a url at all');
    // Unparseable means not-same-origin, and a resource that did report sizes
    // is not opaque — so it still counts toward the totals.
    expect(measurement.resources.opaque).toBe(0);
    expect(measurement.resources.transferBytes).toBe(2_000);
  });

  it('orders the uncompressed list by what compressing it would save, largest first', async () => {
    const measurement = await measure({
      navigation: NAVIGATION,
      resource: [
        resource({ name: `${ORIGIN}/small-gap.js`, transferSize: 60_000, encodedBodySize: 60_000, decodedBodySize: 60_000 }),
        resource({ name: `${ORIGIN}/big-gap.js`, transferSize: 500_000, encodedBodySize: 500_000, decodedBodySize: 500_000 }),
      ],
    });
    expect(measurement.uncompressed.map((sample) => sample.url)).toEqual(['/big-gap.js', '/small-gap.js']);
  });

  it('shortens same-origin urls to a path and keeps the host on cross-origin ones', async () => {
    const measurement = await measure({
      navigation: NAVIGATION,
      resource: [
        resource({ name: `${ORIGIN}/assets/app.js?v=3`, duration: 300 }),
        resource({ name: 'https://cdn.other.test/lib.js', duration: 200, transferSize: 5_000, encodedBodySize: 4_000, decodedBodySize: 9_000 }),
      ],
    });
    expect(measurement.slowest.map((sample) => sample.url)).toEqual(['/assets/app.js?v=3', 'cdn.other.test/lib.js']);
  });
});

// ---------------------------------------------------------------------------
// The report — what a model actually reads
// ---------------------------------------------------------------------------

describe('the report', () => {
  it('never prints a missing metric as a number, and says so in words a summary cannot soften', async () => {
    const report = formatPerformanceReport(await measure({ navigation: NAVIGATION }));
    expect(report).toContain('CLS');
    expect(report).toContain('UNMEASURED');
    expect(report).toContain('not a score of zero and must not be read as a good one');
    expect(report).not.toContain('0.000');
  });

  it('states the vantage point, and which direction a rating is evidence in', async () => {
    const report = formatPerformanceReport(await measure({ navigation: NAVIGATION }));
    expect(report).toContain('a good rating here is not evidence that a user gets one');
    expect(report).toContain('are properties of the product');
  });

  it('says whether the cache was cleared, because a warm one understates a first visit', async () => {
    expect(formatPerformanceReport(await measure({ navigation: NAVIGATION }))).toContain('first-visit numbers');
    const warm = formatPerformanceReport(await measure({ navigation: NAVIGATION }, { cacheState: 'warm_or_unknown' }));
    expect(warm).toContain('could NOT be cleared');
    expect(warm).toContain('understate a first visit');
  });

  it('marks main-thread work unmeasured rather than clean when no long tasks were surfaced', async () => {
    expect(formatPerformanceReport(await measure({ navigation: NAVIGATION }))).toContain('treat main-thread work as UNMEASURED rather than clean');
  });

  it('prints a rated metric with its published threshold beside it, so the number is arguable', async () => {
    const report = formatPerformanceReport(
      await measure({ navigation: NAVIGATION, 'largest-contentful-paint': [{ startTime: LCP_POOR_MS + 500, renderTime: LCP_POOR_MS + 500, loadTime: 0, size: 1 }] }),
    );
    expect(report).toContain('POOR');
    expect(report).toContain(`good <=${String(LCP_GOOD_MS)}ms, poor >${String(LCP_POOR_MS)}ms`);
  });

  it('says explicitly when the page made no API calls, rather than omitting the section', async () => {
    expect(formatPerformanceReport(await measure({ navigation: NAVIGATION }))).toContain('Endpoints no page calls are not measured by this probe at all');
  });

  it('reports a page with nothing wrong as such without inventing a defect', async () => {
    const report = formatPerformanceReport(
      await measure({
        navigation: [{ responseStart: 120, domContentLoadedEventEnd: 400, loadEventEnd: 600 }],
        paint: [{ name: 'first-contentful-paint', startTime: 300 }],
        'largest-contentful-paint': [{ startTime: 900, renderTime: 900, loadTime: 0, size: 4_000 }],
        'layout-shift': [{ startTime: 100, value: 0.01, hadRecentInput: false }],
        longtask: [],
        resource: [resource({ transferSize: 20_000, encodedBodySize: 19_000, decodedBodySize: 80_000 })],
      }),
    );
    expect(report).toContain('Every compressible file over the floor arrived compressed.');
    expect(report).not.toContain('POOR');
  });
});
