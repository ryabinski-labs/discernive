#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const SHARED_NODE_MODULES = '/private/tmp/node_modules';

const DEFAULT_VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 900, deviceScaleFactor: 1, isMobile: false },
  { name: 'mobile', width: 390, height: 844, deviceScaleFactor: 3, isMobile: true },
];

function usage() {
  console.log(`Usage: node scripts/qa_browser_probe.mjs --url <url> [options]

Options:
  --out <dir>             Output directory. Default: /tmp/qa-agent/<host>-<timestamp>
  --max-pages <n>         Same-origin pages to crawl. Default: 20
  --storage-state <file>  Playwright storageState JSON for authenticated runs
  --viewport <name:WxH>   Extra viewport, e.g. tablet:768x1024. Repeatable
  --help                  Show this help

Outputs:
  findings.json
  report.md
  screenshots/*.png`);
}

function parseArgs(argv) {
  const args = { viewports: [] };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--url') args.url = argv[++i];
    else if (arg === '--out') args.out = argv[++i];
    else if (arg === '--max-pages') args.maxPages = Number(argv[++i]);
    else if (arg === '--storage-state') args.storageState = argv[++i];
    else if (arg === '--viewport') args.viewports.push(parseViewport(argv[++i]));
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

function parseViewport(value) {
  const match = /^([a-zA-Z0-9_-]+):(\d+)x(\d+)$/.exec(value || '');
  if (!match) throw new Error(`Invalid viewport "${value}". Use name:WIDTHxHEIGHT.`);
  return {
    name: match[1],
    width: Number(match[2]),
    height: Number(match[3]),
    deviceScaleFactor: 1,
    isMobile: Number(match[2]) <= 600,
  };
}

async function loadPlaywright() {
  try {
    const requireFromCwd = createRequire(path.join(process.cwd(), 'package.json'));
    return requireFromCwd('playwright');
  } catch (firstError) {
    try {
      const requireFromScript = createRequire(import.meta.url);
      return requireFromScript('playwright');
    } catch {
      try {
        const requireFromShared = createRequire(path.join(SHARED_NODE_MODULES, 'package.json'));
        return requireFromShared('playwright');
      } catch {
        void firstError;
      }
    }
    console.error('Playwright is required. Install it in the target repo, or use the shared install at /private/tmp/node_modules/.bin/playwright');
    process.exit(2);
  }
}

function safeName(url, viewport) {
  const u = new URL(url);
  const slug = `${u.pathname || 'root'}${u.search || ''}`
    .replace(/^\/$/, 'home')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80) || 'home';
  return `${viewport}-${slug}.png`;
}

function defaultOutDir(startUrl) {
  const host = new URL(startUrl).host.replace(/[^a-zA-Z0-9._-]/g, '-');
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join('/tmp/qa-agent', `${host}-${ts}`);
}

