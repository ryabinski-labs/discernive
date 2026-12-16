#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const SHARED_NODE_MODULES = '/private/tmp/node_modules';

const SKIP_SCHEMES = new Set(['mailto:', 'tel:', 'sms:', 'javascript:', 'data:', 'blob:']);

const REGISTRY_HOSTS = new Set([
  'ghcr.io',
  'docker.io',
  'registry.hub.docker.com',
  'quay.io',
  'gcr.io',
  'pkg.dev'
]);

function isRegistryUrl(parsedUrl) {
  const host = parsedUrl.host.toLowerCase();
  if (REGISTRY_HOSTS.has(host)) return true;
  for (const reg of REGISTRY_HOSTS) {
    if (host.endsWith('.' + reg)) return true;
  }
  return false;
}

function usage() {
  console.log(`Usage: node scripts/link_audit.mjs --url <url> [options]

Options:
  --out <dir>             Output directory. Default: /tmp/qa-agent/link-audit-<host>-<timestamp>
  --max-pages <n>         Same-origin rendered pages to crawl. Default: 50
  --concurrency <n>       Concurrent link checks. Default: 12
  --storage-state <file>  Playwright storageState JSON for authenticated discovery
  --timeout-ms <n>        Per-request timeout. Default: 15000
  --help                  Show this help

Outputs:
  link-audit.json
  link-audit.md`);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--url') args.url = argv[++i];
    else if (arg === '--out') args.out = argv[++i];
    else if (arg === '--max-pages') args.maxPages = Number(argv[++i]);
    else if (arg === '--concurrency') args.concurrency = Number(argv[++i]);
    else if (arg === '--storage-state') args.storageState = argv[++i];
    else if (arg === '--timeout-ms') args.timeoutMs = Number(argv[++i]);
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
    console.error('Playwright is required for rendered link discovery. Install it in the target repo, or use the shared install at /private/tmp/node_modules/.bin/playwright');
    process.exit(2);
  }
}

function defaultOutDir(startUrl) {
  const host = new URL(startUrl).host.replace(/[^a-zA-Z0-9._-]/g, '-');
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join('/tmp/qa-agent', `link-audit-${host}-${ts}`);
}

function normalizeUrl(value, baseUrl) {
  if (!value) return null;
  try {
    const url = new URL(value, baseUrl);
    return url.toString();
  } catch {
    return null;
  }
}

function serverCheckUrl(value) {
  try {
    const url = new URL(value);
    url.hash = '';
    return url.toString();
  } catch {
    return value;
  }
}

function classify(url, startOrigin) {
  try {
    const parsed = new URL(url);
    if (SKIP_SCHEMES.has(parsed.protocol)) return 'skipped';
    if (isRegistryUrl(parsed)) return 'skipped';
    if (parsed.origin === startOrigin) return 'internal';
    return 'external';
  } catch {
    return 'invalid';
  }
}

async function extractRenderedLinks(page) {
  return page.evaluate(() => {
    const out = [];
    const push = (target, source, text = '', type = 'link') => {
      if (target) out.push({ target, source, text: text.trim().replace(/\s+/g, ' ').slice(0, 160), type });
    };

    for (const el of document.querySelectorAll('a[href], area[href]')) {
      push(el.getAttribute('href'), cssPath(el), el.textContent || el.getAttribute('aria-label') || '', 'anchor');
    }
    for (const el of document.querySelectorAll('link[href]')) {
      push(el.getAttribute('href'), cssPath(el), el.getAttribute('rel') || '', 'metadata');
    }
    for (const el of document.querySelectorAll('script[src], img[src], iframe[src], source[src], video[src], audio[src], track[src], embed[src]')) {
      push(el.getAttribute('src'), cssPath(el), el.getAttribute('alt') || el.getAttribute('title') || '', 'asset');
    }
    for (const el of document.querySelectorAll('object[data]')) {
      push(el.getAttribute('data'), cssPath(el), '', 'asset');
    }
    for (const el of document.querySelectorAll('form[action]')) {
      push(el.getAttribute('action'), cssPath(el), '', 'form');
    }
    for (const el of document.querySelectorAll('meta[property^="og:"][content], meta[name^="twitter:"][content]')) {
      push(el.getAttribute('content'), cssPath(el), el.getAttribute('property') || el.getAttribute('name') || '', 'seo');
    }
    for (const el of document.querySelectorAll('[style*="url("]')) {
      const matches = [...(el.getAttribute('style') || '').matchAll(/url\(["']?([^"')]+)["']?\)/g)];
      for (const match of matches) push(match[1], cssPath(el), '', 'asset');
    }
    for (const el of document.querySelectorAll('[data-href], [data-url]')) {
      push(el.getAttribute('data-href') || el.getAttribute('data-url'), cssPath(el), el.textContent || '', 'data-url');
    }

    function cssPath(el) {
      if (!el || !el.tagName) return '';
      const parts = [];
      let current = el;
      while (current && current.nodeType === Node.ELEMENT_NODE && parts.length < 5) {
        let part = current.tagName.toLowerCase();
        if (current.id) {
          part += `#${current.id}`;
          parts.unshift(part);
          break;
        }
        const cls = [...current.classList].slice(0, 2).join('.');
        if (cls) part += `.${cls}`;
        parts.unshift(part);
        current = current.parentElement;
      }
      return parts.join(' > ');
    }
    return out;
  });
}

