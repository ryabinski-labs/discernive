#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const SHARED_NODE_MODULES = '/private/tmp/node_modules';

const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'mobile', width: 390, height: 844 },
];

function usage() {
  console.log(`Usage: node scripts/layout_probe.mjs --url <url> [options]

Options:
  --out <dir>             Output directory. Default: /tmp/qa-agent/layout-<host>-<timestamp>
  --max-pages <n>         Same-origin pages to crawl. Default: 20
  --storage-state <file>  Playwright storageState JSON for authenticated runs
  --help                  Show this help`);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--url') args.url = argv[++i];
    else if (arg === '--out') args.out = argv[++i];
    else if (arg === '--max-pages') args.maxPages = Number(argv[++i]);
    else if (arg === '--storage-state') args.storageState = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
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

function defaultOutDir(startUrl) {
  const host = new URL(startUrl).host.replace(/[^a-zA-Z0-9._-]/g, '-');
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join('/tmp/qa-agent', `layout-${host}-${ts}`);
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

async function inspectPage(page) {
  return page.evaluate(() => {
    const viewportWidth = document.documentElement.clientWidth;
    const viewportHeight = window.innerHeight;
    const bodyWidth = Math.max(document.body.scrollWidth, document.documentElement.scrollWidth);
    const horizontalOverflow = bodyWidth > viewportWidth + 1;
    const clipped = [];
    const invisibleText = [];
    const fixedOverlaps = [];

    const candidates = [...document.querySelectorAll('button, a, input, select, textarea, [role="button"], [data-testid], h1, h2, h3, p, li, td, th')];
    for (const el of candidates) {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const text = (el.innerText || el.getAttribute('aria-label') || el.value || '').trim();
      if (!text || rect.width === 0 || rect.height === 0) continue;
      if ((el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) && style.overflow !== 'visible') {
        clipped.push({ selector: selector(el), text: text.slice(0, 120), rect: rectObj(rect) });
      }
      const color = style.color;
      const bg = style.backgroundColor;
      if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0' || color === bg) {
        invisibleText.push({ selector: selector(el), text: text.slice(0, 120), color, backgroundColor: bg });
      }
    }

    const fixed = [...document.querySelectorAll('*')].filter(el => {
      const pos = getComputedStyle(el).position;
      return pos === 'fixed' || pos === 'sticky';
    }).slice(0, 80);
    for (let i = 0; i < fixed.length; i += 1) {
      for (let j = i + 1; j < fixed.length; j += 1) {
        const a = fixed[i].getBoundingClientRect();
        const b = fixed[j].getBoundingClientRect();
        const overlapArea = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
          Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
        if (overlapArea > 400 && a.width && b.width && a.height && b.height) {
          fixedOverlaps.push({ a: selector(fixed[i]), b: selector(fixed[j]), overlapArea });
        }
      }
    }

    function selector(el) {
      if (el.id) return `${el.tagName.toLowerCase()}#${el.id}`;
      const cls = [...el.classList].slice(0, 3).join('.');
      return `${el.tagName.toLowerCase()}${cls ? `.${cls}` : ''}`;
    }
    function rectObj(rect) {
      return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
    }
    return { viewportWidth, viewportHeight, bodyWidth, horizontalOverflow, clipped, invisibleText, fixedOverlaps };
  });
}

async function crawl(browser, startUrl, options) {
  const origin = new URL(startUrl).origin;
  const queue = [startUrl];
  const seen = new Set();
  const results = [];
  const storageState = options.storageState ? options.storageState : undefined;

  while (queue.length && seen.size < (options.maxPages || 20)) {
    const url = queue.shift();
    if (!url || seen.has(url)) continue;
    seen.add(url);

    for (const viewport of VIEWPORTS) {
      const context = await browser.newContext({ storageState, viewport: { width: viewport.width, height: viewport.height } });
      const page = await context.newPage();
      try {
        await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
        const findings = await inspectPage(page);
        const links = viewport.name === 'desktop'
          ? await page.$$eval('a[href]', els => els.map(el => el.getAttribute('href')).filter(Boolean))
          : [];
        results.push({ url: page.url(), viewport: viewport.name, viewportSize: `${viewport.width}x${viewport.height}`, findings });
        for (const href of links) {
          const next = normalizeHref(href, page.url());
          if (next && new URL(next).origin === origin && !seen.has(next) && !queue.includes(next)) queue.push(next);
        }
      } catch (err) {
        results.push({ url, viewport: viewport.name, viewportSize: `${viewport.width}x${viewport.height}`, error: err.message });
      } finally {
        await context.close();
      }
    }
  }

  return results;
}

function markdown(results) {
  const lines = [
    '# Layout Probe',
    '',
    '| URL | Viewport | Horizontal Overflow | Clipped Text | Invisible Text | Fixed/Sticky Overlaps |',
    '| --- | --- | ---: | ---: | ---: | ---: |',
  ];
  for (const r of results) {
    const f = r.findings || {};
    lines.push(`| ${r.url} | ${r.viewport} ${r.viewportSize} | ${f.horizontalOverflow ? 'yes' : 'no'} | ${f.clipped?.length || 0} | ${f.invisibleText?.length || 0} | ${f.fixedOverlaps?.length || 0} |`);
  }
  const notable = results.filter(r => {
    const f = r.findings || {};
    return f.horizontalOverflow || f.clipped?.length || f.invisibleText?.length || f.fixedOverlaps?.length || r.error;
  });
  if (notable.length) {
    lines.push('', '## Details', '');
    for (const r of notable) {
      lines.push(`### ${r.viewport} ${r.url}`, '');
      if (r.error) lines.push(`- Error: ${r.error}`);
      const f = r.findings || {};
      if (f.horizontalOverflow) lines.push(`- Horizontal overflow: body ${f.bodyWidth}px vs viewport ${f.viewportWidth}px`);
      for (const item of (f.clipped || []).slice(0, 10)) lines.push(`- Clipped: ${item.selector} "${item.text}"`);
      for (const item of (f.invisibleText || []).slice(0, 10)) lines.push(`- Invisible text: ${item.selector} "${item.text}"`);
      for (const item of (f.fixedOverlaps || []).slice(0, 10)) lines.push(`- Fixed/sticky overlap: ${item.a} overlaps ${item.b}`);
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
    const results = await crawl(browser, args.url, args);
    const payload = { generatedAt: new Date().toISOString(), startUrl: args.url, results };
    await fs.writeFile(path.join(out, 'layout-probe.json'), `${JSON.stringify(payload, null, 2)}\n`);
    await fs.writeFile(path.join(out, 'layout-probe.md'), markdown(results));
    console.log(`Wrote layout probe results to ${out}`);
    if (results.some(r => {
      const f = r.findings || {};
      return f.horizontalOverflow || f.clipped?.length || f.invisibleText?.length || f.fixedOverlaps?.length;
    })) process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main().catch(err => {
  console.error(err.stack || err.message);
  process.exit(1);
});
