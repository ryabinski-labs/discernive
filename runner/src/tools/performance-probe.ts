/**
 * The measurement half of D6 — what a run can honestly say about how a
 * product *performs*.
 *
 * # Why this is measured, and what the measurement is worth
 *
 * D5 could not be written the ordinary way because the run cannot see a page
 * (`tools/layout-probe.ts`). D6 has the same shape and a different reason: the
 * run cannot *feel* a page either. A model asked whether a product is fast has
 * nothing to reason from, produces no findings, and `internal/scoring` anchors
 * a dimension with no findings at 5 — so the failure mode is not an
 * under-reported performance score, it is a published perfect one, on every
 * product the platform has ever tested. That is the third time this trap has
 * appeared and it is the same trap each time.
 *
 * So the page is measured in its own JavaScript context, out of the browser's
 * own Performance timeline: navigation timing, paint timing, largest
 * contentful paint, layout shift, long tasks, and every resource the page
 * requested with the bytes it cost.
 *
 * # The vantage point, which is the whole caveat
 *
 * These numbers are taken from the runner, over the runner's network, on the
 * runner's CPU, against a Mode B deployed URL. That matters differently for
 * different metrics, and the difference is not a detail:
 *
 *  - **Travels.** Bytes shipped, compression, how many resources block
 *    rendering, how much the layout moves, how long the main thread is
 *    blocked. These are properties of what the product sent, and they are the
 *    same for every user. A 900KB uncompressed bundle is 900KB uncompressed
 *    from anywhere.
 *  - **Does not travel.** The absolute millisecond figures. A datacentre link
 *    and a server-class CPU are not a phone on mobile data, and no
 *    multiplier this platform invented would make them one. They are reported
 *    because the *ratings* against published thresholds still locate a page
 *    that is slow even from here — a 4-second LCP measured on a fast link is
 *    unambiguous — but a good rating from this vantage point is not evidence
 *    that a user gets one.
 *
 * The producer's prompt says this in the same words, because a rationale that
 * quotes a millisecond figure as if it were a user's experience is a claim
 * this run did not establish.
 *
 * # Why the thresholds are the ones they are
 *
 * They are Google's published Core Web Vitals and Lighthouse lab thresholds,
 * not this platform's, for exactly the reason D5's are WCAG's: a borrowed
 * threshold makes a finding arguable with the product's team, and an invented
 * one makes it a matter of our opinion. CLS is computed with the published
 * session-window algorithm rather than a naive sum, because quoting Google's
 * 0.1 threshold against a metric that is not Google's CLS would be the same
 * dishonesty wearing a number.
 *
 * # What this cannot see
 *
 * Interaction latency. INP needs a real interaction, and the assessment phase
 * runs under a non-destructive policy that does not click. Total Blocking
 * Time is the lab proxy and is reported as such.
 *
 * Server-side and API performance beyond what the page itself requested.
 * `fetch`/XHR calls the page made are surfaced as their own bucket — those are
 * real endpoint latencies, measured — but an endpoint no page calls is not
 * measured by this probe at all, and the producer declines rather than
 * implying it was.
 */

// ---------------------------------------------------------------------------
// Thresholds
// ---------------------------------------------------------------------------

