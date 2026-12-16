/**
 * The default identity check for a product with no accounts (ADR 0044).
 *
 * ## What it does, and why it needs a browser
 *
 * For a product whose account *is* a keypair, the account is created by the
 * client, not requested from a server. There is no endpoint to POST to and no
 * response to read: the app loads, generates a key, and writes it to origin
 * storage. So the only way to establish an identity — and the only way to know
 * one was established — is to run the app's own code and look at what it wrote.
 *
 * That makes this the odd one out among the readiness checks. `checkDns`,
 * `checkTcp` and `checkHttp` answer a question; this one *acquires* something,
 * and the acquisition is the answer. The captured storage is the run's identity
 * for every batch that follows.
 *
 * ## Minting is not always something the app does by itself
 *
 * The first version of this check loaded the page, waited, and read storage.
 * That is enough for a client that mints on load, and wrong for one that puts
 * the mint behind a first-run screen — a display name to type, a button to
 * press. Against such a product the check read an empty `localStorage` and
 * failed provisioning with `identity_not_minted`, which is a statement about
 * the platform dressed up as a statement about the product.
 *
 * So a load that produces nothing is now the *start* of the check rather than
 * the end of it: `env/onboarding.ts` drives the first-run screen and storage is
 * read again. A product that mints on load never reaches that path and costs
 * nothing extra; a product that does not is no longer misreported.
 *
 * ## Why the check is deliberately strict about what counts
 *
 * "The app wrote something to localStorage" is a weak signal — a theme
 * preference satisfies it. An operator who names the key their client stores
 * its identity under gets an assertion about the real thing; one who does not
 * gets the weak rule and a `detail` string that says so, rather than a check
 * that quietly passes on a colour scheme. Reporting a hopeful check as a
 * verified one is the failure mode this module exists inside of: it would hand
 * the run a `self_provisioned` auth state it never earned, and every capability
 * behind the identity would then fail as a defect in the product.
 *
 * ## Minting it is not the same as being able to carry it
 *
 * That failure mode arrived anyway, by a route the check above cannot see. A
 * key name is evidence that storage was *written*; the run needs the identity
 * to still *work* in a browser it was not minted in, and those come apart for
 * any client that keeps its identity encrypted. Example does: the blob sits in
 * `localStorage` and the key that opens it is a non-extractable `CryptoKey` in
 * IndexedDB. `identityPresent` saw `example-app.identity.me`, passed, and handed
 * every batch a ciphertext with no key. The app threw `OperationError` on load
 * and rendered nothing, and the run filed six critical defects against a
 * product that was working perfectly — run `191d9f05`, score 0, grade F.
 *
 * So the check now ends by *rehearsing the hand-off*: the captured state is
 * carried into a second, fresh context exactly as a batch would carry it, the
 * app is loaded again, and the two loads are compared. `handoffVerdict` holds
 * that comparison. What it buys is not a repair — see below — it is the
 * difference between a run that stops and says why and a run that breaks its
 * target and blames it.
 *
 * ## Why this is detected rather than fixed
 *
 * The obvious repair is to carry more: take IndexedDB along with
 * `localStorage`. It does not work, and it is worth writing down so the next
 * person does not spend the afternoon finding out. A non-extractable
 * `CryptoKey` exists to be unreadable by script, so nothing can serialise it —
 * Playwright's own `storageState({ indexedDB: true })` captures such a value
 * as `{}`, and a context restored from that snapshot gets a plain object where
 * the key should be. Measured against Chromium 1.62, not assumed.
 *
 * ## The repair, now that it exists
 *
 * The one that works is to never move the identity: one browser held across
 * provisioning and every batch. That is what happens here now. When the
 * rehearsal *disproves* the hand-off, this check does not close the browser it
 * minted in — it hands the live context forward as `retained`, and the testing
 * phase runs its batches inside it. The identity is not portable, is never
 * asked to be, and the run proceeds.
 *
 * Only then. A run whose identity does survive a snapshot keeps the old shape,
 * and it should: holding a Chromium open for the length of a run costs a
 * Chromium's memory for the length of a run, and buys nothing when what is
 * carried is the whole identity. The rehearsal is what decides, which makes
 * this an observation rather than a prediction — the same rule the reach
 * partition follows in `phases/identity-reach.ts`.
 */
