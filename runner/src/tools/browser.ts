/**
 * The browser the testing session drives a web target through, and the only
 * thing in this codebase that can produce a screenshot.
 *
 * Two gaps close here. `docs/system-gap-review-2026-08-10.md` carried "No real
 * browser execution in the runner" as *Not implemented*: every dimension was
 * assessed against a web product without ever rendering it, so "usability" and
 * "visual" were inferences from source. And the P0 evidence row's remainder
 * named `screenshot` as a kind with no capture path — it was an enum value in
 * `finding.schema.json` that nothing produced, which is the same defect the
 * whole evidence milestone exists to fix, one kind further along.
 *
 * It is built as a recording tool, not a passive driver, for the reason
 * `http-capture.ts` is: an artifact is *captured*, not *narrated*. A model that
 * describes what a page looked like has written prose. Only bytes this module
 * took off a real render are evidence, and only those get an `evidence_id`.
 *
 * ## Confinement
 *
 * Same rule as `http-capture.ts`: the tools take a *path* and resolve it
 * against the target's base URL, so no argument reaches another origin. A
 * browser makes that stricter, not looser — a page can navigate itself — so
 * every capture re-checks the *current* URL's origin before recording, and a
 * page that has wandered off the target is refused rather than photographed.
 *
 * ## Non-destructive runs
 *
 * `click` and `fill` are refused when the run is non-destructive (PRD §10.4).
 * A click is a request whose method the tool does not choose — a button can
 * POST — so under a policy that permits only GET and HEAD there is no way to
 * offer interaction and still keep the guarantee structural rather than
 * advisory. Navigation and screenshots remain available, so such a run still
 * sees and evidences the product; it just cannot press anything.
 *
 * ## Secrets in pixels
 *
 * `redactSecrets` is literal string replacement over text. A credential
 * rendered into a screenshot is pixels: there is no substring to replace, and
 * the scrubber cannot help. So masking happens where a secret is still
 * addressable — the DOM — and Playwright paints over the matched elements
 * before encoding the image (`maskLocatorsFor`). What that covers, and what it
 * does not, is documented on that function; the residue is real and is stated
 * rather than papered over.
 */
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';

import type { EvidenceRecorder } from '../evidence/recorder.js';
import { captureConsoleLog, PageConsoleLedger } from './console-capture.js';
import type { ToolImage } from '../sdk/agent-tool.js';
import {
  CONTRAST_AA_LARGE,
  CONTRAST_AA_NORMAL,
  DEFAULT_PROBE_VIEWPORTS,
  formatLayoutReport,
  LARGE_TEXT_BOLD_PX,
  LARGE_TEXT_PX,
  MAX_ELEMENTS_SCANNED,
  MAX_OBSERVATIONS_PER_KIND,
  measureLayoutInPage,
  MIN_LEGIBLE_TEXT_PX,
  MIN_TAP_TARGET_PX,
  OVERFLOW_SLACK_PX,
} from './layout-probe.js';
import type { LayoutMeasurement, ProbeViewport } from './layout-probe.js';
import {
  CLS_GOOD,
  CLS_POOR,
  CLS_SESSION_GAP_MS,
  CLS_SESSION_MAX_MS,
  COMPRESSIBLE_FLOOR_BYTES,
  DEFAULT_PERFORMANCE_VIEWPORT,
  FCP_GOOD_MS,
  FCP_POOR_MS,
  formatPerformanceReport,
  LCP_GOOD_MS,
  LCP_POOR_MS,
  LONG_TASK_MS,
  MAX_RESOURCES_LISTED,
  MAX_RESOURCES_SCANNED,
  measurePerformanceInPage,
  OBSERVER_FLUSH_MS,
  TBT_GOOD_MS,
  TBT_POOR_MS,
  TTFB_GOOD_MS,
  TTFB_POOR_MS,
} from './performance-probe.js';
import type { CacheState, PerformanceMeasurement } from './performance-probe.js';
import {
  DEFAULT_USABILITY_VIEWPORT,
  formatUsabilityReport,
  MAX_ELEMENTS_SCANNED as MAX_USABILITY_ELEMENTS_SCANNED,
  MAX_OBSERVATIONS_PER_KIND as MAX_USABILITY_OBSERVATIONS_PER_KIND,
  MAX_TAB_STOPS,
  measureUsabilityInPage,
  readFocusStopInPage,
  resetFocusInPage,
  settleAfterFocusInPage,
  SCAFFOLD_TITLES,
  serialisableFieldPurposes,
  SKIP_LINK_WITHIN_STOPS,
  USABILITY_FOCUSABLE_SELECTOR,
  USABILITY_INTERACTIVE_ROLES,
  USABILITY_TYPED_INPUT_TYPES,
  VAGUE_LINK_NAMES,
} from './usability-probe.js';
import type { FocusStop, FocusWalk, UsabilityMeasurement, UsabilityStatics } from './usability-probe.js';
import { ALL_METHODS, CAPTURE_LIMIT, NON_DESTRUCTIVE_METHODS, PREVIEW_LIMIT, renderExchange, resolveTargetUrl } from './http-capture.js';
import type { SessionAuthorization } from './http-capture.js';
import { PageReachLedger, UNSIGNED_REJECTION_STATUSES, pageFetch } from './page-request.js';
import type { ReachWitness } from './page-request.js';
import type { TargetSessionStore } from './target-session.js';

/**
 * Ceiling on a stored screenshot. Matches the control plane's
 * `artifacts.MaxArtifactBytes` for the same reason `http-capture.ts`'s does:
 * an artifact the control plane will refuse is worse than no artifact, because
 * the finding still cites it and the reader still meets a 404.
 */
const SCREENSHOT_LIMIT = 1024 * 1024;

/**
 * The largest screenshot this runner will put into the model's context, as
 * opposed to into the evidence store.
 *
 * A second, smaller ceiling because the two costs are different. An artifact
 * is written once and read by a person; an image in the context is re-sent on
 * every subsequent turn of the same session, so a 1MB full-page PNG early in a
 * D5 producer's run is paid for dozens of times over. 400KB is comfortably
 * more than a masked 1280x800 viewport PNG and well under a long full-page
 * capture.
 *
 * Over it, the capture still happens and the evidence is still stored — only
 * the copy handed to the model is dropped, and the text says so. Losing the
 * artifact to save context would be the wrong trade in the other direction.
 */
const MODEL_CONTEXT_IMAGE_LIMIT = 400 * 1024;

/**
 * Wraps captured PNG bytes for the model, or returns nothing when they are
 * over the context ceiling.
 *
 * The bytes are the ones already written to the evidence store, after the same
 * secret masking. That identity is the point: a model judging a different
 * image from the one a reader can open produces findings nobody can check.
 */
function modelImage(bytes: Buffer, caption: string): ToolImage[] {
  if (bytes.byteLength > MODEL_CONTEXT_IMAGE_LIMIT) {
    return [];
  }
  return [{ mimeType: 'image/png', data: bytes.toString('base64'), caption }];
}

/**
 * How long an inspection waits after `load` before measuring.
 *
 * The layout a user sees is the one the product's own scripts settle into,
 * and there is no signal for that a probe can trust: `networkidle` is
 * indefinite on a page holding a websocket open, and any product-supplied
 * "ready" marker is the product grading its own homework. A fixed pause is
 * crude and is the honest option — long enough for a client-rendered app to
 * paint, short enough that eight viewports across a page set stay affordable.
 */
const SETTLE_MS = 1_500;

/**
 * Viewport screenshots only by default; `fullPage` is opt-in per call.
 *
 * Exported because a borrowed context (`RetainedBrowser`) is created before
 * this module ever sees it, and a context sized differently would make the
 * run's screenshots a different shape depending on whether the product's
 * identity happened to be portable.
 */
export const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Where a distro-installed Chromium actually lives, in preference order.
 *
 * The runner image installs Alpine's own chromium rather than Playwright's
 * bundled download (which is glibc-linked and cannot start on musl), and
 * `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` means the bundled one is not there to
 * fall back to. So the executable path is not an optimisation — it is the
 * only browser in the image, and getting it wrong costs the run every
 * screenshot and every JavaScript-rendered observation it was supposed to
 * make.
 *
 * That is exactly what happened: the path arrived through a single env var
 * naming a single hard-coded location, and a run against a real web product
 * reported "the browser tool could not launch (Playwright Chromium binary
 * absent, `npx playwright install` not runnable — no POSIX shell in this
 * environment), so no screenshots exist and no JavaScript-rendered state was
 * observed". Playwright's message is about *its* bundled path, which is the
 * message you get whenever `executablePath` is undefined — so an env var that
 * failed to arrive was indistinguishable from a browser that was never
 * installed. Alpine has also moved this binary between `chromium-browser` and
 * `chromium` across releases, so a single literal path is a standing bet on
 * the base image not changing.
 *
 * Probing the filesystem instead makes the answer a fact about the image
 * rather than a fact about the deployment's environment block.
 */
const CHROMIUM_CANDIDATE_PATHS = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/lib/chromium/chromium',
] as const;

/**
 * The Chromium to launch, or `undefined` to let Playwright resolve its own
 * bundled download.
 *
 * `PLAYWRIGHT_CHROMIUM_PATH` still wins when it names a file that exists, so
 * an operator can point the runner at a browser this list has never heard of.
 * A value that names a file that does *not* exist is deliberately ignored
 * rather than passed through: handing Playwright a path to nothing produces a
 * "run npx playwright install" error that sends the reader looking for a
 * missing download instead of a misconfigured variable.
 */
export function resolveChromiumPath(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  const configured = env.PLAYWRIGHT_CHROMIUM_PATH;
  if (configured !== undefined && configured.length > 0 && exists(configured)) {
    return configured;
  }
  return CHROMIUM_CANDIDATE_PATHS.find((candidate) => exists(candidate));
}

/**
 * The launch options the deployed runner actually uses.
 *
 * Extracted from the launch closure so the one thing that has now failed
 * twice in production is assertable without starting a browser. Every test in
 * this file injects `config.launch`, so the real `chromium.launch({...})` call
 * was the single expression nothing covered — which is precisely how it came
 * to be wrong.
 *
 * ## Why the environment is rewritten
 *
 * Chromium puts its Crashpad database under `XDG_CONFIG_HOME`, falling back to
 * `$HOME/.config`. `infra/kubernetes/production/runner.yml` runs this pod with
 * `readOnlyRootFilesystem: true` and one writable mount, an emptyDir at
 * `/tmp` — so `$HOME` (`/home/node`, uid 1000) cannot be created in. Chromium
 * then spawns `chrome_crashpad_handler` with no `--database`, the handler
 * refuses to start, and the browser dies on SIGTRAP before the first page
 * exists. Playwright surfaces that as `Target page, context or browser has
 * been closed`, which reads like a navigation fault rather than a filesystem
 * one.
 *
 * Run 923aa872 on 2026-08-14 lost 13 capabilities and both JS-rendered
 * dimensions to exactly this, and still reported grade A.
 *
 * Pointing `XDG_CONFIG_HOME` at a directory under `os.tmpdir()` is the whole
 * fix, and it is deliberately narrower than the alternatives: setting `HOME`
 * for the container would move every other tool's idea of home, and adding an
 * env var to the deployment would have to pass `runnerEnvironment()`'s
 * allowlist to arrive at all. This is the process that needs the directory, so
 * this is where it is set.
 *
 * No launch flag substitutes for it. `--disable-breakpad`,
 * `--disable-crash-reporter`, `--crash-dumps-dir` and `--user-data-dir` were
 * each verified against a container replicating the production securityContext
 * (read-only root, tmpfs `/tmp`, uid 1000, all capabilities dropped); all of
 * them still abort with `--database is required`.
 */
