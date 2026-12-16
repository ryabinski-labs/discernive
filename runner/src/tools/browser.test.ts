import { describe, expect, it, vi } from 'vitest';

import { createBrowserRuntime, defaultLaunchOptions, maskLocatorsFor, resolveChromiumPath, seedAbsentOriginStorage } from './browser.js';
import type { BrowserRuntime } from './browser.js';
import { EvidenceRecorder } from '../evidence/recorder.js';
import { TargetSessionStore } from './target-session.js';
import {
  MAX_TAB_STOPS,
  measureUsabilityInPage,
  readFocusStopInPage,
  resetFocusInPage,
  settleAfterFocusInPage,
} from './usability-probe.js';
import type { FocusStopReading, UsabilityStatics } from './usability-probe.js';

const BASE = 'http://127.0.0.1:28080';

/**
 * Stands in for the `playwright` module the launch closure imports, so the
 * deployed code path can be driven without starting a browser. Declared with
 * `vi.hoisted` because `vi.mock` is lifted above the imports.
 */
const playwrightMock = vi.hoisted(() => ({ chromium: { launch: vi.fn() } }));
vi.mock('playwright', () => playwrightMock);

type ToolResult = { content: { text: string }[]; isError?: boolean };

/**
 * Calls a `BrowserRuntime` method by the tool name it is exposed under, the
 * same way http-capture.test.ts drives its runtime, and for the same reason:
 * most of what matters here is a *refusal*, and a test driving a live model
 * session could not prove a screenshot was never taken.
 *
 * These used to reach into an MCP server's `_registeredTools`. That wrapper
 * went with the Claude SDK; `sdk/gemini/target-tools.ts` is what turns this
 * runtime into callable tools now, and `target-tools.test.ts` covers that
 * mapping — including that `browser_click`/`browser_fill` are withheld
 * entirely under a non-destructive policy. `ToolResult` keeps the retired
 * adapter's shape so the assertions below read unchanged.
 */
const RUNTIME_METHOD_FOR_TOOL: Record<string, keyof BrowserRuntime> = {
  browser_open: 'open',
  browser_screenshot: 'screenshot',
  browser_click: 'click',
  browser_fill: 'fill',
  browser_request: 'request',
  inspect_layout: 'inspect',
  measure_performance: 'measure',
  inspect_usability: 'usability',
};

/**
 * The page-side functions the interaction inspection serialises, keyed by
 * identity so the ordered `events` log can name which one ran rather than
 * logging four indistinguishable `evaluate` entries.
 *
 * Identity rather than source text because the order of the first two is the
 * whole point of `resetFocusInPage`: swap them and an autofocused element has
 * its focused appearance recorded as its unfocused baseline, which is a report
 * saying focus is invisible on a page that draws it perfectly well.
 */
const USABILITY_EVALUATIONS = new Map<unknown, string>([
  [resetFocusInPage, ':resetFocus'],
  [measureUsabilityInPage, ':statics'],
  [settleAfterFocusInPage, ':settle'],
  [readFocusStopInPage, ':readStop'],
]);

function handlerFor(runtime: unknown, name: string): (args: Record<string, unknown>) => Promise<ToolResult> {
  if (runtime === null || runtime === undefined) throw new Error('browser runtime was not created');
  const method = RUNTIME_METHOD_FOR_TOOL[name];
  if (method === undefined) throw new Error(`${name} is not a browser tool`);
  const typed = runtime as BrowserRuntime;
  return async (args) => {
    // browser_screenshot's tool argument is `full_page`; the runtime's own
    // parameter is `fullPage`. The retired adapter did this rename, so the
    // test helper does it now — otherwise a full-page assertion would pass
    // while silently capturing the viewport.
    const call = name === 'browser_screenshot' ? { summary: args.summary, fullPage: args.full_page } : args;
    const outcome = await (typed[method] as (a: unknown) => Promise<{ text: string; isError: boolean }>)(call);
    return { content: [{ text: outcome.text }], ...(outcome.isError ? { isError: true } : {}) };
  };
}

/**
 * A stand-in for a Playwright page. Only the surface browser.ts actually uses,
 * so a change in what it calls shows up here as a missing method rather than
 * as a silently passing test against an over-permissive mock.
 */
function fakePage(options: {
  /**
   * Where the page says it is. A function for a page that moves under a
   * measurement: a redirect that fires part-way through a keyboard traversal
   * is a different fact about a run than one that fired before it began.
   */
  url?: string | (() => string);
  screenshot?: Buffer;
  counts?: Record<string, number>;
  title?: string;
  /**
   * What the page-side `fetch` reports back, or a thrown error for a page that
   * cannot evaluate at all. The serialised function comes through as well,
   * because one inspection sends four different ones into the same page and a
   * responder that could not tell them apart would answer the tab walk with
   * the static pass's numbers.
   */
  evaluate?: (payload: Record<string, unknown> | undefined, fn: unknown) => unknown;
  /** A page that will not close — the borrowed-context teardown must survive it. */
  closeRejects?: boolean;
  /** A navigation that fails, so an inspection has to report the viewport it could not measure. */
  gotoRejects?: boolean;
  /** One image per capture, in order — for a page that renders differently at each viewport. */
  screenshotSequence?: Buffer[];
  /**
   * How `page.context().newCDPSession()` behaves, which is how the cache is
   * cleared before a performance measurement. Absent means the method is not
   * there at all — the realistic default for a non-Chromium page, and the case
   * the measurement has to survive rather than refuse.
   */
  cdpCache?: 'ok' | 'rejects';
  /**
   * Which `keyboard.press` call rejects, 1-based — a browser that goes away
   * part-way through a traversal. The stops taken before it are a measurement;
   * the presses that never happened are not a tab order that ended.
   */
  keyPressFailsAt?: number;
} = {}) {
  const counts = options.counts ?? {};
  /**
   * The console listeners `PageConsoleLedger` attaches. A real page emits
   * these; the stub has to be driven, so the emitters come back with it.
   */
  const consoleHandlers: ((message: { type(): string; text(): string; location(): Record<string, unknown> }) => void)[] = [];
  const pageErrorHandlers: ((error: Error) => void)[] = [];
  const screenshotCalls: Record<string, unknown>[] = [];
  const evaluatePayloads: (Record<string, unknown> | undefined)[] = [];
  const keyPresses: string[] = [];
  const pageCloses = { count: 0 };
  const viewportSizes: { width: number; height: number }[] = [];
  const gotoUrls: string[] = [];
  const cdpCacheSends: string[] = [];
  const cdpDetaches = { count: 0 };
  /** One ordered log across the calls whose ORDER is load-bearing, not just their occurrence. */
  const events: string[] = [];
  const pageContext =
    options.cdpCache === undefined
      ? {}
      : {
          context: () => ({
            newCDPSession: () =>
              options.cdpCache === 'rejects'
                ? Promise.reject(new Error('CDP is not available on this browser'))
                : Promise.resolve({
                    send: (method: string) => {
                      cdpCacheSends.push(method);
                      events.push(`cdp:${method}`);
                      return Promise.resolve();
                    },
                    detach: () => {
                      cdpDetaches.count += 1;
                      return Promise.resolve();
                    },
                  }),
          }),
        };
  const page = {
    ...pageContext,
    close: vi.fn(() => {
      pageCloses.count += 1;
      return options.closeRejects === true ? Promise.reject(new Error('page already gone')) : Promise.resolve();
    }),
    // Playwright serialises the function and runs it in the page. The stub
    // never calls it — what matters on this side is the payload the runtime
    // built, and `page-request.test.ts` covers the function's own behaviour
    // against a stub `globalThis.fetch`.
    evaluate: vi.fn((fn: unknown, payload?: Record<string, unknown>) => {
      evaluatePayloads.push(payload);
      events.push(`evaluate${USABILITY_EVALUATIONS.get(fn) ?? ''}`);
      const responder = options.evaluate;
      if (responder === undefined) throw new Error('this page was not given an evaluate responder');
      return Promise.resolve(responder(payload, fn));
    }),
    keyboard: {
      // A real key press, not a `.focus()` call, for the reasons `walkTabOrder`
      // gives. Logged into `events` because a press is only a measurement in
      // relation to the read that follows it.
      press: vi.fn((key: string) => {
        keyPresses.push(key);
        events.push(`press:${key}`);
        return options.keyPressFailsAt === keyPresses.length
          ? Promise.reject(new Error('Target page, context or browser has been closed'))
          : Promise.resolve();
      }),
    },
    on: (event: string, handler: (arg: never) => void) => {
      if (event === 'console') consoleHandlers.push(handler as never);
      if (event === 'pageerror') pageErrorHandlers.push(handler as never);
    },
    url: () => {
      const at = options.url ?? `${BASE}/checkout`;
      return typeof at === 'string' ? at : at();
    },
    title: () => Promise.resolve(options.title ?? 'Checkout'),
    setDefaultTimeout: () => undefined,
    setViewportSize: vi.fn((size: { width: number; height: number }) => {
      viewportSizes.push(size);
      return Promise.resolve();
    }),
    waitForTimeout: vi.fn(() => Promise.resolve()),
    goto: vi.fn((url: string) => {
      gotoUrls.push(url);
      events.push(`goto:${url}`);
      return options.gotoRejects === true ? Promise.reject(new Error('net::ERR_CONNECTION_REFUSED')) : Promise.resolve({ status: () => 200 });
    }),
    click: vi.fn(() => Promise.resolve()),
    fill: vi.fn(() => Promise.resolve()),
    locator: (selector: string) => ({
      _selector: selector,
      count: () => Promise.resolve(counts[selector] ?? 0),
    }),
    screenshot: vi.fn((args: Record<string, unknown>) => {
      screenshotCalls.push(args);
      // `screenshotSequence` exists because the recorder is content-addressed:
      // two byte-identical captures are one artifact with one evidence_id, so
      // a test that wanted two distinct ids had to render two distinct images.
      const next = options.screenshotSequence?.[screenshotCalls.length - 1];
      return Promise.resolve(next ?? options.screenshot ?? Buffer.from('\x89PNG\r\n\x1a\nfake-image-bytes'));
    }),
  };
  return {
    page,
    screenshotCalls,
    evaluatePayloads,
    keyPresses,
    pageCloses,
    viewportSizes,
    gotoUrls,
    cdpCacheSends,
    cdpDetaches,
    events,
    emitConsole(type: string, text: string, location: Record<string, unknown> = {}) {
      for (const handler of consoleHandlers) handler({ type: () => type, text: () => text, location: () => location });
    },
    emitPageError(error: Error) {
      for (const handler of pageErrorHandlers) handler(error);
    },
  };
}

/**
 * A stand-in for a Playwright browser and its context.
 *
 * The context is explicit rather than implied by `newPage()` because that is
 * what the real code now creates: the context owns the cookie store and the
 * request routing the run's session is applied through, and a stub that only
 * offered `newPage` would let a regression in that wiring pass silently.
 */
function fakeBrowser(page: unknown, options: { cookies?: unknown[]; cdp?: 'ok' | 'rejects' } = {}) {
  const closed = { count: 0 };
  const addedCookies: unknown[][] = [];
  const cleared = { count: 0 };
  const routes: ((route: unknown) => unknown)[] = [];
  const cdpSends: { method: string; params?: unknown }[] = [];
  const initScripts: { fn: unknown; arg: unknown }[] = [];
  const contextClosed = { count: 0 };
  const contextsCreated = { count: 0 };
  let live: unknown[] = [];
  // `newCDPSession` is absent unless a test asks for it, and that is the
  // realistic default rather than a convenience: it is a Chromium-only method,
  // and the virtual authenticator must be optional everywhere it is missing.
  const cdp =
    options.cdp === undefined
      ? {}
      : {
          newCDPSession: () =>
            options.cdp === 'rejects'
              ? Promise.reject(new Error("'WebAuthn.enable' wasn't found"))
              : Promise.resolve({
                  send: (method: string, params?: unknown) => {
                    cdpSends.push({ method, params });
                    return Promise.resolve();
                  },
                }),
        };
  const context = {
    ...cdp,
    newPage: () => Promise.resolve(page),
    clearCookies: () => {
      cleared.count += 1;
      live = [];
      return Promise.resolve();
    },
    addCookies: (cookies: unknown[]) => {
      addedCookies.push(cookies);
      live = [...live, ...cookies];
      return Promise.resolve();
    },
    // `options.cookies` stands for what the *page* left in the context — a
    // login it performed, or a logout that removed one. Without it the context
    // reports back what was injected, which is what a real one does and what
    // keeps the outbound replace from looking like a deletion.
    cookies: () => Promise.resolve(options.cookies ?? live),
    route: (_pattern: string, handler: (route: unknown) => unknown) => {
      routes.push(handler);
      return Promise.resolve();
    },
    addInitScript: (fn: unknown, arg: unknown) => {
      initScripts.push({ fn, arg });
      return Promise.resolve();
    },
    close: () => {
      contextClosed.count += 1;
      return Promise.resolve();
    },
  };
  return {
    closed,
    addedCookies,
    cleared,
    routes,
    cdpSends,
    initScripts,
    contextClosed,
    contextsCreated,
    context,
    browser: {
      newContext: () => {
        contextsCreated.count += 1;
        return Promise.resolve(context);
      },
      close: () => {
        closed.count += 1;
        return Promise.resolve();
      },
    },
  };
}