/** Core Web Vitals: LCP at or under this is "good". */
export const LCP_GOOD_MS = 2_500;
/** Over this, LCP is "poor". */
export const LCP_POOR_MS = 4_000;
/** Core Web Vitals: CLS at or under this is "good". */
export const CLS_GOOD = 0.1;
/** Over this, CLS is "poor". */
export const CLS_POOR = 0.25;
/** Lighthouse: FCP at or under this is "good". */
export const FCP_GOOD_MS = 1_800;
export const FCP_POOR_MS = 3_000;
/** Core Web Vitals: TTFB at or under this is "good". */
export const TTFB_GOOD_MS = 800;
export const TTFB_POOR_MS = 1_800;
/** Lighthouse: Total Blocking Time at or under this is "good". */
export const TBT_GOOD_MS = 200;
export const TBT_POOR_MS = 600;
/** A main-thread task over this length is a "long task"; the excess over it is what counts toward TBT. */
export const LONG_TASK_MS = 50;
/** How many resources are listed in each of the heaviest/slowest/uncompressed lists. Full counts are always reported alongside. */
export const MAX_RESOURCES_LISTED = 8;
/** Ceiling on resource entries walked, so a page that requested thousands cannot hang the probe. */
export const MAX_RESOURCES_SCANNED = 1_000;
/** Below this decoded size, shipping a compressible file uncompressed is not worth a finding. */
export const COMPRESSIBLE_FLOOR_BYTES = 10 * 1_024;
/** CLS session window: a shift more than this after the previous one starts a new window. */
export const CLS_SESSION_GAP_MS = 1_000;
/** CLS session window: no window runs longer than this. */
export const CLS_SESSION_MAX_MS = 5_000;
/**
 * How long the probe waits for a buffered `PerformanceObserver` to deliver.
 *
 * Buffered entries are dispatched on a task, not synchronously, so an observer
 * read in the same turn it was registered in always comes back empty. This is
 * the pause that makes it not do that; it is generous because a page that
 * delivers nothing here reports its metric UNMEASURED, and paying 250ms to not
 * do that on a slow host is the cheapest trade in this file.
 */
export const OBSERVER_FLUSH_MS = 250;

/**
 * The single viewport a performance measurement is taken at.
 *
 * One rather than D5's two: page weight, compression, blocking and main-thread
 * work are the same at every width, and the second navigation would be a warm
 * one measuring a different thing under the same name. Mobile rather than
 * desktop because that is where performance actually fails and it is the width
 * the published thresholds are calibrated for.
 */
export const DEFAULT_PERFORMANCE_VIEWPORT = { label: 'mobile', width: 390, height: 844 } as const;

/** How the browser's HTTP cache stood when the measurement was taken. Reported, never assumed. */
export type CacheState = 'cleared' | 'warm_or_unknown';

export type VitalRating = 'good' | 'needs_improvement' | 'poor' | 'unrated';

export type VitalMetric = 'ttfb' | 'fcp' | 'lcp' | 'cls' | 'tbt' | 'dom_content_loaded' | 'load';

export interface VitalSample {
  readonly metric: VitalMetric;
  /** `null` when the browser produced no entry for it. Never coerced to zero — see `formatPerformanceReport`. */
  readonly value: number | null;
  readonly unit: 'ms' | 'score';
  readonly rating: VitalRating;
  /** Why the value is missing, or what it was derived from. */
  readonly detail?: string;
}

export interface ResourceSample {
  /** Path and query for same-origin resources; host and path for cross-origin ones. Truncated. */
  readonly url: string;
  readonly initiatorType: string;
  readonly durationMs: number;
  readonly transferBytes: number;
  /** The body as it came over the wire. Equal to `decodedBytes` means no content encoding was applied. */
  readonly encodedBytes: number;
  readonly decodedBytes: number;
  /** Transferred nothing but decoded something: the browser served it from cache. */
  readonly fromCache: boolean;
  /** Cross-origin without `Timing-Allow-Origin`, so the browser reports its sizes as zero. */
  readonly opaque: boolean;
  readonly renderBlocking: boolean;
}

export interface ResourceTotals {
  readonly count: number;
  /** How many of `count` reported no sizes because they are cross-origin without `Timing-Allow-Origin`. */
  readonly opaque: number;
  readonly fromCache: number;
  readonly renderBlocking: number;
  readonly transferBytes: number;
  readonly decodedBytes: number;
  readonly byType: Readonly<Record<string, { readonly count: number; readonly transferBytes: number }>>;
  /** True when the page requested more than `MAX_RESOURCES_SCANNED` and the walk stopped. */
  readonly truncated: boolean;
}

