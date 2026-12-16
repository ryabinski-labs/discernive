import { describe, expect, it } from 'vitest';

import { handoffVerdict, identityPresent, mintWithOnboarding, playwrightOnboardingPage, rehearseHandoff, retainMintingBrowser } from './self-provisioned.js';
import type { HandoffHealth, MintReading } from './self-provisioned.js';
import type { OnboardingPage } from './onboarding.js';
import type { StoredOriginState } from '../tools/target-session.js';

const APP = 'https://app.example.dev';

function origin(name: string, entries: Record<string, string>): StoredOriginState {
  return { origin: name, localStorage: Object.entries(entries).map(([key, value]) => ({ name: key, value })) };
}

describe('identityPresent', () => {
  it('confirms the identity when the named key is there', () => {
    const verdict = identityPresent([origin(APP, { 'example-app.device.sk': 'a1b2c3' })], APP, ['example-app.device.sk']);
    expect(verdict.ok).toBe(true);
    expect(verdict.detail).toContain('example-app.device.sk');
  });

  it('refuses when the origin wrote nothing at all', () => {
    expect(identityPresent([], APP, ['example-app.device.sk']).ok).toBe(false);
    expect(identityPresent([origin(APP, {})], APP, ['example-app.device.sk']).ok).toBe(false);
  });

  // The failure this check exists to catch. An app that loads, renders and
  // stores a theme has "written to localStorage" — and if that counted, the run
  // would take a `self_provisioned` auth state it never earned and then report
  // every rejected API call as a defect in the product.
  it('refuses when the app stored something that is not the identity', () => {
    const verdict = identityPresent([origin(APP, { theme: 'dark', locale: 'en' })], APP, ['example-app.device.sk']);
    expect(verdict.ok).toBe(false);
    expect(verdict.detail).toContain('example-app.device.sk');
  });

  it('names every missing key, not just the first', () => {
    const verdict = identityPresent([origin(APP, { 'example-app.device.sk': 'a1' })], APP, [
      'example-app.device.sk',
      'example-app.device.id',
      'example-app.prekeys',
    ]);
    expect(verdict.ok).toBe(false);
    expect(verdict.detail).toContain('example-app.device.id');
    expect(verdict.detail).toContain('example-app.prekeys');
  });

  // Storage is per-origin, and the identity has to be on the origin the app is
  // actually served from. Matching any origin would let a run pass on a key
  // written by something else the page happened to embed.
  it('does not accept an identity written by a different origin', () => {
    const verdict = identityPresent([origin('https://cdn.example.dev', { 'example-app.device.sk': 'a1' })], APP, ['example-app.device.sk']);
    expect(verdict.ok).toBe(false);
  });

  describe('when no identity key was named', () => {
    it('accepts any storage, because there is nothing better to check', () => {
      expect(identityPresent([origin(APP, { theme: 'dark' })], APP, undefined).ok).toBe(true);
      expect(identityPresent([origin(APP, { theme: 'dark' })], APP, []).ok).toBe(true);
    });

    // The weak rule is allowed, but it must not be *reported* as the strong
    // one. An operator reading "identity verified" for a check that saw a theme
    // preference has been told something untrue about their run.
    it('says in the detail that it confirmed storage, not an identity', () => {
      const verdict = identityPresent([origin(APP, { theme: 'dark' })], APP, undefined);
      expect(verdict.detail).toContain('not that it stored an identity');
      expect(verdict.detail).toContain('identity_keys');
    });

    it('still refuses an origin that wrote nothing', () => {
      expect(identityPresent([origin(APP, {})], APP, undefined).ok).toBe(false);
    });
  });
});