async function discover(browser, startUrl, options) {
  const origin = new URL(startUrl).origin;
  const sitemapDiscovery = await discoverRobotsAndSitemaps(startUrl);
  const queue = [startUrl, ...sitemapDiscovery.pageUrls];
  const seenPages = new Set();
  const links = [...sitemapDiscovery.links];
  const context = await browser.newContext(options.storageState ? { storageState: options.storageState } : {});

  while (queue.length && seenPages.size < (options.maxPages || 50)) {
    const pageUrl = queue.shift();
    if (!pageUrl || seenPages.has(pageUrl)) continue;
    seenPages.add(pageUrl);

    const page = await context.newPage();
    try {
      await page.goto(pageUrl, { waitUntil: 'networkidle', timeout: 30000 });
      const extracted = await extractRenderedLinks(page);
      for (const item of extracted) {
        const target = normalizeUrl(item.target, page.url());
        if (!target) {
          links.push({ ...item, sourcePage: page.url(), target: item.target, normalizedTarget: null, classification: 'invalid' });
          continue;
        }
        const normalizedTarget = serverCheckUrl(target);
        const classification = classify(target, origin);
        links.push({ ...item, sourcePage: page.url(), normalizedTarget, classification });
        if (classification === 'internal') {
          const asPage = serverCheckUrl(target);
          if (!seenPages.has(asPage) && !queue.includes(asPage)) queue.push(asPage);
        }
      }
    } catch (err) {
      links.push({
        sourcePage: pageUrl,
        source: 'page navigation',
        text: '',
        type: 'page',
        target: pageUrl,
        normalizedTarget: pageUrl,
        classification: 'internal',
        discoveryError: err.message,
      });
    } finally {
      await page.close();
    }
  }

  await context.close();
  return dedupeLinks(links);
}

async function discoverRobotsAndSitemaps(startUrl) {
  const origin = new URL(startUrl).origin;
  const links = [];
  const pageUrls = [];
  const sitemapUrls = new Set([`${origin}/sitemap.xml`]);

  try {
    const robotsUrl = `${origin}/robots.txt`;
    const robots = await fetchText(robotsUrl);
    if (robots) {
      links.push({
        sourcePage: origin,
        source: 'robots.txt',
        text: 'robots.txt',
        type: 'metadata',
        target: robotsUrl,
        normalizedTarget: robotsUrl,
        classification: 'internal',
      });
      for (const line of robots.split(/\r?\n/)) {
        const match = /^sitemap:\s*(\S+)/i.exec(line.trim());
        if (match) sitemapUrls.add(match[1]);
      }
    }
  } catch {
    // robots.txt is optional; absence is not a discovery failure.
  }

  const seenSitemaps = new Set();
  for (const sitemapUrl of [...sitemapUrls]) {
    await discoverSitemap(sitemapUrl, origin, links, pageUrls, sitemapUrls, seenSitemaps);
  }

  return { links, pageUrls: [...new Set(pageUrls)] };
}

async function discoverSitemap(sitemapUrl, origin, links, pageUrls, sitemapUrls, seenSitemaps) {
  if (seenSitemaps.has(sitemapUrl)) return;
  seenSitemaps.add(sitemapUrl);
  const body = await fetchText(sitemapUrl);
  if (!body) return;

  links.push({
    sourcePage: origin,
    source: 'sitemap',
    text: 'sitemap',
    type: 'metadata',
    target: sitemapUrl,
    normalizedTarget: serverCheckUrl(sitemapUrl),
    classification: classify(sitemapUrl, origin),
  });

  const locs = [...body.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)].map(match => decodeXml(match[1].trim()));
  for (const loc of locs) {
    const normalized = normalizeUrl(loc, sitemapUrl);
    if (!normalized) continue;
    links.push({
      sourcePage: sitemapUrl,
      source: 'sitemap loc',
      text: '',
      type: 'sitemap',
      target: loc,
      normalizedTarget: serverCheckUrl(normalized),
      classification: classify(normalized, origin),
    });
    if (normalized.endsWith('.xml') || normalized.includes('sitemap')) {
      sitemapUrls.add(normalized);
      await discoverSitemap(normalized, origin, links, pageUrls, sitemapUrls, seenSitemaps);
    } else if (new URL(normalized).origin === origin) {
      pageUrls.push(serverCheckUrl(normalized));
    }
  }
}

async function fetchText(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { 'user-agent': 'Mozilla/5.0 QA-Agent link audit', accept: 'text/plain,application/xml,text/xml,*/*' },
    });
    if (!response.ok) return '';
    return await response.text();
  } catch {
    return '';
  } finally {
    clearTimeout(timeout);
  }
}