import type { HandoffOutcome, IdentityMintCheck, IdentityMintResult } from './readiness.js';
import type { InteractiveElement, OnboardingAgent, OnboardingPage } from './onboarding.js';
import type { StoredOriginState } from '../tools/target-session.js';
import { DEFAULT_VIEWPORT, defaultLaunchOptions } from '../tools/browser.js';
import type { RetainedBrowser } from '../tools/browser.js';

/**
 * How long to let the app settle after load before reading storage.
 *
 * Key generation is asynchronous in every implementation worth having —
 * WebCrypto returns promises, and a client that derives a key does it off the
 * first paint. Reading storage the instant `load` fires would race that and
 * report `identity_not_minted` against an app that was midway through minting
 * one. Bounded and small: this is inside the shared provisioning deadline.
 */
const SETTLE_MS = 3_000;

/**
 * How long to let the client write its identity after an onboarding action.
 *
 * Shorter than `SETTLE_MS` because this is re-run after *every* action inside
 * the onboarding loop, and the wait it covers is narrower: the app has already
 * loaded and its crypto is warm, so what remains is one key generation. Too
 * long here and a twelve-action ceiling becomes a minute of the provisioning
 * deadline spent waiting; too short and the loop takes another action against a
 * product that had already succeeded.
 */
const MINT_SETTLE_MS = 750;

/**
 * Whether one configured identity key matches something the app actually wrote.
 *
 * Exact by default. A trailing `*` makes it a prefix, which is not a
 * convenience: a client that supports more than one identity commonly stores
 * each under a key containing the identity's own name — `example-app.identity.me`,
 * and something else entirely for the next one — so the key is not knowable
 * when the project is configured. Without a prefix form the only options for
 * such a product are to name a key that will not match, or to name none and
 * fall back to the weak rule, which is exactly the "a theme preference passes"
 * outcome this check exists to prevent.
 */
function keyMatches(configured: string, written: readonly string[]): boolean {
  if (configured.endsWith('*')) {
    const prefix = configured.slice(0, -1);
    // A bare `*` would match any key at all, which is the weak rule wearing the
    // strong rule's clothes — worse than the weak rule, because the detail
    // string would claim the identity was asserted.
    return prefix.length > 0 && written.some((name) => name.startsWith(prefix));
  }
  return written.includes(configured);
}

/**
 * Whether the origin's storage carries what the operator said the identity is
 * kept under.
 *
 * Exported for its own tests: this is the decision the whole auth mode turns
 * on, and testing it through `defaultIdentityMintCheck` would mean starting a
 * real browser to assert a pure predicate.
 */
export function identityPresent(
  states: readonly StoredOriginState[],
  origin: string,
  identityKeys: readonly string[] | undefined,
): { readonly ok: boolean; readonly detail: string } {
  const here = states.find((state) => state.origin === origin);
  if (here === undefined || here.localStorage.length === 0) {
    return { ok: false, detail: `the app wrote nothing to ${origin}'s localStorage` };
  }
  if (identityKeys === undefined || identityKeys.length === 0) {
    // The weak rule, and it says so out loud. See the module doc.
    return {
      ok: true,
      detail:
        `the app wrote ${String(here.localStorage.length)} localStorage key(s) to ${origin}. ` +
        `No identity key was named for this project, so this check confirms the client stored ` +
        `something, not that it stored an identity — set identity_keys to assert the real one.`,
    };
  }
  const written = here.localStorage.map((entry) => entry.name);
  const missing = identityKeys.filter((key) => !keyMatches(key, written));
  if (missing.length > 0) {
    return { ok: false, detail: `${origin} is missing the identity key(s) ${missing.join(', ')} after onboarding` };
  }
  return { ok: true, detail: `${origin} carries the identity key(s) ${identityKeys.join(', ')}` };
}

/**
 * The roles worth offering an onboarding session, and how each is named.
 *
 * A deliberate allowlist rather than a dump of the DOM: the model needs to know
 * what it can act on, and raw markup buries that under structure it has no use
 * for. It also bounds what onboarding can reach — an element whose role is not
 * here has no ref, and a tool call cannot name it.
 */