describe('identityPresent — a key whose name is not knowable in advance', () => {
  // The case this exists for: a client that supports more than one identity
  // stores each under a key containing that identity's own name, so the exact
  // string cannot be configured when the project is created. Without a prefix
  // form the only options are a key that never matches, or none at all — and
  // "none at all" is the weak rule, which a theme preference satisfies.
  it('matches a trailing * as a prefix', () => {
    const states = [origin(APP, { 'example-app.identity.me': 'wrapped', 'example-app.appearance': 'dark' })];
    const verdict = identityPresent(states, APP, ['example-app.identity.*']);
    expect(verdict.ok).toBe(true);
  });

  it('still refuses when nothing carries the prefix', () => {
    const states = [origin(APP, { 'example-app.appearance': 'dark', 'example-app.profile.displayName': 'me' })];
    const verdict = identityPresent(states, APP, ['example-app.identity.*']);
    expect(verdict.ok).toBe(false);
    expect(verdict.detail).toContain('example-app.identity.*');
  });

  // A bare `*` is the weak rule wearing the strong rule's clothes: it would
  // pass on any key at all while the detail string claimed an identity had
  // been asserted, which is worse than naming no key and being told so.
  it('refuses a bare * rather than matching anything', () => {
    expect(identityPresent([origin(APP, { theme: 'dark' })], APP, ['*']).ok).toBe(false);
  });

  it('holds every configured key to its own rule, mixing exact and prefix', () => {
    const states = [origin(APP, { 'example-app.identity.me': 'wrapped', 'example-app.currentIdentity': 'me' })];
    expect(identityPresent(states, APP, ['example-app.identity.*', 'example-app.currentIdentity']).ok).toBe(true);
    expect(identityPresent(states, APP, ['example-app.identity.*', 'example-app.prekeys']).ok).toBe(false);
  });
});

describe('playwrightOnboardingPage', () => {
  interface FakeElement {
    readonly tagName: string;
    readonly id: string;
    readonly textContent: string | null;
    readonly ownerDocument: { querySelector(selectors: string): { readonly textContent: string | null } | null };
    getAttribute(name: string): string | null;
    readonly type?: string;
    readonly value?: string;
  }

  function element(spec: {
    tagName: string;
    text?: string;
    id?: string;
    attrs?: Record<string, string>;
    type?: string;
    value?: string;
    label?: string;
  }): FakeElement {
    const attrs = spec.attrs ?? {};
    return {
      tagName: spec.tagName,
      id: spec.id ?? '',
      textContent: spec.text ?? '',
      ownerDocument: { querySelector: () => (spec.label === undefined ? null : { textContent: spec.label }) },
      getAttribute: (name: string) => attrs[name] ?? null,
      ...(spec.type === undefined ? {} : { type: spec.type }),
      ...(spec.value === undefined ? {} : { value: spec.value }),
    };
  }

  function fakePlaywrightPage(elements: readonly { el: FakeElement; visible?: boolean }[]) {
    const performed: string[] = [];
    const page = {
      url: () => `${APP}/`,
      locator: () => ({
        all: () =>
          Promise.resolve(
            elements.map((entry, index) => ({
              isVisible: () => Promise.resolve(entry.visible !== false),
              evaluate: <T,>(fn: (el: FakeElement) => T) => Promise.resolve(fn(entry.el)),
              click: () => {
                performed.push(`click:${String(index)}`);
                return Promise.resolve();
              },
              fill: (value: string) => {
                performed.push(`fill:${String(index)}=${value}`);
                return Promise.resolve();
              },
            })),
          ),
      }),
    };
    return { page, performed };
  }

  it('names an element by its aria-label, its associated label, then its text', async () => {
    const { page } = fakePlaywrightPage([
      { el: element({ tagName: 'INPUT', type: 'text', attrs: { 'aria-label': 'Display name' }, value: 'me' }) },
      { el: element({ tagName: 'INPUT', type: 'text', id: 'dn', label: 'Your name' }) },
      { el: element({ tagName: 'BUTTON', text: '  Create your identity  ' }) },
    ]);

    const described = await playwrightOnboardingPage(page).describe();

    expect(described).toEqual([
      { ref: 'e1', role: 'text', name: 'Display name', value: 'me' },
      { ref: 'e2', role: 'text', name: 'Your name' },
      { ref: 'e3', role: 'button', name: 'Create your identity' },
    ]);
  });

  // Refs are positional over the *visible* elements, so a hidden one must not
  // consume a ref — otherwise every ref after it points one element off, and
  // the model's next click lands somewhere it did not choose.
  it('skips elements that are not visible, and refs what remains in order', async () => {
    const { page, performed } = fakePlaywrightPage([
      { el: element({ tagName: 'BUTTON', text: 'Hidden' }), visible: false },
      { el: element({ tagName: 'BUTTON', text: 'Create' }) },
    ]);
    const onboarding = playwrightOnboardingPage(page);

    const described = await onboarding.describe();
    expect(described.map((e) => e.name)).toEqual(['Create']);

    await onboarding.click('e1');
    expect(performed).toEqual(['click:1']);
  });

  it('prefers an explicit role over the tag name', async () => {
    const { page } = fakePlaywrightPage([{ el: element({ tagName: 'DIV', text: 'Go', attrs: { role: 'button' } }) }]);
    expect((await playwrightOnboardingPage(page).describe())[0]?.role).toBe('button');
  });

  it('fills by ref', async () => {
    const { page, performed } = fakePlaywrightPage([
      { el: element({ tagName: 'INPUT', type: 'text' }) },
      { el: element({ tagName: 'INPUT', type: 'text' }) },
    ]);
    await playwrightOnboardingPage(page).fill('e2', 'tester');
    expect(performed).toEqual(['fill:1=tester']);
  });

  // The page changes under the model between snapshots. A ref that no longer
  // resolves has to say so, rather than silently acting on whatever now
  // occupies that position.
  it('refuses a ref that is no longer on the page', async () => {
    const { page } = fakePlaywrightPage([{ el: element({ tagName: 'BUTTON', text: 'Create' }) }]);
    await expect(playwrightOnboardingPage(page).click('e7')).rejects.toThrow('take a fresh snapshot');
  });
});

