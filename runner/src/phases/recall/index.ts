/**
 * Phase 1.8 — independent recall estimation (PRD §6.4.1, FR-1.8) →
 * `runner/src/phases/recall.ts` is the barrel that re-exports this module.
 *
 * The comprehension agent (`comprehension.ts`) must never be the only
 * source of truth about what a product exposes, because Coverage divides
 * by its own output. This phase enumerates capability surface **by
 * mechanism, not by inference** — six independent sources, none of them
 * touching the model at all:
 *
 *   - `route_table` — static Go net/http & chi and Vue Router source scan.
 *   - `crawl`       — a bounded, same-origin BFS of the Mode B base URL.
 *   - `openapi`     — every `paths.<path>.<method>` in an OpenAPI/Swagger doc.
 *   - `graphql`     — every root `Query`/`Mutation` field in a schema doc.
 *   - `cli_help`    — recursive `--help` subcommand parsing.
 *   - `mobile_nav`  — Android manifest entry points and in-app navigation
 *                   destinations, read statically from the repository.
 *
 * Each source runs in its own `try`/`catch`; a source that throws (or
 * finds nothing because it wasn't configured) degrades to a
 * `DegradedSource` entry — it never fails the whole phase (this task's
 * AC5). Every source's `EnumeratedItem[]` is pooled, deduplicated across
 * sources by `match.ts`'s `dedupeEnumeratedItems` (so the same real route
 * found by two sources counts once), diffed against the Capability Map via
 * `buildMappedKeys`/`isMapped`, and reduced to
 * `{enumerated, mapped, misses[], degraded_sources}` — deliberately never
 * a precomputed ratio; see `types.ts`'s `RecallPhaseResult` doc and this
 * task's AC1/AC4.
 */
import { enumerateCliHelp } from './cli-help.js';
import { enumerateCrawl } from './crawl.js';
import { enumerateGraphql } from './graphql.js';
import { enumerateMobileNav } from './mobile-nav.js';
import { buildMappedKeys, dedupeEnumeratedItems, isMapped } from './match.js';
import { enumerateOpenApi } from './openapi.js';
import { enumerateRouteTable } from './route-table.js';
import type { ComprehensionMiss, DegradedSource, EnumeratedItem, MissSource, RecallPhaseConfig, RecallPhaseResult } from './types.js';
import { mustRedactBeforeWrite } from '../../redact/redact.js';

interface SourceRun {
  readonly source: MissSource;
  readonly run: () => Promise<EnumeratedItem[]>;
}

function buildSourceRuns(config: RecallPhaseConfig): SourceRun[] {
  return [
    { source: 'route_table', run: () => enumerateRouteTable(config.repoSource) },
    { source: 'openapi', run: () => enumerateOpenApi(config.repoSource) },
    { source: 'graphql', run: () => enumerateGraphql(config.repoSource) },
    {
      source: 'cli_help',
      run: () => enumerateCliHelp(config.repoSource, config.cli ?? {}),
    },
    { source: 'mobile_nav', run: () => enumerateMobileNav(config.repoSource) },
    { source: 'crawl', run: () => enumerateCrawl(config.crawl ?? {}) },
  ];
}

/**
 * Runs all six independent-discovery sources, diffs the pooled result
 * against `config.capabilityMap`, and returns a `RecallPhaseResult`. Never
 * throws — every source failure is caught here and recorded as a
 * `DegradedSource`; a repository with no CLI, no OpenAPI doc, and no
 * `crawl.baseUrl` configured still returns a valid (if smaller) result,
 * built entirely from whichever sources did produce something.
 */
export async function runRecallPhase(config: RecallPhaseConfig): Promise<RecallPhaseResult> {
  const now = config.now ?? (() => new Date());
  const startedAt = now();

  await config.repoSource.prepare();

  const allItems: EnumeratedItem[] = [];
  const degradedSources: DegradedSource[] = [];

  for (const { source, run } of buildSourceRuns(config)) {
    try {
      const items = await run();
      allItems.push(...items);
    } catch (err) {
      degradedSources.push({ source, reason: err instanceof Error ? err.message : String(err) });
    }
  }

  const deduped = dedupeEnumeratedItems(allItems);
  const mappedKeys = buildMappedKeys(config.capabilityMap);

  const misses: ComprehensionMiss[] = [];
  let mappedCount = 0;
  for (const item of deduped) {
    if (isMapped(item, mappedKeys)) {
      mappedCount += 1;
    } else {
      misses.push({ identifier: item.identifier, source: item.source, evidence: item.evidence });
    }
  }

  const result: RecallPhaseResult = {
    enumerated: deduped.length,
    mapped: mappedCount,
    misses,
    degraded_sources: degradedSources,
    ran_at: startedAt.toISOString(),
    elapsed_ms: now().getTime() - startedAt.getTime(),
  };

  return mustRedactBeforeWrite(result, config.knownSecrets ?? []);
}

export * from './types.js';
export { extractGoRoutes, extractVueRoutes, enumerateRouteTable } from './route-table.js';
export { enumerateCrawl, DEFAULT_MAX_PAGES, DEFAULT_MAX_DEPTH as CRAWL_DEFAULT_MAX_DEPTH } from './crawl.js';
export { extractOpenApiOperations, enumerateOpenApi } from './openapi.js';
export { extractGraphqlOperations, enumerateGraphql } from './graphql.js';
export { parseHelpSubcommands, detectCliFromPackageJson, enumerateCliHelp, defaultCliRunner } from './cli-help.js';
export { enumerateMobileNav, extractAndroidManifestEntries, extractNavigationDestinations, MAX_NAV_FILES, MAX_NAV_ITEMS } from './mobile-nav.js';
export { normalizeHttpKey, normalizeCliKey, candidateKeysForMapEntry, buildMappedKeys, isMapped, dedupeEnumeratedItems, makeMobileItem } from './match.js';