function normalizeHref(href, baseUrl) {
  try {
    const url = new URL(href, baseUrl);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

async function extractLinks(page, origin) {
  const hrefs = await page.$$eval('a[href], area[href]', els => els.map(el => el.getAttribute('href')).filter(Boolean));
  return hrefs
    .map(href => normalizeHref(href, page.url()))
    .filter(Boolean)
    .filter(url => new URL(url).origin === origin);
}

async function probePage(context, targetUrl, viewport, outDir) {
  const page = await context.newPage();
  const consoleEntries = [];
  const pageErrors = [];
  const requestFailures = [];
  const responses = [];

  page.on('console', msg => {
    const type = msg.type();
    if (['error', 'warning'].includes(type)) {
      consoleEntries.push({ type, text: msg.text(), location: msg.location() });
    }
  });
  page.on('pageerror', err => pageErrors.push({ message: err.message, stack: err.stack }));
  page.on('requestfailed', req => {
    requestFailures.push({
      url: req.url(),
      method: req.method(),
      failure: req.failure()?.errorText || 'request failed',
    });
  });
  page.on('response', res => {
    const status = res.status();
    if (status >= 400) responses.push({ url: res.url(), status, statusText: res.statusText() });
  });

  await page.setViewportSize({ width: viewport.width, height: viewport.height });
  const startedAt = Date.now();
  let status = null;
  let title = '';
  let screenshot = null;
  let links = [];
  let error = null;

  try {
    const response = await page.goto(targetUrl, { waitUntil: 'networkidle', timeout: 30000 });
    status = response?.status() ?? null;
    title = await page.title();
    links = await extractLinks(page, new URL(targetUrl).origin);
    screenshot = path.join(outDir, 'screenshots', safeName(targetUrl, viewport.name));
    await page.screenshot({ path: screenshot, fullPage: true });
  } catch (err) {
    error = err.message;
  } finally {
    await page.close();
  }

  return {
    url: targetUrl,
    viewport: viewport.name,
    viewportSize: `${viewport.width}x${viewport.height}`,
    status,
    title,
    durationMs: Date.now() - startedAt,
    screenshot,
    consoleEntries,
    pageErrors,
    requestFailures,
    errorResponses: responses,
    links,
    error,
  };
}

async function crawl(browser, startUrl, options) {
  const origin = new URL(startUrl).origin;
  const queue = [startUrl];
  const seen = new Set();
  const results = [];
  const maxPages = options.maxPages || 20;
  const viewports = [...DEFAULT_VIEWPORTS, ...options.viewports];
  const storageState = options.storageState ? options.storageState : undefined;

  await fs.mkdir(path.join(options.out, 'screenshots'), { recursive: true });

  while (queue.length && seen.size < maxPages) {
    const url = queue.shift();
    if (!url || seen.has(url)) continue;
    seen.add(url);

    for (const viewport of viewports) {
      const context = await browser.newContext({
        storageState,
        viewport: { width: viewport.width, height: viewport.height },
        deviceScaleFactor: viewport.deviceScaleFactor,
        isMobile: viewport.isMobile,
      });
      const result = await probePage(context, url, viewport, options.out);
      results.push(result);
      await context.close();

      if (viewport.name === viewports[0].name) {
        for (const link of result.links) {
          if (new URL(link).origin === origin && !seen.has(link) && !queue.includes(link)) queue.push(link);
        }
      }
    }
  }

  return results;
}

function summarize(results) {
  const failures = results.filter(r =>
    r.error ||
    (r.status && r.status >= 400) ||
    r.consoleEntries.length ||
    r.pageErrors.length ||
    r.requestFailures.length ||
    r.errorResponses.length
  );
  return {
    pages: new Set(results.map(r => r.url)).size,
    runs: results.length,
    failures: failures.length,
    screenshots: results.filter(r => r.screenshot).length,
  };
}

function markdown(results) {
  const summary = summarize(results);
  const lines = [
    '# QA Browser Probe',
    '',
    `- Pages crawled: ${summary.pages}`,
    `- Viewport runs: ${summary.runs}`,
    `- Runs with warnings/errors: ${summary.failures}`,
    `- Screenshots: ${summary.screenshots}`,
    '',
    '## Runs',
    '',
    '| URL | Viewport | Status | Console | Page Errors | Failed Requests | 4xx/5xx Responses | Screenshot |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |',
  ];

  for (const r of results) {
    lines.push(`| ${r.url} | ${r.viewport} ${r.viewportSize} | ${r.status ?? 'n/a'} | ${r.consoleEntries.length} | ${r.pageErrors.length} | ${r.requestFailures.length} | ${r.errorResponses.length} | ${r.screenshot || ''} |`);
  }

  const noteworthy = results.filter(r => r.error || r.consoleEntries.length || r.pageErrors.length || r.requestFailures.length || r.errorResponses.length);
  if (noteworthy.length) {
    lines.push('', '## Noteworthy Evidence', '');
    for (const r of noteworthy) {
      lines.push(`### ${r.viewport} ${r.url}`, '');
      if (r.error) lines.push(`- Navigation error: ${r.error}`);
      for (const entry of r.consoleEntries.slice(0, 10)) lines.push(`- Console ${entry.type}: ${entry.text}`);
      for (const err of r.pageErrors.slice(0, 10)) lines.push(`- Page error: ${err.message}`);
      for (const req of r.requestFailures.slice(0, 10)) lines.push(`- Request failed: ${req.method} ${req.url} (${req.failure})`);
      for (const res of r.errorResponses.slice(0, 10)) lines.push(`- HTTP ${res.status}: ${res.url}`);
      lines.push('');
    }
  }

  return `${lines.join('\n')}\n`;
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help || !args.url) {
    usage();
    process.exit(args.help ? 0 : 1);
  }

  const { chromium } = await loadPlaywright();
  const out = args.out || defaultOutDir(args.url);
  await fs.mkdir(out, { recursive: true });

  const browser = await chromium.launch({ headless: true });
  try {
    const results = await crawl(browser, args.url, { ...args, out });
    const payload = {
      generatedAt: new Date().toISOString(),
      startUrl: args.url,
      outDir: out,
      summary: summarize(results),
      results,
    };
    await fs.writeFile(path.join(out, 'findings.json'), `${JSON.stringify(payload, null, 2)}\n`);
    await fs.writeFile(path.join(out, 'report.md'), markdown(results));
    console.log(`Wrote QA browser probe results to ${out}`);
  } finally {
    await browser.close();
  }
}

main().catch(err => {
  console.error(err.stack || err.message);
  process.exit(1);
});
