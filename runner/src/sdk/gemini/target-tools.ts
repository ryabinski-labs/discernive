/**
 * Gemini adapters for the runner's target-facing tools.
 *
 * Under the Claude Agent SDK these reached the model as in-process MCP
 * servers (`Options.mcpServers`). Gemini has no MCP transport, so the same
 * implementations are exposed as ordinary function declarations instead.
 *
 * The adapters here are deliberately thin. Everything that decides what a
 * run is *allowed* to do — the non-destructive method policy, origin
 * containment, evidence-id minting, the browser's tool subset for a
 * non-destructive target — lives in `tools/http-capture.ts` and
 * `tools/browser.ts` and is shared by both providers. A second
 * implementation of any of that would be a second thing to keep in sync,
 * and the failure mode is a target getting mutated because one provider's
 * copy disagreed about what "non-destructive" means.
 */
import { createHttpCaptureRuntime } from '../../tools/http-capture.js';
import type { HttpCaptureConfig, HttpRequestArgs } from '../../tools/http-capture.js';
import { ALL_METHODS } from '../../tools/http-capture.js';
import { createBrowserRuntime } from '../../tools/browser.js';
import type { ReachWitness } from '../../tools/page-request.js';
import type { BrowserToolConfig } from '../../tools/browser.js';
import type { BuiltinTool } from './builtin-tools.js';

/**
 * Builds the Gemini `http_request` tool, or `null` when the run has no
 * resolvable target — the same contract `createHttpCaptureServer` has, so a
 * run without a target gets no tool rather than one that fails at call time.
 *
 * The method enum offered to the model is the full set, not the permitted
 * subset, on purpose: it mirrors the MCP tool, where a disallowed method is
 * *refused at call time with an explanation* rather than being hidden. A
 * model that cannot see POST reports "the tool has no way to do this"; a
 * model that is refused reports the capability blocked and says why, which
 * is the observation the report needs.
 */
export function createHttpRequestTool(config: HttpCaptureConfig): BuiltinTool | null {
  const runtime = createHttpCaptureRuntime(config);
  if (runtime === null) {
    return null;
  }

  return {
    name: 'http_request',
    description: runtime.description,
    parameters: {
      type: 'object',
      properties: {
        method: { type: 'string', enum: [...ALL_METHODS], description: 'HTTP method.' },
        path: {
          type: 'string',
          description:
            config.apiBaseUrl === undefined || config.apiBaseUrl.length === 0
              ? 'Path and query relative to the target base URL, e.g. "/v1/orders?page=2".'
              : `Path and query relative to the target base URL, e.g. "/v1/orders?page=2", or an absolute URL on the API origin ${config.apiBaseUrl} for API endpoints.`,
        },
        // Gemini's function-declaration schema is an OpenAPI subset with no
        // additionalProperties support, so an open-ended header map cannot
        // be expressed as an object. A JSON string is the honest encoding:
        // the alternative is a fixed list of header names, which would
        // silently drop any header the target actually needs.
        headers: {
          type: 'string',
          description: 'Extra request headers as a JSON object string, e.g. {"Accept":"application/json"}.',
        },
        body: { type: 'string', description: 'Request body, for methods that take one.' },
        anonymous: {
          type: 'boolean',
          description:
            "Send with no session — no cookie, no bearer token. Requests carry the run's session by default, so set this " +
            'whenever you are testing what an unauthenticated caller can reach. Without it a 200 proves only that a ' +
            'signed-in user can reach the endpoint, never that an anonymous one can.',
        },
      },
      required: ['method', 'path'],
    },
    async run(input) {
      const args: HttpRequestArgs = {
        method: typeof input.method === 'string' ? input.method : '',
        path: typeof input.path === 'string' ? input.path : '',
        headers: parseHeaders(input.headers),
        body: typeof input.body === 'string' ? input.body : undefined,
        anonymous: input.anonymous === true,
      };
      const result = await runtime.run(args);
      return result.text;
    },
  };
}