describe('mintWithOnboarding', () => {
  const page = (): OnboardingPage => ({
    url: () => APP,
    describe: () => Promise.resolve([]),
    click: () => Promise.resolve(),
    fill: () => Promise.resolve(),
  });

  function reading(ok: boolean, keys: Record<string, string> = {}): MintReading {
    return { ok, detail: ok ? 'carries the identity' : 'wrote nothing', origins: [origin(APP, keys)] };
  }

  // A product that mints on load must never be driven. It costs a model call
  // for nothing, and every action is an action taken against a live product.
  it('does not onboard a product that already minted on load', async () => {
    let called = 0;
    const result = await mintWithOnboarding({
      read: () => Promise.resolve(reading(true, { 'example-app.identity.me': 'k' })),
      page,
      onboardingAgent: () => {
        called += 1;
        return Promise.resolve({ ok: true, detail: 'drove it', actions: 1 });
      },
      settle: () => Promise.resolve(),
      signal: new AbortController().signal,
    });

    expect(called).toBe(0);
    expect(result.ok).toBe(true);
    expect(result.how).toBe('on load');
  });

  it('onboards when the load minted nothing, and reports the storage read afterwards', async () => {
    let minted = false;
    const result = await mintWithOnboarding({
      read: () => Promise.resolve(minted ? reading(true, { 'example-app.identity.me': 'k' }) : reading(false)),
      page,
      onboardingAgent: () => {
        minted = true;
        return Promise.resolve({ ok: true, detail: 'onboarding completed in 2 action(s)', actions: 2 });
      },
      settle: () => Promise.resolve(),
      signal: new AbortController().signal,
    });

    expect(result.ok).toBe(true);
    expect(result.how).toBe('after onboarding');
    expect(result.origins[0]?.localStorage[0]?.name).toBe('example-app.identity.me');
  });

  // The operator has to be able to tell "this product has no onboarding" from
  // "onboarding ran and the client still minted nothing" — they are different
  // problems, and the readiness row is the only place that distinction lands.
  it("carries a failed onboarding's reason into the result", async () => {
    const result = await mintWithOnboarding({
      read: () => Promise.resolve(reading(false)),
      page,
      onboardingAgent: () =>
        Promise.resolve({ ok: false, detail: 'onboarding was attempted but nothing on the page could be acted on', actions: 0 }),
      settle: () => Promise.resolve(),
      signal: new AbortController().signal,
    });

    expect(result.ok).toBe(false);
    expect(result.how).toContain('nothing on the page could be acted on');
  });

  it('stays load-only when no onboarding agent was wired', async () => {
    const result = await mintWithOnboarding({
      read: () => Promise.resolve(reading(false)),
      page,
      settle: () => Promise.resolve(),
      signal: new AbortController().signal,
    });

    expect(result.ok).toBe(false);
    expect(result.how).toBe('on load');
  });

  it('does not start an onboarding once the deadline has passed', async () => {
    const controller = new AbortController();
    controller.abort();
    let called = 0;
    await mintWithOnboarding({
      read: () => Promise.resolve(reading(false)),
      page,
      onboardingAgent: () => {
        called += 1;
        return Promise.resolve({ ok: true, detail: '', actions: 1 });
      },
      settle: () => Promise.resolve(),
      signal: controller.signal,
    });

    expect(called).toBe(0);
  });

  // `isDone` is what stops the loop, so it has to settle first: a client that
  // is midway through generating a key would otherwise read as not-yet-minted
  // and the loop would take another action against a product that had already
  // succeeded.
  it('settles before answering whether the identity has appeared', async () => {
    const order: string[] = [];
    let minted = false;
    await mintWithOnboarding({
      read: () => {
        order.push('read');
        return Promise.resolve(minted ? reading(true) : reading(false));
      },
      page,
      onboardingAgent: async (_page, isDone) => {
        minted = true;
        const done = await isDone();
        return { ok: done, detail: '', actions: 1 };
      },
      settle: () => {
        order.push('settle');
        return Promise.resolve();
      },
      signal: new AbortController().signal,
    });

    expect(order).toEqual(['read', 'settle', 'read', 'read']);
  });
});