const INTERACTIVE_SELECTOR = [
  'button',
  'a[href]',
  'input:not([type="hidden"])',
  'textarea',
  'select',
  '[role="button"]',
  '[role="checkbox"]',
  '[role="textbox"]',
  '[contenteditable="true"]',
].join(', ');

/**
 * Adapts a Playwright `Page` to the narrow port `env/onboarding.ts` drives.
 *
 * Refs are positional (`e1`, `e2`, …) and re-derived on every snapshot, which
 * is why the tool descriptions insist on a fresh snapshot after each action: a
 * ref means "the nth actionable element as of that snapshot" and nothing more.
 * The alternative — minting durable ids by writing into the page — would mean
 * mutating the document under test at provisioning time, which is a worse
 * trade than telling the model to look again.
 *
 * Typed against a structural subset of `Page` so this module still does not
 * import Playwright at load time.
 */
interface PlaywrightPageLike {
  url(): string;
  locator(selector: string): {
    all(): Promise<
      readonly {
        isVisible(): Promise<boolean>;
        evaluate<T>(fn: (el: PageElement) => T): Promise<T>;
        click(options?: { timeout?: number }): Promise<void>;
        fill(value: string, options?: { timeout?: number }): Promise<void>;
      }[]
    >;
  };
}

/**
 * The element properties `describe` reads, declared here because the runner is
 * compiled against Node's lib where the DOM does not exist — the same reason
 * `tools/browser.ts` declares `OriginStorageScope` for its init script. The
 * callback below is serialized and evaluated in the page, so like that one it
 * must stay self-contained: no imports, no closure references.
 */
interface PageElement {
  readonly tagName: string;
  readonly id: string;
  readonly textContent: string | null;
  readonly ownerDocument: { querySelector(selectors: string): { readonly textContent: string | null } | null };
  getAttribute(name: string): string | null;
  /** Present on inputs only. */
  readonly type?: string;
  readonly value?: string;
}

const ACTION_TIMEOUT_MS = 5_000;

export function playwrightOnboardingPage(page: PlaywrightPageLike): OnboardingPage {
  async function actionable(): Promise<readonly PlaywrightLocatorLike[]> {
    const all = await page.locator(INTERACTIVE_SELECTOR).all();
    const visible: PlaywrightLocatorLike[] = [];
    for (const locator of all) {
      if (await locator.isVisible()) visible.push(locator);
    }
    return visible;
  }

  async function at(ref: string): Promise<PlaywrightLocatorLike> {
    const index = Number.parseInt(ref.replace(/^e/, ''), 10) - 1;
    const elements = await actionable();
    const found = elements[index];
    if (found === undefined) {
      throw new Error(`${ref} is not on the page any more — take a fresh snapshot.`);
    }
    return found;
  }

  return {
    url: () => page.url(),
    describe: async (): Promise<readonly InteractiveElement[]> => {
      const elements = await actionable();
      const described: InteractiveElement[] = [];
      for (const [index, locator] of elements.entries()) {
        const detail = await locator.evaluate((el: PageElement) => {
          const labelled = el.getAttribute('aria-label') ?? el.getAttribute('placeholder') ?? '';
          const forLabel =
            labelled.length === 0 && el.id.length > 0
              ? (el.ownerDocument.querySelector('label[for="' + el.id + '"]')?.textContent ?? '')
              : '';
          const named = labelled.length > 0 ? labelled : forLabel.length > 0 ? forLabel : (el.textContent ?? '');
          return {
            role: el.getAttribute('role') ?? (el.tagName === 'INPUT' ? (el.type ?? 'text') : el.tagName.toLowerCase()),
            name: named.trim().slice(0, 120),
            value: typeof el.value === 'string' ? el.value.slice(0, 120) : '',
          };
        });
        described.push({
          ref: `e${String(index + 1)}`,
          role: detail.role,
          name: detail.name,
          ...(detail.value.length > 0 ? { value: detail.value } : {}),
        });
      }
      return described;
    },
    click: async (ref: string): Promise<void> => {
      await (await at(ref)).click({ timeout: ACTION_TIMEOUT_MS });
    },
    fill: async (ref: string, value: string): Promise<void> => {
      await (await at(ref)).fill(value, { timeout: ACTION_TIMEOUT_MS });
    },
  };
}