export function defaultLaunchOptions(
  env: NodeJS.ProcessEnv = process.env,
  tempDir: string = tmpdir(),
): { executablePath: string | undefined; args: string[]; env: NodeJS.ProcessEnv } {
  return {
    executablePath: resolveChromiumPath(env),
    // --no-sandbox because the pod drops every capability the sandbox needs;
    // --disable-dev-shm-usage because /dev/shm is 64MiB by default in
    // Kubernetes and Chromium will exhaust it mid-render.
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    env: { ...env, XDG_CONFIG_HOME: join(tempDir, 'chromium-config') },
  };
}

/**
 * A browser and context the run borrows rather than creates, because the
 * identity it holds cannot be moved.
 *
 * Every other run seeds a fresh Chromium from a snapshot of what provisioning
 * captured, and that works because what it captured is the whole identity. For
 * a client that keeps its identity encrypted — the blob in `localStorage`, the
 * key a non-extractable `CryptoKey` in IndexedDB — it is not: nothing can
 * serialise such a key, Playwright's own IndexedDB snapshot included, so the
 * seeded browser gets ciphertext and no key and the app throws on load. See
 * `env/self-provisioned.ts` and ADR 0044.
 *
 * The repair is not to carry more. It is to never carry anything: the context
 * the client minted in stays open, and every batch runs inside it. The
 * identity is not portable and is never asked to be.
 *
 * ## What borrowing changes
 *
 * Two things, and both are the caller's to honour rather than this module's to
 * detect:
 *
 *  - **Lifetime.** `BrowserRuntime.close()` ends a *batch*, and a borrowed
 *    context outlives batches. Closing it here would destroy the identity
 *    partway through the run, so a borrowed context is only detached — the page
 *    this batch opened is closed and nothing else. Whoever lent it owes the
 *    close (`EnvironmentProvider.teardown()`).
 *  - **Preparation is once, not per batch.** `context.route(...)` and
 *    `context.addInitScript(...)` accumulate: attaching them on every batch
 *    would leave a run's tenth batch with ten route handlers competing to
 *    rewrite the same request. `prepared` records that it has been done, and
 *    it lives on this handle rather than in the session because the handle is
 *    what spans batches.
 */
export interface RetainedBrowser {
  readonly browser: Browser;
  /** The context the identity was minted in. Never recreated, never closed by a batch. */
  readonly context: BrowserContext;
  /** Whether routing and init scripts have already been attached to `context`. */
  prepared: boolean;
  /** Closes the browser. Called by whoever lent it, at the end of the run. */
  close(): Promise<void>;
}

export interface BrowserToolConfig {
  /** The provisioned target every navigation is resolved against. */
  readonly baseUrl: string;
  /** The API's own origin, when it differs — see HttpCaptureConfig.apiBaseUrl. */
  readonly apiBaseUrl?: string;
  /** Every other origin the operator attested — see HttpCaptureConfig.allowedOrigins (ADR 0051). */
  readonly allowedOrigins?: readonly string[];
  /** When true, `click`/`fill` are refused rather than attempted (PRD §10.4). */
  readonly nonDestructiveOnly: boolean;
  /**
   * When true, `browser_request` is offered and `request` will run. Off by
   * default.
   *
   * It is gated rather than always on because it is a second HTTP client, and
   * the first one earns its discipline: `http_request` owns the run's cookie
   * jar, attaches the session on exactly the origins it is allowed to, and
   * offers `anonymous: true` so a negative authorization test is possible at
   * all. A page-context request has none of that by construction — the page
   * decides what it sends. That is precisely what makes it valuable for a
   * product whose identity is a key its own client holds, and precisely what
   * makes it the wrong default everywhere else, where it would let a model
   * route around the tool that keeps those guarantees.
   *
   * `phases/testing.ts` sets it for a `self_provisioned` run and no other.
   */
  readonly pageRequestsPermitted?: boolean;
  /**
   * When true, `inspect_layout` is offered and `inspect` will run. Off by
   * default, and set by the D5 producer alone.
   *
   * Withheld from the testing phase deliberately. D1 and D2 ask whether a
   * capability works; an inspection navigates the page three times and pauses
   * at each viewport, and a functional session offered it would spend its
   * timebox measuring contrast ratios it has no dimension to report them
   * against. The assessment phase is where a visual measurement has somewhere
   * to go — see `phases/assessment.ts`'s `VISUAL_PRODUCER`.
   */
  readonly layoutInspectionPermitted?: boolean;
  /**
   * When true, `measure_performance` is offered and `measure` will run. Off by
   * default, and set by the D6 producer alone.
   *
   * Gated separately from `layoutInspectionPermitted` rather than folded into
   * one "assessment tools" flag, because the two measurements are hostile to
   * each other. An inspection navigates the same page three times and leaves
   * the cache warm; a measurement clears the cache and takes first-visit
   * numbers. Offering both to one session would let a page measured after an
   * inspection report a fraction of the bytes it actually ships — which is not
   * a wrong number, it is a flattering one, and the whole dimension exists to
   * not produce those.
   */
  readonly performanceMeasurementPermitted?: boolean;
  /**
   * When true, `inspect_usability` is offered and `usability` will run. Off by
   * default, and set by the D3 producer alone.
   *
   * A third flag rather than a shared one for the same reason the second was:
   * the inspection presses Tab up to `MAX_TAB_STOPS` times, so it leaves the
   * page focused somewhere no other tool put it, and it leaves a stash on the
   * page object that a later navigation invalidates. Neither is destructive
   * and both would be a confusing inheritance for a session that did not ask
   * for them. It is withheld from the testing phase for the reason the other
   * two are: D1 and D2 ask whether a capability works, and a functional
   * session offered this would spend its timebox counting tab stops it has no
   * dimension to report them against.
   */
  readonly usabilityInspectionPermitted?: boolean;
  /*
   * A note on this and `nonDestructiveOnly`, because they look like they
   * disagree. `inspect_usability` sends keyboard input, which is the one place
   * anything in this module types at a page under a non-destructive policy.
   *
   * It is confined to `Tab`. Tab moves focus and activates nothing: it submits
   * no form, follows no link, and sends no request the page was not already
   * going to send. `Enter` and `Space` would activate the focused control and
   * are never pressed. The policy exists to stop the run changing the
   * product's state, and moving a focus ring does not.
   */
  readonly recorder: EvidenceRecorder;
  /**
   * The literal credential values injected into this run. Used to find and
   * mask the DOM nodes displaying them — never logged, never compared against
   * anything the model supplies.
   */
  readonly knownSecrets: readonly string[];
  /**
   * The bearer session established at provisioning, when the run is
   * credentialed. Attached per request to permitted origins only — see
   * `authorizeTargetRequests`.
   */
  readonly session?: SessionAuthorization;
  /**
   * The run's cookie jar, shared with `http_request` (`./target-session.ts`).
   *
   * Without it Chromium is a second, anonymous client: a run that logs in over
   * HTTP still photographs a login screen, and every capability behind the
   * login comes back blocked while `browser_open` reports success. Absent
   * leaves the browser exactly as unauthenticated as it was before.
   */
  readonly sessionStore?: TargetSessionStore;
  readonly timeoutMs?: number;
  /**
   * Opens a browser. Injected so tests drive a stub rather than launching
   * Chromium, and so the deployed image can point Playwright at the system
   * chromium it installs instead of a bundled download.
   */
  readonly launch?: () => Promise<Browser>;
  /**
   * A context to run inside instead of creating one, for a product whose
   * identity cannot leave the browser that minted it. See `RetainedBrowser`.
   *
   * Absent for every other run, which is the overwhelming majority: a browser
   * held open for a whole run costs a Chromium's memory for its whole
   * duration, and there is nothing to buy with it when the identity fits in a
   * snapshot.
   */
  readonly retained?: RetainedBrowser;
}

/**
 * Locators for every element whose visible text or input value contains one of
 * `secrets`. Passed to Playwright's `screenshot({ mask })`, which paints a
 * solid box over each before the image is encoded — so the secret is absent
 * from the PNG rather than removed from it afterwards.
 *
 * What this covers: credentials rendered as text, and values sitting in form
 * fields — which is where an injected API key or bearer token actually shows
 * up on a settings screen or a pre-filled auth form.
 *
 * What it does not: a secret drawn into a `<canvas>`, baked into a server-
 * rendered image, or shown only in the browser's own chrome. The first two are
 * not addressable as DOM text; the third is not in a page screenshot at all.
 * This is a real residue and the reason screenshots are treated as the one
 * evidence kind whose redaction is best-effort — `docs/CONVENTIONS.md` hard
 * invariant 8 is honoured in substance here, not by a regex that would claim
 * more than it delivers.
 *
 * Secrets shorter than 8 characters are skipped: matching those against page
 * text produces a mask over half the document, and a screenshot that is mostly
 * black is not evidence.
 */
export async function maskLocatorsFor(page: Page, secrets: readonly string[]): Promise<Locator[]> {
  const masks: Locator[] = [];
  for (const secret of secrets) {
    if (secret.length < 8) continue;
    // Two passes, because a value in an <input> is not text content and no
    // single selector reaches both.
    const byText = page.locator(`:text-is(${JSON.stringify(secret)})`);
    const byValue = page.locator(`input[value=${JSON.stringify(secret)}]`);
    for (const locator of [byText, byValue]) {
      if ((await locator.count()) > 0) masks.push(locator);
    }
  }
  return masks;
}

/**
 * A single page held open for the run. Lazily launched: a run whose target is
 * an API never starts a browser, and paying ~300ms and a few hundred MB for a
 * Chromium nobody drives is a cost with no reader on the other end.
 *
 * An explicit `BrowserContext` sits between the browser and the page rather
 * than `browser.newPage()`'s implicit one, because the context is the only
 * thing that owns a cookie store and request routing — which is where the
 * run's session is applied. Without a handle on it, Chromium is permanently a
 * second, anonymous client (see `./target-session.ts`).
 */
class BrowserSession {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  /**
   * Whether a page was ever handed out. Separate from `browser !== null`,
   * which `close()` resets — this one is the run's history, and the run's
   * history is what a caller asking "did this batch see the product?" needs
   * after the browser is already gone.
   */
  private everOpened = false;
  /** The most recent reason `current()` could not produce a page. */
  private lastStartError: string | null = null;

