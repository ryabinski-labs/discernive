/**
 * `mobile_nav` source (FR-M7) — the sixth mechanical discovery source, and the
 * one that stops a mobile app dropping out of the recall calculation entirely.
 *
 * The gap it closes
 * -----------------
 * The five existing sources read Go and Vue routes, a crawled base URL, an
 * OpenAPI document, a GraphQL schema, and `<cli> --help`. Not one of them can
 * see an app. So on a repository shipping one, comprehension enumerated the
 * app's screens as `mobile` capabilities and recall enumerated *nothing* about
 * them — meaning they were neither `mapped` nor a `miss`, and dropped out of
 * `Recall_est = mapped / (mapped + unmapped_discovered)` altogether. NFR-15
 * then reported a clean recall figure over a product half of which had never
 * been independently enumerated. That is the same failure as ADR 0040's, one
 * phase earlier: absence rendered as completeness.
 *
 * OQ-M3, answered: one source, not two
 * ------------------------------------
 * The epic asked whether launchable components and in-app navigation
 * destinations are one source or two. They are one, and the reason is
 * mechanical rather than aesthetic: `SOURCE_PRIORITY` ranks *sources* by how
 * directly they observe a thing, and `dedupeEnumeratedItems` collapses two
 * sources that found the same real entry point. An activity declared in the
 * manifest and the screen it hosts are frequently the same destination under
 * two names — splitting them into two sources would make the deduper's job
 * ambiguous while adding no independence, because both readings come from the
 * same repository by the same mechanism. Two sources are worth having when
 * they can disagree; these cannot.
 *
 * What it reads, and what it deliberately does not
 * ------------------------------------------------
 * Static files only, like `route-table.ts`. No emulator, no build, no model.
 * That matters because recall must stay independent of everything downstream:
 * a source that needed the device would go dark exactly when the device failed
 * to boot, which is the run where an honest recall number matters most.
 *
 * It does not read a keystore, a provisioning profile, or any credential —
 * `../../mobile/detect.ts`'s `SIGNING_MATERIAL` is the shared rule.
 */
import type { RepoSource } from '../../repo/types.js';
import { isSigningMaterial } from '../../mobile/detect.js';
import { makeMobileItem } from './match.js';
import type { EnumeratedItem } from './types.js';

/** Ceiling on files opened, so a monorepo with thousands of components cannot make recall the slowest phase. */
export const MAX_NAV_FILES = 400;

/** Ceiling on items enumerated. A stated ceiling is a measurement; a silent one is a smaller product. */
export const MAX_NAV_ITEMS = 500;

const ACTIVITY_RE = /<activity\b[^>]*android:name\s*=\s*"([^"]+)"/g;
const INTENT_FILTER_BLOCK_RE = /<intent-filter\b[^>]*>([\s\S]*?)<\/intent-filter>/g;
const ACTION_RE = /<action\b[^>]*android:name\s*=\s*"android\.intent\.action\.([A-Z_]+)"/g;
const DATA_RE = /<data\b([^>]*)\/?>/g;
const ATTR_RE = /android:(scheme|host|path|pathPrefix|mimeType)\s*=\s*"([^"]*)"/g;
const CATEGORY_LAUNCHER = /android\.intent\.category\.LAUNCHER/;

/** React Navigation, and Expo Router's file convention, are the two ways a React Native app names a screen. */
const RN_SCREEN_RE = /<(?:[A-Za-z_$][\w$]*\.)?Screen\b[^>]*\bname\s*=\s*(?:"([^"]+)"|\{?['"]([^'"]+)['"]\}?)/g;

/** Android's own navigation graph: `res/navigation/*.xml`. */
const NAV_DESTINATION_RE = /<(?:fragment|activity|dialog|navigation)\b[^>]*android:id\s*=\s*"@\+?id\/([A-Za-z0-9_]+)"/g;

/** SwiftUI and UIKit both name a destination somewhere; a storyboard scene is the one that is reliably static. */
const STORYBOARD_SCENE_RE = /<viewController\b[^>]*\bstoryboardIdentifier="([^"]+)"/g;

function* matchAll(re: RegExp, text: string): Generator<RegExpExecArray> {
  re.lastIndex = 0;
  let match = re.exec(text);
  while (match !== null) {
    yield match;
    match = re.exec(text);
  }
}

/**
 * Every entry point an Android manifest declares.
 *
 * Not just the launcher activity. A deep link, an App Link and a share-sheet
 * MIME filter are each a way into the app that a user can actually take, and
 * each is a capability the map should have named — Example's manifest declares
 * three deep-link schemes and four share filters, and a source that reported
 * only `MainActivity` would call that one entry point.
 */