type PlaywrightLocatorLike = Awaited<ReturnType<ReturnType<PlaywrightPageLike['locator']>['all']>>[number];

/** What one read of the target's storage concluded. */
export interface MintReading {
  readonly ok: boolean;
  readonly detail: string;
  readonly origins: readonly StoredOriginState[];
}

/**
 * Decides whether a load that minted nothing is the end of the check or the
 * start of an onboarding, and reports which of the two produced the result.
 *
 * Separated from the browser so it can be tested at all: everything around it
 * needs Chromium, and this is where the judgements are — that a product which
 * mints on load is never driven (it costs a model call, and it means acting on
 * a live product for no reason), that a failed onboarding still reports the
 * storage read *after* it rather than before, and that the reason a failed
 * onboarding gives survives into the readiness row an operator reads.
 */
export async function mintWithOnboarding(deps: {
  readonly read: () => Promise<MintReading>;
  readonly page: () => OnboardingPage;
  readonly onboardingAgent?: OnboardingAgent;
  readonly settle: () => Promise<void>;
  readonly signal: AbortSignal;
}): Promise<MintReading & { readonly how: string }> {
  const first = await deps.read();
  if (first.ok) return { ...first, how: 'on load' };
  if (deps.onboardingAgent === undefined || deps.signal.aborted) {
    return { ...first, how: 'on load' };
  }

  const attempt = await deps.onboardingAgent(
    deps.page(),
    async () => {
      await deps.settle();
      return (await deps.read()).ok;
    },
    deps.signal,
  );
  const after = await deps.read();
  return { ...after, how: attempt.ok ? 'after onboarding' : `after a failed onboarding (${attempt.detail})` };
}

/**
 * What one load of the target looked like, reduced to the two things that
 * distinguish a working app from a broken one without knowing anything about
 * the app.
 *
 * Deliberately not a screenshot diff or a DOM comparison. Both loads are the
 * same product a few seconds apart, so most of what differs between them is
 * content the product is entitled to change — a list that arrived over a
 * websocket, a timestamp. What is *not* entitled to change is whether the app
 * threw on the way up and whether it rendered at all.
 */
export interface HandoffHealth {
  /** Uncaught errors and unhandled rejections the page raised during load and settle, as `Name: message`. */
  readonly pageErrors: readonly string[];
  /** How much text the app put on screen — the crude but decisive "did it come up" signal. */
  readonly renderedChars: number;
}

/**
 * Below this, the minting load rendered too little for a collapse to mean
 * anything — an app that is mostly canvas, or one still painting. The error
 * signal still applies; only the size comparison is skipped, because
 * "3 characters became 0" is not evidence of anything.
 */
const RENDER_FLOOR = 64;

/**
 * How much of the minting load's content has to survive. A quarter is loose on
 * purpose: this test's whole value is that it does not fire on a product whose
 * two loads legitimately differ, and the failure it exists for does not need a
 * tight threshold — a blank page against a rendered one clears any of them.
 */
const COLLAPSE_RATIO = 4;

/**
 * Whether the identity survived being carried into a browser it was not minted
 * in.
 *
 * Differential, and that is the whole design. An absolute rule — "the restored
 * page must render" — cannot tell a product that is broken by the hand-off
 * from one that was broken already, and the second is not this check's to
 * report. Comparing the two loads of the *same app minutes apart* makes the
 * hand-off the only variable that changed, so a regression between them is
 * attributable in a way neither load alone is.
 *
 * Errors first, because they name the cause. A page error present only in the
 * restored load is the signature this exists for: `OperationError` from a
 * `crypto.subtle.decrypt` against a key that did not come along. Reporting the
 * error text unchanged is what turns a provisioning failure into something an
 * operator can act on, so it is carried through verbatim rather than
 * summarised.
 *
 * Pure, and exported, for the same reason `identityPresent` is: this is the
 * judgement the outcome turns on, and it should be assertable without starting
 * Chromium twice.
 */
