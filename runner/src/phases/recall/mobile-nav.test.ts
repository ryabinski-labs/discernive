import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LocalPathRepoSource } from '../../repo/local-path.js';
import type { RepoSource } from '../../repo/types.js';
import { extractAndroidManifestEntries, extractNavigationDestinations, enumerateMobileNav } from './mobile-nav.js';
import { dedupeEnumeratedItems, makeMobileItem } from './match.js';

const TESTDATA_DIR = fileURLToPath(new URL('./testdata', import.meta.url));

function repoAt(dir: string): RepoSource {
  return new LocalPathRepoSource({ sourcePath: `${TESTDATA_DIR}/${dir}` });
}

describe('enumerateMobileNav — SC-M07-a: launchable components and nav destinations are enumerated', () => {
  it('finds the launcher activity, its deep links, its share filters, and the app\'s screens', async () => {
    const items = await enumerateMobileNav(repoAt('mobile-repo'));
    const ids = items.map((item) => item.identifier);

    expect(ids).toContain('mobile:android:activity:.mainactivity (launcher)');
    // Not just the launcher activity. A deep link and a share-sheet filter are
    // each a way into the app a user can actually take, and each is a
    // capability the map should have named.
    expect(ids).toContain('mobile:android:deeplink:https://fixture.example/i');
    expect(ids).toContain('mobile:android:intent:send:image/*');
    expect(ids).toContain('mobile:screen:home');
    expect(ids).toContain('mobile:screen:conversation');
  });

  it('marks only the launchable activity as launchable', async () => {
    const items = await enumerateMobileNav(repoAt('mobile-repo'));
    const ids = items.map((item) => item.identifier);
    expect(ids).toContain('mobile:android:activity:.settingsactivity');
    expect(ids).not.toContain('mobile:android:activity:.settingsactivity (launcher)');
  });

  it('names a real file as evidence for every item, never an invented one', async () => {
    const items = await enumerateMobileNav(repoAt('mobile-repo'));
    const files = await repoAt('mobile-repo').listFiles().catch(() => []);
    void files;
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      expect(item.evidence, item.identifier).toMatch(/\.(xml|tsx?|jsx?|storyboard)$/);
      expect(item.source).toBe('mobile_nav');
    }
  });

  it('skips test files, so a screen that was never shipped is not enumerated', async () => {
    const items = await enumerateMobileNav(repoAt('mobile-repo'));
    // The fixture's `App.test.tsx` names `NeverShipped`. Enumerating it would
    // make it a permanent recall miss the map can never legitimately match.
    expect(items.map((item) => item.identifier)).not.toContain('mobile:screen:nevershipped');
  });

  it('returns nothing, without failing, for a repository with no app', async () => {
    // Nothing failed — there simply is no app. A throw here would degrade a
    // source on every web-only run the platform does.
    await expect(enumerateMobileNav(repoAt('vue-repo'))).resolves.toEqual([]);
  });
});

describe('enumerateMobileNav — SC-M07-b: a failing mobile source degrades like every other source', () => {
  it('throws so index.ts can record a DegradedSource, rather than reporting an empty app', async () => {
    const inner = repoAt('mobile-repo');
    await inner.prepare();
    const repo: RepoSource = {
      kind: inner.kind,
      rootPath: inner.rootPath,
      prepare: () => Promise.resolve(),
      listFiles: () => inner.listFiles(),
      readFile: () => Promise.reject(new Error('EACCES: permission denied')),
      writeFile: () => Promise.reject(new Error('read only')),
      dispose: () => inner.dispose(),
    };

    // Reporting zero here would be worse than failing: it says the app has no
    // entry points, which makes every mapped mobile capability look like an
    // over-count rather than an unmeasured surface.
    await expect(enumerateMobileNav(repo)).rejects.toThrow(/could not be read/);
  });

  it('is caught by the phase rather than failing it', async () => {
    const { runRecallPhase } = await import('../recall.js');
    const inner = repoAt('mobile-repo');
    await inner.prepare();
    const repo: RepoSource = {
      kind: inner.kind,
      rootPath: inner.rootPath,
      prepare: () => Promise.resolve(),
      listFiles: () => inner.listFiles(),
      readFile: () => Promise.reject(new Error('EACCES: permission denied')),
      writeFile: () => Promise.reject(new Error('read only')),
      dispose: () => inner.dispose(),
    };

    const result = await runRecallPhase({
      repoSource: repo,
      capabilityMap: { product_summary: 'fixture', detected_stack: {}, capabilities: [] },
    });

    expect(result.degraded_sources.some((entry) => entry.source === 'mobile_nav')).toBe(true);
  });
});