function serverWith(
  page: unknown,
  overrides: {
    nonDestructiveOnly?: boolean;
    knownSecrets?: string[];
    recorder?: EvidenceRecorder;
    cdp?: 'ok' | 'rejects';
    pageRequestsPermitted?: boolean;
  } = {},
) {
  const knownSecrets = overrides.knownSecrets ?? [];
  // The recorder gets the same list the browser does, because pipeline.ts
  // builds both from one `config.knownSecrets` — a helper that seeded only one
  // of them would be testing a wiring that does not exist.
  const recorder = overrides.recorder ?? new EvidenceRecorder(knownSecrets);
  const { browser, closed, cdpSends } = fakeBrowser(page, { cdp: overrides.cdp });
  const built = createBrowserRuntime({
    baseUrl: BASE,
    nonDestructiveOnly: overrides.nonDestructiveOnly ?? false,
    ...(overrides.pageRequestsPermitted === undefined ? {} : { pageRequestsPermitted: overrides.pageRequestsPermitted }),
    recorder,
    knownSecrets,
    launch: () => Promise.resolve(browser as never),
  });
  if (built === null) throw new Error('expected a browser runtime for a reachable target');
  return { server: built, close: () => built.close(), recorder, closed, cdpSends };
}

describe('createBrowserRuntime', () => {
  it('is not offered when the target is unreachable', () => {
    // Same rule as the HTTP capture tool: a tool that can only ever error
    // teaches the model to stop calling it and fall back to something that
    // produces no evidence.
    expect(
      createBrowserRuntime({
        baseUrl: 'not-a-url',
        nonDestructiveOnly: false,
        recorder: new EvidenceRecorder([]),
        knownSecrets: [],
      }),
    ).toBeNull();
  });

  it('does not start a browser until a tool is actually called', () => {
    const launch = vi.fn();
    createBrowserRuntime({
      baseUrl: BASE,
      nonDestructiveOnly: false,
      recorder: new EvidenceRecorder([]),
      knownSecrets: [],
      launch: launch as never,
    });
    // Building the runtime must not cost a Chromium. Batches that are offered
    // the browser and never use it are the common case.
    expect(launch).not.toHaveBeenCalled();
  });
});

/**
 * The seam issue #178 is about. Every method here answers a dead browser with
 * a string for the model, which is correct for a tool and is where the trail
 * used to end — nothing structural said "this run never saw the product", so
 * `../pipeline.ts` could not tell a browser that failed on every call from a
 * batch that simply took no screenshots.
 */
describe('launchFailure — a browser that never rendered anything', () => {
  function runtimeWith(launch: () => Promise<unknown>) {
    const built = createBrowserRuntime({
      baseUrl: BASE,
      nonDestructiveOnly: false,
      recorder: new EvidenceRecorder([]),
      knownSecrets: [],
      launch: launch as never,
    });
    if (built === null) throw new Error('expected a browser runtime for a reachable target');
    return built;
  }

  it('is null before anything asks for a page', () => {
    // A browser nobody called has not failed. An API-only batch that is
    // offered the tools and never uses them must not degrade.
    expect(runtimeWith(() => Promise.reject(new Error('never reached'))).launchFailure()).toBeNull();
  });

  it('names the failure after a launch that could not start', async () => {
    const runtime = runtimeWith(() => Promise.reject(new Error('Executable doesn\'t exist at /usr/bin/chromium')));
    const result = await handlerFor(runtime, 'browser_screenshot')({ summary: 'Checkout' });

    // The model is still told, in the same words as before.
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('The browser could not be started');
    // And so is the phase.
    expect(runtime.launchFailure()).toContain("Executable doesn't exist");
  });

  it('names the failure when the browser dies after launching but before a page exists', async () => {
    // The shape run 923aa872 actually had: Crashpad refuses to start on a
    // read-only rootfs and Chromium is gone by `newContext`, which Playwright
    // reports as a closed target rather than as a launch error. Keying on
    // `launch()` alone would miss the exact fault this exists for.
    const runtime = runtimeWith(() =>
      Promise.resolve({
        newContext: () => Promise.reject(new Error('Target page, context or browser has been closed')),
        close: () => Promise.resolve(),
      }),
    );
    await handlerFor(runtime, 'browser_open')({ path: '/checkout' });

    expect(runtime.launchFailure()).toContain('Target page, context or browser has been closed');
  });

  it('stays null when the browser works and a single page fails to load', async () => {
    // A page that will not load is a finding about the product. A browser that
    // never started is a fact about the run. Conflating them would degrade a
    // phase for a 500 the run was there to find.
    const { page } = fakePage();
    page.goto = vi.fn(() => Promise.reject(new Error('net::ERR_CONNECTION_REFUSED')));
    const { browser } = fakeBrowser(page);
    const runtime = runtimeWith(() => Promise.resolve(browser));

    const result = await handlerFor(runtime, 'browser_open')({ path: '/checkout' });
    expect(result.isError).toBe(true);
    expect(runtime.launchFailure()).toBeNull();
  });

  it('stays null when a failed attempt is followed by one that works', async () => {
    // Over-degradation is the risk on the other side: a transient failure the
    // session recovered from must not leave the phase permanently amber.
    const { page } = fakePage();
    const { browser } = fakeBrowser(page);
    let attempts = 0;
    const runtime = runtimeWith(() => {
      attempts += 1;
      return attempts === 1 ? Promise.reject(new Error('spawn EAGAIN')) : Promise.resolve(browser);
    });

    await handlerFor(runtime, 'browser_open')({ path: '/checkout' });
    expect(runtime.launchFailure()).toContain('spawn EAGAIN');

    await handlerFor(runtime, 'browser_open')({ path: '/checkout' });
    expect(runtime.launchFailure()).toBeNull();
  });

  it('survives close(), because the phase reads it after the batch', async () => {
    const runtime = runtimeWith(() => Promise.reject(new Error('Executable doesn\'t exist')));
    await handlerFor(runtime, 'browser_screenshot')({ summary: 'Checkout' });
    await runtime.close();

    expect(runtime.launchFailure()).toContain("Executable doesn't exist");
  });
});

describe('confinement', () => {
  it('refuses a path that resolves outside the target', async () => {
    const { page } = fakePage();
    const { server } = serverWith(page);
    const result = await handlerFor(server, 'browser_open')({ path: 'http://evil.example.com/steal' });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('does not resolve inside the target');
    expect(page.goto).not.toHaveBeenCalled();
  });

  // goto only ever receives a same-origin URL, but a page can redirect or
  // script its own navigation. The origin that matters for a capture is the
  // one that produced the pixels, so it is re-checked at capture time.
  it('refuses to photograph a page that has navigated off the target', async () => {
    const { page, screenshotCalls } = fakePage({ url: 'https://evil.example.com/phish' });
    const { server, recorder } = serverWith(page);

    const result = await handlerFor(server, 'browser_screenshot')({ summary: 'anything' });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('outside the target under test');
    expect(screenshotCalls).toHaveLength(0);
    expect(recorder.all()).toHaveLength(0);
  });
});

describe('non-destructive runs', () => {
  it('does not even offer the interacting tools', () => {
    const { page } = fakePage();
    const { server } = serverWith(page, { nonDestructiveOnly: true });

    // A refusal the model cannot call is better than one it can: an unoffered
    // tool costs no turn and produces no error to reason around. This is the
    // runtime's half of that contract; `target-tools.test.ts` asserts the
    // other half — that `browser_click`/`browser_fill` are then absent from
    // the tool list the model actually sees.
    expect(server.interactionsPermitted).toBe(false);
  });

  it('still allows navigating and capturing', async () => {
    const { page, screenshotCalls } = fakePage();
    const { server, recorder } = serverWith(page, { nonDestructiveOnly: true });

    await handlerFor(server, 'browser_open')({ path: '/checkout' });
    const result = await handlerFor(server, 'browser_screenshot')({ summary: 'Checkout page' });

    expect(result.isError).toBeUndefined();
    expect(screenshotCalls).toHaveLength(1);
    expect(recorder.all()).toHaveLength(1);
  });
});

/**
 * Every case here is about one failure mode: a passkey capability reported
 * blocked because *this runner* had no authenticator, which is a platform
 * defect wearing a finding's clothes. The product under test never gets to run
 * its own code — `navigator.credentials.create()` rejects first.
 */
describe('passkey support', () => {
  it('attaches a virtual platform authenticator to the page', async () => {
    const { page } = fakePage();
    const { server, cdpSends } = serverWith(page, { cdp: 'ok' });

    await handlerFor(server, 'browser_open')({ path: '/account/security' });

    expect(cdpSends.map((call) => call.method)).toEqual(['WebAuthn.enable', 'WebAuthn.addVirtualAuthenticator']);
    const added = cdpSends[1]?.params as { options: Record<string, unknown> };
    // Asserted field by field rather than as a blob, because each one is the
    // difference between a flow that completes unattended and one that hangs:
    // 'internal' is what makes it a *platform* authenticator the product will
    // offer at all, hasResidentKey is what usernameless sign-in needs, and the
    // last three are what stand in for a human touching a sensor.
    expect(added.options).toMatchObject({
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    });
  });

  it('attaches nothing under a non-destructive policy', async () => {
    const { page } = fakePage();
    const { server, cdpSends } = serverWith(page, { cdp: 'ok', nonDestructiveOnly: true });

    await handlerFor(server, 'browser_open')({ path: '/account/security' });

    // There is no click or fill to drive a registration form with, so an
    // authenticator would buy nothing — and a credential store is state this
    // run has no business creating on the target.
    expect(cdpSends).toHaveLength(0);
  });

  it('opens the page normally when the context has no CDP at all', async () => {
    const { page } = fakePage();
    // The default stub — and a Firefox or WebKit context — has no
    // `newCDPSession`. Reaching for it must not cost the navigation.
    const { server } = serverWith(page);

    const result = await handlerFor(server, 'browser_open')({ path: '/account/security' });

    expect(result.isError).toBeUndefined();
    expect(page.goto).toHaveBeenCalled();
  });

  it('opens the page normally when the WebAuthn domain is unavailable', async () => {
    const { page } = fakePage();
    const { server } = serverWith(page, { cdp: 'rejects' });

    const result = await handlerFor(server, 'browser_open')({ path: '/account/security' });

    // An older Chromium without the domain leaves the run exactly as capable
    // as every run before this change — not broken.
    expect(result.isError).toBeUndefined();
    expect(page.goto).toHaveBeenCalled();
  });

  it('tells the model passkeys are testable, and only where they are', () => {
    const { page } = fakePage();
    const { server } = serverWith(page);
    const { server: readOnly } = serverWith(page, { nonDestructiveOnly: true });

    expect(server.instructions).toContain('virtual platform authenticator');
    expect(server.instructions).toContain('rather than reporting them blocked');
    // Saying it under a policy that withholds click/fill would be an
    // instruction to attempt something the model has no tool for.
    expect(readOnly.instructions).not.toContain('virtual platform authenticator');
  });
});

describe('screenshot capture', () => {
  it('records the real bytes and returns an id a finding can cite', async () => {
    const bytes = Buffer.from('\x89PNG\r\n\x1a\nreal-render');
    const { page } = fakePage({ screenshot: bytes });
    const { server, recorder } = serverWith(page);

    const result = await handlerFor(server, 'browser_screenshot')({ summary: 'Checkout with promo applied' });

    const [captured] = recorder.all();
    expect(captured).toBeDefined();
    expect(captured?.kind).toBe('screenshot');
    expect(captured?.content_type).toBe('image/png');
    expect(captured?.encoding).toBe('base64');
    // size_bytes and sha256 describe the decoded image, not its transport
    // encoding — otherwise a reader hashing the PNG they were served would
    // get a different answer than the digest displayed beside it.
    expect(captured?.size_bytes).toBe(bytes.byteLength);
    expect(Buffer.from(captured?.body ?? '', 'base64')).toEqual(bytes);

    expect(result.content[0]?.text).toContain(`evidence_id: ${captured?.evidence_id ?? ''}`);
  });

  it('records the page it actually rendered, and claims no method or status for it', async () => {
    const { page } = fakePage({ url: `${BASE}/checkout?step=2` });
    const { server, recorder } = serverWith(page);

    await handlerFor(server, 'browser_screenshot')({ summary: 'Checkout' });

    // A screenshot is of a rendered page. The navigation that produced it may
    // have been several redirects and interactions ago, so a method and status
    // would be precision this does not have.
    expect(recorder.all()[0]?.call).toEqual({ path: '/checkout' });
  });

  it('refuses an oversized capture instead of truncating it', async () => {
    // Half a PNG is not a smaller screenshot, it is a corrupt file — and one
    // the control plane would reject on digest *after* a finding had cited it.
    const { page } = fakePage({ screenshot: Buffer.alloc(2 * 1024 * 1024) });
    const { server, recorder } = serverWith(page);

    const result = await handlerFor(server, 'browser_screenshot')({ summary: 'Huge page', full_page: true });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('artifact ceiling');
    expect(recorder.all()).toHaveLength(0);
  });

  it('collapses two identical captures to one artifact', async () => {
    const { page } = fakePage({ screenshot: Buffer.from('\x89PNG\r\n\x1a\nsame') });
    const { server, recorder } = serverWith(page);
    const screenshot = handlerFor(server, 'browser_screenshot');

    await screenshot({ summary: 'First look' });
    await screenshot({ summary: 'Second look' });

    // Content-addressed: photographing an unchanged page twice while
    // reproducing a defect should not store it twice.
    expect(recorder.all()).toHaveLength(1);
  });
});