export function handoffVerdict(
  minted: HandoffHealth,
  restored: HandoffHealth,
): { readonly portable: boolean; readonly detail: string } {
  const introduced = restored.pageErrors.filter((error) => !minted.pageErrors.includes(error));
  if (introduced.length > 0) {
    return {
      portable: false,
      detail:
        `the app raised ${introduced.join('; ')} when it was loaded with the carried identity, and did not when it ` +
        `minted one — what the run can carry is not enough to reconstitute the identity`,
    };
  }
  if (minted.renderedChars >= RENDER_FLOOR && restored.renderedChars * COLLAPSE_RATIO < minted.renderedChars) {
    return {
      portable: false,
      detail:
        `the app rendered ${String(minted.renderedChars)} characters when it minted an identity and ` +
        `${String(restored.renderedChars)} when the carried one was seeded, so the hand-off left it unable to start`,
    };
  }
  return {
    portable: true,
    detail:
      `the identity survived a second browser: the app loaded with no new errors and rendered ` +
      `${String(restored.renderedChars)} characters against ${String(minted.renderedChars)} at mint`,
  };
}

export interface IdentityMintDeps {
  /**
   * Drives a first-run screen when loading the app mints nothing. Absent means
   * load-only: a product that needs onboarding then fails the check with a
   * reason, which is the behaviour this module had before onboarding existed
   * and is still the right one when no model is available to drive it.
   */
  readonly onboardingAgent?: OnboardingAgent;
}

/**
 * Loads the target in a real browser, gets its client to mint an identity, and
 * returns the origin storage it wrote.
 *
 * Playwright is imported lazily, matching `tools/browser.ts` — a run against a
 * product that does have a login should not pay to resolve it.
 */
/**
 * How a page error is written down for comparison between the two loads.
 *
 * Name and message, nothing else. A stack would make two occurrences of the
 * same error compare unequal — line numbers move between a minified bundle's
 * loads — and the set difference in `handoffVerdict` is the whole mechanism.
 */
function describePageError(error: Error): string {
  const name = error.name.length > 0 ? error.name : 'Error';
  return error.message.length > 0 ? `${name}: ${error.message}` : name;
}

/**
 * The page globals `readRenderedChars` touches. Declared here for the reason
 * `OriginStorageScope` is declared in `tools/browser.ts`: the runner compiles
 * against Node's lib, where `document` does not exist, and this function is
 * serialized and evaluated in the page.
 */
interface RenderedTextScope {
  readonly document: { readonly body: { readonly innerText: string } | null };
}

/**
 * How much text the app has on screen.
 *
 * `innerText` rather than `textContent` because it is what a person would see:
 * it respects layout, so a `display: none` error boundary and the markup of a
 * shell that never mounted do not count as content. That is exactly the
 * distinction the size comparison needs — an app that failed to start still
 * has a DOM.
 *
 * Takes no parameter and reaches `globalThis` itself, unlike
 * `seedAbsentOriginStorage`'s injectable scope: Playwright types a no-argument
 * `evaluate` callback as taking `void`, and a signature with an optional
 * parameter does not satisfy it. Still assertable off a browser — under Node
 * there is no `document`, the access throws, and the `catch` is the behaviour
 * a page with storage disabled would get.
 */
export function readRenderedChars(): number {
  try {
    const scope = globalThis as unknown as RenderedTextScope;
    return scope.document.body?.innerText.length ?? 0;
  } catch {
    return 0;
  }
}