export function extractAndroidManifestEntries(xml: string, evidencePath: string): EnumeratedItem[] {
  const items: EnumeratedItem[] = [];
  const seen = new Set<string>();
  const add = (identifier: string, evidence: string): void => {
    if (seen.has(identifier)) return;
    seen.add(identifier);
    items.push(makeMobileItem(identifier, evidence));
  };

  // Split per `<activity>` so an intent-filter is attributed to the component
  // that declares it rather than to the file.
  const activityBlocks = xml.split(/(?=<activity\b)/);
  for (const block of activityBlocks) {
    const nameMatch = ACTIVITY_RE.exec(block);
    ACTIVITY_RE.lastIndex = 0;
    const activity = nameMatch?.[1];
    if (activity === undefined) continue;
    const launchable = CATEGORY_LAUNCHER.test(block);
    add(`android:activity:${activity}${launchable ? ' (launcher)' : ''}`, evidencePath);

    for (const filter of matchAll(INTENT_FILTER_BLOCK_RE, block)) {
      const body = filter[1] ?? '';
      const actions = [...matchAll(ACTION_RE, body)].map((match) => match[1] ?? '');
      for (const data of matchAll(DATA_RE, body)) {
        const attrs: Record<string, string> = {};
        for (const attr of matchAll(ATTR_RE, data[1] ?? '')) {
          attrs[attr[1] ?? ''] = attr[2] ?? '';
        }
        if (attrs.scheme !== undefined) {
          const path = attrs.path ?? attrs.pathPrefix ?? '';
          add(`android:deeplink:${attrs.scheme}://${attrs.host ?? ''}${path}`, evidencePath);
        } else if (attrs.mimeType !== undefined && actions.length > 0) {
          for (const action of actions) {
            add(`android:intent:${action}:${attrs.mimeType}`, evidencePath);
          }
        }
      }
    }
  }
  return items;
}

/** Every navigation destination a React Native, Android nav-graph or storyboard file names. */
export function extractNavigationDestinations(text: string, path: string): EnumeratedItem[] {
  const items: EnumeratedItem[] = [];
  const seen = new Set<string>();
  const add = (name: string): void => {
    if (name.length === 0 || seen.has(name)) return;
    seen.add(name);
    items.push(makeMobileItem(`screen:${name}`, path));
  };

  if (/\.(tsx?|jsx?)$/.test(path)) {
    for (const match of matchAll(RN_SCREEN_RE, text)) add(match[1] ?? match[2] ?? '');
  }
  if (path.includes('/navigation/') && path.endsWith('.xml')) {
    for (const match of matchAll(NAV_DESTINATION_RE, text)) add(match[1] ?? '');
  }
  if (path.endsWith('.storyboard')) {
    for (const match of matchAll(STORYBOARD_SCENE_RE, text)) add(match[1] ?? '');
  }
  return items;
}

/** True for a file worth opening. Keeps the read set small without needing a stack decision first. */
function isNavCandidate(path: string): boolean {
  if (path.includes('node_modules/') || path.includes('/Pods/') || isSigningMaterial(path)) return false;
  if (path.endsWith('AndroidManifest.xml')) return !path.includes('/debug/') && !path.includes('/androidTest/');
  if (path.includes('/navigation/') && path.endsWith('.xml')) return true;
  if (path.endsWith('.storyboard')) return true;
  // React Navigation is registered in application code, and there is no
  // convention for where. Restricting to a filename pattern would miss most
  // real apps; the content regex is what actually selects.
  return /\.(tsx|jsx|ts|js)$/.test(path) && !path.includes('/__tests__/') && !/\.(test|spec)\./.test(path);
}

/**
 * Enumerates the mobile surface from the repository.
 *
 * Throws on a failure the caller should record — `index.ts` catches it into a
 * `DegradedSource` exactly like every other source (SC-M07-b). A repository
 * with no mobile project returns `[]` rather than throwing: nothing failed,
 * there simply is no app.
 */
export async function enumerateMobileNav(repoSource: RepoSource): Promise<EnumeratedItem[]> {
  await repoSource.prepare();
  const files = await repoSource.listFiles();
  const candidates = files.filter(isNavCandidate).slice(0, MAX_NAV_FILES);

  const items: EnumeratedItem[] = [];
  const unreadable: string[] = [];
  for (const path of candidates) {
    if (items.length >= MAX_NAV_ITEMS) break;
    let text: string;
    try {
      text = await repoSource.readFile(path);
    } catch {
      unreadable.push(path);
      continue;
    }
    items.push(
      ...(path.endsWith('AndroidManifest.xml')
        ? extractAndroidManifestEntries(text, path)
        : extractNavigationDestinations(text, path)),
    );
  }

  // A source that could not read anything it was pointed at has failed, and
  // saying so is what stops it from reporting an empty app as a small one.
  if (items.length === 0 && unreadable.length > 0) {
    throw new Error(
      `no mobile entry point could be enumerated: ${String(unreadable.length)} candidate file(s) could not be read (${unreadable.slice(0, 3).join(', ')})`,
    );
  }
  return items.slice(0, MAX_NAV_ITEMS);
}