export interface PerformanceMeasurement {
  readonly url: string;
  readonly title: string;
  readonly viewportLabel: string;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly cacheState: CacheState;
  readonly vitals: readonly VitalSample[];
  readonly resources: ResourceTotals;
  readonly heaviest: readonly ResourceSample[];
  readonly slowest: readonly ResourceSample[];
  /** Compressible types shipped with no content encoding, above the floor worth reporting. */
  readonly uncompressed: readonly ResourceSample[];
  /** `fetch`/XHR calls the page made — real endpoint latencies, for the capabilities served through them. */
  readonly apiCalls: readonly ResourceSample[];
  readonly longTasks: {
    readonly count: number;
    readonly totalMs: number;
    readonly longestMs: number;
    /** False when the browser produced no `longtask` entries at all, which is not the same as none having occurred. */
    readonly observed: boolean;
  };
}

/** Thresholds handed across the serialisation boundary — the constants above do not exist in the page. */
export interface PerformanceProbeLimits {
  readonly lcpGoodMs: number;
  readonly lcpPoorMs: number;
  readonly clsGood: number;
  readonly clsPoor: number;
  readonly fcpGoodMs: number;
  readonly fcpPoorMs: number;
  readonly ttfbGoodMs: number;
  readonly ttfbPoorMs: number;
  readonly tbtGoodMs: number;
  readonly tbtPoorMs: number;
  readonly longTaskMs: number;
  readonly maxListed: number;
  readonly maxResources: number;
  readonly compressibleFloorBytes: number;
  readonly clsSessionGapMs: number;
  readonly clsSessionMaxMs: number;
  readonly viewportLabel: string;
  readonly cacheState: CacheState;
  /** How long the buffered observers are given to deliver. See `OBSERVER_FLUSH_MS`. */
  readonly observerFlushMs: number;
}

// ---------------------------------------------------------------------------
// The Performance timeline, as much of it as this probe touches
// ---------------------------------------------------------------------------

/**
 * The runner compiles against Node's libraries and nothing else
 * (`tsconfig.json`: `"lib": ["ES2023"]`), for the reason `layout-probe.ts`
 * gives: adding `DOM` would put browser globals in scope for every module in a
 * process that has none. So the page side declares exactly what it reads, and
 * the list below is the complete inventory of the Performance API surface a
 * performance measurement depends on.
 */
interface ProbeEntry {
  readonly name: string;
  readonly entryType: string;
  readonly startTime: number;
  readonly duration: number;
}

interface ProbeNavigationEntry extends ProbeEntry {
  readonly responseStart: number;
  readonly domContentLoadedEventEnd: number;
  readonly loadEventEnd: number;
}

interface ProbeLcpEntry extends ProbeEntry {
  readonly renderTime: number;
  readonly loadTime: number;
  readonly size: number;
}

interface ProbeShiftEntry extends ProbeEntry {
  readonly value: number;
  readonly hadRecentInput: boolean;
}

interface ProbeResourceEntry extends ProbeEntry {
  readonly initiatorType: string;
  readonly transferSize: number;
  readonly encodedBodySize: number;
  readonly decodedBodySize: number;
  readonly renderBlockingStatus?: string;
}

/** The observer constructor, as much of it as the probe drives. */
interface ProbeObserver {
  observe(options: { type: string; buffered: boolean }): void;
  disconnect(): void;
}

interface ProbeGlobals {
  readonly performance: { getEntriesByType(type: string): ProbeEntry[] };
  readonly PerformanceObserver: new (callback: (list: { getEntries(): ProbeEntry[] }) => void) => ProbeObserver;
  readonly setTimeout: (callback: () => void, delayMs: number) => unknown;
  readonly document: { readonly title: string };
  readonly location: { readonly href: string; readonly origin: string };
  readonly innerWidth: number;
  readonly innerHeight: number;
}

// ---------------------------------------------------------------------------
// The measurement, which runs inside the page
// ---------------------------------------------------------------------------

