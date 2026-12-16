/**
 * Normalization, Capability-Map matching, and cross-source deduplication
 * for phase 1.8. Two independent sources rediscovering the same real-world
 * route (a Go route-table entry and a live crawl hitting the same path)
 * must collapse into one enumerated item, not two — this module is where
 * that collapse happens, via a *symmetric* strategy: both a Capability
 * Map's `entry_points` string and a source's raw discovery are expanded
 * into every plausible normalized form they could match under
 * (`candidateKeysForMapEntry` / the `matchKeys` on an `EnumeratedItem`),
 * and two things are "the same" iff any of their candidate keys collide.
 */
import type { CapabilityMap } from '../../schemas/index.js';
import type { EnumeratedItem, MissSource } from './types.js';
import { SOURCE_PRIORITY } from './types.js';

const HTTP_METHOD_RE = /^(get|post|put|patch|delete|options|head)\s+(.+)$/i;

/**
 * Canonicalizes an HTTP path for comparison: strips query/fragment, forces
 * a single leading slash, collapses duplicate slashes, drops a trailing
 * slash (except the root), normalizes every path-parameter spelling
 * (`:id`, `{id}`, `<id>`, Next/Nuxt's `[id]`) to `:param`, and lowercases.
 * `method` is optional so the same function produces both a method-scoped
 * key and a path-only fallback key.
 */
export function normalizeHttpKey(method: string | undefined, rawPath: string): string {
  let p = rawPath.trim().split('?')[0]?.split('#')[0] ?? '';
  if (!p.startsWith('/')) {
    p = `/${p}`;
  }
  p = p.replace(/\/{2,}/g, '/');
  if (p.length > 1) {
    p = p.replace(/\/+$/, '');
  }
  p = p
    .replace(/:[A-Za-z0-9_]+/g, ':param')
    .replace(/\{[^}]*\}/g, ':param')
    .replace(/<[^>]*>/g, ':param')
    .replace(/\[[.A-Za-z0-9_]+\]/g, ':param')
    .toLowerCase();
  return method ? `${method.toUpperCase()} ${p}` : p;
}

/** Canonicalizes a CLI command path for comparison: strips `<>`/`[]` placeholder markers, lowercases, collapses whitespace. `"add [options] <item>"` and `"add"` both normalize to `"add"`. */
export function normalizeCliKey(raw: string): string {
  return raw
    .replace(/[<>[\]]/g, ' ')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}

/** Every plausible normalized form a free-text Capability Map `entry_points` string could represent, so it collides with whichever independent source rediscovers the same real thing regardless of how that source happened to phrase it. */
export function candidateKeysForMapEntry(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return [];
  }
  const keys = new Set<string>([trimmed.toLowerCase()]);
  const methodMatch = HTTP_METHOD_RE.exec(trimmed);
  if (methodMatch?.[1] !== undefined && methodMatch[2] !== undefined) {
    // A method-specific entry point ("GET /tasks") only ever matches the
    // same method — it deliberately does NOT also add the path-only key,
    // or a discovered "DELETE /tasks" would wrongly read as already mapped
    // just because "GET /tasks" was.
    keys.add(normalizeHttpKey(methodMatch[1], methodMatch[2]));
  } else if (trimmed.startsWith('/')) {
    // A bare path with no method is a wildcard — it matches a discovered
    // item under *any* method (every EnumeratedItem's matchKeys always
    // includes its path-only key alongside any method-specific one; see
    // makeHttpItem below).
    keys.add(normalizeHttpKey(undefined, trimmed));
  } else {
    keys.add(normalizeCliKey(trimmed));
    // A bare identifier-looking entry point (no slashes/spaces) might also
    // name a GraphQL operation the model found by reading the schema.
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
      keys.add(`graphql:query:${trimmed.toLowerCase()}`);
      keys.add(`graphql:mutation:${trimmed.toLowerCase()}`);
    }
  }
  return [...keys];
}