function decodeXml(value) {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function dedupeLinks(links) {
  const seen = new Set();
  const deduped = [];
  for (const link of links) {
    const key = `${link.sourcePage}|${link.source}|${link.normalizedTarget || link.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(link);
  }
  return deduped;
}

function validateSkipped(link) {
  const target = link.target || '';
  try {
    const parsed = new URL(target);
    if (isRegistryUrl(parsed)) {
      return { status: 'skipped', reason: 'container registry endpoint skipped' };
    }
  } catch {}
  if (target.startsWith('mailto:')) {
    const email = target.replace(/^mailto:/, '').split('?')[0];
    return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) && !/@example\./i.test(email)
      ? { status: 'skipped', reason: 'mailto valid format' }
      : { status: 'failed', error: 'invalid mailto target' };
  }
  if (target.startsWith('tel:')) {
    const phone = target.replace(/^tel:/, '').replace(/[^\d+]/g, '');
    return phone.length >= 7 ? { status: 'skipped', reason: 'tel valid format' } : { status: 'failed', error: 'invalid tel target' };
  }
  return { status: 'skipped', reason: 'non-http scheme or skipped domain' };
}

async function checkUrl(link, timeoutMs) {
  if (!link.normalizedTarget) return { ...link, checkStatus: 'failed', error: 'invalid URL' };
  const classification = classify(link.normalizedTarget, new URL(link.sourcePage).origin);
  if (classification === 'skipped') return { ...link, ...validateSkipped(link), checkStatus: validateSkipped(link).status };
  if (!['internal', 'external'].includes(link.classification)) return { ...link, checkStatus: 'failed', error: 'invalid URL' };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    const response = await fetch(link.normalizedTarget, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'user-agent': 'Mozilla/5.0 QA-Agent link audit',
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      },
    });
    const body = await maybeReadText(response);
    const soft404 = response.status === 200 && /\b(not found|page does not exist|404)\b/i.test(body.slice(0, 2000));
    return {
      ...link,
      checkStatus: response.status === 200 && !soft404 ? 'passed' : 'failed',
      statusCode: response.status,
      finalUrl: response.url,
      durationMs: Date.now() - startedAt,
      soft404,
    };
  } catch (err) {
    return { ...link, checkStatus: 'failed', error: err.name === 'AbortError' ? 'timeout' : err.message, durationMs: Date.now() - startedAt };
  } finally {
    clearTimeout(timeout);
  }
}

async function maybeReadText(response) {
  const type = response.headers.get('content-type') || '';
  if (!/text|json|xml|html/i.test(type)) return '';
  try {
    return await response.text();
  } catch {
    return '';
  }
}

async function mapConcurrent(items, limit, fn) {
  const results = [];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next;
      next += 1;
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function markdown(results) {
  const failed = results.filter(r => r.checkStatus === 'failed');
  const passed = results.filter(r => r.checkStatus === 'passed');
  const skipped = results.filter(r => r.checkStatus === 'skipped');
  const lines = [
    '# Link Audit',
    '',
    `- Total discovered: ${results.length}`,
    `- Passed: ${passed.length}`,
    `- Failed: ${failed.length}`,
    `- Skipped: ${skipped.length}`,
    '',
  ];

  if (failed.length) {
    lines.push('## Failed Links', '');
    lines.push('| Source Page | Element | Text | Target | Final URL | Status/Error | Type |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const r of failed) {
      const status = r.statusCode ? `${r.statusCode}${r.soft404 ? ' soft 404' : ''}` : r.error || 'failed';
      lines.push(`| ${r.sourcePage} | ${r.source || ''} | ${escapeCell(r.text || '')} | ${r.normalizedTarget || r.target} | ${r.finalUrl || ''} | ${status} | ${r.type || r.classification} |`);
    }
  }

  return `${lines.join('\n')}\n`;
}

function escapeCell(value) {
  return value.replace(/\|/g, '\\|').replace(/\n/g, ' ');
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
    const links = await discover(browser, args.url, args);
    const results = await mapConcurrent(links, args.concurrency || 12, link => checkUrl(link, args.timeoutMs || 15000));
    const payload = {
      generatedAt: new Date().toISOString(),
      startUrl: args.url,
      summary: {
        discovered: results.length,
        passed: results.filter(r => r.checkStatus === 'passed').length,
        failed: results.filter(r => r.checkStatus === 'failed').length,
        skipped: results.filter(r => r.checkStatus === 'skipped').length,
      },
      results,
    };
    await fs.writeFile(path.join(out, 'link-audit.json'), `${JSON.stringify(payload, null, 2)}\n`);
    await fs.writeFile(path.join(out, 'link-audit.md'), markdown(results));
    console.log(`Wrote link audit results to ${out}`);
    if (payload.summary.failed) process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main().catch(err => {
  console.error(err.stack || err.message);
  process.exit(1);
});