  constructor(
    private readonly launch: () => Promise<Browser>,
    private readonly timeoutMs: number,
    /**
     * Applies the run's session to the context, before any page exists.
     *
     * `firstTime` is false only for a borrowed context this run has already
     * prepared. What is idempotent (the cookie jar, which has to be re-synced
     * because the run may have logged in or out since) runs every time; what
     * accumulates (routing, init scripts) runs once. See `RetainedBrowser`.
     */
    private readonly prepareContext: (context: BrowserContext, firstTime: boolean) => Promise<void>,
    /**
     * Anything that needs the page to exist before the first navigation. Separate
     * from `prepareContext` because CDP is addressed per target: a WebAuthn
     * virtual authenticator is attached to a page, and there is no page yet when
     * the context is prepared. Best-effort by contract — it must not throw, and
     * nothing it configures may be load-bearing for a navigation.
     */
    private readonly preparePage: (context: BrowserContext, page: Page) => Promise<void>,
    /**
     * A context to run inside instead of creating one. Null for every run whose
     * identity survives a snapshot — see `RetainedBrowser` for the one that
     * does not.
     */
    private readonly retained: RetainedBrowser | null = null,
  ) {}

  async current(): Promise<Page> {
    if (this.page !== null) return this.page;
    try {
      // A borrowed context is not re-created and not re-viewported: it is the
      // one the identity was minted in, and the whole point is that nothing
      // about it is rebuilt. Its browser is recorded so `started` and the
      // capture path behave as they always have, and `close()` knows not to
      // end it.
      const borrowed = this.retained;
      if (borrowed !== null) {
        this.browser = borrowed.browser;
        this.context = borrowed.context;
        await this.prepareContext(this.context, !borrowed.prepared);
        borrowed.prepared = true;
      } else {
        this.browser = await this.launch();
        this.context = await this.browser.newContext({ viewport: { ...DEFAULT_VIEWPORT } });
        await this.prepareContext(this.context, true);
      }
      const page = await this.context.newPage();
      page.setDefaultTimeout(this.timeoutMs);
      await this.preparePage(this.context, page);
      this.page = page;
      this.everOpened = true;
      return page;
    } catch (error) {
      // Recorded and rethrown, not handled. The caller still has to tell the
      // model what happened — but the string it composes for the model is
      // where the trail used to end, and a run that never rendered a page is
      // a fact about the run, not a sentence in a transcript.
      //
      // The whole of `current()` is the boundary rather than `launch()`
      // alone, because the failure this exists for did not come from
      // `launch()`: a Crashpad handler that will not start kills Chromium
      // between the launch resolving and `newContext`, and Playwright reports
      // it as `Target page, context or browser has been closed`. Both are the
      // same fact — no page was produced — and only one of them is a literal
      // launch error.
      this.lastStartError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  /** The live context, or null before the first page was opened. */
  get currentContext(): BrowserContext | null {
    return this.context;
  }

  /**
   * The live page, or null before one was opened.
   *
   * Read only to name where something was observed — never to drive the page,
   * which is what the runtime's own methods are for.
   */
  get currentPage(): Page | null {
    return this.page;
  }

  /** Whether a page was ever opened — so close() can stay silent otherwise. */
  get started(): boolean {
    return this.browser !== null;
  }

  /**
   * Why this session never rendered anything, or `null` if it did.
   *
   * Deliberately `null` once a page has been produced, however many attempts
   * failed first. A transient failure the session recovered from is not a
   * blind run, and degrading it would leave a phase amber for a browser that
   * went on to work — the same over-reporting `phase_retry` exists to avoid
   * in `../pipeline.ts`.
   */
  get startFailure(): string | null {
    return this.everOpened ? null : this.lastStartError;
  }

  async close(): Promise<void> {
    const browser = this.browser;
    const page = this.page;
    const borrowed = this.retained !== null;
    this.page = null;
    this.context = null;
    this.browser = null;
    if (borrowed) {
      // The context outlives this batch and the identity lives in it — see
      // `RetainedBrowser`. Only the page this batch opened is ours to end, and
      // failing to end it would leave one tab per batch open in a browser that
      // now lasts the whole run.
      if (page !== null) {
        try {
          await page.close();
        } catch {
          // A page that is already gone is the outcome this wanted. Throwing
          // out of a teardown would fail a batch over tidying-up.
        }
      }
      return;
    }
    if (browser !== null) await browser.close();
  }
}

/**
 * The page globals `seedAbsentOriginStorage` touches, declared here because
 * the runner is compiled against Node's lib, where neither exists.
 */
interface OriginStorageScope {
  readonly location: { readonly origin: string };
  readonly localStorage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
  };
}

/**
 * Writes the run's captured `localStorage` into the page, for this origin
 * only, and only where the app has not already written the key itself.
 *
 * Playwright serializes this and evaluates it in the page, so it has to stay
 * self-contained — no imports, no closure references, nothing from module
 * scope. `scope` is the seam that lets the two guards below be asserted
 * without a browser; Playwright calls this with the seeded state alone, and
 * the default resolves to the page's own globals.
 *
 * Two guards, both load-bearing:
 *
 *  - **Origin check.** This runs in every frame, and writing `localStorage`
 *    for one origin from a document on another throws `SecurityError`. A page
 *    embedding a third-party iframe would otherwise take an exception on
 *    every navigation.
 *  - **Absent-only write.** It runs before *every* navigation, not once. The
 *    identity is a precondition the app then owns; re-asserting the captured
 *    value on each navigation would silently revert whatever the product
 *    legitimately wrote — a rotated key, a cleared session — and the run would
 *    be unable to observe the product changing its own state.
 */
export function seedAbsentOriginStorage(
  seeded: readonly { origin: string; localStorage: readonly { name: string; value: string }[] }[],
  scope: OriginStorageScope = globalThis as unknown as OriginStorageScope,
): void {
  try {
    const here = seeded.find((state) => state.origin === scope.location.origin);
    if (here === undefined) return;
    for (const entry of here.localStorage) {
      if (scope.localStorage.getItem(entry.name) === null) {
        scope.localStorage.setItem(entry.name, entry.value);
      }
    }
  } catch {
    // Storage can be unavailable outright (an opaque origin, a sandboxed
    // frame, storage disabled). Nothing here is worth failing a navigation
    // over — the identity check at provisioning is what decides whether this
    // run has an identity at all.
  }
}

/** One browser tool call's result, in the shape every `BrowserRuntime` method returns. */
function outcome(text: string, isError = false, images?: readonly ToolImage[]): BrowserToolOutcome {
  return { text, isError, ...(images !== undefined && images.length > 0 ? { images } : {}) };
}

/** One browser tool call's result: the text the model sees, and whether it was a refusal/failure. */
export interface BrowserToolOutcome {
  readonly text: string;
  readonly isError: boolean;
  /**
   * Renderings to put in front of the model alongside the text, when the
   * runtime can carry them. Absent on every tool whose result is not a
   * picture of something.
   */
  readonly images?: readonly ToolImage[];
}

export interface BrowserOpenArgs {
  readonly path: string;
}

export interface BrowserScreenshotArgs {
  readonly summary: string;
  readonly fullPage?: boolean;
}

export interface BrowserClickArgs {
  readonly selector: string;
}

export interface BrowserFillArgs {
  readonly selector: string;
  readonly value: string;
}

export interface BrowserInspectArgs {
  /**
   * Path on the target to measure. Navigated to at each viewport by this call,
   * not by a prior `open`.
   *
   * Omit it to measure the page as it currently stands, without navigating —
   * the state a `click` or a `fill` put it in. That is the only way to measure
   * a modal, an expanded menu, a validation message or any other rendering
   * that has no URL of its own, and those are where layout most often breaks.
   * A path and an in-place inspection are not two ways to do the same thing:
   * see `inspect` for what the in-place mode gives up.
   */
  readonly path?: string;
  /** One line naming what this page is, used as the caption on every screenshot the call captures. */
  readonly summary: string;
  /** Defaults to `DEFAULT_PROBE_VIEWPORTS`. Ignored without a `path` — see `inspect`. */
  readonly viewports?: readonly ProbeViewport[];
}

export interface BrowserMeasureArgs {
  /** Path on the target to measure. Navigated to by this call, at the performance viewport, on a cleared cache. */
  readonly path: string;
  /** One line naming what this page is, used as the caption on the measurement artifact and the screenshot. */
  readonly summary: string;
}

export interface BrowserUsabilityArgs {
  /**
   * Path on the target to inspect. Navigated to by this call, at the usability
   * viewport. Omit it to walk the page as it currently stands — see `usability`.
   */
  readonly path?: string;
  /** One line naming what this page is, used as the caption on the inspection artifact and the screenshot. */
  readonly summary: string;
}

export interface BrowserRequestArgs {
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}

/**
 * The provider-neutral browser implementation.
 *
 * Extracted from `createBrowserServer` for the reason `createHttpCaptureRuntime`
 * was extracted from `createHttpCaptureServer`: this is where origin
 * containment is re-checked against the page's *current* URL, where secrets
 * are masked out of the pixels before encoding, where the artifact ceiling is
 * enforced, and where the evidence id a finding may cite is minted. A second
 * copy of that per provider is a second chance for the two to disagree, and
 * the disagreement that matters is a screenshot of an off-target page being
 * recorded as evidence about the product under test.
 *
 * `interactionsPermitted` is part of the contract rather than left to each
 * adapter's judgement: under a non-destructive policy the Claude adapter
 * withholds the click/fill tools entirely, and any other adapter must withhold
 * them the same way. `click`/`fill` also refuse internally, so a runtime driven
 * directly cannot be talked past the policy either.
 */
export interface BrowserRuntime {
  /** Session-level guidance an adapter surfaces to the model however its transport allows. */
  readonly instructions: string;
  /** False under a non-destructive policy — `click`/`fill` must not be offered at all. */
  readonly interactionsPermitted: boolean;
  open(args: BrowserOpenArgs): Promise<BrowserToolOutcome>;
  screenshot(args: BrowserScreenshotArgs): Promise<BrowserToolOutcome>;
  click(args: BrowserClickArgs): Promise<BrowserToolOutcome>;
  fill(args: BrowserFillArgs): Promise<BrowserToolOutcome>;
  /**
   * Issues an HTTP request from inside the currently open page, so the
   * product's own execution context — and any signing wrapper, service worker
   * or stored key it installs — applies to it. See `./page-request.ts`.
   */
  /**
   * Measures the rendered page's geometry, colour and type at each of a set
   * of viewports, capturing a screenshot at every one. See `./layout-probe.ts`
   * for why the visual dimension is measured rather than looked at.
   */
  inspect(args: BrowserInspectArgs): Promise<BrowserToolOutcome>;
  /**
   * Loads the page on a cleared cache and reads the browser's own Performance
   * timeline for it. See `./performance-probe.ts` for what the resulting
   * numbers are worth from this vantage point, which is most of what there is
   * to say about the performance dimension.
   */
  measure(args: BrowserMeasureArgs): Promise<BrowserToolOutcome>;
  /**
   * Walks the page's structure and then tabs through it for real, measuring
   * what can be reached from a keyboard, what has a name, and what a reader
   * is told about where they are. See `./usability-probe.ts` for the part of
   * the usability dimension this can honestly answer and the much larger part
   * it cannot.
   *
   * With no `path`, it walks the page as it currently stands rather than
   * loading one — the only way the tab order of an open dialog, an expanded
   * menu or a form displaying its own validation errors gets measured.
   */
  usability(args: BrowserUsabilityArgs): Promise<BrowserToolOutcome>;
  request(args: BrowserRequestArgs): Promise<BrowserToolOutcome>;
  /**
   * Which endpoints answered a `request` call during this batch.
   *
   * Read by `phases/testing.ts` after the batch to decide whether a capability
   * the minted identity was not predicted to reach was nonetheless reached.
   * Survives `close()` for the same reason `launchFailure` does: the phase
   * consults it once Chromium is deliberately already gone.
   */
  reachWitness(): ReachWitness & { entries(): string[] };
  /**
   * Why no page was ever rendered, or `null` if one was (or if nothing ever
   * asked for one — a browser nobody called has not failed).
   *
   * Every method above answers a failed launch with an `outcome(..., true)`,
   * which is the right shape for a *tool*: the model has to be told, and a
   * throw would take out the phase for what may be one bad page. But that
   * string is model-facing, and the phase needs the same fact in a form it
   * can act on — otherwise a browser that failed on every single call is
   * indistinguishable, from the pipeline's side, from a phase that completed.
   *
   * Survives `close()`: the caller reads this after the batch, by which point
   * Chromium is deliberately already gone.
   */
  launchFailure(): string | null;
  /** Closes Chromium if it was ever started. Safe to call when it was not. */
  close(): Promise<void>;
}

export const BROWSER_INSTRUCTIONS =
  'Drive the web target through these tools. A screenshot taken with browser_screenshot is the only ' +
  'visual evidence a finding can cite — describing a page produces none. Screenshot the interfaces you ' +
  'actually test, including the ones that behave correctly, so the report shows what was examined.';

/**
 * Appended when interactions are permitted, because that is exactly when the
 * virtual authenticator is attached.
 *
 * Said out loud for the same reason `browser_open` says whether the run carries
 * a session: without it the model sees a passkey prompt, assumes it needs
 * hardware it does not have, and reports the capability blocked — which is the
 * wrong answer, and indistinguishable in the report from a product that really
 * cannot do passkeys.
 */
export const BROWSER_PASSKEY_INSTRUCTIONS =
  'This browser has a virtual platform authenticator attached, so passkey and WebAuthn flows are testable ' +
  'here: registration, sign-in and re-authentication all complete without hardware, and user presence and ' +
  'verification are simulated. Test them like any other capability rather than reporting them blocked.';

/**
 * Builds the browser runtime, or `null` when there is no reachable target —
 * the same contract `createHttpCaptureRuntime` has, so a run without a web
 * target gets no tools rather than tools that fail at call time.
 */
/**
 * Tabs through the loaded page and records where focus lands.
 *
 * Driven by real `Tab` presses rather than by calling `element.focus()` over
 * the candidate list, because the two measure different things. Focusing the
 * candidates measures the list the static pass already built. Pressing Tab
 * measures what the browser will actually do, which is the question:
 *
 *   - the real sequence, including the reordering a positive `tabindex` forces
 *     and any element the static pass never enumerated;
 *   - elements the walk never reaches even though they look focusable, which
 *     `.focus()` would have forced focus onto and so hidden;
 *   - a focus trap, which only exists as a fact about moving between elements.
 *
 * Note for anyone tempted to simplify this into a loop of `.focus()` calls on
 * the grounds that `:focus-visible` needs a real key press: measured against
 * Chromium, it does not — programmatic focus on a button matches
 * `:focus-visible` with or without a prior pointer interaction. The three
 * reasons above are the ones that hold.
 *
 * Stops at the first of: focus leaving the document, focus refusing to move,
 * or `MAX_TAB_STOPS`. Which one happened is carried out, because "the tab
 * order ends here" and "we stopped counting" are different facts about a page.
 */
async function walkTabOrder(
  page: Page,
  statics: UsabilityStatics,
  /** The runtime's own confinement check, passed in because it closes over the run's permitted origins. */
  offTarget: (page: Page) => string | null,
): Promise<FocusWalk> {
  const stops: FocusStop[] = [];
  let reachedEnd = false;
  let trapped = false;
  let truncated = false;
  let interrupted: string | null = null;
  let opaqueStops = 0;
  let pressesInsideOpaque = 0;
  let stopsBeforeMain: number | null = null;
  let lastSelector: string | null = null;
  let lastCandidateIndex = -2;
  let pressed = 0;

  try {
    while (pressed < MAX_TAB_STOPS) {
      // Checked before the press, not only after it. A page that navigated
      // away is a page this run is no longer allowed to touch, and noticing
      // only on the read means one real key press has already been delivered
      // to a document that is not the target — plausibly somebody's sign-in
      // form. Tab activates nothing, so the cost is small; sending it at all
      // is the thing worth not doing.
      const wandered = offTarget(page);
      if (wandered !== null) {
        interrupted = `${wandered}, so the traversal stopped rather than pressing keys into it`;
        break;
      }

      await page.keyboard.press('Tab');
      pressed += 1;
      // Two animation frames before reading. A page with `scroll-behavior:
      // smooth` is still scrolling the moment after the key press, so the
      // focused element's rectangle is wherever the animation had got to —
      // and every stop reads as sitting outside the viewport.
      await page.evaluate(settleAfterFocusInPage);
      const reading = await page.evaluate(readFocusStopInPage);

      // The stash is gone: the page navigated or replaced its realm under the
      // walk. Everything after this point would be measured against baselines
      // for a document that is no longer there, so the walk stops and says so
      // rather than reporting the remaining presses as a tab order.
      if (reading.stashMissing) {
        interrupted = 'the page replaced or navigated its document while the traversal was running, so the measurement no longer described it';
        break;
      }

      if (!reading.focused) {
        reachedEnd = true;
        break;
      }

      const repeat = stops.length > 0 && reading.selector === lastSelector && reading.candidateIndex === lastCandidateIndex;

      // A repeat on an iframe or a shadow host is not a trap. Focus really did
      // move — it moved *inside* something `document.activeElement` reports as
      // the host for every stop within it. Treating that as focus refusing to
      // move would abort the walk on the first embedded video or design-system
      // component and file a critical finding against a page that is fine.
      if (repeat && reading.opaque) {
        pressesInsideOpaque += 1;
        continue;
      }


      // A repeat on anything else is focus that cannot be left.
      if (repeat) {
        trapped = true;
        break;
      }

      if (reading.opaque) opaqueStops += 1;

      stops.push({
        index: stops.length + 1,
        selector: reading.selector,
        tag: reading.tag,
        name: reading.name,
        visible: reading.visible,
        inViewport: reading.inViewport,
        indicator: reading.indicator,
        opaque: reading.opaque,
      });

      if (reading.inMain && stopsBeforeMain === null) stopsBeforeMain = stops.length;
      lastSelector = reading.selector;
      lastCandidateIndex = reading.candidateIndex;
    }
    if (pressed >= MAX_TAB_STOPS) truncated = true;
  } catch (error) {
    // A walk that fell over after nine stops has measured nine stops, not the
    // page. Keeping them and saying what happened is strictly better than
    // discarding them, and much better than reporting them as the whole tab
    // order — which is what returning them silently would do.
    interrupted = error instanceof Error ? error.message : String(error);
  }

  return {
    // False only when nothing was measured at all. The distinction is
    // load-bearing: the prompt tells the model that a traversal which was not
    // attempted is unmeasured rather than operable, and a flag that could
    // never be false would make that instruction dead text.
    attempted: stops.length > 0 || (interrupted === null && reachedEnd),
    stops,
    reachedEnd,
    trapped,
    truncated,
    interrupted,
    opaqueStops,
    pressesInsideOpaque,
    presses: pressed,
    stopsBeforeMain: statics.page.hasMain ? stopsBeforeMain : null,
    candidates: statics.scanned.focusable,
  };
}

export function createBrowserRuntime(config: BrowserToolConfig): BrowserRuntime | null {
  const permittedOrigins = [config.baseUrl, config.apiBaseUrl ?? '', ...(config.allowedOrigins ?? [])].filter(
    (u) => u.length > 0,
  );
  if (resolveTargetUrl(permittedOrigins, '/') === null) {
    return null;
  }

  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const launch =
    config.launch ??
    (async () => {
      // Imported here rather than at module load so a run with no web target
      // does not pay for resolving Playwright at all.
      const { chromium } = await import('playwright');
      return chromium.launch(defaultLaunchOptions());
    });

  const store = config.sessionStore;
  const reachLedger = new PageReachLedger();
  const allowedMethods = config.nonDestructiveOnly ? NON_DESTRUCTIVE_METHODS : ALL_METHODS;
  const permittedOriginSet = new Set(
    permittedOrigins
      .map((candidate) => {
        try {
          return new URL(candidate).origin;
        } catch {
          return '';
        }
      })
      .filter((origin) => origin !== ''),
  );

  /**
   * Makes the context's cookies match the run's jar exactly — clearing first,
   * not merely adding.
   *
   * `addCookies` alone left a hole with teeth. A logout the run performed over
   * `http_request` emptied the jar, but the cookie Chromium was already
   * holding stayed put, so the browser went on rendering the product as a
   * signed-in user while `http_request` was correctly anonymous. The run could
   * not reach a signed-out application at all — which is most of what there is
   * to test about logging in and logging out.
   */
  async function applyCookies(context: BrowserContext): Promise<void> {
    if (store === undefined) return;
    await context.clearCookies();
    const cookies = store.browserCookies();
    if (cookies.length > 0) await context.addCookies(cookies);
  }

  /**
   * Seeds the origins' `localStorage` the run is carrying, so a no-login
   * product's minted identity (ADR 0044) is present before the app's own code
   * runs and looks for it.
   *
   * An init script rather than `newContext({ storageState })` because the
   * context already exists by the time this seam runs, and rather than a
   * navigate-and-evaluate because there is no page yet and creating one would
   * hit the target before the run intends to.
   */
  async function applyOriginState(context: BrowserContext): Promise<void> {
    if (store === undefined || !store.hasOriginState) return;
    const states = store.originStates();
    if (states.length === 0) return;
    await context.addInitScript(seedAbsentOriginStorage, states);
  }

  /**
   * Takes the context's origin storage back into the run's store before the
   * context is destroyed.
   *
   * `phases/testing.ts` closes Chromium at the end of each batch, so this is
   * the only moment the identity — and whatever the app derived from it — can
   * be carried to the next one. Best-effort by contract: a browser that has
   * already crashed cannot report its storage, and losing it is not worth
   * throwing out of a teardown path.
   */
  async function captureOriginState(context: BrowserContext): Promise<void> {
    if (store === undefined) return;
    try {
      const state = await context.storageState();
      if (state.origins.length > 0) store.syncOriginStateFromBrowser(state.origins);
    } catch {
      // See above — teardown never fails the batch.
    }
  }

  /**
   * Attaches the run's bearer token to requests bound for the target.
   *
   * Per request through a route handler rather than the context's
   * `extraHTTPHeaders`, for one reason that matters: `extraHTTPHeaders` is
   * unconditional, and a page pulls fonts, scripts and analytics from origins
   * that are not the target. That would send a live session token to every
   * third-party host the product happens to embed. The origin check here is
   * the same allowlist `resolveTargetUrl` enforces for navigation, applied to
   * subresources too.
   *
   * A header the page set itself is left alone, matching `withSessionAuth` in
   * `./http-capture.ts` — an app that manages its own `Authorization` is
   * testing its own auth, and overwriting it would make every negative case
   * pass for the wrong reason.
   */
  /**
   * Private, loopback, link-local and cluster-local destinations that a
   * target page must never be able to reach through Chromium's network
   * stack. Public third-party CDN origins stay allowed for subresources;
   * an off-origin top-level navigation is refused outright so a redirect
   * cannot carry the page to another origin before capture-time checks.
   */
  function isPrivateOrLocalHost(hostname: string): boolean {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      host === 'localhost' ||
      host === '::1' ||
      host === '0:0:0:0:0:0:0:1' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.svc') ||
      host.endsWith('.cluster.local')
    ) {
      return true;
    }
    if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) {
      return true;
    }
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) {
      return true;
    }
    return /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host);
  }

  async function authorizeTargetRequests(context: BrowserContext, auth: SessionAuthorization): Promise<void> {
    await context.route('**/*', async (route) => {
      const request = route.request();
      let url: URL;
      try {
        url = new URL(request.url());
      } catch {
        await route.continue();
        return;
      }
      if (!permittedOriginSet.has(url.origin)) {
        const isNavigation =
          typeof request.isNavigationRequest === 'function' && request.isNavigationRequest();
        if (isNavigation || isPrivateOrLocalHost(url.hostname)) {
          await route.abort('blockedbyclient');
          return;
        }
        await route.continue();
        return;
      }
      try {
        const headers = await request.allHeaders();
        if (headers.authorization !== undefined) {
          await route.continue();
          return;
        }
        await route.continue({ headers: { ...headers, authorization: await auth.authorization(AbortSignal.timeout(timeoutMs)) } });
      } catch {
        // A renewal failure must not abort the navigation: the target answering
        // 401 is a true observation the run can report, whereas a dead request
        // is an observation about us.
        await route.continue();
      }
    });
  }

  /**
   * Attaches a WebAuthn virtual authenticator to the page.
   *
   * Without one, every passkey capability is unreachable and comes back
   * blocked — not because the product is broken, but because Chromium has no
   * authenticator to talk to and `navigator.credentials.create()` rejects with
   * NotAllowedError before the product's code is ever exercised. A blocked
   * capability that only this runner's environment blocks is a platform
   * defect, not a finding about the target.
   *
   * The options are chosen so a passkey flow completes with no human present:
   *
   *   transport 'internal'          — a *platform* authenticator, so
   *                                   `isUserVerifyingPlatformAuthenticatorAvailable()`
   *                                   resolves true and the product offers the
   *                                   passkey path at all.
   *   hasResidentKey                — discoverable credentials, which is what
   *                                   usernameless "Sign in with a passkey"
   *                                   requires.
   *   hasUserVerification +
   *   isUserVerified                — UV succeeds without a fingerprint or PIN.
   *   automaticPresenceSimulation   — the touch is simulated, so nothing waits
   *                                   on a gesture that will never come.
   *
   * Only when interactions are permitted. Under a non-destructive policy the
   * model has no `click`/`fill` to drive a registration form with, and a
   * credential store is state this run has no business creating.
   *
   * Best-effort in three ways, all deliberate: CDP is Chromium-only, the
   * injected `launch` in tests hands back a context with no `newCDPSession` at
   * all, and an older Chromium may not carry the WebAuthn domain. None of
   * those is a reason to fail a navigation — a run without an authenticator is
   * exactly as capable as every run before this one.
   */
  async function attachVirtualAuthenticator(context: BrowserContext, page: Page): Promise<void> {
    if (config.nonDestructiveOnly) return;
    // Read off the object rather than called through the typed handle: the
    // stub context tests inject has no `newCDPSession` at all, and reaching
    // for `.bind` on undefined would throw where this must not.
    const { newCDPSession } = context as { newCDPSession?: unknown };
    if (typeof newCDPSession !== 'function') return;
    try {
      const cdp = await context.newCDPSession(page);
      await cdp.send('WebAuthn.enable');
      await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: {
          protocol: 'ctap2',
          transport: 'internal',
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
          automaticPresenceSimulation: true,
        },
      });
    } catch {
      // Swallowed on purpose — see the contract on `preparePage`.
    }
  }

  /**
   * The page's own error output, buffered between tool calls. One per runtime
   * rather than per page — see `./console-capture.ts`.
   */
  const consoleLedger = new PageConsoleLedger();

  const browserSession = new BrowserSession(
    launch,
    timeoutMs,
    async (context, firstTime) => {
      // Every time: the run may have logged in or out over `http_request`
      // since the last batch, and `applyCookies` replaces rather than merges.
      await applyCookies(context);
      if (!firstTime) return;
      // Once per context, because both of these accumulate — see
      // `RetainedBrowser`. On a context created for this batch that is the
      // same thing as "every time".
      await applyOriginState(context);
      if (config.session !== undefined) await authorizeTargetRequests(context, config.session);
    },
    async (context, page) => {
      // The console listener goes on first. The authenticator is optional to
      // the batch — a browser without CDP still tests everything but passkeys
      // — while a page that has already navigated before anything listened
      // has produced errors nothing can now recover.
      consoleLedger.attach(page);
      await attachVirtualAuthenticator(context, page);
    },
    config.retained ?? null,
  );

  /** True when this run has anything to authenticate with — used only for what the tool reports back. */
  function carriesSession(): boolean {
    return config.session !== undefined || (store?.size ?? 0) > 0;
  }

  /**
   * Re-syncs the shared jar with the context around a navigation.
   *
   * Both directions, and both are load-bearing. Inbound: the model normally
   * logs in over `http_request` *after* the browser context was created, so a
   * context prepared once at launch would still be anonymous. Outbound: when
   * interactions are permitted the login may instead happen in the page, and
   * `http_request` has to inherit that.
   *
   * Each direction replaces rather than merges, so a session ending
   * propagates as reliably as a session starting. Only the two together let a
   * run observe both a signed-in and a signed-out application.
   */
  async function syncCookies(direction: 'in' | 'out'): Promise<void> {
    const context = browserSession.currentContext;
    if (store === undefined || context === null) return;
    if (direction === 'in') {
      await applyCookies(context);
      return;
    }
    store.syncFromBrowser(await context.cookies());
  }

  /**
   * Re-checks that the page is still on the target before anything is
   * recorded. `page.goto` only ever receives a resolved same-origin URL, but a
   * page can redirect or script its own navigation, and the origin that
   * matters for a capture is the one that produced the pixels.
   */
  function offTarget(page: Page): string | null {
    const current = page.url();
    if (current === 'about:blank') return 'no page has been opened yet — call browser_open first';
    return resolveTargetUrl(permittedOrigins, current) === null
      ? `the page has navigated to ${new URL(current).origin}, which is outside the target under test`
      : null;
  }

  /** Shared refusal for the two interacting tools under a non-destructive policy. */
  /**
   * The screenshot half of an inspection: masked, ceiling-checked and
   * recorded exactly as `browser_screenshot` does it, because it is the same
   * artifact with the same rules and a second copy of those rules is a second
   * chance to disagree about which pixels a credential may reach.
   *
   * Returns the id rather than an outcome: a viewport whose image was too
   * large still produced measurements worth reporting, so the caller says so
   * and carries on rather than losing the whole inspection to one PNG.
   */
  async function captureViewportEvidence(
    page: Page,
    summary: string,
  ): Promise<{ evidenceId: string | null; problem?: string; images?: readonly ToolImage[] }> {
    try {
      const mask = await maskLocatorsFor(page, config.knownSecrets);
      const bytes = await page.screenshot({ fullPage: false, type: 'png', mask, maskColor: '#000000' });
      if (bytes.byteLength > SCREENSHOT_LIMIT) {
        return {
          evidenceId: null,
          problem: `the image is ${String(Math.round(bytes.byteLength / 1024))}KB, over the ${String(SCREENSHOT_LIMIT / 1024)}KB artifact ceiling`,
        };
      }
      const captured = config.recorder.recordBinary({
        kind: 'screenshot',
        contentType: 'image/png',
        summary: `${summary} — ${new URL(page.url()).pathname}`,
        bytes,
        call: { path: new URL(page.url()).pathname },
      });
      return { evidenceId: captured.evidence_id, images: modelImage(bytes, summary) };
    } catch (error) {
      return { evidenceId: null, problem: error instanceof Error ? error.message : String(error) };
    }
  }

  function refuseInteraction(action: string): BrowserToolOutcome {
    return outcome(
      `Refused: ${action} is not permitted for this run. This target is under a non-destructive policy, and a ` +
        `click or a form submission issues a request whose method this tool does not choose. Navigate and ` +
        `screenshot instead, and report the capability as blocked rather than attempting to work around this.`,
      true,
    );
  }

  /**
   * Where the page is now, as a path, so an artifact recorded about it says
   * which rendering it came from.
   */
  function currentPath(): string {
    const page = browserSession.currentPage;
    if (page === null) return '/';
    try {
      const url = new URL(page.url());
      return url.protocol === 'about:' ? '/' : `${url.pathname}${url.search}`;
    } catch {
      return '/';
    }
  }

  /**
   * Runs a page-driving tool and appends whatever the page said about itself
   * while it ran.
   *
   * Applied by wrapping rather than at each `outcome(...)` site, because the
   * console has to come back from a *refusal* as much as from a success: a
   * click that timed out because the page threw is the case where the error is
   * the entire answer, and that path returns early from a dozen places.
   */
  async function withConsole(call: () => Promise<BrowserToolOutcome>): Promise<BrowserToolOutcome> {
    const result = await call();
    const notice = captureConsoleLog(config.recorder, consoleLedger, currentPath());
    return notice === null ? result : { ...result, text: `${result.text}\n\n${notice}` };
  }

  const driving: BrowserRuntime = {
    instructions: config.nonDestructiveOnly
      ? BROWSER_INSTRUCTIONS
      : `${BROWSER_INSTRUCTIONS}\n${BROWSER_PASSKEY_INSTRUCTIONS}`,
    interactionsPermitted: !config.nonDestructiveOnly,

    async open(args: BrowserOpenArgs): Promise<BrowserToolOutcome> {
      const url = resolveTargetUrl(permittedOrigins, args.path);
      if (url === null) {
        return outcome(
          `Refused: "${args.path}" does not resolve inside the target under test. Only paths on the target are reachable.`,
          true,
        );
      }
      try {
        const page = await browserSession.current();
        await syncCookies('in');
        const response = await page.goto(url.toString(), { waitUntil: 'domcontentloaded' });
        await syncCookies('out');
        const title = await page.title();
        return outcome(
          [
            `Opened ${url.pathname}${url.search} (HTTP ${String(response?.status() ?? 0)})`,
            `Title: ${title}`,
            // Said out loud because the alternative failure is silent and
            // expensive: a page that renders a login screen looks like a
            // product defect, and gets reported as one, when it is really this
            // run arriving anonymous.
            carriesSession()
              ? "This browser carries the run's authenticated session, so logged-in pages should render as the test account sees them."
              : 'This run holds no session, so only pages reachable without signing in will render as intended.',
            'Take a screenshot with browser_screenshot to capture this as evidence.',
          ].join('\n'),
        );
      } catch (error) {
        return outcome(
          `Could not open ${url.pathname}${url.search}: ${error instanceof Error ? error.message : String(error)}`,
          true,
        );
      }
    },

    async screenshot(args: BrowserScreenshotArgs): Promise<BrowserToolOutcome> {
      let page: Page;
      try {
        page = await browserSession.current();
      } catch (error) {
        return outcome(
          `The browser could not be started: ${error instanceof Error ? error.message : String(error)}`,
          true,
        );
      }

      const wandered = offTarget(page);
      if (wandered !== null) {
        return outcome(`Refused: ${wandered}. Nothing was captured.`, true);
      }

      try {
        const mask = await maskLocatorsFor(page, config.knownSecrets);
        const bytes = await page.screenshot({
          fullPage: args.fullPage ?? false,
          type: 'png',
          mask,
          // Playwright's default mask colour is a translucent pink; an opaque
          // box is the point here, so it cannot be read through.
          maskColor: '#000000',
        });

        if (bytes.byteLength > SCREENSHOT_LIMIT) {
          // Refused rather than truncated: half a PNG is not a smaller
          // screenshot, it is a corrupt file that would fail the control
          // plane's digest check after the finding had already cited it.
          return outcome(
            `The screenshot is ${String(Math.round(bytes.byteLength / 1024))}KB, over the ${String(
              SCREENSHOT_LIMIT / 1024,
            )}KB artifact ceiling, so it was not captured. Retry with full_page omitted to capture the viewport only.`,
            true,
          );
        }

        const captured = config.recorder.recordBinary({
          kind: 'screenshot',
          contentType: 'image/png',
          summary: `${args.summary} — ${new URL(page.url()).pathname}`,
          bytes,
          // The page as the browser actually had it, read back from `page.url()`
          // rather than from anything the model passed. No method or status: a
          // screenshot is of a rendered page, and the navigation that produced
          // it may have been several redirects and interactions ago, so
          // claiming one would be inventing precision this does not have.
          call: { path: new URL(page.url()).pathname },
        });

        const images = modelImage(bytes, args.summary);
        return outcome(
          [
            `Captured ${String(Math.round(bytes.byteLength / 1024))}KB screenshot of ${new URL(page.url()).pathname}`,
            `evidence_id: ${captured.evidence_id}`,
            'Cite this exact evidence_id in any finding this screenshot supports.',
            images.length > 0
              ? 'The image itself is attached to this result — what you are looking at is the same file stored under that evidence_id, so anything you can see in it, a reader can check.'
              : `The image is ${String(Math.round(bytes.byteLength / 1024))}KB, over the ${String(
                  MODEL_CONTEXT_IMAGE_LIMIT / 1024,
                )}KB ceiling for images in context, so it was stored but not attached. You have not seen this page. Do not describe it.`,
            mask.length > 0
              ? `${String(mask.length)} element(s) displaying injected credentials were masked before capture, and are black boxes in the image.`
              : '',
          ]
            .filter((line) => line !== '')
            .join('\n'),
          false,
          images,
        );
      } catch (error) {
        return outcome(`The screenshot failed: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },

    async inspect(args: BrowserInspectArgs): Promise<BrowserToolOutcome> {
      let page: Page;
      try {
        page = await browserSession.current();
      } catch (error) {
        return outcome(`The browser could not be started: ${error instanceof Error ? error.message : String(error)}`, true);
      }

      // Two modes, and what separates them is what the measurement is *of*.
      //
      // With a path, navigation is part of this call rather than left to a
      // prior `browser_open`, because the measurement is only meaningful
      // together with the viewport it was taken at, and a page opened at one
      // width and measured at another is a measurement of neither.
      //
      // Without one, this measures the page as it currently stands — the state
      // a `click` or a `fill` put it in. Such a state has no URL, so
      // navigating is the one thing certain to destroy it, and so is a second
      // viewport: re-establishing an interaction at a new width is not
      // something this call can do, and silently reloading to get there would
      // return a measurement of the page *behind* the modal while captioning
      // it as the modal. So the in-place mode measures once, at the width the
      // page is already at, and the report says which mode ran rather than
      // presenting one viewport as though a comparison had been made.
      const inPlace = args.path === undefined;

      let url: URL | null = null;
      if (!inPlace) {
        url = resolveTargetUrl(permittedOrigins, args.path ?? '');
        if (url === null) {
          return outcome(
            `Refused: "${args.path ?? ''}" does not resolve inside the target under test. Only paths on the target are reachable, and nothing was measured.`,
            true,
          );
        }
      } else {
        const wandered = offTarget(page);
        if (wandered !== null) {
          return outcome(
            `Refused: ${wandered}. An inspection with no path measures the page this run already has open, so there has to be one and it has to be on the target. Nothing was measured.`,
            true,
          );
        }
      }

      // `viewportSize()` is absent on the stub context tests inject and null
      // for a page sized by the window rather than the API. Neither is worth
      // refusing over — the width is a label on the report, not the
      // measurement, and the probe reads the real one out of the page itself.
      const currentSize = inPlace && typeof page.viewportSize === 'function' ? page.viewportSize() : null;
      const viewports: readonly ProbeViewport[] = inPlace
        ? [{ label: 'as opened', width: currentSize?.width ?? 0, height: currentSize?.height ?? 0 }]
        : args.viewports === undefined || args.viewports.length === 0
          ? DEFAULT_PROBE_VIEWPORTS
          : args.viewports;
      const sections: string[] = [];
      const evidenceIds: string[] = [];
      const images: ToolImage[] = [];
      const failures: string[] = [];

      for (const viewport of viewports) {
        try {
          let status: number | null = null;
          if (!inPlace && url !== null) {
            await page.setViewportSize({ width: viewport.width, height: viewport.height });
            await syncCookies('in');
            const response = await page.goto(url.toString(), { waitUntil: 'load' });
            await syncCookies('out');
            status = response?.status() ?? 0;

            // The layout a user sees is the one after the page's own scripts have
            // settled, not the one at `load`. A fixed pause is crude, and it is
            // what a probe that must not depend on the product's own idea of
            // "ready" can honestly do.
            await page.waitForTimeout(SETTLE_MS);

            const wandered = offTarget(page);
            if (wandered !== null) {
              failures.push(`${viewport.label}: refused — ${wandered}. Nothing was measured at this viewport.`);
              continue;
            }
          }

          const measurement: LayoutMeasurement = await page.evaluate(measureLayoutInPage, {
            contrastNormal: CONTRAST_AA_NORMAL,
            contrastLarge: CONTRAST_AA_LARGE,
            largeTextPx: LARGE_TEXT_PX,
            largeTextBoldPx: LARGE_TEXT_BOLD_PX,
            minTapTargetPx: MIN_TAP_TARGET_PX,
            minLegibleTextPx: MIN_LEGIBLE_TEXT_PX,
            maxPerKind: MAX_OBSERVATIONS_PER_KIND,
            maxElements: MAX_ELEMENTS_SCANNED,
            overflowSlackPx: OVERFLOW_SLACK_PX,
            viewportLabel: viewport.label,
          });

          const captured = await captureViewportEvidence(
            page,
            inPlace
              ? `${args.summary} — as opened${viewport.width === 0 ? '' : ` at ${String(viewport.width)}px`}`
              : `${args.summary} — ${viewport.label} ${String(viewport.width)}x${String(viewport.height)} (HTTP ${String(status ?? 0)})`,
          );
          const capturedImages = captured.images ?? [];
          if (captured.evidenceId === null) {
            failures.push(`${viewport.label}: measured, but the screenshot could not be captured — ${captured.problem ?? 'unknown'}. The measurements below stand; there is no image to cite for them.`);
          } else {
            evidenceIds.push(captured.evidenceId);
            images.push(...capturedImages);
          }

          // Each section says for itself whether an image came with it.
          //
          // The summary line used to claim the attached images were "in the
          // same order as the sections above", which is true only while every
          // viewport yields one. A viewport whose PNG is over the context
          // ceiling is stored and NOT attached, so a two-viewport inspection
          // where the phone shot is oversized attaches one image — and the
          // model, following the ordering it was promised, reads the desktop
          // rendering as the phone one and reports a responsive defect that
          // does not exist.
          //
          // Position cannot carry the association, so the section carries it.
          sections.push(
            [
              formatLayoutReport(measurement),
              captured.evidenceId === null
                ? 'No screenshot was captured at this viewport.'
                : `evidence_id: ${captured.evidenceId}${
                    capturedImages.length > 0
                      ? ' (the rendering for this viewport is attached to this result)'
                      : ' (stored, but NOT attached — it is over the size ceiling for images in context. You have not seen this viewport; report only its measurements.)'
                  }`,
            ].join('\n'),
          );
        } catch (error) {
          failures.push(`${viewport.label}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      // What the report calls the thing it measured. An in-place inspection
      // has a path but is not *about* that path — it is about a state the path
      // does not by itself produce — so the wording has to keep the reader
      // from citing it as a measurement of the page at that URL.
      const where = inPlace
        ? `${new URL(page.url()).pathname} in the state this run left it`
        : `${url?.pathname ?? ''}${url?.search ?? ''}`;

      if (sections.length === 0) {
        return outcome(
          [`Nothing could be measured at ${where}.`, ...failures].join('\n'),
          true,
        );
      }

      return outcome(
        [
          inPlace
            ? `Layout inspection of ${where}, measured without navigating, at the width the page was already at. One viewport only: this state has no URL to re-open at a second width, so nothing here says how it behaves at another.`
            : `Layout inspection of ${where} at ${String(sections.length)} of ${String(viewports.length)} viewport(s).`,
          '',
          sections.join('\n\n'),
          failures.length === 0 ? '' : `\nViewports that could not be measured:\n${failures.map((line) => `  - ${line}`).join('\n')}`,
          '',
          // Deliberately does NOT promise a positional mapping. Each section
          // above says whether its own rendering is attached, because a
          // viewport over the context ceiling is stored without being
          // attached and any index-based correspondence silently breaks.
          images.length === 0
            ? 'No image is attached to this result. You have not seen this page; report only the measurements above.'
            : `${String(images.length)} of ${String(evidenceIds.length)} rendering(s) are attached to this result, in section order — each section says whether its own is among them. They are the same files stored under the evidence_ids given, so anything you can see in them a reader can open and check. The measurements are still the citation — an image shows you what a number could not, it does not replace it.`,
          evidenceIds.length === 0
            ? 'No evidence_id was produced, so no finding about this page can be admitted — say so rather than filing one.'
            : 'Cite the evidence_id of the viewport a finding is about. A measurement quoted without its evidence_id is not admissible.',
        ]
          .filter((line) => line !== '')
          .join('\n'),
        false,
        images,
      );
    },

    async measure(args: BrowserMeasureArgs): Promise<BrowserToolOutcome> {
      let page: Page;
      try {
        page = await browserSession.current();
      } catch (error) {
        return outcome(`The browser could not be started: ${error instanceof Error ? error.message : String(error)}`, true);
      }

      // Navigation belongs to this call for a stronger reason than it does to
      // `inspect`: a performance measurement is a measurement *of a
      // navigation*. A page already open has already loaded, its navigation
      // timing describes whatever happened to it before, and measuring it
      // would report someone else's page load under this path's name.
      const url = resolveTargetUrl(permittedOrigins, args.path);
      if (url === null) {
        return outcome(
          `Refused: "${args.path}" does not resolve inside the target under test. Only paths on the target are reachable, and nothing was measured.`,
          true,
        );
      }

      // A warm cache is the difference between reporting what a product ships
      // and reporting what it re-uses. Clearing it is Chromium-specific and is
      // allowed to fail: the measurement is still worth taking, and the state
      // it was taken in travels with it into the report rather than being
      // assumed. See `formatPerformanceReport`, which says which one happened.
      let cacheState: CacheState = 'warm_or_unknown';
      try {
        const cdp = await page.context().newCDPSession(page);
        try {
          await cdp.send('Network.clearBrowserCache');
          cacheState = 'cleared';
        } finally {
          await cdp.detach();
        }
      } catch {
        cacheState = 'warm_or_unknown';
      }

      try {
        await page.setViewportSize({ width: DEFAULT_PERFORMANCE_VIEWPORT.width, height: DEFAULT_PERFORMANCE_VIEWPORT.height });
        await syncCookies('in');
        const response = await page.goto(url.toString(), { waitUntil: 'load' });
        await syncCookies('out');
        await page.waitForTimeout(SETTLE_MS);

        const wandered = offTarget(page);
        if (wandered !== null) {
          return outcome(`Refused: ${wandered}. Nothing was measured, and no performance claim about ${args.path} can be made from this call.`, true);
        }

        const measurement: PerformanceMeasurement = await page.evaluate(measurePerformanceInPage, {
          lcpGoodMs: LCP_GOOD_MS,
          lcpPoorMs: LCP_POOR_MS,
          clsGood: CLS_GOOD,
          clsPoor: CLS_POOR,
          fcpGoodMs: FCP_GOOD_MS,
          fcpPoorMs: FCP_POOR_MS,
          ttfbGoodMs: TTFB_GOOD_MS,
          ttfbPoorMs: TTFB_POOR_MS,
          tbtGoodMs: TBT_GOOD_MS,
          tbtPoorMs: TBT_POOR_MS,
          longTaskMs: LONG_TASK_MS,
          maxListed: MAX_RESOURCES_LISTED,
          maxResources: MAX_RESOURCES_SCANNED,
          compressibleFloorBytes: COMPRESSIBLE_FLOOR_BYTES,
          clsSessionGapMs: CLS_SESSION_GAP_MS,
          clsSessionMaxMs: CLS_SESSION_MAX_MS,
          viewportLabel: DEFAULT_PERFORMANCE_VIEWPORT.label,
          cacheState,
          observerFlushMs: OBSERVER_FLUSH_MS,
        });

        const report = formatPerformanceReport(measurement);

        // The measurement itself is the evidence, and this is where D6 parts
        // company with D5. A screenshot proves what a page looked like; it
        // proves nothing whatever about how long it took or what it cost to
        // get there. So the artifact a performance finding cites is the report
        // below — a reader without the repository, the run or the browser can
        // check every number in it against the claim made from it.
        const recorded = config.recorder.record({
          kind: 'test_output',
          contentType: 'text/plain',
          summary: `Performance measurement — ${args.summary} (${url.pathname}${url.search}, HTTP ${String(response?.status() ?? 0)})`,
          body: report,
          call: { path: `${url.pathname}${url.search}` },
        });

        // The screenshot is corroborating, not the citation: it is what the
        // bytes bought, at the width they were measured at. A viewport whose
        // image is over the ceiling costs the image and not the measurement.
        const captured = await captureViewportEvidence(
          page,
          `${args.summary} — performance viewport ${String(DEFAULT_PERFORMANCE_VIEWPORT.width)}x${String(DEFAULT_PERFORMANCE_VIEWPORT.height)}`,
        );

        return outcome(
          [
            `Performance measurement of ${url.pathname}${url.search}.`,
            '',
            report,
            '',
            `evidence_id: ${recorded.evidence_id} (kind: test_output) — this is the measurement. Cite THIS id in any performance finding about this page.`,
            captured.evidenceId === null
              ? `No screenshot accompanies it: ${captured.problem ?? 'the capture failed'}.`
              : `evidence_id: ${captured.evidenceId} (kind: screenshot) — what the page rendered at this width. Corroborating only; a screenshot is not evidence of a page's speed.`,
          ].join('\n'),
        );
      } catch (error) {
        return outcome(`The performance measurement failed: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },

    async usability(args: BrowserUsabilityArgs): Promise<BrowserToolOutcome> {
      let page: Page;
      try {
        page = await browserSession.current();
      } catch (error) {
        return outcome(`The browser could not be started: ${error instanceof Error ? error.message : String(error)}`, true);
      }

      // With a path, navigation belongs to this call, because the tab order of
      // a page is a property of a freshly loaded document and a page some
      // earlier tool left half-way through a flow has a tab sequence that is a
      // fact about that state rather than about the page.
      //
      // Without one, that state is precisely what is being asked about. The
      // tab order of an open dialog, an expanded menu or a form displaying the
      // message it gives a rejected value is a real and separately measurable
      // thing — whether focus moves into the dialog, whether it can be taken
      // back out again, whether the page behind it is still reachable, whether
      // the error the form just printed is announced to anyone who cannot see
      // it. None of those states has a URL, so loading one is the single
      // action certain to destroy it, and a report captioned as the dialog
      // while describing the page behind it would be worse than no report at
      // all. So the in-place mode navigates nothing, resizes nothing, and says
      // in its own output which of the two it was.
      const inPlace = args.path === undefined;

      let url: URL | null = null;
      if (!inPlace) {
        url = resolveTargetUrl(permittedOrigins, args.path ?? '');
        if (url === null) {
          return outcome(
            `Refused: "${args.path ?? ''}" does not resolve inside the target under test. Only paths on the target are reachable, and nothing was measured.`,
            true,
          );
        }
      } else {
        const wandered = offTarget(page);
        if (wandered !== null) {
          return outcome(
            `Refused: ${wandered}. An inspection with no path walks the page this run already has open, so there has to be one and it has to be on the target. Nothing was measured.`,
            true,
          );
        }
      }

      try {
        let status: number | null = null;
        if (!inPlace && url !== null) {
          await page.setViewportSize({ width: DEFAULT_USABILITY_VIEWPORT.width, height: DEFAULT_USABILITY_VIEWPORT.height });
          await syncCookies('in');
          const response = await page.goto(url.toString(), { waitUntil: 'load' });
          await syncCookies('out');
          status = response?.status() ?? 0;
          await page.waitForTimeout(SETTLE_MS);

          const wandered = offTarget(page);
          if (wandered !== null) {
            return outcome(`Refused: ${wandered}. Nothing was measured, and no usability claim about ${args.path ?? ''} can be made from this call.`, true);
          }
        } else {
          // The same settle as after a load, for the same reason: a dialog that
          // has just been opened is usually still animating, and an element
          // read mid-transition is measured at whatever opacity or offset the
          // animation had got to.
          await page.waitForTimeout(SETTLE_MS);
        }

        // Before the static pass, not after: an autofocused element measured
        // while it holds focus records its focused appearance as its
        // unfocused baseline. See `resetFocusInPage`.
        const autofocused = await page.evaluate(resetFocusInPage);

        const statics: UsabilityStatics = await page.evaluate(measureUsabilityInPage, {
          maxElements: MAX_USABILITY_ELEMENTS_SCANNED,
          maxPerKind: MAX_USABILITY_OBSERVATIONS_PER_KIND,
          skipLinkWithinStops: SKIP_LINK_WITHIN_STOPS,
          viewportLabel: inPlace ? 'as opened' : DEFAULT_USABILITY_VIEWPORT.label,
          vagueNames: VAGUE_LINK_NAMES,
          scaffoldTitles: SCAFFOLD_TITLES,
          focusableSelector: USABILITY_FOCUSABLE_SELECTOR,
          interactiveRoles: USABILITY_INTERACTIVE_ROLES,
          typedInputTypes: USABILITY_TYPED_INPUT_TYPES,
          fieldPurposes: serialisableFieldPurposes(),
        });

        const focus = await walkTabOrder(page, statics, offTarget);

        // A page can navigate itself while the walk is running, and a report
        // about a page the run wandered onto is worse than no report. Checked
        // again here rather than only before the walk, because everything
        // recorded below is recorded as evidence about `args.path`.
        const wanderedDuringWalk = offTarget(page);
        if (wanderedDuringWalk !== null) {
          return outcome(
            `Refused: ${wanderedDuringWalk}. The page navigated away during the keyboard traversal, so nothing measured here is about ${inPlace ? 'the state this run had open' : args.path ?? ''} and none of it was recorded.`,
            true,
          );
        }

        // What the report calls the thing it measured. An in-place inspection
        // happens at a path but is not *about* that path — it is about a state
        // the path does not by itself produce — so the wording has to keep the
        // reader from citing it as a measurement of the page at that URL. Same
        // distinction `inspect` draws, drawn the same way.
        const at = inPlace ? new URL(page.url()) : url;
        const where = `${at?.pathname ?? ''}${at?.search ?? ''}`;

        const measurement: UsabilityMeasurement = { ...statics, focus };
        const report = [
          inPlace
            ? `This inspection was taken IN PLACE. Everything below describes the state this run had the page in when it ran, not what ${where} loads on its own — a dialog, an expanded menu or a form showing the message it gave a rejected value has its own tab order, and that is what was walked. A finding from this report must name the state, and none of it says the page at that URL behaves the same way.\n`
            : '',
          formatUsabilityReport(measurement),
          // Measured against a real Chromium, because it is not what blurring
          // looks like it should do: the browser's *sequential focus
          // navigation starting point* is set by the click that built the
          // state and survives `resetFocusInPage`, which only clears
          // `activeElement`. So an in-place traversal resumes from where the
          // state left off rather than from the top of the document — which is
          // the more useful measurement, being where a keyboard user who just
          // reached this state actually is, and a report claiming it counted
          // from the top would turn "the dialog has two stops" into "the page
          // has two stops".
          //
          // Said unconditionally rather than keyed on `autofocused`, because a
          // click on something unfocusable moves the starting point while
          // leaving `activeElement` on the body — so a null there is not
          // evidence the walk began at the start of the document.
          inPlace
            ? '\nThe traversal above resumed from wherever this state left the browser\'s focus position — where a keyboard user who had just reached this state would be — and not from the top of the document. Anything earlier in the document was NOT walked by this call, and its absence from the tab order above is not a clean result for it. The inspection of this path with no state is what covers that part.'
            : autofocused === null
              ? ''
              : `\nThis page moved focus to a <${autofocused}> on load. The traversal above was measured from the start of the document regardless, so the stop numbers are what a keyboard user pressing Tab from the top would count.`,
        ]
          .filter((part) => part !== '')
          .join('\n');

        // The citation is the report, as it is for D6 and for the same reason:
        // a screenshot of a page proves nothing about whether that page can be
        // operated without a mouse. A reader with neither the run nor the
        // browser can check every line below against the claim made from it.
        const recorded = config.recorder.record({
          kind: 'test_output',
          contentType: 'text/plain',
          summary: inPlace
            ? `Interaction inspection — ${args.summary} (${where}, in the state this run left it)`
            : `Interaction inspection — ${args.summary} (${where}, HTTP ${String(status ?? 0)})`,
          body: report,
          call: { path: where },
        });

        // `viewportSize()` is absent on the stub context tests inject and null
        // for a page sized by the window rather than the API. Neither is worth
        // refusing over — the width is a label on the caption, not the
        // measurement, which the probe reads out of the page itself.
        const currentSize = inPlace && typeof page.viewportSize === 'function' ? page.viewportSize() : null;

        // Corroborating only. It does show one thing the report cannot: where
        // focus was left sitting when the walk stopped.
        //
        // In place the caption carries `— as opened`, the same token
        // `inspect` uses, because for a run whose tool calls never leave the
        // process the caption is the only external witness that an
        // interaction happened at all.
        const captured = await captureViewportEvidence(
          page,
          inPlace
            ? `${args.summary} — as opened${currentSize === null ? '' : ` at ${String(currentSize.width)}px`}, interaction viewport`
            : `${args.summary} — interaction viewport ${String(DEFAULT_USABILITY_VIEWPORT.width)}x${String(DEFAULT_USABILITY_VIEWPORT.height)}`,
        );

        return outcome(
          [
            inPlace
              ? `Interaction inspection of ${where} in the state this run left it.`
              : `Interaction inspection of ${where} (HTTP ${String(status ?? 0)}).`,
            '',
            report,
            '',
            `evidence_id: ${recorded.evidence_id} (kind: test_output) — this is the measurement. Cite THIS id in any usability finding about this page.`,
            captured.evidenceId === null
              ? `No screenshot accompanies it: ${captured.problem ?? 'the capture failed'}.`
              : `evidence_id: ${captured.evidenceId} (kind: screenshot) — the page with focus where the walk left it. Corroborating only.`,
          ].join('\n'),
        );
      } catch (error) {
        return outcome(`The interaction inspection failed: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },

    async click(args: BrowserClickArgs): Promise<BrowserToolOutcome> {
      if (config.nonDestructiveOnly) return refuseInteraction('clicking');
      try {
        const page = await browserSession.current();
        const wandered = offTarget(page);
        if (wandered !== null) return outcome(`Refused: ${wandered}.`, true);
        await page.click(args.selector);
        return outcome(`Clicked ${args.selector}. Now at ${new URL(page.url()).pathname}.`);
      } catch (error) {
        return outcome(
          `Could not click ${args.selector}: ${error instanceof Error ? error.message : String(error)}`,
          true,
        );
      }
    },

    async fill(args: BrowserFillArgs): Promise<BrowserToolOutcome> {
      if (config.nonDestructiveOnly) return refuseInteraction('filling a form field');
      try {
        const page = await browserSession.current();
        const wandered = offTarget(page);
        if (wandered !== null) return outcome(`Refused: ${wandered}.`, true);
        await page.fill(args.selector, args.value);
        return outcome(`Filled ${args.selector}.`);
      } catch (error) {
        return outcome(
          `Could not fill ${args.selector}: ${error instanceof Error ? error.message : String(error)}`,
          true,
        );
      }
    },

    /**
     * An HTTP request issued by the page rather than by this process.
     *
     * The whole reason this exists next to `http_request` is stated in
     * `./page-request.ts`: for a product whose identity is a key its own client
     * holds, a request made from outside that client cannot be signed, and one
     * made from inside it inherits whatever the client installed. The runner
     * still implements no signing scheme; it borrows an environment.
     *
     * Every guard `http_request` applies applies here too, and for the same
     * reasons — the method policy is enforced rather than requested, egress is
     * confined to the target's own origins, and the artifact is minted from the
     * real response. Two extra ones are specific to this tool:
     *
     *  - **A page must already be open on the target.** A request from
     *    `about:blank` carries nothing and would be `http_request` with worse
     *    ergonomics. Refused rather than silently opened, because which page is
     *    open decides which origin's storage the request inherits, and choosing
     *    that for the model would make the result unattributable.
     *  - **A transport failure is reported as this platform's, not the
     *    product's.** A CORS rejection is the browser declining to show this
     *    page the answer. It looks exactly like an outage from inside the page
     *    and is not one, so the model is told so in the same breath.
     */
    async request(args: BrowserRequestArgs): Promise<BrowserToolOutcome> {
      if (config.pageRequestsPermitted !== true) {
        return outcome(
          'Refused: issuing requests from the page is not enabled for this run. Use http_request, which carries ' +
            "this run's session and records the exchange as evidence.",
          true,
        );
      }
      const method = args.method.toUpperCase();
      if (!(allowedMethods as readonly string[]).includes(method)) {
        return outcome(
          `Refused: ${method} is not permitted for this run. This target is under a non-destructive policy, ` +
            `so only ${NON_DESTRUCTIVE_METHODS.join(', ')} requests may be issued. Report the capability as ` +
            `blocked rather than attempting to work around this.`,
          true,
        );
      }

      const url = resolveTargetUrl(permittedOrigins, args.path);
      if (url === null) {
        return outcome(
          `Refused: "${args.path}" does not resolve inside the target under test. Only paths on the target are reachable.`,
          true,
        );
      }

      let page: Page;
      try {
        page = await browserSession.current();
      } catch (error) {
        return outcome(
          `The browser could not be started: ${error instanceof Error ? error.message : String(error)}`,
          true,
        );
      }

      const wandered = offTarget(page);
      if (wandered !== null) {
        return outcome(
          `Refused: ${wandered}. This tool sends the request from inside the page, which is the only way it ` +
            `carries an identity the product's own client holds — so a page of the product has to be open ` +
            `first. Call browser_open, then retry.`,
          true,
        );
      }
      const from = new URL(page.url()).origin;

      try {
        await syncCookies('in');
        const result = await page.evaluate(pageFetch, {
          url: url.toString(),
          method,
          ...(args.headers === undefined ? {} : { headers: args.headers }),
          ...(method === 'GET' || method === 'HEAD' || method === 'OPTIONS' || args.body === undefined
            ? {}
            : { body: args.body }),
          limit: CAPTURE_LIMIT,
        });
        await syncCookies('out');

        if (result.error !== undefined) {
          return outcome(
            `The page at ${from} could not complete ${method} ${url.pathname}${url.search}: ${result.error}\n` +
              `Nothing was captured, and this is not an observation about the product. A request the browser ` +
              `refuses to let this page see — a cross-origin policy rejection is the usual cause — never ` +
              `reached a verdict, so do not file a finding from it. Report the capability blocked if you ` +
              `cannot reach it another way.`,
            true,
          );
        }

        reachLedger.witness(url, result.status);

        const stored = result.truncated
          ? `${result.body}\n\n[truncated at ${String(CAPTURE_LIMIT)} bytes]`
          : result.body;
        const captured = config.recorder.record({
          kind: 'api_response',
          contentType: result.headers['content-type'] ?? 'text/plain',
          summary: `${method} ${url.pathname}${url.search} → ${String(result.status)} (issued from ${from})`,
          body: renderExchange(method, url, result.status, result.statusText, result.headers, stored),
          call: {
            method,
            path: `${url.pathname}${url.search}`,
            status: result.status,
            // `authenticated` is deliberately absent. On `http_request` it
            // records a decision this runner made — whether it attached the
            // run's session — and here the page decided, with whatever its own
            // client attaches, which this process never sees. Reporting `true`
            // because a 200 came back would be inferring a credential from a
            // result, and reporting `false` would deny one that was probably
            // sent. An absent field is the only one of the three that is true.
          },
        });

        const preview = stored.length > PREVIEW_LIMIT ? `${stored.slice(0, PREVIEW_LIMIT)}\n[preview truncated]` : stored;
        return outcome(
          [
            `HTTP ${String(result.status)} ${result.statusText} — ${method} ${url.pathname}${url.search}, issued from inside ${from}.`,
            `evidence_id: ${captured.evidence_id}`,
            UNSIGNED_REJECTION_STATUSES.has(result.status)
              ? `This endpoint refused the caller's identity. Issued from the product's own page, that means ` +
                `the client did not attach a proof this platform could inherit — a limit of this run, not a ` +
                `defect. Emit a BLOCKED: checkpoint for the capability rather than a finding.`
              : 'This endpoint answered the page as an established caller, so a defect visible in this response is the product\'s and may be reported as a finding.',
            '',
            preview,
          ].join('\n'),
        );
      } catch (error) {
        return outcome(
          `Could not issue ${method} ${url.pathname}${url.search} from the page: ${error instanceof Error ? error.message : String(error)}`,
          true,
        );
      }
    },

    reachWitness(): ReachWitness & { entries(): string[] } {
      return reachLedger;
    },

    launchFailure(): string | null {
      return browserSession.startFailure;
    },

    async close(): Promise<void> {
      if (!browserSession.started) return;
      // Before the close, not after: `storageState()` needs a live context,
      // and this is the run's only chance to carry a no-login product's
      // identity (ADR 0044) into the next batch's fresh Chromium.
      const context = browserSession.currentContext;
      if (context !== null) await captureOriginState(context);
      await browserSession.close();
    },
  };

  /**
   * Every page-driving call carries the page's own error output back with it.
   *
   * `reachWitness` and `launchFailure` are reads the phase performs after the
   * browser is deliberately gone, and `close()` is teardown: an artifact
   * recorded there would belong to no tool result and so could never be cited,
   * which is the one thing evidence must not be. An error thrown after the
   * batch's last tool call is therefore lost, and that is the honest trade —
   * there is no turn left in which to show it to anyone.
   */
  return {
    ...driving,
    open: (args) => withConsole(() => driving.open(args)),
    screenshot: (args) => withConsole(() => driving.screenshot(args)),
    click: (args) => withConsole(() => driving.click(args)),
    fill: (args) => withConsole(() => driving.fill(args)),
    inspect: (args) => withConsole(() => driving.inspect(args)),
    measure: (args) => withConsole(() => driving.measure(args)),
    usability: (args) => withConsole(() => driving.usability(args)),
    request: (args) => withConsole(() => driving.request(args)),
  };
}