describe('playwrightOnboardingPage — the origin check reads through to the real page', () => {
  // `url()` is what the onboarding tools' same-origin refusal is computed from,
  // so it has to be the live page's URL and not a value captured at build time.
  it("reports the page's current URL", () => {
    let current = `${APP}/`;
    const page = {
      url: () => current,
      locator: () => ({ all: () => Promise.resolve([]) }),
    };
    const onboarding = playwrightOnboardingPage(page);
    expect(onboarding.url()).toBe(`${APP}/`);
    current = `${APP}/onboarding`;
    expect(onboarding.url()).toBe(`${APP}/onboarding`);
  });
});

describe('handoffVerdict', () => {
  const clean: HandoffHealth = { pageErrors: [], renderedChars: 400 };

  it('fails a hand-off that introduced an error the minting load did not have', () => {
    const verdict = handoffVerdict(clean, { pageErrors: ['OperationError: '], renderedChars: 0 });

    expect(verdict.portable).toBe(false);
    // The error text is the operator's only lead back to the cause, so it is
    // carried through rather than summarised.
    expect(verdict.detail).toContain('OperationError');
  });

  it('ignores an error the app raises on both loads', () => {
    // A product that logs a failed analytics beacon on every load is not a
    // product this check has anything to say about. Only the difference
    // between the two loads is attributable to the hand-off.
    const noisy = { pageErrors: ['TypeError: fetch failed'], renderedChars: 400 };

    expect(handoffVerdict(noisy, noisy).portable).toBe(true);
  });

  it('fails a hand-off after which the app rendered almost nothing', () => {
    // The silent shape of the same failure: an app that catches its own
    // decryption error and renders an empty shell raises nothing at all.
    const verdict = handoffVerdict(clean, { pageErrors: [], renderedChars: 12 });

    expect(verdict.portable).toBe(false);
    expect(verdict.detail).toContain('12');
  });

  it('passes when the two loads merely differ in content', () => {
    // A chat list that arrived over a websocket in one load and not the other
    // must not read as a broken hand-off — that false positive would block
    // every product this mode exists for.
    expect(handoffVerdict(clean, { pageErrors: [], renderedChars: 260 }).portable).toBe(true);
  });

  it('does not judge size when the minting load itself rendered almost nothing', () => {
    // Below the floor there is no signal: "3 characters became 0" is not
    // evidence, and a canvas app legitimately sits there.
    const sparse: HandoffHealth = { pageErrors: [], renderedChars: 8 };

    expect(handoffVerdict(sparse, { pageErrors: [], renderedChars: 0 }).portable).toBe(true);
  });
});

