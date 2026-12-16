/**
 * `crawl` source (FR-1.8.1) — a bounded, same-origin, GET-only breadth-first
 * crawl of the Mode B target's reachable routes. This is the source that
 * can find pages the repository's own code never advertises structurally
 * (client-side-only routing quirks, generated pages) and — this task's
 * AC2 — routes the OpenAPI doc omits entirely but the running app still
 * serves.
 *
 * Every network call goes through the injected `FetchFn` (mirrors
 * `env/mode-b.ts`'s seam) so no test performs a real HTTP request.
 */
import type { CrawlConfig, EnumeratedItem } from './types.js';
import { makeHttpItem } from './match.js';

export const DEFAULT_MAX_PAGES = 40;
export const DEFAULT_MAX_DEPTH = 3;
const FETCH_TIMEOUT_MS = 10_000;

/**
 * Anchors only — deliberately not every `href` in the document.
 *
 * An `EnumeratedItem` asserts "the product exposes this surface, and the
 * Capability Map should have accounted for it", and `index.ts` turns every
 * enumerated item the map does not match into a `ComprehensionMiss`. A bare
 * /href/ also matches `<link href>`, which is how a bundler advertises the
 * sub-resources a page needs to render itself: stylesheets, modulepreloaded
 * JS chunks, the favicon, the apple-touch-icon, the webmanifest. Those are
 * not surfaces anyone can have a capability for. Enumerating them was the
 * same defect `route-table.ts` documents for the Go source, with the same
 * consequence — one run's 30 misses were 22 build assets and 8 URLs already
 * covered by a mapped capability, nothing genuine, and the arithmetic still
 * pushed recall to 61.54% against an 80% floor and stamped the map
 * `low_confidence_map: true`.
 *
 * It also cost the crawl its reach. Every asset consumed one of `maxPages`,
 * so a 40-page budget spent 22 pages fetching CSS and JS instead of the
 * routes the crawl exists to find.
 *
 * The discriminator is how the URL was found, not what came back: a
 * navigable link is product surface, a sub-resource of an
 * already-enumerated page is not. Content-type would be the wrong test —
 * `<a href="/handbook.pdf">` is a real thing a user can do, and a SPA host
 * that serves its index.html fallback for every unknown path returns
 * `text/html` for surfaces that do not exist.
 */
const ANCHOR_HREF_RE = /<a\b[^>]*?\shref\s*=\s*["']([^"'#][^"']*)["']/gi;

function extractLinks(html: string): string[] {
  const links: string[] = [];
  let match: RegExpExecArray | null;
  ANCHOR_HREF_RE.lastIndex = 0;
  while ((match = ANCHOR_HREF_RE.exec(html)) !== null) {
    const href = match[1];
    if (href !== undefined) links.push(href);
  }
  return links;
}

function toSameOriginPath(base: URL, href: string): string | null {
  try {
    const resolved = new URL(href, base);
    if (resolved.origin !== base.origin) return null;
    if (!/^https?:$/.test(resolved.protocol)) return null;
    return resolved.pathname || '/';
  } catch {
    return null;
  }
}

/**
 * Breadth-first crawls `config.baseUrl`, following same-origin `<a href>`
 * links found in HTML responses. Never throws — a fetch failure for one
 * page is recorded as a skipped node and the crawl continues with whatever
 * else is queued; only a hard failure to reach the *base* URL at all
 * surfaces as a thrown error, which `index.ts` turns into a
 * `DegradedSource` for the whole source (AC5).
 */
export async function enumerateCrawl(config: CrawlConfig): Promise<EnumeratedItem[]> {
  if (!config.baseUrl) {
    throw new Error('no base URL supplied');
  }
  const base = new URL(config.baseUrl);
  const fetchFn = config.fetchFn ?? fetch;
  const maxPages = config.maxPages ?? DEFAULT_MAX_PAGES;
  const maxDepth = config.maxDepth ?? DEFAULT_MAX_DEPTH;

  const visited = new Set<string>();
  const queue: { path: string; depth: number }[] = [{ path: '/', depth: 0 }];
  const items: EnumeratedItem[] = [];
  let firstFetchAttempted = false;
  let firstFetchOk = false;

  while (queue.length > 0 && visited.size < maxPages) {
    const next = queue.shift();
    if (!next) break;
    const { path, depth } = next;
    if (visited.has(path)) continue;
    visited.add(path);

    const url = new URL(path, base).toString();
    let html = '';
    let ok = false;
    try {
      firstFetchAttempted = true;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      try {
        // Never let a target redirect the runner to a different origin.
        const response = await fetchFn(url, { signal: controller.signal, redirect: 'manual' });
        ok = response.ok;
        if (ok) {
          const contentType = response.headers.get('content-type') ?? '';
          if (contentType.includes('html')) {
            html = await response.text();
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      ok = false;
    }
    if (visited.size === 1) firstFetchOk = ok;

    if (ok) {
      items.push(makeHttpItem('crawl', 'GET', path, `crawl: GET ${url} -> 200`));
    }

    if (ok && html && depth < maxDepth) {
      for (const href of extractLinks(html)) {
        const linkPath = toSameOriginPath(base, href);
        if (linkPath && !visited.has(linkPath)) {
          queue.push({ path: linkPath, depth: depth + 1 });
        }
      }
    }
  }

  if (firstFetchAttempted && !firstFetchOk && items.length === 0) {
    throw new Error(`base URL "${config.baseUrl}" was unreachable — crawl found nothing`);
  }

  return items;
}