/**
 * Runs in the page, via `page.evaluate`, which serialises it with
 * `Function.prototype.toString()`.
 *
 * That has the same consequence it has for `measureLayoutInPage`, and it is
 * worth repeating because it is invisible to every unit test: **this function
 * may not reference anything at module scope.** Not a constant, not a helper,
 * not a type-only import that survives into the emitted JavaScript. A
 * violation leaves the whole unit suite green — the function is called
 * directly there, with module scope present — and fails only against a real
 * Chromium. `performance-live.probe.test.ts` is what catches it.
 */
export async function measurePerformanceInPage(limits: PerformanceProbeLimits): Promise<PerformanceMeasurement> {
  const globals = globalThis as unknown as ProbeGlobals;
  const perf = globals.performance;
  const pageOrigin = globals.location.origin;

  function entries(type: string): ProbeEntry[] {
    try {
      return perf.getEntriesByType(type);
    } catch {
      // A browser that does not know the entry type throws rather than
      // returning nothing. Both mean "unmeasured", and neither means "zero".
      return [];
    }
  }

  /**
   * Reads an entry type that `getEntriesByType` will not return.
   *
   * This is not a stylistic preference. Chromium keeps `largest-contentful-
   * paint`, `layout-shift` and `longtask` out of the timeline that
   * `getEntriesByType` reads, and hands them only to a `PerformanceObserver`
   * — which `buffered: true` lets one registered after the fact replay. A
   * probe written the obvious way gets three empty arrays, reports the three
   * metrics that matter most as UNMEASURED, and passes every unit test ever
   * written against it. `performance-live.probe.test.ts` is the only thing
   * that catches that, and it is what caught it here.
   *
   * A type this browser does not know resolves empty rather than throwing:
   * unmeasured is the honest answer, and it is not zero.
   */
  function observed(type: string): Promise<ProbeEntry[]> {
    return new Promise<ProbeEntry[]>((resolve) => {
      const found: ProbeEntry[] = [];
      let observer: ProbeObserver;
      try {
        observer = new globals.PerformanceObserver((list) => {
          for (const entry of list.getEntries()) found.push(entry);
        });
        observer.observe({ type, buffered: true });
      } catch {
        resolve([]);
        return;
      }
      globals.setTimeout(() => {
        try {
          observer.disconnect();
        } catch {
          // A disconnect that fails costs nothing: the entries are already in
          // hand and the page is about to be navigated away from.
        }
        resolve(found);
      }, limits.observerFlushMs);
    });
  }

  const [lcpObserved, shiftObserved, longTaskObserved] = await Promise.all([
    observed('largest-contentful-paint'),
    observed('layout-shift'),
    observed('longtask'),
  ]);

  function rate(value: number | null, good: number, poor: number): VitalRating {
    if (value === null) return 'unrated';
    if (value <= good) return 'good';
    if (value > poor) return 'poor';
    return 'needs_improvement';
  }

  // --- navigation, paint -------------------------------------------------
  const navigationEntries = entries('navigation') as ProbeNavigationEntry[];
  const navigation = navigationEntries.length > 0 ? navigationEntries[0] : undefined;

  const paintEntries = entries('paint');
  let fcp: number | null = null;
  for (const entry of paintEntries) {
    if (entry.name === 'first-contentful-paint') fcp = entry.startTime;
  }

  // --- largest contentful paint ------------------------------------------
  const lcpEntries = lcpObserved as ProbeLcpEntry[];
  let lcp: number | null = null;
  for (const entry of lcpEntries) {
    // The last entry wins: LCP is reported repeatedly as larger elements
    // paint, and the final one is the candidate the metric is defined on.
    const at = entry.renderTime > 0 ? entry.renderTime : entry.loadTime > 0 ? entry.loadTime : entry.startTime;
    lcp = at;
  }

  // --- cumulative layout shift, by the published session-window rule ------
  const shiftEntries = (shiftObserved as ProbeShiftEntry[])
    .filter((entry) => !entry.hadRecentInput)
    .sort((a, b) => a.startTime - b.startTime);
  const rawShiftCount = shiftObserved.length;
  // Three outcomes that must not collapse into each other: a measured window,
  // a page that only shifted under user input (genuinely 0), and a browser
  // that surfaced no entries at all (unmeasured, and NOT zero).
  let cls: number | null = rawShiftCount === 0 ? null : 0;
  if (shiftEntries.length > 0) {
    let windowValue = 0;
    let windowFirst = 0;
    let windowLast = 0;
    let worst = 0;
    for (const entry of shiftEntries) {
      const continues =
        windowValue > 0 && entry.startTime - windowLast < limits.clsSessionGapMs && entry.startTime - windowFirst < limits.clsSessionMaxMs;
      if (continues) {
        windowValue += entry.value;
      } else {
        windowValue = entry.value;
        windowFirst = entry.startTime;
      }
      windowLast = entry.startTime;
      if (windowValue > worst) worst = windowValue;
    }
    cls = worst;
  }

  // --- long tasks and total blocking time ---------------------------------
  const longTaskEntries = longTaskObserved;
  let longestTask = 0;
  let blocking = 0;
  for (const entry of longTaskEntries) {
    if (entry.duration > longestTask) longestTask = entry.duration;
    // Lighthouse bounds TBT between FCP and time-to-interactive. There is no
    // TTI here, so the lower bound is applied and the upper is not — stated in
    // the report rather than quietly folded into the number.
    if (fcp === null || entry.startTime >= fcp) blocking += Math.max(0, entry.duration - limits.longTaskMs);
  }
  const tbt = longTaskEntries.length === 0 ? null : blocking;

  const ttfb = navigation === undefined ? null : navigation.responseStart;
  const domContentLoaded = navigation === undefined ? null : navigation.domContentLoadedEventEnd;
  const load = navigation === undefined || navigation.loadEventEnd === 0 ? null : navigation.loadEventEnd;

  const vitals: VitalSample[] = [
    {
      metric: 'ttfb',
      value: ttfb === null ? null : Math.round(ttfb),
      unit: 'ms',
      rating: rate(ttfb, limits.ttfbGoodMs, limits.ttfbPoorMs),
      ...(navigation === undefined ? { detail: 'the browser produced no navigation timing entry' } : {}),
    },
    {
      metric: 'fcp',
      value: fcp === null ? null : Math.round(fcp),
      unit: 'ms',
      rating: rate(fcp, limits.fcpGoodMs, limits.fcpPoorMs),
      ...(fcp === null ? { detail: 'the browser produced no first-contentful-paint entry, so nothing was ever painted or the page is not one that paints' } : {}),
    },
    {
      metric: 'lcp',
      value: lcp === null ? null : Math.round(lcp),
      unit: 'ms',
      rating: rate(lcp, limits.lcpGoodMs, limits.lcpPoorMs),
      ...(lcp === null ? { detail: 'the browser produced no largest-contentful-paint entry' } : {}),
    },
    {
      metric: 'cls',
      value: cls === null ? null : Math.round(cls * 1_000) / 1_000,
      unit: 'score',
      rating: rate(cls, limits.clsGood, limits.clsPoor),
      ...(cls === null ? { detail: 'the browser produced no layout-shift entries, which does not establish that the page did not shift' } : {}),
    },
    {
      metric: 'tbt',
      value: tbt === null ? null : Math.round(tbt),
      unit: 'ms',
      rating: rate(tbt, limits.tbtGoodMs, limits.tbtPoorMs),
      detail:
        tbt === null
          ? 'the browser produced no longtask entries, which does not establish that the main thread was never blocked'
          : 'summed from first contentful paint onward; Lighthouse also bounds this at time-to-interactive, which this probe does not compute',
    },
    { metric: 'dom_content_loaded', value: domContentLoaded === null ? null : Math.round(domContentLoaded), unit: 'ms', rating: 'unrated' },
    {
      metric: 'load',
      value: load === null ? null : Math.round(load),
      unit: 'ms',
      rating: 'unrated',
      ...(load === null ? { detail: 'the load event had not fired when the measurement was taken' } : {}),
    },
  ];

  // --- resources ----------------------------------------------------------
  const allResources = entries('resource') as ProbeResourceEntry[];
  const truncated = allResources.length > limits.maxResources;
  const walked = truncated ? allResources.slice(0, limits.maxResources) : allResources;

  function shorten(raw: string): string {
    let text = raw;
    try {
      const parsed = new URL(raw);
      text = parsed.origin === pageOrigin ? `${parsed.pathname}${parsed.search}` : `${parsed.host}${parsed.pathname}`;
    } catch {
      text = raw;
    }
    return text.length > 90 ? `${text.slice(0, 87)}...` : text;
  }

  function sameOrigin(raw: string): boolean {
    try {
      return new URL(raw).origin === pageOrigin;
    } catch {
      return false;
    }
  }

  function compressible(sample: ResourceSample): boolean {
    if (['script', 'css', 'link', 'fetch', 'xmlhttprequest'].includes(sample.initiatorType)) return true;
    return /\.(js|mjs|cjs|css|json|svg|html|xml|txt|map)(\?|$)/i.test(sample.url);
  }

  const samples: ResourceSample[] = [];
  const byType: Record<string, { count: number; transferBytes: number }> = {};
  let transferBytes = 0;
  let decodedBytes = 0;
  let opaqueCount = 0;
  let cachedCount = 0;
  let blockingCount = 0;

  for (const entry of walked) {
    const opaque = !sameOrigin(entry.name) && entry.transferSize === 0 && entry.decodedBodySize === 0 && entry.encodedBodySize === 0;
    const fromCache = !opaque && entry.transferSize === 0 && entry.decodedBodySize > 0;
    const renderBlocking = entry.renderBlockingStatus === 'blocking';
    const sample: ResourceSample = {
      url: shorten(entry.name),
      initiatorType: entry.initiatorType,
      durationMs: Math.round(entry.duration),
      transferBytes: entry.transferSize,
      encodedBytes: entry.encodedBodySize,
      decodedBytes: entry.decodedBodySize,
      fromCache,
      opaque,
      renderBlocking,
    };
    samples.push(sample);

    const type = entry.initiatorType === '' ? 'other' : entry.initiatorType;
    const bucket = byType[type] ?? { count: 0, transferBytes: 0 };
    bucket.count += 1;
    bucket.transferBytes += entry.transferSize;
    byType[type] = bucket;

    transferBytes += entry.transferSize;
    decodedBytes += entry.decodedBodySize;
    if (opaque) opaqueCount += 1;
    if (fromCache) cachedCount += 1;
    if (renderBlocking) blockingCount += 1;
  }

  const measurable = samples.filter((sample) => !sample.opaque);
  const heaviest = [...measurable].sort((a, b) => b.transferBytes - a.transferBytes).filter((sample) => sample.transferBytes > 0).slice(0, limits.maxListed);
  const slowest = [...samples].sort((a, b) => b.durationMs - a.durationMs).filter((sample) => sample.durationMs > 0).slice(0, limits.maxListed);
  const uncompressed = measurable
    .filter(
      (sample) =>
        !sample.fromCache &&
        sample.decodedBytes >= limits.compressibleFloorBytes &&
        sample.transferBytes > 0 &&
        // The encoded body is the signal. Chromium adds a header estimate to
        // transferSize, so `transferSize === decodedBodySize` would miss every
        // uncompressed file by exactly the size of its headers.
        sample.encodedBytes >= sample.decodedBytes &&
        compressible(sample),
    )
    .sort((a, b) => b.decodedBytes - a.decodedBytes)
    .slice(0, limits.maxListed);
  const apiCalls = samples
    .filter((sample) => sample.initiatorType === 'fetch' || sample.initiatorType === 'xmlhttprequest')
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, limits.maxListed);

  return {
    url: globals.location.href,
    title: globals.document.title,
    viewportLabel: limits.viewportLabel,
    viewportWidth: globals.innerWidth,
    viewportHeight: globals.innerHeight,
    cacheState: limits.cacheState,
    vitals,
    resources: {
      count: allResources.length,
      opaque: opaqueCount,
      fromCache: cachedCount,
      renderBlocking: blockingCount,
      transferBytes,
      decodedBytes,
      byType,
      truncated,
    },
    heaviest,
    slowest,
    uncompressed,
    apiCalls,
    longTasks: {
      count: longTaskEntries.length,
      totalMs: Math.round(longTaskEntries.reduce((sum, entry) => sum + entry.duration, 0)),
      longestMs: Math.round(longestTask),
      observed: longTaskEntries.length > 0,
    },
  };
}