/**
 * Every normalized key the Capability Map is reachable under, gathered from
 * every capability's `entry_points` plus — only for the legacy key shape
 * described below — the middle segment of its `capability_key`. Soft-removed
 * capabilities (FR-1.6.1) still count as "found" for recall purposes: a user
 * excluding a capability from scoring doesn't mean the comprehension agent
 * missed it.
 *
 * The `capability_key` fallback is deliberately narrow. When this module was
 * written (`9ae3ab2`, 2026-08-06) the key's middle segment *was* the entry
 * point, so `web:/login:magic-link-signin` yielded a usable `/login`. Two days
 * later `aa44f5b` constrained the key to `surface:group:verb-noun` and
 * documented that a path "must never appear as the group segment", keeping the
 * old shape only for maps captured before the constraint. From that commit on,
 * a compliant key's middle segment is a group name — `account`, `seats`,
 * `billing` — which `candidateKeysForMapEntry` expands into a CLI key and two
 * GraphQL operation keys that cannot collide with any HTTP route a discovery
 * source finds. The fallback did not degrade; it became guaranteed-wrong,
 * turning "this capability declared no entry point" into "this capability
 * matched nothing", which is a fabricated measurement rather than a missing
 * one. Observed on example-math run 085edab6: 48 of 48 capabilities arrived with
 * no `entry_points`, every one of the 83 discovered entry points was recorded
 * as a comprehension miss, and the report published recall 0% / low-confidence
 * map for a product whose recall was never measured at all.
 *
 * So the segment is consulted only when it still looks like the legacy path it
 * used to be. `entry_points` is now required with `minItems: 1`
 * (`capability_map.schema.json`), which is what stops a compliant map reaching
 * this function with nothing to match on in the first place.
 */
export function buildMappedKeys(capabilityMap: CapabilityMap): Set<string> {
  const keys = new Set<string>();
  for (const capability of capabilityMap.capabilities) {
    const entryPoints = capability.entry_points ?? [];
    for (const ep of entryPoints) {
      for (const key of candidateKeysForMapEntry(ep)) {
        keys.add(key);
      }
    }
    if (entryPoints.length === 0) {
      const segment = capability.capability_key.split(':')[1];
      if (segment !== undefined && segment.includes('/')) {
        for (const key of candidateKeysForMapEntry(segment)) {
          keys.add(key);
        }
      }
    }
  }
  return keys;
}

/** True iff `item` matches something already in the Capability Map under any of its candidate keys. */
export function isMapped(item: Pick<EnumeratedItem, 'matchKeys'>, mappedKeys: ReadonlySet<string>): boolean {
  return item.matchKeys.some((key) => mappedKeys.has(key));
}

// ---------------------------------------------------------------------------
// EnumeratedItem factories — every source (route-table, crawl, openapi,
// graphql, cli-help) builds its discoveries through these so matchKeys stay
// consistent with candidateKeysForMapEntry above.
// ---------------------------------------------------------------------------

/**
 * Builds an HTTP-shaped `EnumeratedItem`. `method` omitted means "method
 * unknown" (e.g. a route-table entry that didn't specify one) — the item
 * still gets a path-only `matchKey` so it can match a Capability Map
 * entry_point that also omitted a method.
 *
 * `dedupeKeys` is deliberately narrower than `matchKeys`: when a method is
 * known, the ONLY dedupe key is the method+path pair — never the bare
 * path — so "GET /tasks" and "POST /tasks" are never treated as the same
 * discovery just because they share a path (a real, common shape for any
 * REST API with more than one verb per route). The path-only key is a
 * dedupe key only for the method-unknown case, where two sources that both
 * couldn't determine a method are, in fact, the best available signal that
 * they found the same thing.
 */
export function makeHttpItem(source: MissSource, method: string | undefined, rawPath: string, evidence: string): EnumeratedItem {
  const pathOnlyKey = normalizeHttpKey(undefined, rawPath);
  const keys = new Set<string>([pathOnlyKey]);
  let identifier = pathOnlyKey;
  let dedupeKey = pathOnlyKey;
  if (method) {
    const methodKey = normalizeHttpKey(method, rawPath);
    keys.add(methodKey);
    identifier = methodKey;
    dedupeKey = methodKey;
  }
  return { identifier, source, evidence, matchKeys: [...keys] as [string, ...string[]], dedupeKeys: [dedupeKey] };
}

/** Builds a CLI-command-shaped `EnumeratedItem` from a subcommand path, e.g. `['list', 'active']` -> identifier `"cli:list active"`. */
export function makeCliItem(source: MissSource, commandPath: readonly string[], evidence: string): EnumeratedItem {
  const key = normalizeCliKey(commandPath.join(' '));
  return { identifier: `cli:${key}`, source, evidence, matchKeys: [key], dedupeKeys: [key] };
}