describe('secrets rendered into a screenshot', () => {
  const SECRET = 'sk-live-9f2c4b7e1a3d';

  it('masks the elements displaying an injected credential before encoding', async () => {
    const { page, screenshotCalls } = fakePage({
      counts: { [`:text-is(${JSON.stringify(SECRET)})`]: 1, [`input[value=${JSON.stringify(SECRET)}]`]: 1 },
    });
    const { server } = serverWith(page, { knownSecrets: [SECRET] });

    const result = await handlerFor(server, 'browser_screenshot')({ summary: 'Settings page' });

    // Masking is passed to Playwright, which paints over the elements before
    // the image is encoded — the secret is absent from the PNG rather than
    // removed from it afterwards, which for pixels is not possible.
    const call = screenshotCalls[0];
    expect((call?.mask as unknown[]).length).toBe(2);
    expect(call?.maskColor).toBe('#000000');
    expect(result.content[0]?.text).toContain('were masked before capture');
  });

  it('does not mask when the secret is nowhere on the page', async () => {
    const { page, screenshotCalls } = fakePage();
    const { server } = serverWith(page, { knownSecrets: [SECRET] });

    await handlerFor(server, 'browser_screenshot')({ summary: 'A page with no credentials on it' });

    // A mask over nothing is not free: it is a black box in the middle of an
    // otherwise honest screenshot.
    expect((screenshotCalls[0]?.mask as unknown[]).length).toBe(0);
  });

  it('scrubs a secret quoted in the summary, which is text and can be', async () => {
    const { page } = fakePage();
    const { server, recorder } = serverWith(page, { knownSecrets: [SECRET] });

    await handlerFor(server, 'browser_screenshot')({ summary: `Session for token ${SECRET}` });

    expect(recorder.all()[0]?.summary).not.toContain(SECRET);
    expect(recorder.all()[0]?.summary).toContain('[REDACTED]');
  });

  // A short "secret" matched against page text hits half the document, and a
  // screenshot that is mostly black boxes is not evidence.
  it('ignores secrets too short to match meaningfully', async () => {
    const { page, screenshotCalls } = fakePage({
      counts: { ':text-is("dev")': 40 },
    });
    const { server } = serverWith(page, { knownSecrets: ['dev'] });

    await handlerFor(server, 'browser_screenshot')({ summary: 'A page' });

    expect((screenshotCalls[0]?.mask as unknown[]).length).toBe(0);
  });
});

describe('maskLocatorsFor', () => {
  it('reaches both rendered text and input values', async () => {
    // No single selector covers both: a value in an <input> is an attribute,
    // not text content, and a credential shows up either way depending on
    // whether the page displays it or pre-fills it.
    const secret = 'bearer-abcdef123456';
    const seen: string[] = [];
    const page = {
      locator: (selector: string) => {
        seen.push(selector);
        return { count: () => Promise.resolve(1) };
      },
    };

    const masks = await maskLocatorsFor(page as never, [secret]);

    expect(masks).toHaveLength(2);
    expect(seen).toEqual([`:text-is(${JSON.stringify(secret)})`, `input[value=${JSON.stringify(secret)}]`]);
  });
});