// ---------------------------------------------------------------------------
// The report, which runs in the runner
// ---------------------------------------------------------------------------

const METRIC_LABELS: Record<VitalMetric, string> = {
  ttfb: 'TTFB',
  fcp: 'FCP',
  lcp: 'LCP',
  cls: 'CLS',
  tbt: 'TBT',
  dom_content_loaded: 'DOMContentLoaded',
  load: 'Load',
};

const RATING_LABELS: Record<VitalRating, string> = {
  good: 'good',
  needs_improvement: 'needs improvement',
  poor: 'POOR',
  unrated: '—',
};

const THRESHOLD_TEXT: Partial<Record<VitalMetric, string>> = {
  ttfb: `good <=${String(TTFB_GOOD_MS)}ms, poor >${String(TTFB_POOR_MS)}ms`,
  fcp: `good <=${String(FCP_GOOD_MS)}ms, poor >${String(FCP_POOR_MS)}ms`,
  lcp: `good <=${String(LCP_GOOD_MS)}ms, poor >${String(LCP_POOR_MS)}ms`,
  cls: `good <=${String(CLS_GOOD)}, poor >${String(CLS_POOR)}`,
  tbt: `good <=${String(TBT_GOOD_MS)}ms, poor >${String(TBT_POOR_MS)}ms`,
};