/**
 * Builds a GraphQL-operation-shaped `EnumeratedItem`. `operationType` is
 * `'query'` or `'mutation'`. `dedupeKeys` is the type-qualified key only —
 * never the bare lowercase name — so a `Query.foo` and a same-named
 * `Mutation.foo` (a real, if unusual, schema shape) never collapse into
 * one.
 */
export function makeGraphqlItem(source: MissSource, operationType: 'query' | 'mutation', name: string, evidence: string): EnumeratedItem {
  const lower = name.toLowerCase();
  const typedKey = `graphql:${operationType}:${lower}`;
  return { identifier: typedKey, source, evidence, matchKeys: [typedKey, lower], dedupeKeys: [typedKey] };
}

/**
 * Builds a mobile-shaped `EnumeratedItem` — a screen, an activity, a deep
 * link, or a share-sheet filter — as `mobile:<descriptor>`.
 *
 * `matchKeys` carries a second, bare-name form so a capability map that names
 * a screen plainly ("Conversation") still matches an item enumerated as
 * `mobile:screen:conversation`. `dedupeKeys` is the qualified key only, for
 * the reason `makeGraphqlItem` gives: an `activity:.MainActivity` and a
 * `screen:MainActivity` are two different facts about the app and collapsing
 * them would under-count the surface.
 *
 * FR-M8 / #250 is where this identity rule is written down as an ADR rather
 * than only living here — the count going bimodal across runs is what
 * `docs/CONVENTIONS.md`'s enumeration-spread rule warns about, and the fix for
 * that is a specification, not more runs.
 */
export function makeMobileItem(descriptor: string, evidence: string): EnumeratedItem {
  const qualified = `mobile:${descriptor.trim().toLowerCase()}`;
  const bare = descriptor.split(':').at(-1)?.trim().toLowerCase() ?? '';
  const keys = new Set<string>([qualified]);
  if (bare.length > 0) keys.add(bare);
  return {
    identifier: qualified,
    source: 'mobile_nav',
    evidence,
    matchKeys: [...keys] as [string, ...string[]],
    dedupeKeys: [qualified],
  };
}

// ---------------------------------------------------------------------------
// Cross-source dedup — union-find over shared matchKeys
// ---------------------------------------------------------------------------

class DisjointSet {
  private readonly parent: number[];

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
  }

  find(x: number): number {
    let root = x;
    while (this.parent[root] !== root) {
      root = this.parent[root] as number;
    }
    let cur = x;
    while (this.parent[cur] !== root) {
      const next = this.parent[cur] as number;
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) {
      this.parent[ra] = rb;
    }
  }
}

/** Picks which of a duplicate group's items names the miss/match — `SOURCE_PRIORITY` order, first item in that source wins (stable — preserves discovery order within a source). */
function pickCanonical(group: readonly EnumeratedItem[]): EnumeratedItem {
  for (const source of SOURCE_PRIORITY) {
    const found = group.find((item) => item.source === source);
    if (found) {
      const others = new Set(group.filter((item) => item !== found).map((item) => item.source));
      if (others.size === 0) {
        return found;
      }
      return {
        ...found,
        evidence: `${found.evidence} (independently corroborated by ${[...others].sort().join(', ')})`,
      };
    }
  }
  // Unreachable: every item's source is one of SOURCE_PRIORITY's members,
  // and group is always non-empty — kept as a defensive fallback rather
  // than a non-null assertion.
  return group[0] as EnumeratedItem;
}

/**
 * Groups `items` so that any two sharing at least one `dedupeKeys` entry
 * end up in the same group (transitively — A~B and B~C collapses A, B, C
 * into one group even if A and C share no key directly), then reduces each
 * group to a single canonical `EnumeratedItem` via `pickCanonical`. Group
 * order follows first-occurrence order in `items`.
 *
 * Deliberately keys on `dedupeKeys`, never the broader `matchKeys` — two
 * `EnumeratedItem`s sharing only a `matchKeys` entry (e.g. the path-only
 * key every method-specific HTTP item also carries, so it can match a
 * method-less Capability Map entry_point) are NOT the same discovery.
 * Using `matchKeys` here previously collapsed "GET /tasks" and
 * "POST /tasks" into one surviving item — any REST path with more than one
 * verb silently lost every method but one. See `match.test.ts`.
 */
export function dedupeEnumeratedItems(items: readonly EnumeratedItem[]): EnumeratedItem[] {
  if (items.length === 0) {
    return [];
  }
  return absorbMethodUnknownDuplicates(groupByDedupeKeys(items));
}