describe('rehearseHandoff', () => {
  const target = new URL(`${APP}/`);
  const carried: readonly StoredOriginState[] = [origin(APP, { 'example-app.identity.me': 'ciphertext' })];
  const healthy: HandoffHealth = { pageErrors: [], renderedChars: 400 };

  function fakeBrowser(page: { renderedChars?: number; errors?: readonly Error[] }, seen: { storageState?: unknown } = {}) {
    return {
      newContext: (options: { storageState: unknown }) => {
        seen.storageState = options.storageState;
        return Promise.resolve({
          newPage: () =>
            Promise.resolve({
              on: (_event: 'pageerror', handler: (error: Error) => void) => {
                for (const error of page.errors ?? []) handler(error);
              },
              goto: () => Promise.resolve(undefined),
              waitForTimeout: () => Promise.resolve(undefined),
              evaluate: () => Promise.resolve(page.renderedChars ?? 0),
            }),
          close: () => Promise.resolve(undefined),
        });
      },
    } as unknown as Parameters<typeof rehearseHandoff>[0]['browser'];
  }

  it('seeds the second context with exactly the state the run would carry', async () => {
    const seen: { storageState?: unknown } = {};
    await rehearseHandoff({
      browser: fakeBrowser({ renderedChars: 400 }, seen),
      target,
      minted: healthy,
      origins: carried,
      signal: new AbortController().signal,
    });

    // If this ever diverges from what `identityState()` hands the testing
    // phase, the rehearsal passes a hand-off that does not happen.
    expect(seen.storageState).toEqual({
      cookies: [],
      origins: [{ origin: APP, localStorage: [{ name: 'example-app.identity.me', value: 'ciphertext' }] }],
    });
  });

  it('reports a disproven hand-off', async () => {
    const outcome = await rehearseHandoff({
      browser: fakeBrowser({ renderedChars: 0, errors: [new DOMExceptionLike('OperationError')] }),
      target,
      minted: healthy,
      origins: carried,
      signal: new AbortController().signal,
    });

    expect(outcome?.portable).toBe(false);
  });

  it('stays silent when there is nothing to carry', async () => {
    // Nothing to rehearse is not a failed rehearsal. `undefined` leaves the
    // run doing what it did before this check existed.
    const outcome = await rehearseHandoff({
      browser: fakeBrowser({ renderedChars: 0 }),
      target,
      minted: healthy,
      origins: [],
      signal: new AbortController().signal,
    });

    expect(outcome).toBeUndefined();
  });

  it('stays silent when the deadline has already passed', async () => {
    const aborted = new AbortController();
    aborted.abort();

    expect(
      await rehearseHandoff({ browser: fakeBrowser({}), target, minted: healthy, origins: carried, signal: aborted.signal }),
    ).toBeUndefined();
  });

  it('stays silent when the rehearsal itself fails', async () => {
    // A navigation that threw says nothing about whether the identity is
    // portable. Reporting it as `portable: false` would fail provisioning on
    // this check's own flakiness.
    const broken = {
      newContext: () =>
        Promise.resolve({
          newPage: () => Promise.reject(new Error('Target page, context or browser has been closed')),
          close: () => Promise.resolve(undefined),
        }),
    } as unknown as Parameters<typeof rehearseHandoff>[0]['browser'];

    expect(
      await rehearseHandoff({ browser: broken, target, minted: healthy, origins: carried, signal: new AbortController().signal }),
    ).toBeUndefined();
  });
});