/**
 * The browser tools plus the teardown the pipeline must call, or `null` when
 * the run has no reachable web target.
 *
 * Two properties of the MCP form are preserved here deliberately, because
 * losing either would change what a run is allowed to do rather than merely
 * how it is expressed:
 *
 * 1. **Under a non-destructive policy, `browser_click` and `browser_fill` are
 *    not declared at all.** They are withheld, not refused — the same subset
 *    `createSdkMcpServer` is given. `BrowserRuntime.click`/`fill` also refuse
 *    internally, so the guarantee survives even if a future adapter declares
 *    them anyway; but the model should not see a tool this run can never use.
 * 2. **The session-level instructions still reach the model.** MCP carries
 *    them as server `instructions`; Gemini has no equivalent channel, so they
 *    are appended to `browser_screenshot`'s description — the tool whose use
 *    they are actually about. Dropping them would leave a run that *can*
 *    screenshot but was never told screenshots are the only visual evidence a
 *    finding may cite, which is how a report ends up with no interface images
 *    and a model that thought describing the page was enough.
 */
export function createBrowserTools(config: BrowserToolConfig): {
  tools: BuiltinTool[];
  /** See `BrowserRuntime.launchFailure` — the phase reads this after the batch. */
  launchFailure: () => string | null;
  /** See `BrowserRuntime.reachWitness` — the phase reads this after the batch too, to settle the deferred capabilities. */
  reachWitness: () => ReachWitness & { entries(): string[] };
  close: () => Promise<void>;
} | null {
  const runtime = createBrowserRuntime(config);
  if (runtime === null) {
    return null;
  }

  const tools: BuiltinTool[] = [
    {
      name: 'browser_open',
      description:
        'Open a path on the target under test in a real browser. Use this before browser_screenshot. ' +
        "Paths are relative to the target's base URL; nothing outside the target is reachable.",
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path and query relative to the target base URL, e.g. "/checkout".' },
        },
        required: ['path'],
      },
      async run(input) {
        const result = await runtime.open({ path: typeof input.path === 'string' ? input.path : '' });
        return result.text;
      },
    },
    {
      name: 'browser_screenshot',
      description:
        'Capture the current page as durable evidence and return its evidence_id. This is the only way to ' +
        'produce visual evidence: a finding may only cite an evidence_id a capture tool returned, and a ' +
        `description of what a page looked like is not evidence. ${runtime.instructions}`,
      parameters: {
        type: 'object',
        properties: {
          summary: {
            type: 'string',
            description: 'One line naming what this screenshot shows, e.g. "Checkout with promo code applied".',
          },
          full_page: {
            type: 'boolean',
            description: 'Capture the whole scrollable page rather than the viewport.',
          },
        },
        required: ['summary'],
      },
      async run(input) {
        const result = await runtime.screenshot({
          summary: typeof input.summary === 'string' ? input.summary : '',
          fullPage: input.full_page === true,
        });
        // Images ride along when the runtime captured any: for these two
        // tools alone, the question the model is being asked is what the
        // page looks like, and it could not previously see one. The other
        // browser tools keep returning text — a screenshot taken beside a
        // latency measurement or a tab-order walk corroborates a number
        // rather than answering the question, and every image in context
        // is re-sent on every later turn of the session.
        return { text: result.text, ...(result.images === undefined ? {} : { images: result.images }) };
      },
    },
  ];

  if (config.layoutInspectionPermitted === true) {
    tools.push({
      name: 'inspect_layout',
      description:
        'Render a page of the target at a phone width and a desktop width, measure it, and return what was found ' +
        'plus an evidence_id per viewport. This is how the visual dimension is assessed: it reports contrast ratios ' +
        'against WCAG AA, text below the legibility floor, hit targets under the minimum size, text clipped by its ' +
        'own container, images that loaded no pixels, and whether the page scrolls sideways at each width. ' +
        'Given a path it navigates for you — do not call browser_open first. ' +
        'Omit the path to measure the page exactly as it currently stands, without navigating: that is how you ' +
        'measure a state that has no URL, such as an open modal, an expanded menu or a form showing its validation ' +
        'errors after a fill. Reaching that state first with browser_click/browser_fill and then inspecting in ' +
        'place is the only way those renderings get measured at all. In place it measures one viewport, the width ' +
        'the page is already at, because the state cannot be re-established at a second width. ' +
        'Every number it returns is a measurement of the page as it actually rendered. It also attaches the ' +
        'rendering it measured, one image per viewport, and each section says whether its own image is among ' +
        'them — a viewport whose capture is too large to carry is stored and reported without being attached, ' +
        'and you have not seen that one.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description:
              'Path and query relative to the target base URL, e.g. "/checkout". Omit it entirely to measure the page as it currently stands, without navigating.',
          },
          summary: {
            type: 'string',
            description: 'One line naming what this page is, e.g. "Checkout, empty cart". It captions every screenshot this call captures.',
          },
        },
        required: ['summary'],
      },
      async run(input) {
        const result = await runtime.inspect({
          // An empty string is treated as absent rather than as a path. A
          // model that fills every declared property before it has decided
          // what to put there would otherwise navigate to the target root and
          // get a measurement of the home page captioned as the modal it
          // meant to inspect.
          ...(typeof input.path === 'string' && input.path !== '' ? { path: input.path } : {}),
          summary: typeof input.summary === 'string' ? input.summary : '',
        });
        // Images ride along when the runtime captured any: for these two
        // tools alone, the question the model is being asked is what the
        // page looks like, and it could not previously see one. The other
        // browser tools keep returning text — a screenshot taken beside a
        // latency measurement or a tab-order walk corroborates a number
        // rather than answering the question, and every image in context
        // is re-sent on every later turn of the session.
        return { text: result.text, ...(result.images === undefined ? {} : { images: result.images }) };
      },
    });
  }

  if (config.performanceMeasurementPermitted === true) {
    tools.push({
      name: 'measure_performance',
      description:
        'Load a page of the target on a cleared browser cache and read the browser\'s own Performance timeline for it: ' +
        'TTFB, FCP, LCP, CLS and Total Blocking Time rated against Google\'s published thresholds, long tasks on the main ' +
        'thread, and every resource the page requested with the bytes it cost, which are compressed, which block rendering ' +
        'and which fetch/XHR calls it made. This is how the performance dimension is assessed. ' +
        'It navigates for you — do not call browser_open first, and do not measure a page you already opened: the numbers ' +
        'describe the navigation this call performs, so a page that is already loaded would report someone else\'s load. ' +
        'It returns an evidence_id for the measurement itself, which is what a performance finding cites. ' +
        'The measurements are taken from this platform\'s network and CPU, not a user\'s device: the byte and blocking ' +
        'figures are properties of the product, and the millisecond figures are not a user\'s experience.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path and query relative to the target base URL, e.g. "/checkout".' },
          summary: {
            type: 'string',
            description: 'One line naming what this page is, e.g. "Checkout, empty cart". It captions the measurement artifact and the screenshot.',
          },
        },
        required: ['path', 'summary'],
      },
      async run(input) {
        const result = await runtime.measure({
          path: typeof input.path === 'string' ? input.path : '',
          summary: typeof input.summary === 'string' ? input.summary : '',
        });
        return result.text;
      },
    });
  }

  if (config.usabilityInspectionPermitted === true) {
    tools.push({
      name: 'inspect_usability',
      description:
        'Load a page of the target and measure how it can be operated: tab through it with real key presses and record ' +
        'what takes focus, in what order, whether each stop is visible and whether anything about it changes to show ' +
        'where focus is; then check every control for an accessible name, every field for a label, the right input type ' +
        'and an autocomplete token, the headings for skipped levels, the links for ones that go nowhere, and the page for ' +
        'a title, a language, an h1 and landmarks. This is how the usability dimension is assessed. ' +
        'Given a path it navigates for you — do not call browser_open first: the tab order of a page is a property of a ' +
        'freshly loaded document, and one left part-way through a flow has a tab order that describes that state instead. ' +
        'It returns an evidence_id for the measurement itself, which is what a usability finding cites. ' +
        'Omit the path to walk the page exactly as it currently stands, without loading anything: that is how you ' +
        'measure a state that has no URL, such as an open dialog, an expanded menu or a form displaying the message ' +
        'it gave a value it rejected. Those states have their own tab order — whether focus moves into the dialog, ' +
        'whether it can be taken back out, whether the page behind it is still reachable, whether the error the form ' +
        'just printed is announced to someone who cannot see it — and reaching the state with browser_click/browser_fill ' +
        'and then inspecting in place is the only way any of it gets measured. ' +
        'It measures what the page shipped, not whether the product is good: nothing it returns says a flow is intuitive, ' +
        'a label is well-worded or a task is easy, so a clean result is the absence of these defects and not a high score.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description:
              'Path and query relative to the target base URL, e.g. "/signup". Omit it entirely to walk the page as it currently stands, without loading one.',
          },
          summary: {
            type: 'string',
            description:
              'One line naming what this page is, e.g. "Sign-up form" — or what state it is in, e.g. "Sign-up form, submitted empty". It captions the inspection artifact and the screenshot.',
          },
        },
        required: ['summary'],
      },
      async run(input) {
        const result = await runtime.usability({
          // An empty string is treated as absent rather than as a path, for
          // the reason `inspect_layout` treats it that way: a model that fills
          // every declared property before deciding what to put there would
          // otherwise load the target root and get a tab order for the home
          // page captioned as the dialog it meant to inspect.
          ...(typeof input.path === 'string' && input.path !== '' ? { path: input.path } : {}),
          summary: typeof input.summary === 'string' ? input.summary : '',
        });
        return result.text;
      },
    });
  }

  if (config.pageRequestsPermitted === true) {
    tools.push({
      name: 'browser_request',
      description:
        'Send an HTTP request from inside the page that is currently open, rather than from this platform. ' +
        'Use this for any endpoint that needs an identity the product\'s own client holds: the request is made by ' +
        "the page, so the client's own signing wrapper, service worker, cookies and stored keys apply to it, " +
        'which is not true of http_request. A page of the product must be open first — call browser_open. ' +
        'The exchange is captured as evidence and returns an evidence_id like http_request does.',
      parameters: {
        type: 'object',
        properties: {
          method: { type: 'string', description: 'HTTP method, e.g. "GET" or "POST".' },
          path: {
            type: 'string',
            description: 'Path relative to the target base URL, or an absolute URL on one of the target\'s own origins.',
          },
          headers: { type: 'object', description: 'Extra request headers.' },
          body: { type: 'string', description: 'Request body, for methods that take one.' },
        },
        required: ['method', 'path'],
      },
      async run(input) {
        const result = await runtime.request({
          method: typeof input.method === 'string' ? input.method : 'GET',
          path: typeof input.path === 'string' ? input.path : '',
          ...(typeof input.headers === 'object' && input.headers !== null
            ? { headers: input.headers as Record<string, string> }
            : {}),
          ...(typeof input.body === 'string' ? { body: input.body } : {}),
        });
        return result.text;
      },
    });
  }

  if (runtime.interactionsPermitted) {
    tools.push(
      {
        name: 'browser_click',
        description: 'Click an element on the current page, by visible text or CSS selector.',
        parameters: {
          type: 'object',
          properties: {
            selector: { type: 'string', description: 'A CSS selector, or text="..." for a visible label.' },
          },
          required: ['selector'],
        },
        async run(input) {
          const result = await runtime.click({ selector: typeof input.selector === 'string' ? input.selector : '' });
          return result.text;
        },
      },
      {
        name: 'browser_fill',
        description: 'Type a value into a form field on the current page.',
        parameters: {
          type: 'object',
          properties: {
            selector: { type: 'string', description: 'A CSS selector for the field.' },
            value: { type: 'string', description: 'The value to type.' },
          },
          required: ['selector', 'value'],
        },
        async run(input) {
          const result = await runtime.fill({
            selector: typeof input.selector === 'string' ? input.selector : '',
            value: typeof input.value === 'string' ? input.value : '',
          });
          return result.text;
        },
      },
    );
  }

  return {
    tools,
    launchFailure: () => runtime.launchFailure(),
    reachWitness: () => runtime.reachWitness(),
    close: () => runtime.close(),
  };
}

/**
 * Parses the `headers` argument, which arrives as a JSON string.
 *
 * A malformed value yields no headers rather than throwing. The request is
 * still worth making: the target's response to it is a real observation,
 * whereas a thrown error would cost the phase a turn and produce no
 * evidence at all. Non-string values are dropped for the same reason a
 * header map is stringly typed here — the transport only carries strings.
 */
function parseHeaders(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === 'string') {
      headers[name] = value;
    }
  }
  return Object.keys(headers).length === 0 ? undefined : headers;
}