describe('teardown', () => {
  it('closes a browser it started', async () => {
    const { page } = fakePage();
    const { server, close, closed } = serverWith(page);

    await handlerFor(server, 'browser_open')({ path: '/checkout' });
    await close();

    expect(closed.count).toBe(1);
  });

  it('is a no-op when no browser was ever started', async () => {
    const { page } = fakePage();
    const { close, closed } = serverWith(page);

    await close();

    expect(closed.count).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Chromium resolution
//
// The runner image ships Alpine's chromium and skips Playwright's bundled
// download, so `executablePath` is not a preference — it is the only browser
// present. When it was wrong, Playwright reported its *own* missing bundle
// ("run npx playwright install"), which is the same message you get when the
// browser was never installed at all: a run against a real web product lost
// every screenshot and every JavaScript-rendered observation, and the reason
// it gave pointed at the wrong thing.
// ---------------------------------------------------------------------------

describe('resolveChromiumPath', () => {
  const onlyExisting =
    (...present: string[]) =>
    (path: string) =>
      present.includes(path);

  it('prefers an explicitly configured path that exists', () => {
    expect(
      resolveChromiumPath({ PLAYWRIGHT_CHROMIUM_PATH: '/opt/custom/chrome' }, onlyExisting('/opt/custom/chrome')),
    ).toBe('/opt/custom/chrome');
  });

  // Passing a path to nothing makes Playwright complain about a missing
  // download, sending the reader after the wrong problem entirely.
  it('ignores a configured path that does not exist, falling back to one that does', () => {
    expect(
      resolveChromiumPath({ PLAYWRIGHT_CHROMIUM_PATH: '/usr/bin/chromium-browser' }, onlyExisting('/usr/bin/chromium')),
    ).toBe('/usr/bin/chromium');
  });

  it('finds the browser with no configuration at all', () => {
    expect(resolveChromiumPath({}, onlyExisting('/usr/bin/chromium'))).toBe('/usr/bin/chromium');
  });

  // Alpine has moved this binary between the two names across releases; the
  // image must keep working across that rename without an env-var change.
  it('accepts either Alpine spelling of the binary', () => {
    expect(resolveChromiumPath({}, onlyExisting('/usr/bin/chromium-browser'))).toBe('/usr/bin/chromium-browser');
  });

  it('returns undefined when nothing is installed, letting Playwright speak for itself', () => {
    expect(resolveChromiumPath({}, () => false)).toBeUndefined();
  });

  it('treats an empty configured path as unset rather than as a path', () => {
    expect(resolveChromiumPath({ PLAYWRIGHT_CHROMIUM_PATH: '' }, onlyExisting('/usr/bin/chromium'))).toBe(
      '/usr/bin/chromium',
    );
  });
});

// ---------------------------------------------------------------------------
// The options the deployed runner launches with. Every other test in this file
// injects `config.launch`, so these are the one thing no test touched — and
// they were wrong in production for two runs running.
// ---------------------------------------------------------------------------

describe('defaultLaunchOptions', () => {
  // The regression: the production pod mounts one writable path, /tmp, and
  // Chromium puts its Crashpad database under XDG_CONFIG_HOME ($HOME/.config
  // by default). With $HOME read-only, chrome_crashpad_handler is spawned
  // without --database, refuses to start, and takes the browser down on
  // SIGTRAP before any page exists. Every screenshot and both JS-rendered
  // dimensions are lost, and the run still reports a grade.
  it('points the Crashpad database somewhere writable', () => {
    const { env } = defaultLaunchOptions({ HOME: '/home/node' }, '/tmp');
    expect(env.XDG_CONFIG_HOME).toBe('/tmp/chromium-config');
  });

  // os.tmpdir() is the emptyDir the deployment actually mounts; hard-coding
  // "/tmp" here would pass on Linux and strand every developer on a machine
  // that puts its temp directory elsewhere.
  it('derives that directory from the temp dir rather than assuming /tmp', () => {
    const { env } = defaultLaunchOptions({}, '/var/folders/xy/T');
    expect(env.XDG_CONFIG_HOME).toBe('/var/folders/xy/T/chromium-config');
  });

  // Playwright's `env` replaces the browser's environment wholesale rather
  // than merging into it, so dropping a variable here silently unconfigures
  // the browser process.
  it('keeps the rest of the environment instead of replacing it', () => {
    const { env } = defaultLaunchOptions({ PATH: '/usr/bin', LANG: 'C.UTF-8' }, '/tmp');
    expect(env.PATH).toBe('/usr/bin');
    expect(env.LANG).toBe('C.UTF-8');
  });

  // An operator-supplied browser path has to survive the extraction; this is
  // the seam resolveChromiumPath's whole test block exists to protect.
  it('still honours a configured chromium path', () => {
    const configured = defaultLaunchOptions({ PLAYWRIGHT_CHROMIUM_PATH: '/usr/bin/chromium' }, '/tmp');
    // Only asserts the variable is consulted — whether the file exists is
    // resolveChromiumPath's business and is covered above.
    expect(configured).toHaveProperty('executablePath');
  });

  // Both flags are load-bearing under the production securityContext: the pod
  // drops every capability the sandbox needs, and Kubernetes gives /dev/shm
  // 64MiB, which Chromium exhausts mid-render.
  it('keeps the flags the locked-down pod needs', () => {
    expect(defaultLaunchOptions({}, '/tmp').args).toEqual(['--no-sandbox', '--disable-dev-shm-usage']);
  });

  // Correct options nothing passes to Chromium would fail exactly the way the
  // wrong options did. Every other test here injects `config.launch` and so
  // never reaches the real closure — the one line that was actually broken in
  // production. This drives it, with Playwright mocked so no browser starts.
  it('is what the real launch path actually hands Playwright', async () => {
    const browser = fakeBrowser(fakePage().page).browser;
    const launch = vi.fn((_options: unknown) => Promise.resolve(browser));
    playwrightMock.chromium.launch = launch as never;

    // No `launch` override: this is the deployed code path.
    const built = createBrowserRuntime({
      baseUrl: BASE,
      nonDestructiveOnly: false,
      recorder: new EvidenceRecorder([]),
      knownSecrets: [],
    });
    if (built === null) throw new Error('expected a browser runtime for a reachable target');
    await handlerFor(built, 'browser_open')({ path: '/' });

    expect(launch).toHaveBeenCalledTimes(1);
    const [firstCall] = launch.mock.calls;
    if (firstCall === undefined) throw new Error('the deployed launch closure never ran');
    const passed = firstCall[0] as { env: NodeJS.ProcessEnv; args: string[] };
    // The assertion that matters: the crash-database directory reaches
    // Chromium, rather than being computed and dropped on the floor.
    expect(passed.env.XDG_CONFIG_HOME).toBe(defaultLaunchOptions().env.XDG_CONFIG_HOME);
    expect(passed.args).toEqual(defaultLaunchOptions().args);
  });
});

/**
 * The browser as an authenticated client.
 *
 * The gap this closes had the worst possible shape: `browser_open` reported
 * success — it *did* open a page — while every capability behind the login
 * came back blocked, because Chromium ran with an empty cookie store and no
 * Authorization header. A run could log in over HTTP and still photograph a
 * login screen, and a login screen rendered where a dashboard was expected
 * reads as a product defect rather than as our own client arriving anonymous.
 */
describe('session propagation', () => {
  function runtimeWith(options: {
    store?: TargetSessionStore;
    session?: { authorization: () => Promise<string> };
    pageUrl?: string;
    contextCookies?: unknown[];
  }) {
    const { page } = fakePage(options.pageUrl === undefined ? {} : { url: options.pageUrl });
    const fake = fakeBrowser(page, options.contextCookies === undefined ? {} : { cookies: options.contextCookies });
    const runtime = createBrowserRuntime({
      baseUrl: BASE,
      nonDestructiveOnly: false,
      recorder: new EvidenceRecorder([]),
      knownSecrets: [],
      ...(options.store === undefined ? {} : { sessionStore: options.store }),
      ...(options.session === undefined ? {} : { session: options.session }),
      launch: () => Promise.resolve(fake.browser as never),
    });
    if (runtime === null) throw new Error('expected a browser runtime for a reachable target');
    return { runtime, page, ...fake };
  }

  it('loads the run cookies into the browser context before navigating', async () => {
    const store = new TargetSessionStore();
    store.capture(new Headers({ 'set-cookie': 'sid=abc123; Path=/' }), new URL(`${BASE}/login`));
    const { runtime, addedCookies } = runtimeWith({ store });

    await runtime.open({ path: '/dashboard' });

    expect(addedCookies.flat()).toContainEqual(expect.objectContaining({ name: 'sid', value: 'abc123' }));
  });

  it('clears the context before loading the jar, so a logout cannot be undone', async () => {
    // Found by re-recording the Gemini fixture: a run that logged out over
    // http_request stayed signed in *in the browser*, because the context kept
    // the cookie the jar had already dropped. `browser_open` then rendered a
    // signed-in product for a run the server considered anonymous, and the
    // model reported log-in as untestable — it could not reach a signed-out
    // application at all. Clearing first is what propagates the deletion.
    const store = new TargetSessionStore();
    const { runtime, cleared, addedCookies } = runtimeWith({ store });

    await runtime.open({ path: '/notes' });

    // Twice: once when the context is built, once on the navigation itself.
    // The navigation is the one that matters — it is where a jar emptied by a
    // logout has to overwrite what Chromium is still holding.
    expect(cleared.count).toBe(2);
    expect(addedCookies.flat()).toEqual([]);
  });

  it('drops a cookie the page cleared instead of resurrecting it', async () => {
    // The same deletion arriving from the other side: the model clicks "Log
    // out" in the page, Chromium drops the cookie, and a merge-on-the-way-out
    // would keep the dead value in the jar and re-inject it on the next
    // navigation.
    const store = new TargetSessionStore();
    store.capture(new Headers({ 'set-cookie': 'sid=abc123; Path=/' }), new URL(`${BASE}/login`));
    const { runtime } = runtimeWith({ store, contextCookies: [] });

    await runtime.open({ path: '/notes' });

    expect(store.size).toBe(0);
    expect(store.cookieHeaderFor(new URL(`${BASE}/notes`))).toBeUndefined();
  });

  it('picks up a login that happened after the browser was already started', async () => {
    // The ordinary sequence: the model opens a public page, then logs in over
    // http_request, then opens a private one. A context prepared once at launch
    // would still be anonymous for that third call.
    const store = new TargetSessionStore();
    const { runtime, addedCookies } = runtimeWith({ store });

    await runtime.open({ path: '/' });
    store.capture(new Headers({ 'set-cookie': 'sid=late; Path=/' }), new URL(`${BASE}/login`));
    await runtime.open({ path: '/dashboard' });

    expect(addedCookies.flat()).toContainEqual(expect.objectContaining({ name: 'sid', value: 'late' }));
  });

  it('takes a cookie the page itself acquired back into the shared jar', async () => {
    const store = new TargetSessionStore();
    const { runtime } = runtimeWith({
      store,
      contextCookies: [
        { name: 'sid', value: 'from-the-page', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' },
      ],
    });

    await runtime.open({ path: '/login' });

    expect(store.cookieHeaderFor(new URL(`${BASE}/notes`))).toBe('sid=from-the-page');
  });

  it('tells the model whether this browser is carrying a session', async () => {
    const store = new TargetSessionStore();
    store.capture(new Headers({ 'set-cookie': 'sid=abc; Path=/' }), new URL(`${BASE}/login`));

    const authenticated = await runtimeWith({ store }).runtime.open({ path: '/dashboard' });
    const anonymous = await runtimeWith({}).runtime.open({ path: '/dashboard' });

    expect(authenticated.text).toContain("carries the run's authenticated session");
    expect(anonymous.text).toContain('holds no session');
  });

  it('sends the bearer token to the target and to nowhere else', async () => {
    // A page pulls fonts, scripts and analytics from origins that are not the
    // target. `extraHTTPHeaders` would have shipped a live session token to
    // every one of them, so the token is attached per request behind the same
    // origin allowlist that governs navigation.
    const { runtime, routes } = runtimeWith({ session: { authorization: () => Promise.resolve('Bearer live-token') } });
    await runtime.open({ path: '/dashboard' });

    const continued: (Record<string, unknown> | undefined)[] = [];
    const routeFor = (url: string) => ({
      request: () => ({ url: () => url, allHeaders: () => Promise.resolve({ accept: '*/*' }) }),
      continue: (options?: Record<string, unknown>) => {
        continued.push(options);
        return Promise.resolve();
      },
    });

    const handler = routes[0];
    expect(handler).toBeDefined();
    await handler!(routeFor(`${BASE}/api/notes`));
    await handler!(routeFor('https://cdn.example.net/analytics.js'));

    expect((continued[0]?.headers as Record<string, string>).authorization).toBe('Bearer live-token');
    expect(continued[1]).toBeUndefined();
  });

  it('aborts off-origin navigations and private-network subresources', async () => {
    const { runtime, routes } = runtimeWith({ session: { authorization: () => Promise.resolve('Bearer live-token') } });
    await runtime.open({ path: '/dashboard' });

    const continued: string[] = [];
    const aborted: Array<{ url: string; code: string | undefined }> = [];
    const routeFor = (url: string, navigation = false) => ({
      request: () => ({
        url: () => url,
        allHeaders: () => Promise.resolve({ accept: '*/*' }),
        isNavigationRequest: () => navigation,
      }),
      continue: () => {
        continued.push(url);
        return Promise.resolve();
      },
      abort: (code?: string) => {
        aborted.push({ url, code });
        return Promise.resolve();
      },
    });

    const handler = routes[0];
    expect(handler).toBeDefined();
    await handler!(routeFor('https://evil.example.com/steal', true));
    await handler!(routeFor('http://169.254.169.254/latest/meta-data/'));
    await handler!(routeFor('https://cdn.example.net/app.js'));

    expect(aborted).toEqual([
      { url: 'https://evil.example.com/steal', code: 'blockedbyclient' },
      { url: 'http://169.254.169.254/latest/meta-data/', code: 'blockedbyclient' },
    ]);
    expect(continued).toEqual(['https://cdn.example.net/app.js']);
  });

  it('leaves an Authorization header the page set itself alone', async () => {
    const { runtime, routes } = runtimeWith({ session: { authorization: () => Promise.resolve('Bearer live-token') } });
    await runtime.open({ path: '/dashboard' });

    const continued: (Record<string, unknown> | undefined)[] = [];
    await routes[0]!({
      request: () => ({ url: () => `${BASE}/api/notes`, allHeaders: () => Promise.resolve({ authorization: 'Bearer forged' }) }),
      continue: (options?: Record<string, unknown>) => {
        continued.push(options);
        return Promise.resolve();
      },
    });

    // An app testing its own auth must be able to send a bad token and see it
    // rejected; overwriting it would make every negative case pass.
    expect(continued[0]).toBeUndefined();
  });

  it('registers no routing at all when the run holds no bearer session', async () => {
    const { runtime, routes } = runtimeWith({});
    await runtime.open({ path: '/' });
    expect(routes).toHaveLength(0);
  });
});

/**
 * The page half of carrying a minted identity across batches (ADR 0044).
 *
 * This function is the only part of the seeding that runs inside the target's
 * document, and it is the part with the two guards — so it is the part worth
 * asserting. Both guards were prose in a doc comment and nothing else until
 * these tests: nothing failed if either was deleted.
 */
describe('seedAbsentOriginStorage', () => {
  function fakeScope(origin: string, initial: Record<string, string> = {}) {
    const store = new Map(Object.entries(initial));
    return {
      store,
      scope: {
        location: { origin },
        localStorage: {
          getItem: (key: string): string | null => store.get(key) ?? null,
          setItem: (key: string, value: string): void => {
            store.set(key, value);
          },
        },
      },
    };
  }

  const IDENTITY = [
    { origin: 'https://app.example.dev', localStorage: [{ name: 'example-app.device.sk', value: 'a1b2c3' }] },
  ];

  it('writes the captured identity into a page on the origin it was minted on', () => {
    const { store, scope } = fakeScope('https://app.example.dev');
    seedAbsentOriginStorage(IDENTITY, scope);
    expect(store.get('example-app.device.sk')).toBe('a1b2c3');
  });

  // The origin check. Every frame runs this, and a cross-origin write throws
  // SecurityError — so a page embedding any third-party iframe would take an
  // exception on every navigation if this wrote unconditionally.
  it('writes nothing in a frame on a different origin', () => {
    const { store, scope } = fakeScope('https://ads.example.com');
    seedAbsentOriginStorage(IDENTITY, scope);
    expect(store.size).toBe(0);
  });

  // The absent-only write, and the reason it is not merely an optimisation:
  // this runs before every navigation, so re-asserting the captured value
  // would revert whatever the product legitimately wrote — a rotated key, a
  // cleared session — and the run could never observe the product changing
  // its own state.
  it('leaves a key the app has since written for itself', () => {
    const { store, scope } = fakeScope('https://app.example.dev', { 'example-app.device.sk': 'rotated' });
    seedAbsentOriginStorage(IDENTITY, scope);
    expect(store.get('example-app.device.sk')).toBe('rotated');
  });

  it('still seeds the keys the app has not written while leaving the ones it has', () => {
    const { store, scope } = fakeScope('https://app.example.dev', { 'example-app.device.sk': 'rotated' });
    seedAbsentOriginStorage(
      [
        {
          origin: 'https://app.example.dev',
          localStorage: [
            { name: 'example-app.device.sk', value: 'a1b2c3' },
            { name: 'example-app.device.id', value: 'device-00ff' },
          ],
        },
      ],
      scope,
    );
    expect(store.get('example-app.device.sk')).toBe('rotated');
    expect(store.get('example-app.device.id')).toBe('device-00ff');
  });

  it('seeds only the matching origin when the run carries several', () => {
    const { store, scope } = fakeScope('https://app.example.dev');
    seedAbsentOriginStorage(
      [
        { origin: 'https://other.example.com', localStorage: [{ name: 'other', value: 'no' }] },
        ...IDENTITY,
      ],
      scope,
    );
    expect(store.get('example-app.device.sk')).toBe('a1b2c3');
    expect(store.has('other')).toBe(false);
  });

  // Storage can be unavailable outright — an opaque origin, a sandboxed frame,
  // storage disabled by policy. A navigation must not fail over it.
  it('swallows a storage access that throws rather than failing the navigation', () => {
    const scope = {
      location: { origin: 'https://app.example.dev' },
      localStorage: {
        getItem: (): string | null => {
          throw new Error('SecurityError: access denied');
        },
        setItem: (): void => {},
      },
    };
    expect(() => {
      seedAbsentOriginStorage(IDENTITY, scope);
    }).not.toThrow();
  });

  // Playwright serializes this function and evaluates it in the page, so a
  // reference to anything outside it — an import, a module-scope helper, a
  // coverage counter — would become a ReferenceError at navigation time in
  // production, where no test can see it.
  it('is self-contained enough for Playwright to serialize', () => {
    const source = seedAbsentOriginStorage.toString();
    expect(source.startsWith('function seedAbsentOriginStorage(')).toBe(true);
    expect(source).not.toContain('import');
    expect(source).not.toContain('require(');
  });
});

describe('browser_request — issuing a request from inside the page', () => {
  const answered = (over: Partial<Record<string, unknown>> = {}) => () => ({
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'application/json' },
    body: '{"messages":[]}',
    truncated: false,
    ...over,
  });

  it('is refused when the run did not enable it', async () => {
    // The gate is enforced in the runtime, not only by withholding the tool
    // declaration — an adapter that declares it anyway must not be able to
    // talk past a policy the phase set.
    const { page } = fakePage({ evaluate: answered() });
    const { server, close } = serverWith(page);
    const result = await handlerFor(server, 'browser_request')({ method: 'GET', path: '/v1/fetch' });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('not enabled for this run');
    expect(page.evaluate).not.toHaveBeenCalled();
    await close();
  });

  it('refuses a mutating method under a non-destructive policy', async () => {
    const { page } = fakePage({ evaluate: answered() });
    const { server, close } = serverWith(page, { pageRequestsPermitted: true, nonDestructiveOnly: true });
    const result = await handlerFor(server, 'browser_request')({ method: 'POST', path: '/v1/fetch' });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('non-destructive policy');
    expect(page.evaluate).not.toHaveBeenCalled();
    await close();
  });

  it('refuses a path outside the target', async () => {
    const { page } = fakePage({ evaluate: answered() });
    const { server, close } = serverWith(page, { pageRequestsPermitted: true });
    const result = await handlerFor(server, 'browser_request')({
      method: 'GET',
      path: 'https://evil.example.test/steal',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('does not resolve inside the target');
    expect(page.evaluate).not.toHaveBeenCalled();
    await close();
  });

  it('refuses to run from a blank page, because a blank page carries no identity', async () => {
    const { page } = fakePage({ url: 'about:blank', evaluate: answered() });
    const { server, close } = serverWith(page, { pageRequestsPermitted: true });
    const result = await handlerFor(server, 'browser_request')({ method: 'GET', path: '/v1/fetch' });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('browser_open');
    expect(page.evaluate).not.toHaveBeenCalled();
    await close();
  });

  it('captures the exchange as evidence and returns its id', async () => {
    const { page } = fakePage({ evaluate: answered() });
    const { server, close, recorder } = serverWith(page, { pageRequestsPermitted: true });
    const result = await handlerFor(server, 'browser_request')({ method: 'GET', path: '/v1/fetch' });

    expect(result.isError).toBeUndefined();
    const [artifact] = recorder.all();
    expect(artifact?.kind).toBe('api_response');
    expect(result.content[0]?.text).toContain(`evidence_id: ${artifact?.evidence_id ?? ''}`);
    expect(artifact?.summary).toContain(`issued from ${BASE}`);
    await close();
  });

  it('does not claim the request was authenticated, because the page decided that and this process never saw it', async () => {
    const { page } = fakePage({ evaluate: answered() });
    const { server, close, recorder } = serverWith(page, { pageRequestsPermitted: true });
    await handlerFor(server, 'browser_request')({ method: 'GET', path: '/v1/fetch' });

    expect(recorder.all()[0]?.call?.authenticated).toBeUndefined();
    expect(recorder.all()[0]?.call?.status).toBe(200);
    await close();
  });

  it('passes the method, headers and body into the page', async () => {
    const { page, evaluatePayloads } = fakePage({ evaluate: answered({ status: 201 }) });
    const { server, close } = serverWith(page, { pageRequestsPermitted: true });
    await handlerFor(server, 'browser_request')({
      method: 'post',
      path: '/v1/messages',
      headers: { 'x-trace': 'abc' },
      body: '{"to":"device-1"}',
    });

    expect(evaluatePayloads[0]?.method).toBe('POST');
    expect(evaluatePayloads[0]?.headers).toEqual({ 'x-trace': 'abc' });
    expect(evaluatePayloads[0]?.body).toBe('{"to":"device-1"}');
    await close();
  });

  it('does not send a body on a method that has none', async () => {
    const { page, evaluatePayloads } = fakePage({ evaluate: answered() });
    const { server, close } = serverWith(page, { pageRequestsPermitted: true });
    await handlerFor(server, 'browser_request')({ method: 'GET', path: '/v1/fetch', body: 'ignored' });

    expect(evaluatePayloads[0]?.body).toBeUndefined();
    await close();
  });

  it('witnesses the endpoint it reached', async () => {
    const { page } = fakePage({ evaluate: answered() });
    const { server, close } = serverWith(page, { pageRequestsPermitted: true });
    await handlerFor(server, 'browser_request')({ method: 'GET', path: '/v1/fetch' });

    expect(server.reachWitness().has(BASE, '/v1/fetch')).toBe(true);
    await close();
  });

  it('does not witness a 401, and tells the model to block rather than file a finding', async () => {
    const { page } = fakePage({ evaluate: answered({ status: 401, statusText: 'Unauthorized', body: '' }) });
    const { server, close } = serverWith(page, { pageRequestsPermitted: true });
    const result = await handlerFor(server, 'browser_request')({ method: 'GET', path: '/v1/fetch' });

    expect(server.reachWitness().has(BASE, '/v1/fetch')).toBe(false);
    expect(result.content[0]?.text).toContain('BLOCKED:');
    // Still captured: the refusal is a real exchange and the evidence of why
    // the capability was blocked.
    expect(result.content[0]?.text).toContain('evidence_id: ');
    await close();
  });

  it('witnesses a 500 and says the defect is the product\'s', async () => {
    const { page } = fakePage({ evaluate: answered({ status: 500, statusText: 'Internal Server Error' }) });
    const { server, close } = serverWith(page, { pageRequestsPermitted: true });
    const result = await handlerFor(server, 'browser_request')({ method: 'GET', path: '/v1/fetch' });

    expect(server.reachWitness().has(BASE, '/v1/fetch')).toBe(true);
    expect(result.content[0]?.text).toContain('may be reported as a finding');
    await close();
  });

  it('reports a transport failure as this platform\'s, records nothing, and witnesses nothing', async () => {
    const { page } = fakePage({
      evaluate: () => ({ status: 0, statusText: '', headers: {}, body: '', truncated: false, error: 'Failed to fetch' }),
    });
    const { server, close, recorder } = serverWith(page, { pageRequestsPermitted: true });
    const result = await handlerFor(server, 'browser_request')({ method: 'GET', path: '/v1/fetch' });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('do not file a finding');
    expect(recorder.all()).toHaveLength(0);
    expect(server.reachWitness().has(BASE, '/v1/fetch')).toBe(false);
    await close();
  });

  it('marks a truncated body as truncated in the artifact', async () => {
    const { page } = fakePage({ evaluate: answered({ body: 'x'.repeat(64), truncated: true }) });
    const { server, close, recorder } = serverWith(page, { pageRequestsPermitted: true });
    await handlerFor(server, 'browser_request')({ method: 'GET', path: '/v1/fetch' });

    expect(recorder.all()[0]?.body).toContain('[truncated at');
    await close();
  });

  it('redacts an injected credential the response echoed back', async () => {
    const secret = 'sk-live-0123456789abcdef';
    const { page } = fakePage({ evaluate: answered({ body: `{"echo":"${secret}"}` }) });
    const { server, close, recorder } = serverWith(page, {
      pageRequestsPermitted: true,
      knownSecrets: [secret],
    });
    await handlerFor(server, 'browser_request')({ method: 'GET', path: '/v1/fetch' });

    expect(recorder.all()[0]?.body).not.toContain(secret);
    await close();
  });

  it('surfaces a page that threw rather than answering', async () => {
    const { page } = fakePage({
      evaluate: () => {
        throw new Error('Execution context was destroyed');
      },
    });
    const { server, close } = serverWith(page, { pageRequestsPermitted: true });
    const result = await handlerFor(server, 'browser_request')({ method: 'GET', path: '/v1/fetch' });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('Execution context was destroyed');
    await close();
  });
  it('reports a browser that could not be started, without pretending the endpoint refused anything', async () => {
    const built = createBrowserRuntime({
      baseUrl: BASE,
      nonDestructiveOnly: false,
      pageRequestsPermitted: true,
      recorder: new EvidenceRecorder([]),
      knownSecrets: [],
      launch: () => Promise.reject(new Error("Executable doesn't exist at /usr/bin/chromium")),
    });
    const result = await handlerFor(built, 'browser_request')({ method: 'GET', path: '/v1/fetch' });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('The browser could not be started');
    expect(built?.reachWitness().has(BASE, '/v1/fetch')).toBe(false);
  });
});

/**
 * The other half of ADR 0044's amendment.
 *
 * The reach work let a minted identity sign requests past its own origin. This
 * is the case where the identity never gets as far as a second browser at all:
 * a client that keeps its identity encrypted, with the key a non-extractable
 * `CryptoKey` in IndexedDB, hands the run a ciphertext and nothing that opens
 * it. `env/self-provisioned.ts` detects that and keeps its browser open; these
 * are the rules the borrowed context has to follow once it arrives.
 */
describe('a borrowed context — the identity that cannot be carried is not carried', () => {
  function runtimeWith(options: {
    retainedHandle?: { browser: unknown; context: unknown; prepared: boolean; close: () => Promise<void> };
    store?: TargetSessionStore;
    session?: { authorization: () => Promise<string> };
    closeRejects?: boolean;
  } = {}) {
    const made = fakePage(options.closeRejects === true ? { closeRejects: true } : {});
    const fake = fakeBrowser(made.page);
    const launch = vi.fn(() => Promise.resolve(fake.browser as never));
    const retained =
      options.retainedHandle ??
      ({ browser: fake.browser, context: fake.context, prepared: false, close: () => Promise.resolve() } as const);
    const runtime = createBrowserRuntime({
      baseUrl: BASE,
      nonDestructiveOnly: false,
      recorder: new EvidenceRecorder([]),
      knownSecrets: [],
      ...(options.store === undefined ? {} : { sessionStore: options.store }),
      ...(options.session === undefined ? {} : { session: options.session }),
      launch,
      retained: retained as never,
    });
    if (runtime === null) throw new Error('expected a browser runtime for a reachable target');
    return { runtime, launch, retained, ...fake, ...made };
  }

  it('renders in the context it was lent instead of launching one', async () => {
    const { runtime, launch, contextsCreated, page } = runtimeWith();

    const outcome = await runtime.open({ path: '/inbox' });

    expect(outcome.isError).toBe(false);
    // Both halves matter. Launching would start a second Chromium — expensive
    // and pointless. Calling `newContext` on the lent browser would be worse:
    // it succeeds, costs nothing visible, and produces exactly the empty
    // storage partition this whole mechanism exists to avoid.
    expect(launch).not.toHaveBeenCalled();
    expect(contextsCreated.count).toBe(0);
    expect(page.goto).toHaveBeenCalled();
  });

  it('closes the page it opened and leaves the browser running', async () => {
    const { runtime, closed, contextClosed, pageCloses } = runtimeWith();
    await runtime.open({ path: '/inbox' });

    await runtime.close();

    // `close()` ends a batch, and the identity has to outlive batches. Closing
    // either the browser or the context here would destroy it midway through
    // the run — which is the failure this mechanism was built to prevent,
    // reintroduced by its own teardown.
    expect(closed.count).toBe(0);
    expect(contextClosed.count).toBe(0);
    // The tab is still ours, though. One left open per batch is a leak in a
    // browser that now lasts the whole run.
    expect(pageCloses.count).toBe(1);
  });

  it('survives a page that will not close', async () => {
    const { runtime, closed } = runtimeWith({ closeRejects: true });
    await runtime.open({ path: '/inbox' });

    await expect(runtime.close()).resolves.toBeUndefined();
    expect(closed.count).toBe(0);
  });

  it('attaches routing and init scripts once across batches, and cookies every time', async () => {
    // Both accumulate on a context. A run's tenth batch would otherwise have
    // ten route handlers racing to rewrite the same request, and ten copies of
    // the same init script — on a context that, unlike every other run's,
    // is never thrown away between batches.
    const store = new TargetSessionStore();
    store.seedOriginState([{ origin: BASE, localStorage: [{ name: 'example-app.identity.me', value: 'cipher' }] }]);
    const session = { authorization: () => Promise.resolve('Bearer t') };
    const shared = fakeBrowser(fakePage().page);
    const handle = { browser: shared.browser, context: shared.context, prepared: false, close: () => Promise.resolve() };

    for (let batch = 0; batch < 3; batch += 1) {
      const made = fakePage();
      // A fresh page per batch, as a real `newPage()` would give — but the
      // same handle, which is the point.
      shared.context.newPage = () => Promise.resolve(made.page);
      const runtime = createBrowserRuntime({
        baseUrl: BASE,
        nonDestructiveOnly: false,
        recorder: new EvidenceRecorder([]),
        knownSecrets: [],
        sessionStore: store,
        session,
        launch: () => Promise.reject(new Error('a borrowed context must never launch')),
        retained: handle as never,
      });
      if (runtime === null) throw new Error('expected a browser runtime for a reachable target');
      await runtime.open({ path: '/inbox' });
      await runtime.close();
    }

    expect(shared.initScripts).toHaveLength(1);
    expect(shared.routes).toHaveLength(1);
    // The jar is the exception, and deliberately: the run may have logged in
    // or out over `http_request` since the last batch, and `applyCookies`
    // replaces rather than merges, so skipping it would strand the browser on
    // a session the rest of the run has moved past. Twice per batch — once
    // preparing the context and once in the pre-navigation sync `open`
    // performs — which is the same as it has always been; what matters is that
    // it scales with batches while the two above do not.
    expect(shared.cleared.count).toBe(6);
    expect(handle.prepared).toBe(true);
  });

  it('still seeds the snapshot it was given, because only some of it is unreachable', async () => {
    // The `localStorage` half of a wrapped identity is real and does arrive.
    // What is missing is the key, which lives in IndexedDB. Seeding is a no-op
    // in the context that minted — `seedAbsentOriginStorage` writes only
    // absent keys — and correct for anything else the run is carrying.
    const store = new TargetSessionStore();
    store.seedOriginState([{ origin: BASE, localStorage: [{ name: 'example-app.identity.me', value: 'cipher' }] }]);
    const { runtime, initScripts } = runtimeWith({ store });

    await runtime.open({ path: '/inbox' });

    expect(initScripts).toHaveLength(1);
    expect(initScripts[0]?.arg).toEqual([
      { origin: BASE, localStorage: [{ name: 'example-app.identity.me', value: 'cipher' }] },
    ]);
  });
});


// ---------------------------------------------------------------------------
// inspect_layout
// ---------------------------------------------------------------------------

/**
 * An inspection is a measurement and an image of the same rendering, and the
 * failure it exists to prevent is those two describing different renderings —
 * a page measured at 390px and photographed at 1280px would produce a finding
 * whose evidence contradicts it. So these tests are largely about ordering:
 * viewport set, then navigate, then settle, then measure, then capture.
 *
 * The measurement function itself is not exercised here. Playwright serialises
 * it into the page, the fake page never runs it, and `layout-probe.test.ts`
 * covers its behaviour directly. What is exercised here is everything around
 * it — containment, masking, the artifact ceiling, and what the model is told
 * when a viewport could not be measured at all.
 */
describe('inspect — the measurement and the image are of the same rendering', () => {
  const textOf = (result: ToolResult): string => result.content[0]?.text ?? '';

  const measurement = (label: string) => ({
    viewportLabel: label,
    viewportWidth: label === 'mobile' ? 390 : 1280,
    viewportHeight: 800,
    url: `${BASE}/checkout`,
    title: 'Checkout',
    documentScrollWidth: label === 'mobile' ? 512 : 1280,
    observations: [{ kind: 'low_contrast', selector: 'p.total', detail: '2.1:1' }],
    suppressed: {},
    scanned: { elements: 90, textElements: 30, interactive: 8, images: 2 },
    truncated: false,
  });

  function inspectable(options: { gotoRejects?: boolean; screenshot?: Buffer; screenshotSequence?: Buffer[]; url?: string } = {}) {
    let calls = 0;
    const fake = fakePage({
      ...options,
      evaluate: () => {
        calls += 1;
        return measurement(calls === 1 ? 'mobile' : 'desktop');
      },
    });
    return fake;
  }

  it('sets the viewport, navigates, settles and only then measures — at each viewport in turn', async () => {
    const fake = inspectable();
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_layout')({ path: '/checkout', summary: 'Checkout' });
    await close();

    expect(fake.viewportSizes).toEqual([
      { width: 390, height: 844 },
      { width: 1280, height: 800 },
    ]);
    expect(fake.gotoUrls).toEqual([`${BASE}/checkout`, `${BASE}/checkout`]);
    expect(fake.page.waitForTimeout).toHaveBeenCalledTimes(2);
    expect(fake.page.evaluate).toHaveBeenCalledTimes(2);
    expect(textOf(result)).toContain('at 2 of 2 viewport(s)');
  });

  it('captures one screenshot per viewport and returns an evidence_id for each', async () => {
    const fake = inspectable({
      screenshotSequence: [Buffer.from('\x89PNG-narrow'), Buffer.from('\x89PNG-wide')],
    });
    const { server, close, recorder } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_layout')({ path: '/checkout', summary: 'Checkout' });
    await close();

    const captured = recorder.all().filter((item) => item.kind === 'screenshot');
    expect(captured).toHaveLength(2);
    expect(captured[0]?.summary).toContain('mobile 390x844');
    expect(captured[1]?.summary).toContain('desktop 1280x800');
    for (const item of captured) {
      expect(textOf(result)).toContain(item.evidence_id);
    }
    // The viewport, never the full page: a full-page capture of a 12,000px
    // document is not a picture of what a 390px viewport renders.
    expect(fake.screenshotCalls.every((call) => call.fullPage === false)).toBe(true);
  });

  it('measures the page as it stands when no path is given, and never navigates away from the state', async () => {
    // The reason the mode exists. A modal, an expanded menu and a form showing
    // its validation errors have no URL, so re-navigating to "the page" would
    // return a measurement of what is behind them while the caption claimed
    // otherwise. Nothing here may call `goto`.
    const fake = inspectable();
    const { server, close } = serverWith(fake.page, { nonDestructiveOnly: false });
    await handlerFor(server, 'browser_open')({ path: '/checkout' });
    await handlerFor(server, 'browser_click')({ selector: '#order-summary-toggle' });
    fake.gotoUrls.length = 0;

    const result = await handlerFor(server, 'inspect_layout')({ summary: 'Checkout with the order summary expanded' });
    await close();

    expect(fake.gotoUrls).toEqual([]);
    expect(fake.page.setViewportSize).not.toHaveBeenCalled();
    expect(fake.page.evaluate).toHaveBeenCalledTimes(1);
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('measured without navigating');
  });

  it('says the in-place measurement is one width, so a finding from it is not read as a responsive one', async () => {
    const fake = inspectable();
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_layout')({ summary: 'Checkout as it stands' });
    await close();

    // A single viewport reported in the words of a two-viewport inspection is
    // how a defect at one width becomes a claim about every width.
    expect(textOf(result)).toContain('One viewport only');
    expect(textOf(result)).not.toContain('of 2 viewport(s)');
  });

  it('captions the in-place capture as a state rather than as a response it did not make', async () => {
    const fake = inspectable();
    const { server, close, recorder } = serverWith(fake.page);
    await handlerFor(server, 'inspect_layout')({ summary: 'Checkout with the promo field rejected' });
    await close();

    const captured = recorder.all().filter((item) => item.kind === 'screenshot');
    expect(captured).toHaveLength(1);
    expect(captured[0]?.summary).toContain('as opened');
    // No HTTP status: this call issued no request, and quoting one from an
    // earlier navigation would attribute someone else's response to it.
    expect(captured[0]?.summary).not.toContain('HTTP');
  });

  it('refuses an in-place inspection when no page of the target is open', async () => {
    const fake = inspectable({ url: 'about:blank' });
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_layout')({ summary: 'Whatever is open' });
    await close();

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('no page has been opened yet');
    expect(fake.page.evaluate).not.toHaveBeenCalled();
  });

  it('refuses an in-place inspection of a page that wandered off the target', async () => {
    // Containment does not lapse because the call stopped choosing the URL.
    const fake = inspectable({ url: 'https://elsewhere.example/thing' });
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_layout')({ summary: 'Somewhere else entirely' });
    await close();

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('outside the target under test');
    expect(fake.page.evaluate).not.toHaveBeenCalled();
  });

  it('refuses a path outside the target and measures nothing', async () => {
    const fake = inspectable();
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_layout')({ path: 'https://elsewhere.example/', summary: 'Elsewhere' });
    await close();

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('does not resolve inside the target under test');
    expect(fake.page.goto).not.toHaveBeenCalled();
    expect(fake.page.evaluate).not.toHaveBeenCalled();
  });

  it('masks elements displaying injected credentials before the image is encoded', async () => {
    const fake = inspectable();
    const { server, close } = serverWith(fake.page, { knownSecrets: ['s3cr3t-token'] });
    await handlerFor(server, 'inspect_layout')({ path: '/checkout', summary: 'Checkout' });
    await close();
    // Every capture went through the same masking path browser_screenshot uses.
    expect(fake.screenshotCalls.every((call) => call.maskColor === '#000000')).toBe(true);
    expect(fake.screenshotCalls.every((call) => Array.isArray(call.mask))).toBe(true);
  });

  it('reports the viewports it could not measure rather than reporting the ones it could as the whole picture', async () => {
    const fake = inspectable({ gotoRejects: true });
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_layout')({ path: '/checkout', summary: 'Checkout' });
    await close();

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Nothing could be measured');
    expect(textOf(result)).toContain('ERR_CONNECTION_REFUSED');
    expect(textOf(result)).toContain('mobile:');
    expect(textOf(result)).toContain('desktop:');
  });

  it('keeps the measurements when the image is over the artifact ceiling, and says there is no id to cite', async () => {
    const fake = inspectable({ screenshot: Buffer.alloc(6 * 1024 * 1024) });
    const { server, close, recorder } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_layout')({ path: '/checkout', summary: 'Checkout' });
    await close();

    expect(recorder.all().filter((item) => item.kind === 'screenshot')).toHaveLength(0);
    expect(textOf(result)).toContain('over the');
    expect(textOf(result)).toContain('artifact ceiling');
    expect(textOf(result)).toContain('No screenshot was captured at this viewport.');
    // The measurement still reached the model — losing a PNG must not lose the
    // page's numbers with it.
    expect(textOf(result)).toContain('scrolls sideways');
    expect(textOf(result)).toContain('no finding about this page can be admitted');
  });

  it('refuses to measure a page that redirected off the target', async () => {
    const fake = inspectable({ url: 'https://accounts.google.com/signin' });
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_layout')({ path: '/checkout', summary: 'Checkout' });
    await close();

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Nothing was measured at this viewport');
    expect(fake.page.evaluate).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// measure_performance
// ---------------------------------------------------------------------------

describe('measure_performance', () => {
  const textOf = (result: ToolResult): string => result.content[0]?.text ?? '';

  /** What the probe would return; the probe's own behaviour is settled in `performance-probe.test.ts`. */
  const measurement = {
    url: `${BASE}/checkout`,
    title: 'Checkout',
    viewportLabel: 'mobile',
    viewportWidth: 390,
    viewportHeight: 844,
    cacheState: 'cleared',
    vitals: [
      { metric: 'ttfb', value: 412, unit: 'ms', rating: 'good' },
      { metric: 'lcp', value: 5_100, unit: 'ms', rating: 'poor' },
      { metric: 'cls', value: null, unit: 'score', rating: 'unrated', detail: 'no entries' },
    ],
    resources: { count: 12, opaque: 0, fromCache: 0, renderBlocking: 2, transferBytes: 900_000, decodedBytes: 2_400_000, byType: { script: { count: 4, transferBytes: 700_000 } }, truncated: false },
    heaviest: [],
    slowest: [],
    uncompressed: [],
    apiCalls: [],
    longTasks: { count: 3, totalMs: 400, longestMs: 210, observed: true },
  };

  function measurable(options: { cdpCache?: 'ok' | 'rejects'; url?: string; screenshot?: Buffer; gotoRejects?: boolean } = {}) {
    return fakePage({
      cdpCache: 'ok',
      ...options,
      evaluate: () => ({ ...measurement, cacheState: options.cdpCache === 'rejects' ? 'warm_or_unknown' : 'cleared' }),
    });
  }

  it('clears the cache, sets the performance viewport, navigates, settles and only then measures', async () => {
    const fake = measurable();
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'measure_performance')({ path: '/checkout', summary: 'Checkout' });
    await close();

    // Ordering, not just occurrence: a cache cleared AFTER the navigation
    // clears nothing that mattered, and every byte figure would then describe
    // a load this call did not control — while this test still passed.
    expect(fake.events).toEqual(['cdp:Network.clearBrowserCache', `goto:${BASE}/checkout`, 'evaluate']);
    expect(fake.viewportSizes).toEqual([{ width: 390, height: 844 }]);
    expect(fake.gotoUrls).toEqual([`${BASE}/checkout`]);
    expect(fake.page.waitForTimeout).toHaveBeenCalledTimes(1);
    expect(fake.page.evaluate).toHaveBeenCalledTimes(1);
    expect(result.isError).toBeUndefined();
  });

  it('detaches the CDP session it opened, including when the navigation then fails', async () => {
    const fake = measurable({ gotoRejects: true });
    const { server, close } = serverWith(fake.page);
    await handlerFor(server, 'measure_performance')({ path: '/checkout', summary: 'Checkout' });
    await close();

    expect(fake.cdpDetaches.count).toBe(1);
  });

  it('measures anyway when the cache cannot be cleared, and carries that fact into the report', async () => {
    // The alternative is refusing to measure at all on a browser without CDP,
    // which would cost the dimension for a reason the report could have simply
    // stated. What must not happen is measuring and staying quiet about it.
    const fake = measurable({ cdpCache: 'rejects' });
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'measure_performance')({ path: '/checkout', summary: 'Checkout' });
    await close();

    expect(result.isError).toBeUndefined();
    expect(fake.page.evaluate).toHaveBeenCalledTimes(1);
    expect(textOf(result)).toContain('could NOT be cleared');
    expect(textOf(result)).toContain('understate a first visit');
  });

  it('records the measurement itself as the evidence a finding cites, not the screenshot', async () => {
    const fake = measurable();
    const { server, close, recorder } = serverWith(fake.page);
    const result = await handlerFor(server, 'measure_performance')({ path: '/checkout', summary: 'Checkout' });
    await close();

    const reports = recorder.all().filter((item) => item.kind === 'test_output');
    expect(reports).toHaveLength(1);
    expect(reports[0]?.content_type).toBe('text/plain');
    expect(reports[0]?.summary).toContain('Performance measurement — Checkout');
    expect(textOf(result)).toContain(`evidence_id: ${String(reports[0]?.evidence_id)} (kind: test_output)`);
    expect(textOf(result)).toContain('Cite THIS id in any performance finding');

    const shots = recorder.all().filter((item) => item.kind === 'screenshot');
    expect(shots).toHaveLength(1);
    expect(textOf(result)).toContain('Corroborating only');
  });

  it('keeps the measurement when the screenshot is over the artifact ceiling', async () => {
    const fake = measurable({ screenshot: Buffer.alloc(6 * 1024 * 1024) });
    const { server, close, recorder } = serverWith(fake.page);
    const result = await handlerFor(server, 'measure_performance')({ path: '/checkout', summary: 'Checkout' });
    await close();

    expect(recorder.all().filter((item) => item.kind === 'screenshot')).toHaveLength(0);
    expect(recorder.all().filter((item) => item.kind === 'test_output')).toHaveLength(1);
    expect(textOf(result)).toContain('No screenshot accompanies it');
    // The numbers survived, which is the point: the citation is the report.
    expect(textOf(result)).toContain('LCP');
  });

  it('reports a browser that would not start, rather than a page with nothing wrong with it', async () => {
    // The session is lazy, so a Chromium that cannot launch surfaces on the
    // first call and not before. Reporting that as an error matters more here
    // than anywhere else: a performance measurement that came back empty and
    // quiet is indistinguishable from a fast page.
    const runtime = createBrowserRuntime({
      baseUrl: BASE,
      nonDestructiveOnly: true,
      recorder: new EvidenceRecorder([]),
      knownSecrets: [],
      launch: () => Promise.reject(new Error('Executable doesn’t exist at /usr/bin/chromium')),
    });
    if (runtime === null) throw new Error('expected a runtime');
    const result = await runtime.measure({ path: '/checkout', summary: 'Checkout' });
    await runtime.close();

    expect(result.isError).toBe(true);
    expect(result.text).toContain('The browser could not be started');
    expect(result.text).toContain('Executable doesn’t exist');
  });

  it('refuses a path outside the target, and clears no cache on the way', async () => {
    const fake = measurable();
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'measure_performance')({ path: 'https://elsewhere.example/', summary: 'Elsewhere' });
    await close();

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('does not resolve inside the target under test');
    expect(fake.page.goto).not.toHaveBeenCalled();
    expect(fake.cdpCacheSends).toEqual([]);
  });

  it('refuses to report a page that redirected off the target as a measurement of the path asked for', async () => {
    const fake = measurable({ url: 'https://accounts.google.com/signin' });
    const { server, close, recorder } = serverWith(fake.page);
    const result = await handlerFor(server, 'measure_performance')({ path: '/checkout', summary: 'Checkout' });
    await close();

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('no performance claim about /checkout can be made from this call');
    expect(fake.page.evaluate).not.toHaveBeenCalled();
    expect(recorder.all()).toHaveLength(0);
  });

  it('reports a failed navigation rather than an empty measurement', async () => {
    const fake = measurable({ gotoRejects: true });
    const { server, close, recorder } = serverWith(fake.page);
    const result = await handlerFor(server, 'measure_performance')({ path: '/checkout', summary: 'Checkout' });
    await close();

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('ERR_CONNECTION_REFUSED');
    expect(recorder.all()).toHaveLength(0);
  });

  it('masks elements displaying injected credentials before the screenshot is encoded', async () => {
    const fake = measurable();
    const { server, close } = serverWith(fake.page, { knownSecrets: ['s3cr3t-token'] });
    await handlerFor(server, 'measure_performance')({ path: '/checkout', summary: 'Checkout' });
    await close();

    expect(fake.screenshotCalls.every((call) => call.maskColor === '#000000')).toBe(true);
    expect(fake.screenshotCalls.every((call) => call.fullPage === false)).toBe(true);
  });

  it('hands the probe the published thresholds rather than letting the page invent them', async () => {
    const fake = measurable();
    const { server, close } = serverWith(fake.page);
    await handlerFor(server, 'measure_performance')({ path: '/checkout', summary: 'Checkout' });
    await close();

    const payload = fake.evaluatePayloads[0];
    expect(payload?.lcpGoodMs).toBe(2_500);
    expect(payload?.clsGood).toBe(0.1);
    expect(payload?.cacheState).toBe('cleared');
    // The constants do not exist across the serialisation boundary, so a
    // missing one would silently become `undefined` and rate everything good.
    for (const value of Object.values(payload ?? {})) expect(value).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// inspect_usability
// ---------------------------------------------------------------------------

/**
 * D3 is the dimension a model is most willing to answer without looking, and
 * `backend/internal/scoring` anchors a dimension with no findings at 5/5. So
 * the fault these tests are weighted against is not a miscounted tab stop: it
 * is a traversal that never happened, or one that measured a page the run had
 * wandered onto, arriving in the report as a page with nothing wrong with it.
 *
 * The probe's own rules are settled in `usability-probe.test.ts` against a
 * synthetic DOM, and `usability-live.probe.test.ts` presses real keys against
 * a real Chromium. What is exercised here is the part in between: the order
 * this runtime drives the page in, the containment re-checks on either side of
 * the walk, and what does and does not reach the recorder.
 */
describe('usability — the walk that did not happen must not read as a page with nothing wrong', () => {
  const textOf = (result: ToolResult): string => result.content[0]?.text ?? '';

  /** What the static pass would return; its own behaviour is settled in `usability-probe.test.ts`. */
  const statics: UsabilityStatics = {
    url: `${BASE}/checkout`,
    viewportLabel: 'desktop',
    viewportWidth: 1280,
    viewportHeight: 800,
    page: { title: 'Checkout', titleProblem: null, lang: 'en', h1Count: 1, hasMain: true, hasNav: true, skipLink: false },
    observations: [{ kind: 'unlabelled_field', selector: 'form > input#card', detail: 'no <label> and no aria-label' }],
    suppressed: {},
    scanned: { elements: 240, focusable: 9, controls: 5, fields: 3, links: 4, headings: 2 },
    truncated: false,
  };

  /** One Tab press's worth of reading. Distinct at every stop, or the walk reads it as a focus trap. */
  function stop(index: number, over: Partial<FocusStopReading> = {}): FocusStopReading {
    return {
      focused: true,
      selector: `main > button#stop-${String(index)}`,
      tag: 'button',
      name: `Stop ${String(index)}`,
      visible: true,
      inViewport: true,
      indicator: 'changed',
      candidateIndex: index,
      inMain: true,
      opaque: false,
      stashMissing: false,
      ...over,
    };
  }

  /**
   * A page that answers each of the four serialised functions with something
   * of its own shape, keyed on the function itself rather than on call order:
   * a responder that answered positionally would keep passing after the
   * runtime started sending them in a different order, which is exactly the
   * regression the ordering test below exists to catch.
   *
   * `reads` decides what each press produced. The default runs off the end of
   * the document after three stops, which is what a short page does.
   */
  function inspectable(
    {
      autofocused = null,
      reads = (index: number) => (index <= 3 ? stop(index) : stop(index, { focused: false })),
      ...pageOptions
    }: {
      url?: string | (() => string);
      screenshot?: Buffer;
      keyPressFailsAt?: number;
      /** The tag `resetFocusInPage` reports it took focus off, or null for a page that autofocused nothing. */
      autofocused?: string | null;
      reads?: (index: number) => FocusStopReading;
    } = {},
  ) {
    let taken = 0;
    return fakePage({
      ...pageOptions,
      evaluate: (_payload, fn) => {
        if (fn === resetFocusInPage) return autofocused;
        if (fn === measureUsabilityInPage) return statics;
        if (fn === settleAfterFocusInPage) return undefined;
        if (fn === readFocusStopInPage) {
          taken += 1;
          return reads(taken);
        }
        throw new Error('the inspection evaluated a function this page was not given an answer for');
      },
    });
  }

  it('resets focus, measures the page once, and only then tabs through it, reading after every press', async () => {
    const fake = inspectable();
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_usability')({ path: '/checkout', summary: 'Checkout' });
    await close();

    // Ordering, not just occurrence, and for two separate reasons. The static
    // pass has to run against a loaded document whose focus has been reset,
    // and every reading has to belong to the press immediately before it — a
    // read taken before its press describes the previous stop, so the entire
    // tab order shifts by one while a test asserting only the counts stays
    // green.
    expect(fake.events).toEqual([
      `goto:${BASE}/checkout`,
      'evaluate:resetFocus',
      'evaluate:statics',
      'press:Tab',
      'evaluate:settle',
      'evaluate:readStop',
      'press:Tab',
      'evaluate:settle',
      'evaluate:readStop',
      'press:Tab',
      'evaluate:settle',
      'evaluate:readStop',
      'press:Tab',
      'evaluate:settle',
      'evaluate:readStop',
    ]);
    // The one width the traversal is measured at, set before the navigation
    // that is measured at it.
    expect(fake.viewportSizes).toEqual([{ width: 1280, height: 800 }]);
    expect(fake.gotoUrls).toEqual([`${BASE}/checkout`]);
    expect(result.isError).toBeUndefined();
  });

  // An autofocused element measured while it holds focus records its focused
  // appearance as its unfocused baseline. Every later comparison then finds
  // nothing changed, and the report says a page that draws its focus ring
  // properly has no visible focus indicator — a high-severity finding against
  // a product that got it right.
  it('takes focus off an autofocused element before the static pass, and says the page had one', async () => {
    const fake = inspectable({ autofocused: 'input' });
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_usability')({ path: '/checkout', summary: 'Checkout' });
    await close();

    expect(fake.events.indexOf('evaluate:resetFocus')).toBeLessThan(fake.events.indexOf('evaluate:statics'));
    expect(textOf(result)).toContain('This page moved focus to a <input> on load');
    expect(textOf(result)).toContain('what a keyboard user pressing Tab from the top would count');
  });

  // -------------------------------------------------------------------------
  // inspect_usability, in place
  //
  // The half of the dimension that was out of reach until this mode existed.
  // A form's validation message, a dialog's focus handling and an expanded
  // menu's tab order are all properties of a STATE, and a probe that loads a
  // URL to measure them measures the page that has none of them — then reports
  // a clean walk, which for a dimension anchored at 5 publishes a perfect
  // usability score for the thing it never looked at.
  // -------------------------------------------------------------------------

  it('walks the page as it stands when given no path, navigating and resizing nothing', async () => {
    // Both omissions are the point, not an optimisation. A `goto` discards the
    // state; a resize re-renders the page and can close the very thing being
    // measured. Either one turns a measurement of a dialog into a measurement
    // of the page behind it, captioned as the dialog.
    const fake = inspectable();
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_usability')({ summary: 'Checkout, submitted with an empty card field' });
    await close();

    expect(fake.gotoUrls).toEqual([]);
    expect(fake.viewportSizes).toEqual([]);
    expect(fake.events[0]).toBe('evaluate:resetFocus');
    expect(fake.keyPresses.length).toBeGreaterThan(0);
    expect(result.isError).toBeUndefined();
  });

  it('says in the report that it measured a state, so no reader cites it as the page at that URL', async () => {
    const fake = inspectable();
    const { server, close, recorder } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_usability')({ summary: 'Checkout, card field rejected' });
    await close();

    expect(textOf(result)).toContain('IN PLACE');
    expect(textOf(result)).toContain('not what /checkout loads on its own');
    expect(textOf(result)).toContain('in the state this run left it');

    // The recorded artifact carries it too. The outcome text is read by the
    // model once; the artifact is what a reader with neither the run nor the
    // browser checks the finding against months later.
    const report = recorder.all().find((item) => item.kind === 'test_output');
    expect(report?.body).toContain('IN PLACE');
    expect(report?.summary).toContain('in the state this run left it');
    // No HTTP status: this call issued no request, and quoting one from an
    // earlier navigation would attribute someone else's response to it.
    expect(report?.summary).not.toContain('HTTP');
  });

  it('captions the in-place capture with the token that is the only external witness a run interacted', async () => {
    // No tool-call channel leaves a run — `AuditLog.toJsonLines()` ships
    // nowhere — so a screenshot caption is the only evidence outside this
    // process that an interaction happened at all. `inspect_layout` uses the
    // same token for the same reason.
    const fake = inspectable();
    const { server, close, recorder } = serverWith(fake.page);
    await handlerFor(server, 'inspect_usability')({ summary: 'Checkout, card field rejected' });
    await close();

    const captured = recorder.all().filter((item) => item.kind === 'screenshot');
    expect(captured).toHaveLength(1);
    expect(captured[0]?.summary).toContain('as opened');
    expect(captured[0]?.summary).not.toContain('1280x800');
  });

  it('refuses an in-place walk when the open page is off the target, and presses nothing into it', async () => {
    // Containment does not lapse because the call stopped choosing the URL.
    // Tab activates nothing, and sending it into somebody's sign-in form is
    // still the thing worth not doing.
    const fake = inspectable({ url: 'https://accounts.google.com/signin' });
    const { server, close, recorder } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_usability')({ summary: 'Whatever is open' });
    await close();

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('there has to be one and it has to be on the target');
    expect(fake.page.evaluate).not.toHaveBeenCalled();
    expect(fake.keyPresses).toEqual([]);
    expect(recorder.all()).toHaveLength(0);
  });

  it('measures the state a fill produced rather than reloading it away', async () => {
    // The pairing this mode exists for, end to end. Before it, the call that
    // would measure the rejected form was the call that discarded it.
    const fake = inspectable();
    const { server, close } = serverWith(fake.page, { nonDestructiveOnly: false });
    await handlerFor(server, 'browser_open')({ path: '/checkout' });
    await handlerFor(server, 'browser_fill')({ selector: '#card', value: '4' });
    await handlerFor(server, 'browser_click')({ selector: 'button[type=submit]' });
    fake.gotoUrls.length = 0;

    const result = await handlerFor(server, 'inspect_usability')({ summary: 'Checkout after submitting an invalid card number' });
    await close();

    expect(fake.gotoUrls).toEqual([]);
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('IN PLACE');
  });

  it('says the in-place traversal resumed rather than restarting, so its stops are not read as the whole page', async () => {
    // Verified against a real Chromium in `usability-live.probe.test.ts`: the
    // sequential focus navigation starting point is set by the click and
    // survives the blur, so the walk continues from the state rather than from
    // the top. A report claiming otherwise turns "the dialog has two stops"
    // into "the page has two stops".
    const fake = inspectable();
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_usability')({ summary: 'Delete confirmation dialog' });
    await close();

    // The reset still runs, and still runs before the static pass: its other
    // job — keeping a focused element's focused appearance out of its own
    // unfocused baseline — is untouched by any of this.
    expect(fake.events.indexOf('evaluate:resetFocus')).toBeLessThan(fake.events.indexOf('evaluate:statics'));
    expect(textOf(result)).toContain('resumed from wherever this state left');
    expect(textOf(result)).toContain('NOT walked by this call');
  });

  it('keeps the load-time focus note for a navigated walk, where the traversal really does start at the top', async () => {
    const fake = inspectable({ autofocused: 'input' });
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_usability')({ path: '/checkout', summary: 'Checkout' });
    await close();

    expect(textOf(result)).toContain('This page moved focus to a <input> on load');
    expect(textOf(result)).not.toContain('resumed from wherever this state left');
  });

  it('refuses a path that does not resolve inside the target, and presses nothing', async () => {
    const fake = inspectable();
    const { server, close, recorder } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_usability')({ path: 'https://elsewhere.example/', summary: 'Elsewhere' });
    await close();

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('does not resolve inside the target under test');
    expect(fake.page.goto).not.toHaveBeenCalled();
    expect(fake.keyPresses).toEqual([]);
    expect(recorder.all()).toHaveLength(0);
  });

  it('refuses to inspect a page that redirected off the target before the walk began', async () => {
    const fake = inspectable({ url: 'https://accounts.google.com/signin' });
    const { server, close, recorder } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_usability')({ path: '/checkout', summary: 'Checkout' });
    await close();

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('no usability claim about /checkout can be made from this call');
    expect(fake.page.evaluate).not.toHaveBeenCalled();
    expect(fake.keyPresses).toEqual([]);
    expect(recorder.all()).toHaveLength(0);
  });

  // The check on the far side of the walk is not a duplicate of the one before
  // it. A sign-in redirect that fires on the third Tab press produces a report
  // whose static half is about the product and whose keyboard half is about
  // somebody's login form, and filing that under /checkout is worse than
  // filing nothing: the screenshot would corroborate it.
  it('records nothing whatsoever when the page navigates off the target during the traversal', async () => {
    let at = `${BASE}/checkout`;
    const fake = inspectable({
      url: () => at,
      reads: (index) => {
        if (index < 3) return stop(index);
        at = 'https://accounts.google.com/signin';
        return stop(index, { stashMissing: true });
      },
    });
    const { server, close, recorder } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_usability')({ path: '/checkout', summary: 'Checkout' });
    await close();

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('navigated away during the keyboard traversal');
    expect(recorder.all()).toHaveLength(0);
    expect(fake.page.screenshot).not.toHaveBeenCalled();
  });

  it('stops pressing keys the moment the page is no longer the target, rather than one press later', async () => {
    // The walk notices a navigation on the *read*, which is one press too
    // late: by then a real Tab has already been delivered to a document this
    // run is not allowed to touch — plausibly somebody's sign-in form. Tab
    // activates nothing, so the cost is small; sending it at all is the thing
    // worth not doing. Asserted on the press count, because the refusal that
    // follows is identical either way.
    let at = `${BASE}/checkout`;
    const fake = inspectable({
      url: () => at,
      reads: (index) => {
        if (index === 2) at = 'https://accounts.google.com/signin';
        return stop(index);
      },
    });
    const { server, close, recorder } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_usability')({ path: '/checkout', summary: 'Checkout' });
    await close();

    // Two presses landed on the target; the third was never sent.
    expect(fake.keyPresses).toHaveLength(2);
    expect(result.isError).toBe(true);
    expect(recorder.all()).toHaveLength(0);
  });

  it('reports a browser that would not start as a tool error rather than throwing', async () => {
    // The session is lazy, so a Chromium that cannot launch surfaces on the
    // first call. It has to arrive as a refusal the model can read: a throw
    // takes out the assessment phase, and D3 then has no findings for a reason
    // no reader of the report can see.
    const runtime = createBrowserRuntime({
      baseUrl: BASE,
      nonDestructiveOnly: true,
      recorder: new EvidenceRecorder([]),
      knownSecrets: [],
      launch: () => Promise.reject(new Error('Executable doesn’t exist at /usr/bin/chromium')),
    });
    if (runtime === null) throw new Error('expected a runtime');
    const result = await runtime.usability({ path: '/checkout', summary: 'Checkout' });
    await runtime.close();

    expect(result.isError).toBe(true);
    expect(result.text).toContain('The browser could not be started');
    expect(result.text).toContain('Executable doesn’t exist');
  });

  it('records the measurement as the evidence a finding cites, with the screenshot beside it', async () => {
    const fake = inspectable();
    const { server, close, recorder } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_usability')({ path: '/checkout', summary: 'Checkout' });
    await close();

    const reports = recorder.all().filter((item) => item.kind === 'test_output');
    expect(reports).toHaveLength(1);
    expect(reports[0]?.content_type).toBe('text/plain');
    expect(reports[0]?.summary).toContain('Interaction inspection — Checkout');
    expect(textOf(result)).toContain(`evidence_id: ${String(reports[0]?.evidence_id)} (kind: test_output)`);
    expect(textOf(result)).toContain('Cite THIS id in any usability finding about this page');

    // The image is subordinate and is told to the model as such. A screenshot
    // shows a page; it cannot show whether that page can be operated without a
    // mouse, and a finding resting on one is a finding resting on nothing.
    const shots = recorder.all().filter((item) => item.kind === 'screenshot');
    expect(shots).toHaveLength(1);
    expect(textOf(result)).toContain(`evidence_id: ${String(shots[0]?.evidence_id)} (kind: screenshot)`);
    expect(textOf(result)).toContain('Corroborating only');
  });

  it('stops the walk when focus leaves the document, and reports the tab order as ending there', async () => {
    const fake = inspectable();
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_usability')({ path: '/checkout', summary: 'Checkout' });
    await close();

    // Four presses, three stops: the press that took focus out of the document
    // is what established that the order ends, and it is not a stop.
    expect(fake.keyPresses).toEqual(['Tab', 'Tab', 'Tab', 'Tab']);
    expect(textOf(result)).toContain('4 Tab press(es) reached 3 distinct stop(s), against 9 focusable element(s) found in the DOM.');
    expect(textOf(result)).toContain('Focus then left the document, so the tab order ends.');
    expect(textOf(result)).not.toContain(`${String(MAX_TAB_STOPS)}-press ceiling`);
  });

  // The mirror image of the test above, and the more dangerous half. A walk
  // that ran out of presses has seen a prefix of a tab order; reported without
  // that fact it reads as the whole of it, and every element past stop 40 is
  // scored as reachable on the strength of a walk that never got there.
  it('stops at the press ceiling when focus never leaves, and says the rest of the order is unmeasured', async () => {
    const fake = inspectable({ reads: (index) => stop(index) });
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_usability')({ path: '/checkout', summary: 'Checkout' });
    await close();

    expect(fake.keyPresses).toHaveLength(MAX_TAB_STOPS);
    expect(textOf(result)).toContain(`The walk stopped at the ${String(MAX_TAB_STOPS)}-press ceiling with focus still inside the page`);
    expect(textOf(result)).toContain('the rest of the tab order is UNMEASURED');
    expect(textOf(result)).not.toContain('the tab order ends');
  });

  it('keeps the stops it had already taken when a key press fails part-way through', async () => {
    // Discarding them would throw away a real measurement of the first three
    // stops. Returning them silently is worse: nine stops presented as a
    // completed traversal is a page reported as fully reachable on the
    // strength of a walk that fell over.
    const fake = inspectable({ keyPressFailsAt: 4, reads: (index) => stop(index) });
    const { server, close, recorder } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_usability')({ path: '/checkout', summary: 'Checkout' });
    await close();

    expect(result.isError).toBeUndefined();
    expect(fake.keyPresses).toHaveLength(4);
    expect(textOf(result)).toContain('The walk stopped early because it failed: Target page, context or browser has been closed');
    expect(textOf(result)).toContain('It measured 3 stop(s) and then nothing');
    expect(textOf(result)).toContain('UNMEASURED, which is not the same as clean');
    // The inspection is still worth its artifact: the static half is intact
    // and the three stops are real.
    expect(recorder.all().filter((item) => item.kind === 'test_output')).toHaveLength(1);
  });

  // The whole rule this dimension turns on, in its purest form. A walk that
  // could not be driven at all found no stops, and a report that presented
  // that as "no keyboard defects" would hand D3 a 5/5 for a page nobody ever
  // pressed a key against.
  it('reports a traversal that could not be driven at all as unmeasured, not as a page with no keyboard defects', async () => {
    const fake = inspectable({ keyPressFailsAt: 1 });
    const { server, close, recorder } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_usability')({ path: '/checkout', summary: 'Checkout' });
    await close();

    expect(textOf(result)).toContain('Keyboard traversal: NOT ATTEMPTED');
    expect(textOf(result)).toContain('That is not the same as operable, and must not be reported as one.');
    // The static half still ran and is still worth citing, so the artifact is
    // recorded rather than withheld — it is the traversal that is missing, and
    // the report is what says so.
    expect(recorder.all().filter((item) => item.kind === 'test_output')).toHaveLength(1);
  });

  it('does not call an iframe a focus trap when the same host answers several presses in a row', async () => {
    // `document.activeElement` reports the <iframe> for every stop inside it,
    // so the host repeats while focus is genuinely moving. Reading that as
    // focus refusing to move aborts the walk at the first embedded payment
    // field, captcha or video, throws away every stop after it, and files a
    // `critical` focus-trap finding against a page that is fine. Confirmed
    // against real Chromium in `usability-live.probe.test.ts`.
    const frame = (index: number): FocusStopReading =>
      stop(index, { selector: 'main > iframe#card', tag: 'iframe', name: 'Card details', candidateIndex: 7, opaque: true });
    const fake = inspectable({
      reads: (index) => (index === 2 || index === 3 ? frame(index) : index <= 5 ? stop(index) : stop(index, { focused: false })),
    });
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_usability')({ path: '/checkout', summary: 'Checkout' });
    await close();

    const text = textOf(result);
    expect(text).not.toContain('FOCUS TRAP');
    // The walk carried on past it rather than stopping at press 3.
    expect(text).toContain('button#stop-5');
    // And it says what it could not see, rather than counting the frame's
    // contents as measured.
    expect(text).toContain('1 stop(s) landed on an iframe');
    expect(text).toContain('1 further Tab press(es) moved around inside one');
    expect(text).toContain('lower bound');
  });

  it('calls it a focus trap when the same ordinary element answers twice, and says the rest is unmeasured', async () => {
    const stuck = (index: number): FocusStopReading => stop(index, { selector: 'main > div#modal', candidateIndex: 4 });
    const fake = inspectable({ reads: (index) => (index >= 2 ? stuck(index) : stop(index)) });
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_usability')({ path: '/checkout', summary: 'Checkout' });
    await close();

    const text = textOf(result);
    expect(text).toContain('FOCUS TRAP');
    expect(text).toContain('cannot leave this control without a mouse');
    expect(text).toContain('the rest of this page\'s tab order is UNMEASURED');
  });

  it('hands the static pass its ceilings and its vocabulary rather than letting the page invent them', async () => {
    const fake = inspectable();
    const { server, close } = serverWith(fake.page);
    await handlerFor(server, 'inspect_usability')({ path: '/checkout', summary: 'Checkout' });
    await close();

    // `evaluatePayloads[0]` is `resetFocusInPage`, which takes no payload.
    const payload = fake.evaluatePayloads[1];
    // The label the report prints has to be the width the page was actually
    // set to, or the measurement names a viewport it was never taken at.
    expect(payload?.viewportLabel).toBe('desktop');
    // None of these constants exists on the other side of the serialisation
    // boundary. One that fails to travel is not a crash: it arrives as
    // `undefined`, every bound derived from it is whatever `undefined`
    // compares as, and the probe goes quietly wrong on every page.
    //
    // Named individually rather than iterated. `Object.values` only visits
    // keys that are present, so it catches a key whose value is undefined and
    // never catches one that was simply not passed — which is the likelier
    // regression by far, since it is what happens when a limit is added to
    // `measureUsabilityInPage` and forgotten at the call site.
    expect(Object.keys(payload ?? {}).sort()).toEqual([
      'fieldPurposes',
      'focusableSelector',
      'interactiveRoles',
      'maxElements',
      'maxPerKind',
      'scaffoldTitles',
      'skipLinkWithinStops',
      'typedInputTypes',
      'vagueNames',
      'viewportLabel',
    ]);
    for (const [key, value] of Object.entries(payload ?? {})) {
      expect(value, `${key} did not survive the serialisation boundary`).toBeDefined();
    }
    // The lists have to arrive as populated arrays, not as the empty ones a
    // failed structured clone leaves behind — an empty `vagueNames` matches no
    // link and an empty `fieldPurposes` matches no field, on every page,
    // without erroring anywhere.
    expect((payload?.vagueNames as unknown[]).length).toBeGreaterThan(0);
    expect((payload?.fieldPurposes as unknown[]).length).toBeGreaterThan(0);
    expect((payload?.scaffoldTitles as unknown[]).length).toBeGreaterThan(0);
  });

  it('stops the traversal when the stash is gone, rather than tabbing on into a document it is not measuring', async () => {
    // The stash disappears when the page replaces or navigates its realm under
    // the walk. Everything after that point would be compared against
    // baselines for a document that no longer exists. This is asserted on the
    // walk itself rather than on the refusal that follows it: the post-walk
    // off-target check refuses the whole inspection anyway, so a test that
    // only looked at the outcome would pass with this branch deleted.
    const fake = inspectable({ reads: (index) => (index >= 3 ? stop(index, { focused: false, stashMissing: true }) : stop(index)) });
    const { server, close } = serverWith(fake.page);
    const result = await handlerFor(server, 'inspect_usability')({ path: '/checkout', summary: 'Checkout' });
    await close();

    // Pressed three times and stopped, rather than running to the ceiling.
    expect(fake.keyPresses).toHaveLength(3);
    const text = textOf(result);
    expect(text).toContain('replaced or navigated its document while the traversal was running');
    expect(text).toContain('It measured 2 stop(s) and then nothing');
    expect(text).not.toContain('the tab order ends');
  });
});

/**
 * #212's last kind. `log` sat in `finding.schema.json` with nothing able to
 * produce one, kept only because the corpus already cited it — and the stream
 * that would have filled it was one this module had a handle on the whole
 * time. These assert it through the real runtime rather than against the
 * ledger, because the defect was never that a ledger could not buffer: it was
 * that nothing was listening and nothing reached the model.
 */
describe('the page reporting on itself — the producer `log` did not have', () => {
  it('carries an uncaught error back on the tool call that provoked it', async () => {
    const made = fakePage();
    const { server, recorder, close } = serverWith(made.page);

    await server.open({ path: '/checkout' });
    const thrown = new Error('submit is not a function');
    thrown.stack = 'TypeError: submit is not a function\n    at onSubmit (https://target.test/main.js:42:17)';
    made.emitPageError(thrown);
    const result = await server.click({ selector: '#pay' });
    await close();

    const stored = recorder.all().filter((item) => item.kind === 'log');
    expect(stored).toHaveLength(1);
    // The whole point: the model is told, in the result of the call it just
    // made, and is handed the id rather than asked to go and look for one.
    expect(result.text).toContain(`evidence_id: ${String(stored[0]?.evidence_id)} (kind: log)`);
    expect(result.text).toContain('first: TypeError: submit is not a function');
    expect(stored[0]?.body).toContain('at onSubmit (https://target.test/main.js:42:17)');
  });

  it('names the path the error was observed on', async () => {
    const made = fakePage({ url: `${BASE}/orders/9` });
    const { server, recorder, close } = serverWith(made.page);

    await server.open({ path: '/orders/9' });
    made.emitConsole('error', 'Failed to load resource: 500');
    await server.screenshot({ summary: 'orders' });
    await close();

    const stored = recorder.all().find((item) => item.kind === 'log');
    expect(stored?.call?.path).toBe('/orders/9');
    expect(stored?.body).toContain('Console output while on /orders/9');
  });

  it('adds nothing to a result when the page ran clean', async () => {
    const made = fakePage();
    const { server, recorder, close } = serverWith(made.page);

    const result = await server.open({ path: '/checkout' });
    made.emitConsole('log', 'checkout: step 2 of 3');
    const second = await server.screenshot({ summary: 'checkout' });
    await close();

    // A quiet page must cost the model no tokens and produce no artifact. An
    // empty "no console errors" note on every call is how a real one stops
    // being read.
    expect(result.text).not.toContain('kind: log');
    expect(second.text).not.toContain('kind: log');
    expect(recorder.all().some((item) => item.kind === 'log')).toBe(false);
  });

  it('comes back from a refusal as much as from a success', async () => {
    const made = fakePage();
    const { server, recorder, close } = serverWith(made.page, { nonDestructiveOnly: true });

    await server.open({ path: '/checkout' });
    made.emitConsole('error', 'Uncaught (in promise) TypeError: cart is undefined');
    const refused = await server.click({ selector: '#pay' });
    await close();

    // The case the wrapping exists for. A click refused, or one that timed out
    // because the page threw, is exactly where the console *is* the answer —
    // and those paths return early from a dozen places inside the runtime.
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('Refused');
    expect(refused.text).toContain('kind: log');
    expect(recorder.all().some((item) => item.kind === 'log')).toBe(true);
  });

  it('masks a credential the product logged, as every other artifact does', async () => {
    const token = 'NOT-A-REAL-SESSION-TOKEN-71c4de90';
    const made = fakePage();
    const { server, recorder, close } = serverWith(made.page, { knownSecrets: [token] });

    await server.open({ path: '/checkout' });
    made.emitConsole('error', `POST /api/pay failed: Authorization: Bearer ${token}`);
    await server.screenshot({ summary: 'checkout' });
    await close();

    const stored = recorder.all().find((item) => item.kind === 'log');
    expect(stored?.body.includes(token)).toBe(false);
    expect(stored?.body).toContain('[REDACTED]');
  });
});