function bytes(value: number): string {
  if (value >= 1_048_576) return `${(value / 1_048_576).toFixed(1)}MB`;
  if (value >= 1_024) return `${String(Math.round(value / 1_024))}KB`;
  return `${String(value)}B`;
}

function resourceLine(sample: ResourceSample): string {
  const parts = [`${String(sample.durationMs)}ms`];
  if (sample.opaque) parts.push('size not reported (cross-origin, no Timing-Allow-Origin)');
  else if (sample.fromCache) parts.push('served from cache');
  else parts.push(`${bytes(sample.transferBytes)} transferred, ${bytes(sample.decodedBytes)} decoded`);
  if (sample.renderBlocking) parts.push('render-blocking');
  return `  - ${sample.url} [${sample.initiatorType}] — ${parts.join(', ')}`;
}

/**
 * Turns one measurement into what the model actually reads.
 *
 * Every rule here exists because its opposite reads as a clean result: a
 * missing metric is named UNMEASURED rather than printed as zero, the walk is
 * stated before the findings, a truncated resource list says what it stopped
 * at, and the untimeable cross-origin resources are reported as a correction
 * to the page-weight total rather than silently excluded from it. A report
 * that omits any of those is a report a model would honestly summarise as
 * "fast", about a page it has no such evidence for.
 */