/**
 * Drops a method-*unknown* HTTP discovery when some method-*known* discovery
 * already covers the same path, folding its source into the survivors'
 * corroboration note.
 *
 * This cannot be expressed as another `dedupeKeys` collision, which is why it
 * is a separate pass. Unioning path-only `/tasks` with both `GET /tasks` and
 * `POST /tasks` would make them transitively equal and reintroduce exactly the
 * REST-verb collapse the narrow `dedupeKeys` above exists to prevent.
 * Absorption is directional instead: the method-unknown item is removed, the
 * method-known ones are untouched, and no two methods are ever joined.
 *
 * It is sound because the method-unknown item carries strictly less
 * information about the same surface. A Vue Router entry for `/blog` and a
 * crawl's `GET /blog` are one page described twice, not two discoveries — so
 * counting both inflates the recall denominator and understates recall.
 * Run dd0d91df (2026-08-13) reported 43 comprehension misses of which 10 were
 * this exact double-count: `/`, `/blog`, `/login`, `/pricing`, `/privacy`,
 * `/terms`, `/refund-policy`, `/quote-index/submit`, `/tools/budget` and
 * `/tools/timeline` each appeared once bare and once under `GET`.
 *
 * Deliberately NOT extended to absorbing a concrete path into a discovered
 * *pattern* (`GET /blog/some-post` into `/blog/:param`), which would collapse
 * more and is tempting for the same run's ten blog articles. A concrete path
 * matching a pattern is not reliably the same route — a real `/users/settings`
 * would vanish into `/users/:id` — and hiding genuine surface is a worse
 * failure than over-reporting it.
 */
function absorbMethodUnknownDuplicates(items: readonly EnumeratedItem[]): EnumeratedItem[] {
  const pathOf = (item: EnumeratedItem): { path: string; methodKnown: boolean } | null => {
    const key = item.dedupeKeys[0];
    if (key === undefined) return null;
    const withMethod = HTTP_METHOD_RE.exec(key);
    if (withMethod?.[2] !== undefined) {
      return { path: normalizeHttpKey(undefined, withMethod[2]), methodKnown: true };
    }
    return key.startsWith('/') ? { path: key, methodKnown: false } : null;
  };

  const methodKnownPaths = new Set<string>();
  for (const item of items) {
    const parsed = pathOf(item);
    if (parsed?.methodKnown === true) {
      methodKnownPaths.add(parsed.path);
    }
  }
  if (methodKnownPaths.size === 0) {
    return [...items];
  }

  // Sources of the absorbed items, so their independent corroboration is
  // carried onto the survivor rather than discarded with the duplicate.
  const absorbedSources = new Map<string, Set<MissSource>>();
  const kept = items.filter((item) => {
    const parsed = pathOf(item);
    if (parsed === null || parsed.methodKnown || !methodKnownPaths.has(parsed.path)) {
      return true;
    }
    const existing = absorbedSources.get(parsed.path);
    if (existing) {
      existing.add(item.source);
    } else {
      absorbedSources.set(parsed.path, new Set([item.source]));
    }
    return false;
  });

  return kept.map((item) => {
    const parsed = pathOf(item);
    if (parsed === null || !parsed.methodKnown) return item;
    const sources = absorbedSources.get(parsed.path);
    if (sources === undefined) return item;
    const fresh = [...sources].filter((source) => !item.evidence.includes(source)).sort();
    return fresh.length === 0
      ? item
      : { ...item, evidence: `${item.evidence} (independently corroborated by ${fresh.join(', ')})` };
  });
}

function groupByDedupeKeys(items: readonly EnumeratedItem[]): EnumeratedItem[] {
  const dsu = new DisjointSet(items.length);
  const keyOwner = new Map<string, number>();
  items.forEach((item, index) => {
    for (const key of item.dedupeKeys) {
      const owner = keyOwner.get(key);
      if (owner === undefined) {
        keyOwner.set(key, index);
      } else {
        dsu.union(index, owner);
      }
    }
  });

  const groups = new Map<number, EnumeratedItem[]>();
  const order: number[] = [];
  items.forEach((item, index) => {
    const root = dsu.find(index);
    const existing = groups.get(root);
    if (existing) {
      existing.push(item);
    } else {
      groups.set(root, [item]);
      order.push(root);
    }
  });

  return order.map((root) => pickCanonical(groups.get(root) as EnumeratedItem[]));
}