/** A stand-in for the `DOMException` a failed `crypto.subtle.decrypt` raises. */
class DOMExceptionLike extends Error {
  constructor(name: string) {
    super('');
    this.name = name;
  }
}

describe('retainMintingBrowser', () => {
  function parts(options: { pageCloseRejects?: boolean } = {}) {
    const closes = { browser: 0, page: 0 };
    const browser = {
      close: () => {
        closes.browser += 1;
        return Promise.resolve();
      },
    };
    const page = {
      close: () => {
        closes.page += 1;
        return options.pageCloseRejects === true
          ? Promise.reject(new Error('page already gone'))
          : Promise.resolve();
      },
    };
    return { closes, browser, page, context: { marker: 'the context that minted' } };
  }

  const portable = { portable: true, detail: 'it survived a second browser', durationMs: 12 };
  const notPortable = { portable: false, detail: 'the app raised OperationError', durationMs: 12 };

  it('hands the context forward when the identity could not leave it', async () => {
    const { browser, context, page, closes } = parts();

    const retained = await retainMintingBrowser({ handoff: notPortable, browser, context, page });

    expect(retained?.context).toBe(context);
    expect(retained?.browser).toBe(browser);
    // False, not true. The testing phase reads this to decide whether routing
    // and init scripts still need attaching, and a handle that arrived
    // claiming to be prepared would give the first batch a context with no
    // session on it at all.
    expect(retained?.prepared).toBe(false);
    // The browser is emphatically still open — that is the entire point.
    expect(closes.browser).toBe(0);
    // The minting tab is not, because nothing reads it again and a live page
    // holds the product's websockets open for the length of the run.
    expect(closes.page).toBe(1);
  });

  it('closes nothing and retains nothing when the identity is portable', async () => {
    const { browser, context, page, closes } = parts();

    const retained = await retainMintingBrowser({ handoff: portable, browser, context, page });

    expect(retained).toBeUndefined();
    // Holding a Chromium open for the length of every run costs a Chromium for
    // the length of every run. A portable identity buys nothing with it, so
    // this path is unchanged from before retention existed — and the caller's
    // `finally` is what closes the browser, which is why nothing is closed
    // here.
    expect(closes.browser).toBe(0);
    expect(closes.page).toBe(0);
  });

  it('retains nothing when the rehearsal never concluded', async () => {
    const { browser, context, page } = parts();

    // Unproven is not disproven. A rehearsal that ran out of deadline says
    // nothing about portability, and holding a browser open on the chance it
    // might have failed is the same unpaid-for cost as doing it always.
    await expect(retainMintingBrowser({ handoff: undefined, browser, context, page })).resolves.toBeUndefined();
  });

  it('retains the context even when the minting page will not close', async () => {
    const { browser, context, page } = parts({ pageCloseRejects: true });

    // The identity is the thing being preserved and it lives in the context,
    // not the page. Discarding a sound context over a tab that would not shut
    // would fail the provision for a reason that has nothing to do with the
    // identity.
    const retained = await retainMintingBrowser({ handoff: notPortable, browser, context, page });

    expect(retained?.context).toBe(context);
  });

  it('closes the browser it retained when asked', async () => {
    const { browser, context, page, closes } = parts();

    const retained = await retainMintingBrowser({ handoff: notPortable, browser, context, page });
    await retained?.close();

    // Whoever receives the handle owes this call — `ModeBProvider.teardown()`
    // makes it. Without it a run leaks a whole Chromium for the life of the
    // pod.
    expect(closes.browser).toBe(1);
  });
});