export function formatPerformanceReport(measurement: PerformanceMeasurement): string {
  const lines: string[] = [];

  lines.push(
    `${measurement.viewportLabel} viewport (${String(measurement.viewportWidth)}x${String(measurement.viewportHeight)}) — ${measurement.url}`,
  );
  lines.push(
    measurement.cacheState === 'cleared'
      ? 'The browser cache was cleared before this navigation, so these are first-visit numbers.'
      : 'The browser cache could NOT be cleared before this navigation, so some of this page may have been served from cache and the transferred bytes below understate a first visit.',
  );
  lines.push(
    'Vantage point: measured from the runner, on the runner\'s network and CPU. Bytes, compression, render-blocking, layout shift and main-thread work are properties of the product and are the same for every user. The millisecond figures are NOT a user\'s — a phone on mobile data is materially slower — so a good rating here is not evidence that a user gets one, while a poor rating here is.',
  );

  lines.push('');
  lines.push('Core Web Vitals (thresholds are Google\'s published ones):');
  for (const vital of measurement.vitals) {
    const label = METRIC_LABELS[vital.metric].padEnd(17);
    if (vital.value === null) {
      lines.push(`  ${label}UNMEASURED — ${vital.detail ?? 'the browser produced no entry'}. This is not a score of zero and must not be read as a good one.`);
      continue;
    }
    const value = vital.unit === 'ms' ? `${String(vital.value)}ms` : vital.value.toFixed(3);
    const threshold = THRESHOLD_TEXT[vital.metric];
    lines.push(
      `  ${label}${value.padEnd(10)}${RATING_LABELS[vital.rating]}${threshold === undefined ? '' : `  (${threshold})`}`,
    );
  }
  const tbt = measurement.vitals.find((vital) => vital.metric === 'tbt');
  if (tbt?.value !== null && tbt?.detail !== undefined) lines.push(`  TBT note: ${tbt.detail}.`);

  lines.push('');
  if (measurement.longTasks.observed) {
    lines.push(
      `Main thread: ${String(measurement.longTasks.count)} task(s) over ${String(LONG_TASK_MS)}ms, ${String(measurement.longTasks.totalMs)}ms in total, longest ${String(measurement.longTasks.longestMs)}ms.`,
    );
  } else {
    lines.push(
      'Main thread: the browser reported no long tasks. That does not establish that the main thread was never blocked — this browser may not surface them — so treat main-thread work as UNMEASURED rather than clean.',
    );
  }

  lines.push('');
  const totals = measurement.resources;
  lines.push(
    `Resources: ${String(totals.count)} requested, ${bytes(totals.transferBytes)} transferred, ${bytes(totals.decodedBytes)} decoded, ${String(totals.renderBlocking)} render-blocking, ${String(totals.fromCache)} served from cache.`,
  );
  if (totals.truncated) {
    lines.push(
      `  The page requested more than ${String(MAX_RESOURCES_SCANNED)} resources, so the walk stopped there. Everything past that point is UNMEASURED and the totals above are lower bounds.`,
    );
  }
  if (totals.opaque > 0) {
    lines.push(
      `  ${String(totals.opaque)} of ${String(totals.count)} resources are cross-origin without Timing-Allow-Origin, so the browser reports their sizes as zero. They contribute NOTHING to the totals above, which means the real page weight is higher than the figure stated — by an unknown amount. Say so in any finding about page weight.`,
    );
  }
  const types = Object.entries(totals.byType).sort((a, b) => b[1].transferBytes - a[1].transferBytes);
  for (const [type, bucket] of types) {
    lines.push(`  ${type.padEnd(18)}${String(bucket.count).padStart(4)} file(s), ${bytes(bucket.transferBytes)}`);
  }

  function list(title: string, samples: readonly ResourceSample[], empty: string): void {
    lines.push('');
    if (samples.length === 0) {
      lines.push(`${title}: ${empty}`);
      return;
    }
    lines.push(`${title}:`);
    for (const sample of samples) lines.push(resourceLine(sample));
  }

  list('Heaviest resources', measurement.heaviest, 'none reported a transferred size.');
  list('Slowest resources', measurement.slowest, 'none reported a duration.');
  list(
    `Compressible files shipped with no content encoding (over ${bytes(COMPRESSIBLE_FLOOR_BYTES)})`,
    measurement.uncompressed,
    'none. Every compressible file over the floor arrived compressed.',
  );
  list(
    'API calls the page made (fetch/XHR)',
    measurement.apiCalls,
    'the page made none during the measurement window. Endpoints no page calls are not measured by this probe at all.',
  );

  return lines.join('\n');
}
