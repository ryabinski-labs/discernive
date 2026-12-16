/**
 * The measurement, against a real Chromium and a server built to be slow on
 * purpose.
 *
 * `performance-probe.test.ts` proves the arithmetic against a synthetic
 * timeline. It cannot prove either of the two things that would void the whole
 * dimension without failing a single unit test.
 *
 * The first is serialisation: Playwright carries `measurePerformanceInPage`
 * into the page with `toString()`, so a reference that ends up pointing at
 * module scope makes every call throw at runtime while the unit suite stays
 * green. That is the failure #307 built this pattern for.
 *
 * The second is specific to D6 and is worse, because it fails *quietly*. The
 * probe reads long tasks, layout shifts and largest-contentful-paint straight
 * out of the performance timeline with `getEntriesByType`, which is a
 * Chromium behaviour rather than a guarantee of the spec — the spec says an
 * entry type *may* be buffered. If Chromium does not buffer one of them, the
 * probe gets an empty array. It would then report that metric UNMEASURED,
 * every unit test would pass, and the dimension would quietly stop measuring
 * the thing it exists for. So this page shifts its layout, blocks its main
 * thread and paints a large element on purpose, and these tests assert that
 * all three were actually seen.
 *
 * Excluded from the default suite (see `vitest.config.ts`) because it starts a
 * real Chromium. Run it with `npx vitest run --config vitest.probe.config.ts`.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';

import { afterAll, describe, expect, it } from 'vitest';

import { EvidenceRecorder } from '../evidence/recorder.js';
import { createBrowserRuntime } from './browser.js';
import { COMPRESSIBLE_FLOOR_BYTES, LONG_TASK_MS } from './performance-probe.js';

/** Comfortably over the floor, so it is a finding rather than noise. */
const BIG_JS = `/* ${'x'.repeat(COMPRESSIBLE_FLOOR_BYTES * 20)} */\nglobalThis.__big = 1;\n`;
/** Also over the floor, but served compressed — the control that must NOT be reported. */
const SMALL_JS = `/* ${'y'.repeat(COMPRESSIBLE_FLOOR_BYTES * 4)} */\nglobalThis.__small = 1;\n`;

/** How long the document itself is held back, so TTFB is a real number and not zero. */
const SERVER_DELAY_MS = 250;

const PAGE = `<!doctype html>
<title>perf probe</title>
<link rel="stylesheet" href="/style.css">
<body>
  <main id="main">
    <h1>A heading large enough to be the largest contentful paint on this page</h1>
    <p>Body copy, present from the first render.</p>
  </main>
  <script src="/small.js"></script>
  <script src="/big.js"></script>
  <script>
    // A layout shift, on purpose: content inserted above what is already laid
    // out, after the first paint, so it moves and the browser records it.
    setTimeout(() => {
      const banner = document.createElement('div');
      banner.style.height = '260px';
      banner.style.background = '#dddddd';
      banner.textContent = 'A banner that arrives late and pushes everything down.';
      document.getElementById('main').prepend(banner);
    }, 300);

    // A long task, on purpose: a synchronous busy loop well over the 50ms
    // threshold, after first contentful paint so it counts toward TBT.
    setTimeout(() => {
      const until = Date.now() + 180;
      while (Date.now() < until) { /* block the main thread */ }
    }, 500);

    // An API call the page makes itself, so the fetch/XHR bucket has something
    // real in it with a latency that was not invented.
    setTimeout(() => { void fetch('/api/slow'); }, 100);
  </script>
</body>`;

function serve(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const path = req.url ?? '/';
    if (path === '/style.css') {
      res.writeHead(200, { 'content-type': 'text/css' });
      res.end('body { margin: 0; font-family: sans-serif; }');
      return;
    }
    if (path === '/big.js') {
      // No content-encoding: this is the uncompressed file the probe must find.
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end(BIG_JS);
      return;
    }
    if (path === '/small.js') {
      const gzipped = gzipSync(Buffer.from(SMALL_JS, 'utf8'));
      res.writeHead(200, { 'content-type': 'text/javascript', 'content-encoding': 'gzip' });
      res.end(gzipped);
      return;
    }
    if (path === '/api/slow') {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      }, 200);
      return;
    }
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(PAGE);
    }, SERVER_DELAY_MS);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${String(port)}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

const teardowns: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const teardown of teardowns) await teardown();
});