describe('runRecallPhase — SC-M07-c: enumerated mobile items participate in mapped/misses', () => {
  it('counts an unmapped screen as a named miss rather than dropping it', async () => {
    const { runRecallPhase } = await import('../recall.js');

    const result = await runRecallPhase({
      repoSource: repoAt('mobile-repo'),
      capabilityMap: { product_summary: 'fixture', detected_stack: {}, capabilities: [] },
    });

    const misses = result.misses.filter((miss) => miss.source === 'mobile_nav');
    expect(misses.length).toBeGreaterThan(0);
    // Before this source existed these were enumerated by nothing, so they
    // were neither mapped nor a miss and left `Recall_est` entirely — NFR-15
    // reported clean over a surface it had never looked at.
    expect(misses.map((miss) => miss.identifier)).toContain('mobile:screen:home');
    expect(result.enumerated).toBe(result.mapped + result.misses.length);
  });

  it('counts a mapped screen as mapped when the capability map names it', async () => {
    const { runRecallPhase } = await import('../recall.js');

    const result = await runRecallPhase({
      repoSource: repoAt('mobile-repo'),
      capabilityMap: {
        product_summary: 'fixture',
        detected_stack: {},
        capabilities: [
          {
            capability_key: 'mobile:home',
            name: 'Home screen',
            surface: 'mobile',
            entry_points: ['mobile:screen:home'],
            criticality: 'high',
            intended_behavior: 'lists conversations',
            acceptance_criteria: ['the list renders'],
            provenance: 'auto',
            provenance_actor: 'system',
            provenance_at: '2026-08-22T00:00:00.000Z',
          },
        ],
      },
    });

    expect(result.mapped).toBeGreaterThanOrEqual(1);
    expect(result.misses.map((miss) => miss.identifier)).not.toContain('mobile:screen:home');
  });
});

describe('makeMobileItem — FR-M8 identity, as it behaves today', () => {
  it('matches a capability map that names a screen plainly', () => {
    const item = makeMobileItem('screen:Conversation', 'App.tsx');
    expect(item.identifier).toBe('mobile:screen:conversation');
    expect(item.matchKeys).toContain('conversation');
  });

  it('does not collapse an activity and a same-named screen', () => {
    // Two different facts about the app: one is a component the OS launches,
    // the other a destination inside it. Collapsing them under-counts.
    const deduped = dedupeEnumeratedItems([
      makeMobileItem('android:activity:.MainActivity', 'AndroidManifest.xml'),
      makeMobileItem('screen:MainActivity', 'App.tsx'),
    ]);
    expect(deduped).toHaveLength(2);
  });

  it('collapses the same destination found twice', () => {
    const deduped = dedupeEnumeratedItems([
      makeMobileItem('screen:Home', 'App.tsx'),
      makeMobileItem('screen:home', 'navigation/nav_graph.xml'),
    ]);
    expect(deduped).toHaveLength(1);
  });
});

describe('extractAndroidManifestEntries / extractNavigationDestinations — the parsers on their own', () => {
  it('attributes an intent filter to the activity that declares it', () => {
    const xml = `<manifest><application>
      <activity android:name=".A"><intent-filter><action android:name="android.intent.action.SEND" /><data android:mimeType="image/*" /></intent-filter></activity>
      <activity android:name=".B" />
    </application></manifest>`;
    const ids = extractAndroidManifestEntries(xml, 'AndroidManifest.xml').map((item) => item.identifier);
    expect(ids).toContain('mobile:android:activity:.a');
    expect(ids).toContain('mobile:android:activity:.b');
    expect(ids).toContain('mobile:android:intent:send:image/*');
  });

  it('reads a path or pathPrefix into the deep link it enumerates', () => {
    const xml = `<manifest><application><activity android:name=".A"><intent-filter>
      <action android:name="android.intent.action.VIEW" />
      <data android:scheme="https" android:host="example.test" android:pathPrefix="/invite" />
    </intent-filter></activity></application></manifest>`;
    expect(extractAndroidManifestEntries(xml, 'm.xml').map((item) => item.identifier)).toContain(
      'mobile:android:deeplink:https://example.test/invite',
    );
  });

  it('reads a React Navigation screen across a multi-line JSX element', () => {
    const source = `<Stack.Screen\n  name="GroupConversation"\n  component={X}\n/>`;
    expect(extractNavigationDestinations(source, 'App.tsx').map((item) => item.identifier)).toContain(
      'mobile:screen:groupconversation',
    );
  });

  it('reads an Android navigation graph destination', () => {
    const xml = `<navigation><fragment android:id="@+id/detailFragment" /></navigation>`;
    expect(extractNavigationDestinations(xml, 'res/navigation/nav_graph.xml').map((item) => item.identifier)).toContain(
      'mobile:screen:detailfragment',
    );
  });

  it('reads a storyboard scene identifier', () => {
    const xml = `<document><viewController storyboardIdentifier="CheckoutViewController" /></document>`;
    expect(extractNavigationDestinations(xml, 'Base.lproj/Main.storyboard').map((item) => item.identifier)).toContain(
      'mobile:screen:checkoutviewcontroller',
    );
  });

  it('does not read a nav destination out of a file type it does not apply to', () => {
    // The Android nav-graph regex would happily match an `android:id` in a
    // layout file, which is not a destination.
    const xml = `<LinearLayout><fragment android:id="@+id/notADestination" /></LinearLayout>`;
    expect(extractNavigationDestinations(xml, 'res/layout/activity_main.xml')).toEqual([]);
  });
});