/** The slice of Playwright's `Page` the rehearsal drives. */
interface RehearsalPage {
  on(event: 'pageerror', handler: (error: Error) => void): void;
  goto(url: string, options: { waitUntil: 'domcontentloaded' }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  evaluate<T>(fn: () => T, arg?: unknown): Promise<T>;
}

/** The slice of Playwright's `Browser` the rehearsal needs: one more context, seeded. */
interface RehearsalBrowser {
  newContext(options: {
    storageState: { cookies: []; origins: { origin: string; localStorage: { name: string; value: string }[] }[] };
  }): Promise<{ newPage(): Promise<RehearsalPage>; close(): Promise<void> }>;
}

/**
 * Loads the target once more in a fresh context seeded with exactly what the
 * run would carry, and compares that load against the one that minted.
 *
 * A second *context*, not a second browser: the point is a browser profile
 * that has never held this identity, and a new context is that — separate
 * storage partition, separate IndexedDB — for a fraction of the cost of
 * another Chromium inside a shared provisioning deadline.
 *
 * Seeded through `newContext({ storageState })` rather than the init script
 * `tools/browser.ts` uses, and deliberately so: this must rehearse what a
 * batch receives, and if the two ever diverge it is this one that is wrong.
 * The state passed here is the same array `identityState()` hands the testing
 * phase, so a divergence would show up as a rehearsal that passes against a
 * hand-off that does not.
 *
 * Returns `undefined` — unproven, not disproven — when there is nothing to
 * carry or the deadline lands mid-check. An unproven hand-off leaves the run
 * doing what it did before this existed; only a disproven one stops it. The
 * alternative, failing a provision because a check ran out of time, would make
 * a slow target look like a broken one.
 */
export async function rehearseHandoff(input: {
  readonly browser: RehearsalBrowser;
  readonly target: URL;
  readonly minted: HandoffHealth;
  readonly origins: readonly StoredOriginState[];
  readonly signal: AbortSignal;
}): Promise<HandoffOutcome | undefined> {
  if (input.origins.length === 0 || input.signal.aborted) return undefined;
  const start = Date.now();
  const context = await input.browser.newContext({
    storageState: {
      cookies: [],
      origins: input.origins.map((state) => ({
        origin: state.origin,
        localStorage: state.localStorage.map((entry) => ({ name: entry.name, value: entry.value })),
      })),
    },
  });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(describePageError(error)));
    await page.goto(input.target.toString(), { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(SETTLE_MS);
    if (input.signal.aborted) return undefined;
    const restored: HandoffHealth = { pageErrors: errors, renderedChars: await page.evaluate(readRenderedChars) };
    return { ...handoffVerdict(input.minted, restored), durationMs: Date.now() - start };
  } catch {
    // A rehearsal that could not run is not a verdict. Anything thrown here —
    // a navigation that failed, a context that died — says nothing about
    // whether the identity is portable, and reporting it as `portable: false`
    // would fail provisioning on the check's own flakiness.
    return undefined;
  } finally {
    await context.close();
  }
}

/**
 * The narrow slices of Playwright the retention needs. Structural for the same
 * reason `RehearsalBrowser` above is: this module does not import Playwright at
 * load, and a test should be able to hand it two objects with a `close`.
 */
interface RetainableBrowser {
  close(): Promise<void>;
}
interface RetainablePage {
  close(): Promise<void>;
}

/**
 * Decides whether the browser that just minted an identity is handed forward
 * instead of closed, and prepares the handle if it is.
 *
 * A disproven hand-off used to end the run. It now changes *where* the run
 * happens: this context holds the identity, so the testing phase borrows it
 * rather than seeding a copy that would arrive without its key. Nothing is
 * moved, so there is nothing to lose in moving it.
 *
 * Only on a disproven hand-off — `undefined` for a portable identity and for an
 * unproven one alike. An unproven rehearsal is not evidence that a hand-off
 * fails, and holding a Chromium open for the length of every run on the chance
 * that it might is a cost with no reader, exactly as it was before this
 * existed.
 *
 * Exported and given structural parameters for the same reason `handoffVerdict`
 * and `identityPresent` are: it is the judgement the outcome turns on, and
 * asserting it should not need a real Chromium.
 */
export async function retainMintingBrowser<
  TBrowser extends RetainableBrowser,
  TContext,
>(input: {
  readonly handoff: HandoffOutcome | undefined;
  readonly browser: TBrowser;
  readonly context: TContext;
  readonly page: RetainablePage;
}): Promise<{ browser: TBrowser; context: TContext; prepared: boolean; close: () => Promise<void> } | undefined> {
  if (input.handoff === undefined || input.handoff.portable) return undefined;
  // The minting page is closed but the context is not. Storage is
  // context-scoped, so the identity is untouched; what goes is a tab that
  // would otherwise hold the product's websockets open for the length of the
  // run while nothing read them. A page that will not close is not a reason to
  // discard a context that is otherwise sound — the identity is the thing
  // being preserved, and a stray tab does not threaten it.
  try {
    await input.page.close();
  } catch {
    // See above.
  }
  return {
    browser: input.browser,
    context: input.context,
    prepared: false,
    close: () => input.browser.close(),
  };
}

export function createIdentityMintCheck(deps: IdentityMintDeps = {}): IdentityMintCheck {
  return async (baseUrl, credentials, signal) => {
    const { chromium } = await import('playwright');
    const target = new URL(credentials.onboardingPath ?? '/', baseUrl);
    const origin = target.origin;

    const browser = await chromium.launch(defaultLaunchOptions());
    // Set only on the path that hands this browser forward. Closing it is the
    // default and stays the default: a `finally` that can be talked out of
    // running is a leak waiting for the one branch nobody updated, so it is
    // this flag that has to be earned rather than the close.
    let retained: RetainedBrowser | undefined;
    try {
      // Sized to match what `tools/browser.ts` creates for every other run.
      // This context may become the one the whole run renders in, and a
      // screenshot's dimensions should not depend on whether the product's
      // identity turned out to be portable.
      const context = await browser.newContext({ viewport: { ...DEFAULT_VIEWPORT } });
      const page = await context.newPage();
      // Attached before the first navigation, because the error this whole
      // rehearsal exists to catch is thrown during load. A listener added
      // after `goto` resolves would miss it and the comparison would read two
      // clean loads.
      const mintErrors: string[] = [];
      page.on('pageerror', (error) => mintErrors.push(describePageError(error)));
      // `domcontentloaded` rather than `networkidle`: an app holding a websocket
      // open — which a messaging product does immediately — never reaches
      // network idle, and waiting for it would burn the whole timebox on a
      // target that is working perfectly.
      await page.goto(target.toString(), { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(SETTLE_MS);
      if (signal.aborted) {
        return { ok: false, detail: 'the provisioning deadline passed before the app minted an identity', originState: [] };
      }

      // The app may not mint by itself. Before concluding it cannot, its
      // first-run screen is driven the way a new user would — see
      // `onboarding.ts` for what that session is and is not allowed to do.
      const outcome = await mintWithOnboarding({
        read: async () => {
          const state = await context.storageState();
          return { ...identityPresent(state.origins, origin, credentials.identityKeys), origins: state.origins };
        },
        page: () => playwrightOnboardingPage(page),
        ...(deps.onboardingAgent === undefined ? {} : { onboardingAgent: deps.onboardingAgent }),
        settle: () => page.waitForTimeout(MINT_SETTLE_MS),
        signal,
      });

      const detail = `identity mint at ${target.toString()} ${outcome.how}: ${outcome.detail}`;
      if (!outcome.ok) {
        return {
          ok: false,
          detail,
          // Only carried forward on success. Handing the run a partial snapshot of
          // an origin that minted nothing would seed later batches with storage
          // that is not an identity, and the seeding is silent — every batch would
          // then look configured while none of them was authenticated.
          originState: [],
        } satisfies IdentityMintResult;
      }

      // An identity exists. Whether the run can *carry* it is a separate
      // question, and the one every batch after this depends on.
      const handoff = await rehearseHandoff({
        browser,
        target,
        minted: { pageErrors: [...mintErrors], renderedChars: await page.evaluate(readRenderedChars) },
        origins: outcome.origins,
        signal,
      });

      retained = await retainMintingBrowser({ handoff, browser, context, page });

      return {
        ok: true,
        detail,
        // Still carried even when the hand-off was disproven, and deliberately
        // so. These values are real — the blob the client wrote is genuinely
        // in `localStorage` — they are simply not sufficient on their own.
        // Two consumers need them regardless of portability: the redaction set
        // (for an E2E product this is a private key, encrypted or not) and the
        // reach partition, which reads the origins to decide which
        // capabilities the identity covers. Withholding them would silently
        // widen the run to every capability instead of narrowing it.
        //
        // Seeding them into the borrowed context is a no-op rather than a
        // conflict: `seedAbsentOriginStorage` writes only keys that are absent,
        // and in that context none of them are.
        originState: outcome.origins,
        ...(handoff === undefined ? {} : { handoff }),
        ...(retained === undefined ? {} : { retained }),
      } satisfies IdentityMintResult;
    } finally {
      if (retained === undefined) await browser.close();
    }
  };
}

/**
 * Load-only mint check, kept as the default for callers that have no model to
 * drive onboarding with.
 */
export const defaultIdentityMintCheck: IdentityMintCheck = createIdentityMintCheck();