async function measureProbePage(): Promise<{ text: string; recorder: EvidenceRecorder }> {
  const target = await serve();
  teardowns.push(target.close);

  const recorder = new EvidenceRecorder([]);
  const runtime = createBrowserRuntime({
    baseUrl: target.url,
    nonDestructiveOnly: true,
    performanceMeasurementPermitted: true,
    recorder,
    knownSecrets: [],
  });
  if (runtime === null) throw new Error('expected a runtime for a reachable target');
  teardowns.push(() => runtime.close());

  const result = await runtime.measure({ path: '/', summary: 'The performance probe page' });
  expect(result.isError).toBe(false);
  return { text: result.text, recorder };
}

describe('measure_performance against a real browser', () => {
  it('measures the navigation it performed, on a cache it cleared', async () => {
    const { text } = await measureProbePage();

    // If the function did not survive serialisation this is where it shows.
    expect(text).toContain('Performance measurement of /');
    expect(text).toContain('mobile viewport (390x844)');

    // The CDP cache clear worked. If it had not, the report would say so and
    // every byte figure below would describe a repeat visit.
    expect(text).toContain('first-visit numbers');

    // The server holds the document for SERVER_DELAY_MS, so TTFB is a real
    // measurement and not a zero that happened to look good.
    const ttfb = /TTFB\s+(\d+)ms/.exec(text);
    expect(ttfb).not.toBeNull();
    expect(Number(ttfb?.[1])).toBeGreaterThanOrEqual(SERVER_DELAY_MS - 50);
  });

  it('sees the layout shift the page performs, rather than reporting CLS unmeasured', async () => {
    // The quiet failure this file exists for: if Chromium does not surface
    // layout-shift entries through getEntriesByType, the probe reports
    // UNMEASURED forever and no unit test can tell.
    const { text } = await measureProbePage();

    const cls = /CLS\s+([0-9.]+)/.exec(text);
    expect(cls).not.toBeNull();
    expect(Number(cls?.[1])).toBeGreaterThan(0);
  });

  it('sees the long task the page performs, rather than reporting the main thread clean', async () => {
    const { text } = await measureProbePage();

    expect(text).not.toContain('treat main-thread work as UNMEASURED');
    const tasks = /Main thread: (\d+) task\(s\) over \d+ms, (\d+)ms in total, longest (\d+)ms/.exec(text);
    expect(tasks).not.toBeNull();
    expect(Number(tasks?.[1])).toBeGreaterThanOrEqual(1);
    // The busy loop runs for 180ms; anything materially under the threshold
    // would mean the entries describe some other task.
    expect(Number(tasks?.[3])).toBeGreaterThan(LONG_TASK_MS);
  });

  it('sees a largest contentful paint, rather than reporting it unmeasured', async () => {
    const { text } = await measureProbePage();
    expect(/LCP\s+\d+ms/.test(text)).toBe(true);
  });

  it('finds the uncompressed file and leaves the gzipped one alone', async () => {
    const { text } = await measureProbePage();

    const section = text.slice(text.indexOf('Compressible files shipped with no content encoding'));
    expect(section).toContain('/big.js');
    // The control. Both files are over the floor and both are JavaScript; the
    // only difference is content-encoding, which is the whole test.
    expect(section.slice(0, section.indexOf('API calls'))).not.toContain('/small.js');
  });

  it('lists the API call the page made, with a latency it did not invent', async () => {
    const { text } = await measureProbePage();

    const section = text.slice(text.indexOf('API calls the page made'));
    expect(section).toContain('/api/slow');
    const latency = /\/api\/slow \[fetch\] — (\d+)ms/.exec(section);
    expect(latency).not.toBeNull();
    expect(Number(latency?.[1])).toBeGreaterThanOrEqual(150);
  });

  it('records the measurement itself as the artifact a finding cites, alongside the screenshot', async () => {
    const { text, recorder } = await measureProbePage();

    const measurements = recorder.all().filter((item) => item.kind === 'test_output');
    expect(measurements).toHaveLength(1);
    const measurement = measurements[0];
    if (measurement === undefined) throw new Error('unreachable');
    expect(text).toContain(`evidence_id: ${measurement.evidence_id} (kind: test_output)`);
    expect(measurement.content_type).toBe('text/plain');

    // The screenshot is captured and explicitly is not the citation.
    const screenshots = recorder.all().filter((item) => item.kind === 'screenshot');
    expect(screenshots).toHaveLength(1);
    expect(text).toContain('Corroborating only; a screenshot is not evidence of a page\'s speed.');
  });
});
