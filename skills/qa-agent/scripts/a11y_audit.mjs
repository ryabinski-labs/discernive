#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const SHARED_NODE_MODULES = '/private/tmp/node_modules';

function usage() {
  console.log(`Usage: node scripts/a11y_audit.mjs --url <url> [options]

Options:
  --out <dir>             Output directory. Default: /tmp/qa-agent/a11y-<host>-<timestamp>
  --max-pages <n>         Same-origin pages to crawl. Default: 20
  --storage-state <file>  Playwright storageState JSON for authenticated runs
  --help                  Show this help

Requires:
  npm i -D playwright axe-core`);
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

async function loadAxeSource() {
  try {
    const requireFromCwd = createRequire(path.join(process.cwd(), 'package.json'));
    return await fs.readFile(requireFromCwd.resolve('axe-core/axe.min.js'), 'utf8');
  } catch (firstError) {
    try {
      const requireFromScript = createRequire(import.meta.url);
      return await fs.readFile(requireFromScript.resolve('axe-core/axe.min.js'), 'utf8');
    } catch {
      try {
        const requireFromShared = createRequire(path.join(SHARED_NODE_MODULES, 'package.json'));
        return await fs.readFile(requireFromShared.resolve('axe-core/axe.min.js'), 'utf8');
      } catch {
        void firstError;
      }
    }
    console.error('axe-core is required. Install it in the target repo, or use the shared install at /private/tmp/node_modules');
    process.exit(2);
  }
}

function defaultOutDir(startUrl) {
  const host = new URL(startUrl).host.replace(/[^a-zA-Z0-9._-]/g, '-');
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join('/tmp/qa-agent', `a11y-${host}-${ts}`);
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

async function crawlAndAudit(browser, startUrl, options, axeSource) {
  const origin = new URL(startUrl).origin;
  const queue = [startUrl];
  const seen = new Set();
  const results = [];
  const context = await browser.newContext(options.storageState ? { storageState: options.storageState } : {});

  while (queue.length && seen.size < (options.maxPages || 20)) {
    const url = queue.shift();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const page = await context.newPage();
    try {
      await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
      await page.addScriptTag({ content: axeSource });
      const axe = await page.evaluate(async () => {
        return window.axe.run(document, {
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] },
        });
      });
      results.push({ url: page.url(), violations: axe.violations, passes: axe.passes.length, incomplete: axe.incomplete.length });

      const links = await page.$$eval('a[href]', els => els.map(el => el.getAttribute('href')).filter(Boolean));
      for (const href of links) {
        const next = normalizeHref(href, page.url());
        if (next && new URL(next).origin === origin && !seen.has(next) && !queue.includes(next)) queue.push(next);
      }
    } catch (err) {
      results.push({ url, error: err.message, violations: [], passes: 0, incomplete: 0 });
    } finally {
      await page.close();
    }
  }

  await context.close();
  return results;
}

function markdown(results) {
  const violations = results.flatMap(r => r.violations.map(v => ({ url: r.url, ...v })));
  const lines = [
    '# Accessibility Audit',
    '',
    `- Pages audited: ${results.length}`,
    `- Total violations: ${violations.length}`,
    '',
    '| URL | Violations | Critical | Serious | Moderate | Minor |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
  ];

  for (const r of results) {
    const counts = { critical: 0, serious: 0, moderate: 0, minor: 0 };
    for (const v of r.violations) counts[v.impact] = (counts[v.impact] || 0) + 1;
    lines.push(`| ${r.url} | ${r.violations.length} | ${counts.critical || 0} | ${counts.serious || 0} | ${counts.moderate || 0} | ${counts.minor || 0} |`);
  }

  if (violations.length) {
    lines.push('', '## Violations', '');
    for (const v of violations) {
      lines.push(`### ${v.id} (${v.impact || 'unknown'})`, '');
      lines.push(`- URL: ${v.url}`);
      lines.push(`- Help: ${v.help}`);
      lines.push(`- Nodes: ${v.nodes.length}`);
      lines.push(`- More info: ${v.helpUrl}`, '');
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
  const [{ chromium }, axeSource] = await Promise.all([loadPlaywright(), loadAxeSource()]);
  const out = args.out || defaultOutDir(args.url);
  await fs.mkdir(out, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  try {
    const results = await crawlAndAudit(browser, args.url, args, axeSource);
    const payload = { generatedAt: new Date().toISOString(), startUrl: args.url, results };
    await fs.writeFile(path.join(out, 'a11y-audit.json'), `${JSON.stringify(payload, null, 2)}\n`);
    await fs.writeFile(path.join(out, 'a11y-audit.md'), markdown(results));
    console.log(`Wrote accessibility audit results to ${out}`);
    if (results.some(r => r.violations.some(v => ['critical', 'serious'].includes(v.impact)))) process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main().catch(err => {
  console.error(err.stack || err.message);
  process.exit(1);
});
