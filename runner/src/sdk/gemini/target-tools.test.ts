/**
 * Tests for the Gemini `http_request` adapter.
 *
 * The point of these is not that the adapter forwards arguments — it is
 * that the *policy* the MCP tool enforces is still enforced when the same
 * implementation is reached through Gemini's function calling. A provider
 * swap that quietly relaxed the non-destructive policy or origin
 * containment would let a run mutate a production target, so those are
 * asserted here directly rather than assumed from the shared code path.
 */
import { describe, expect, it, vi } from 'vitest';
import { asToolResult } from '../agent-tool.js';
import { EvidenceRecorder } from '../../evidence/recorder.js';
import { createBrowserTools, createHttpRequestTool } from './target-tools.js';
import { createBrowserRuntime } from '../../tools/browser.js';
import type { ToolContext } from './builtin-tools.js';

// browser.ts imports playwright lazily inside its launch closure. Every test
// here injects `launch`, so this only guards against an accidental real
// resolution rather than standing in for one.
const playwrightMock = vi.hoisted(() => ({ chromium: { launch: vi.fn() } }));
vi.mock('playwright', () => playwrightMock);

const CONTEXT: ToolContext = { cwd: '/tmp', bashTimeoutMs: 1000, maxOutputChars: 30_000 };

function recorder(): EvidenceRecorder {
  return new EvidenceRecorder();
}

function okResponse(body = '{"ok":true}'): Response {
  return new Response(body, {
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
  });
}

describe('createHttpRequestTool', () => {
  it('returns null when the run has no resolvable target, rather than a tool that fails at call time', () => {
    expect(createHttpRequestTool({ baseUrl: '', recorder: recorder(), nonDestructiveOnly: false })).toBeNull();
  });

  it('issues the request and returns the evidence id the finding must cite', async () => {
    const fetchImpl = vi.fn((_url: unknown, _init?: { headers?: Record<string, string> }) => Promise.resolve(okResponse()));
    const tool = createHttpRequestTool({
      baseUrl: 'https://target.example.com',
      recorder: recorder(),
      nonDestructiveOnly: false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const text = await tool!.run({ method: 'GET', path: '/health' }, CONTEXT);

    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(text).toContain('HTTP 200');
    expect(text).toMatch(/evidence_id: /);
    // The header fix from #158 has to survive the provider swap too.
    expect(text).toContain('access-control-allow-origin');
  });

  it('refuses a mutating method under a non-destructive policy without issuing the request', async () => {
    const fetchImpl = vi.fn((_url: unknown, _init?: { headers?: Record<string, string> }) => Promise.resolve(okResponse()));
    const tool = createHttpRequestTool({
      baseUrl: 'https://target.example.com',
      recorder: recorder(),
      nonDestructiveOnly: true,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const text = await tool!.run({ method: 'POST', path: '/orders', body: '{}' }, CONTEXT);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(text).toMatch(/^Refused: POST is not permitted/);
  });

  it('still offers every method in its schema, so a refusal is observable rather than the tool looking incapable', () => {
    const tool = createHttpRequestTool({
      baseUrl: 'https://target.example.com',
      recorder: recorder(),
      nonDestructiveOnly: true,
    });
    const properties = tool!.parameters.properties as Record<string, { enum?: string[] } | undefined>;
    expect(properties.method?.enum).toContain('POST');
    expect(properties.method?.enum).toContain('OPTIONS');
  });

  it('refuses a path that resolves outside the target origin', async () => {
    const fetchImpl = vi.fn((_url: unknown, _init?: { headers?: Record<string, string> }) => Promise.resolve(okResponse()));
    const tool = createHttpRequestTool({
      baseUrl: 'https://target.example.com',
      recorder: recorder(),
      nonDestructiveOnly: false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const text = await tool!.run({ method: 'GET', path: 'https://attacker.example.net/steal' }, CONTEXT);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(text).toMatch(/does not resolve inside the target/);
  });

  it('parses headers from the JSON string Gemini can express', async () => {
    const fetchImpl = vi.fn((_url: unknown, _init?: { headers?: Record<string, string> }) => Promise.resolve(okResponse()));
    const tool = createHttpRequestTool({
      baseUrl: 'https://target.example.com',
      recorder: recorder(),
      nonDestructiveOnly: false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await tool!.run({ method: 'GET', path: '/x', headers: '{"Accept":"application/json"}' }, CONTEXT);

    expect(fetchImpl.mock.calls[0]?.[1]?.headers).toMatchObject({ Accept: 'application/json' });
  });

  it('still makes the request when the headers argument is malformed, because the response is a real observation', async () => {
    const fetchImpl = vi.fn((_url: unknown, _init?: { headers?: Record<string, string> }) => Promise.resolve(okResponse()));
    const tool = createHttpRequestTool({
      baseUrl: 'https://target.example.com',
      recorder: recorder(),
      nonDestructiveOnly: false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const text = await tool!.run({ method: 'GET', path: '/x', headers: 'not json at all' }, CONTEXT);

    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(text).toContain('HTTP 200');
  });
});

/**
 * A stand-in for a Playwright page, matching `tools/browser.test.ts`'s: only
 * the surface `browser.ts` actually touches, so a change in what it calls
 * surfaces as a missing method rather than passing against a permissive mock.
 */
function fakePage(options: { url?: string; screenshot?: Buffer } = {}) {
  return {
    url: () => options.url ?? `${BROWSER_BASE}/checkout`,
    title: () => Promise.resolve('Checkout'),
    setDefaultTimeout: () => undefined,
    goto: vi.fn(() => Promise.resolve({ status: () => 200 })),
    click: vi.fn(() => Promise.resolve()),
    fill: vi.fn(() => Promise.resolve()),
    locator: () => ({ count: () => Promise.resolve(0) }),
    screenshot: vi.fn(() => Promise.resolve(options.screenshot ?? Buffer.from('\x89PNG\r\n\x1a\nfake'))),
  };
}

const BROWSER_BASE = 'http://127.0.0.1:28080';

function browserToolsWith(
  page: ReturnType<typeof fakePage>,
  overrides: {
    nonDestructiveOnly?: boolean;
    pageRequestsPermitted?: boolean;
    layoutInspectionPermitted?: boolean;
    performanceMeasurementPermitted?: boolean;
    usabilityInspectionPermitted?: boolean;
  } = {},
) {
  const closed = { count: 0 };
  const built = createBrowserTools({
    baseUrl: BROWSER_BASE,
    nonDestructiveOnly: overrides.nonDestructiveOnly ?? false,
    ...(overrides.pageRequestsPermitted === undefined ? {} : { pageRequestsPermitted: overrides.pageRequestsPermitted }),
    ...(overrides.layoutInspectionPermitted === undefined ? {} : { layoutInspectionPermitted: overrides.layoutInspectionPermitted }),
    ...(overrides.performanceMeasurementPermitted === undefined ? {} : { performanceMeasurementPermitted: overrides.performanceMeasurementPermitted }),
    ...(overrides.usabilityInspectionPermitted === undefined ? {} : { usabilityInspectionPermitted: overrides.usabilityInspectionPermitted }),
    recorder: new EvidenceRecorder([]),
    knownSecrets: [],
    launch: () =>
      Promise.resolve({
        // A context, not a bare page: browser.ts creates one explicitly so the
        // run's cookies and request routing have somewhere to live.
        newContext: () =>
          Promise.resolve({
            newPage: () => Promise.resolve(page),
            addCookies: () => Promise.resolve(),
            cookies: () => Promise.resolve([]),
            route: () => Promise.resolve(),
          }),
        close: () => {
          closed.count += 1;
          return Promise.resolve();
        },
      } as never),
  });
  if (built === null) throw new Error('expected browser tools for a reachable target');
  const byName = new Map(built.tools.map((t) => [t.name, t]));
  return { ...built, byName, closed };
}

describe('createBrowserTools', () => {
  it('returns null when the run has no resolvable web target', () => {
    expect(
      createBrowserTools({
        baseUrl: 'not-a-url',
        nonDestructiveOnly: false,
        recorder: new EvidenceRecorder([]),
        knownSecrets: [],
      }),
    ).toBeNull();
  });

  it('does not start a browser merely by declaring the tools', () => {
    const launch = vi.fn();
    createBrowserTools({
      baseUrl: BROWSER_BASE,
      nonDestructiveOnly: false,
      recorder: new EvidenceRecorder([]),
      knownSecrets: [],
      launch: launch as never,
    });
    expect(launch).not.toHaveBeenCalled();
  });

  it('captures a screenshot and returns the evidence id a finding must cite', async () => {
    const page = fakePage();
    const { byName } = browserToolsWith(page);

    await byName.get('browser_open')!.run({ path: '/checkout' }, CONTEXT);
    const text = asToolResult(asToolResult(await byName.get('browser_screenshot')!.run({ summary: 'Checkout page' }, CONTEXT)).text).text;

    expect(page.goto).toHaveBeenCalledOnce();
    expect(text).toMatch(/evidence_id: /);
  });

  // The seam that made D5 possible to score honestly. For as long as every
  // tool returned a string, the visual producer graded renderings it had never
  // seen — and `scoring/weights.go` anchors a dimension with no findings at 5,
  // so the result was not a missing score, it was a perfect one.
  it('hands the model the pixels, not just the evidence id', async () => {
    const png = Buffer.from('\x89PNG\r\n\x1a\nsmall but real');
    const page = fakePage({ screenshot: png });
    const { byName } = browserToolsWith(page);

    await byName.get('browser_open')!.run({ path: '/checkout' }, CONTEXT);
    const result = asToolResult(await byName.get('browser_screenshot')!.run({ summary: 'Checkout page' }, CONTEXT));

    expect(result.images).toHaveLength(1);
    expect(result.images?.[0]?.mimeType).toBe('image/png');
    // The same bytes that went to the evidence store, so a finding the model
    // draws from what it saw is a finding a reader can open and check.
    expect(result.images?.[0]?.data).toBe(png.toString('base64'));
    expect(result.text).toContain('The image itself is attached to this result');
  });

  it('stores an oversized screenshot but says outright that the model has not seen it', async () => {
    // Over the context ceiling, not the artifact ceiling: the capture and the
    // evidence still happen, and only the copy in the model's context is
    // dropped. The alternative — losing the artifact to save context — throws
    // away the thing a reader needs to keep the thing a model wanted.
    const huge = Buffer.alloc(500 * 1024, 7);
    const page = fakePage({ screenshot: huge });
    const { byName } = browserToolsWith(page);

    await byName.get('browser_open')!.run({ path: '/checkout' }, CONTEXT);
    const result = asToolResult(await byName.get('browser_screenshot')!.run({ summary: 'Checkout page' }, CONTEXT));

    expect(result.images ?? []).toHaveLength(0);
    expect(result.text).toMatch(/evidence_id: /);
    expect(result.text).toContain('You have not seen this page. Do not describe it.');
  });

  it('withholds click and fill entirely under a non-destructive policy', () => {
    const { byName } = browserToolsWith(fakePage(), { nonDestructiveOnly: true });
    // Withheld, not merely refused: the MCP server registers the same two-tool
    // subset, and a model shown a tool this run can never use spends turns on
    // it and reports the product blocked rather than the policy.
    expect([...byName.keys()]).toEqual(['browser_open', 'browser_screenshot']);
  });

  it('refuses a click at the runtime too, so withholding is not the only thing holding the policy', async () => {
    // Defence in depth for the case above. Withholding is what the model sees;
    // this is what happens if a future adapter declares the tools anyway.
    const page = fakePage();
    const runtime = createBrowserRuntime({
      baseUrl: BROWSER_BASE,
      nonDestructiveOnly: true,
      recorder: new EvidenceRecorder([]),
      knownSecrets: [],
      launch: () =>
      Promise.resolve({
        newContext: () =>
          Promise.resolve({
            newPage: () => Promise.resolve(page),
            addCookies: () => Promise.resolve(),
            cookies: () => Promise.resolve([]),
            route: () => Promise.resolve(),
          }),
        close: () => Promise.resolve(),
      } as never),
    });

    const result = await runtime!.click({ selector: '#buy' });

    expect(page.click).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^Refused: clicking is not permitted/);
  });

  it('refuses a path outside the target and never opens it', async () => {
    const page = fakePage();
    const { byName } = browserToolsWith(page);

    const text = await byName.get('browser_open')!.run({ path: 'https://attacker.example.net/steal' }, CONTEXT);

    expect(page.goto).not.toHaveBeenCalled();
    expect(text).toMatch(/does not resolve inside the target/);
  });

  it('refuses to photograph a page that has navigated off the target', async () => {
    // The origin that matters for a capture is the one that produced the
    // pixels, not the one that was requested — a page can redirect itself.
    const page = fakePage({ url: 'https://attacker.example.net/phish' });
    const { byName } = browserToolsWith(page);

    const text = asToolResult(await byName.get('browser_screenshot')!.run({ summary: 'anything' }, CONTEXT)).text;

    expect(page.screenshot).not.toHaveBeenCalled();
    expect(text).toMatch(/outside the target under test/);
  });

  it('tells the model that a screenshot is the only visual evidence a finding can cite', () => {
    const { byName } = browserToolsWith(fakePage());
    // MCP carried this as server-level `instructions`; Gemini has no such
    // channel, so losing it in the swap is silent and its cost is a report
    // with no interface images.
    expect(byName.get('browser_screenshot')!.description).toContain('only');
    expect(byName.get('browser_screenshot')!.description).toContain('Screenshot the interfaces you actually test');
  });

  it('closes the browser it started', async () => {
    const page = fakePage();
    const built = browserToolsWith(page);
    await built.byName.get('browser_open')!.run({ path: '/' }, CONTEXT);
    await built.close();
    expect(built.closed.count).toBe(1);
  });
});

describe('createBrowserTools — browser_request is declared only where the run needs it', () => {
  it('is withheld by default, so it cannot be used to route around http_request', () => {
    // `http_request` owns the run's cookie jar, attaches the session on
    // exactly the origins it is allowed to, and offers `anonymous: true` so a
    // negative authorization test is possible at all. A page-context request
    // has none of that by construction, which is why it is offered only where
    // it is the only thing that can work.
    const { byName } = browserToolsWith(fakePage());
    expect(byName.has('browser_request')).toBe(false);
  });

  it('is declared when the run permits page requests', () => {
    const { byName } = browserToolsWith(fakePage(), { pageRequestsPermitted: true });
    expect(byName.has('browser_request')).toBe(true);
  });

  it('is still declared under a non-destructive policy, where it refuses mutating methods rather than vanishing', () => {
    // Unlike click/fill, a read is exactly what a non-destructive run wants
    // this tool for. The method policy is enforced inside it.
    const { byName } = browserToolsWith(fakePage(), { nonDestructiveOnly: true, pageRequestsPermitted: true });
    expect(byName.has('browser_request')).toBe(true);
  });
});

describe('createBrowserTools — inspect_layout is declared only for the phase that has a dimension for it', () => {
  it('is withheld by default, so a functional session does not spend its timebox measuring contrast', () => {
    // D1 and D2 ask whether a capability works. An inspection navigates the
    // page once per viewport and pauses at each, and a testing session offered
    // it would pay that cost with no dimension to report the numbers against.
    const { byName } = browserToolsWith(fakePage());
    expect(byName.has('inspect_layout')).toBe(false);
  });

  it('is declared when the run permits layout inspection', () => {
    const { byName } = browserToolsWith(fakePage(), { layoutInspectionPermitted: true });
    expect(byName.has('inspect_layout')).toBe(true);
  });

  it('tells the model what it will and will not be shown', () => {
    // The single most likely way this dimension goes wrong is a model writing
    // an impression of a rendering it never saw. The tool description is where
    // that is settled, because it is the only text guaranteed to be in front
    // of the model at the moment it decides what to claim.
    //
    // This assertion was its own inverse — "you have not seen the page" —
    // and stayed true right up until the tool started attaching renderings.
    // After that it was the most authoritative *wrong* sentence in the
    // model's context, contradicting the D5 prompt that had just licensed it
    // to describe what it was looking at. A declaration that disagrees with
    // the runtime is worse than one that says nothing.
    const { byName } = browserToolsWith(fakePage(), { layoutInspectionPermitted: true });
    const description = byName.get('inspect_layout')?.description ?? '';
    expect(description).toContain('It also attaches the rendering it measured');
    // The half that still has to hold: an image is not guaranteed, and the
    // model must be told which viewport it did not get.
    expect(description).toContain('you have not seen that one');
    expect(description).toContain('each section says whether its own image is among them');
    expect(description).toContain('do not call browser_open first');
  });

  it('passes the model’s path and summary through to the runtime, and returns what it measured', async () => {
    // The declaration is not the tool. A description asserted without its
    // `run` is a tool that could be wired to nothing and still pass every
    // gating test above.
    const page = fakePage();
    const { byName } = browserToolsWith(page, { layoutInspectionPermitted: true });
    const text = asToolResult(asToolResult(await byName.get('inspect_layout')!.run({ path: '/pricing', summary: 'Pricing page' }, CONTEXT)).text).text;
    // The fake page has no `evaluate` responder, so the measurement throws
    // inside the runtime and every viewport is reported as one it could not
    // measure — which is the contract: nothing measured is an error, not a
    // silent empty result.
    expect(text).toContain('Nothing could be measured at /pricing');
  });

  it('is still declared under a non-destructive policy, where it is the whole of what the visual dimension can reach', () => {
    const { byName } = browserToolsWith(fakePage(), { nonDestructiveOnly: true, layoutInspectionPermitted: true });
    expect(byName.has('inspect_layout')).toBe(true);
    expect(byName.has('browser_click')).toBe(false);
  });

  it('does not require a path, because the states worth measuring most often do not have one', () => {
    // A required `path` is not a smaller version of this tool, it is a
    // different one: it can only ever measure renderings that are addressable,
    // and a modal, an expanded menu and a rejected form field are none of them.
    const { byName } = browserToolsWith(fakePage(), { layoutInspectionPermitted: true });
    const parameters = byName.get('inspect_layout')?.parameters as { required?: string[] } | undefined;
    expect(parameters?.required).toEqual(['summary']);
  });

  it('tells the model what omitting the path does, since a declaration it cannot read is a mode nobody uses', () => {
    const { byName } = browserToolsWith(fakePage(), { layoutInspectionPermitted: true });
    const description = byName.get('inspect_layout')?.description ?? '';
    expect(description).toContain('Omit the path');
    expect(description).toContain('without navigating');
    expect(description).toContain('one viewport');
  });

  it('inspects in place when the model omits the path, rather than defaulting to the target root', async () => {
    const page = fakePage();
    const { byName } = browserToolsWith(page, { layoutInspectionPermitted: true });
    const text = asToolResult(await byName.get('inspect_layout')!.run({ summary: 'Checkout with the summary expanded' }, CONTEXT)).text;

    // The fake page has no `evaluate`, so the measurement fails and the report
    // names what it was measuring — which is what proves the mode, and proves
    // it without asserting on a stub's arithmetic.
    expect(text).toContain('in the state this run left it');
    expect(page.goto).not.toHaveBeenCalled();
  });

  it('treats an empty path as no path, not as the target root', async () => {
    // A model that fills every declared property before deciding what belongs
    // in it would otherwise measure the home page and caption it as the state
    // it meant to inspect — a wrong measurement that reads as a right one.
    const page = fakePage();
    const { byName } = browserToolsWith(page, { layoutInspectionPermitted: true });
    const text = asToolResult(await byName.get('inspect_layout')!.run({ path: '', summary: 'Checkout with the summary expanded' }, CONTEXT)).text;

    expect(text).toContain('in the state this run left it');
    expect(page.goto).not.toHaveBeenCalled();
  });
});

describe('createBrowserTools — measure_performance is declared only for the phase that has a dimension for it', () => {
  it('is withheld by default, so a functional session does not clear the cache under a running batch', () => {
    const { byName } = browserToolsWith(fakePage());
    expect(byName.has('measure_performance')).toBe(false);
  });

  it('is declared when the run permits performance measurement', () => {
    const { byName } = browserToolsWith(fakePage(), { performanceMeasurementPermitted: true });
    expect(byName.has('measure_performance')).toBe(true);
  });

  it('is gated separately from inspect_layout, because the two measurements spoil each other', () => {
    // An inspection leaves the cache warm; a measurement clears it because a
    // warm cache reports what a product re-uses rather than what it ships. One
    // combined flag would hand both to one session and make the resulting page
    // weight wrong in the flattering direction.
    const layoutOnly = browserToolsWith(fakePage(), { layoutInspectionPermitted: true }).byName;
    expect(layoutOnly.has('inspect_layout')).toBe(true);
    expect(layoutOnly.has('measure_performance')).toBe(false);

    const performanceOnly = browserToolsWith(fakePage(), { performanceMeasurementPermitted: true }).byName;
    expect(performanceOnly.has('measure_performance')).toBe(true);
    expect(performanceOnly.has('inspect_layout')).toBe(false);
  });

  it('tells the model where the numbers came from, and that half of them are not a user\u2019s', () => {
    // The likeliest way this dimension goes wrong is a rationale that reads a
    // fast millisecond figure taken from a datacentre as a claim about users.
    // The tool description is the only text guaranteed to be in front of the
    // model at the moment it decides what to claim.
    const { byName } = browserToolsWith(fakePage(), { performanceMeasurementPermitted: true });
    const description = byName.get('measure_performance')?.description ?? '';
    expect(description).toContain('cleared browser cache');
    expect(description).toContain("are not a user's experience");
    expect(description).toContain('do not call browser_open first');
    expect(description).toContain('an evidence_id for the measurement itself');
  });

  it('passes the model\u2019s path and summary through to the runtime, and returns what happened', async () => {
    // The declaration is not the tool: a description asserted without its
    // `run` is a tool that could be wired to nothing and pass every gate above.
    const page = fakePage();
    const { byName } = browserToolsWith(page, { performanceMeasurementPermitted: true });
    const text = await byName.get('measure_performance')!.run({ path: '/pricing', summary: 'Pricing page' }, CONTEXT);
    // The fake page has no `evaluate` responder, so the measurement throws
    // inside the runtime — which must surface as a failure, never as an empty
    // measurement that reads as a page with nothing wrong with it.
    expect(text).toContain('The performance measurement failed');
  });

  it('is still declared under a non-destructive policy, which is not the only policy this phase runs under any more', () => {
    const { byName } = browserToolsWith(fakePage(), { nonDestructiveOnly: true, performanceMeasurementPermitted: true });
    expect(byName.has('measure_performance')).toBe(true);
    expect(byName.has('browser_click')).toBe(false);
  });
});

describe('createBrowserTools — inspect_usability is declared only for the phase that has a dimension for it', () => {
  it('is withheld by default, so a functional session does not spend its timebox counting tab stops', () => {
    const { byName } = browserToolsWith(fakePage());
    expect(byName.has('inspect_usability')).toBe(false);
  });

  it('is declared when the run permits a usability inspection', () => {
    const { byName } = browserToolsWith(fakePage(), { usabilityInspectionPermitted: true });
    expect(byName.has('inspect_usability')).toBe(true);
  });

  it('is gated independently of the other two assessment tools, in every direction', () => {
    // Three flags rather than one \"assessment tools\" flag. Each producer gets
    // the tool for its own dimension and nothing else, so a session cannot
    // reach for a measurement it has no dimension to report against.
    const usabilityOnly = browserToolsWith(fakePage(), { usabilityInspectionPermitted: true }).byName;
    expect(usabilityOnly.has('inspect_usability')).toBe(true);
    expect(usabilityOnly.has('inspect_layout')).toBe(false);
    expect(usabilityOnly.has('measure_performance')).toBe(false);

    const others = browserToolsWith(fakePage(), {
      layoutInspectionPermitted: true,
      performanceMeasurementPermitted: true,
    }).byName;
    expect(others.has('inspect_usability')).toBe(false);
  });

  it('tells the model what the inspection measures and, more importantly, what it does not', () => {
    // Usability is the dimension a model is most willing to answer from
    // source. The tool description is the only text guaranteed to be in front
    // of it at the moment it decides what to claim, so the boundary is stated
    // there and not only in the phase prompt.
    const { byName } = browserToolsWith(fakePage(), { usabilityInspectionPermitted: true });
    const description = byName.get('inspect_usability')?.description ?? '';
    expect(description).toContain('tab through it with real key presses');
    expect(description).toContain('accessible name');
    expect(description).toContain('do not call browser_open first');
    expect(description).toContain('an evidence_id for the measurement itself');
    expect(description).toContain('not whether the product is good');
    expect(description).toContain('a clean result is the absence of these defects and not a high score');
  });

  it("passes the model's path and summary through to the runtime, and returns what happened", async () => {
    // The declaration is not the tool: a description asserted without its
    // `run` is a tool that could be wired to nothing and pass every gate above.
    const page = fakePage();
    const { byName } = browserToolsWith(page, { usabilityInspectionPermitted: true });
    const text = await byName.get('inspect_usability')!.run({ path: '/signup', summary: 'Sign-up form' }, CONTEXT);
    // The fake page has no `evaluate` responder, so the inspection throws
    // inside the runtime — which must surface as a failure, never as an empty
    // measurement that reads as a page with nothing wrong with it.
    expect(text).toContain('The interaction inspection failed');
  });

  it('declares the path as optional, because the state worth walking is the one no path loads', () => {
    const { byName } = browserToolsWith(fakePage(), { usabilityInspectionPermitted: true });
    const parameters = byName.get('inspect_usability')?.parameters as { required?: string[] } | undefined;
    expect(parameters?.required).toEqual(['summary']);
  });

  it('tells the model what omitting the path does, since a declaration it cannot read is a mode nobody uses', () => {
    const { byName } = browserToolsWith(fakePage(), { usabilityInspectionPermitted: true });
    const description = byName.get('inspect_usability')?.description ?? '';
    expect(description).toContain('Omit the path');
    expect(description).toContain('without loading anything');
    // Naming the states is what makes the mode usable. "Walks in place" is a
    // description of a mechanism; "a form displaying the message it gave a
    // value it rejected" is a description of something worth measuring.
    expect(description).toContain('an open dialog');
    expect(description).toContain('a value it rejected');
  });

  it('walks in place when the model omits the path, rather than defaulting to the target root', async () => {
    const page = fakePage();
    const { byName } = browserToolsWith(page, { usabilityInspectionPermitted: true });
    const text = await byName.get('inspect_usability')!.run({ summary: 'Checkout, card field rejected' }, CONTEXT);

    // The fake page has no `evaluate` responder, so the walk fails — but it
    // fails without having navigated, which is what proves the mode.
    expect(text).toContain('The interaction inspection failed');
    expect(page.goto).not.toHaveBeenCalled();
  });

  it('treats an empty path as no path, not as the target root', async () => {
    // A model that fills every declared property before deciding what belongs
    // in it would otherwise walk the home page and caption its tab order as
    // the dialog it meant to inspect — a wrong measurement that reads right.
    const page = fakePage();
    const { byName } = browserToolsWith(page, { usabilityInspectionPermitted: true });
    const text = await byName.get('inspect_usability')!.run({ path: '', summary: 'Delete confirmation dialog' }, CONTEXT);

    expect(text).toContain('The interaction inspection failed');
    expect(page.goto).not.toHaveBeenCalled();
  });

  it('is still declared under a non-destructive policy, where it can only ever load a path', () => {
    const { byName } = browserToolsWith(fakePage(), { nonDestructiveOnly: true, usabilityInspectionPermitted: true });
    expect(byName.has('inspect_usability')).toBe(true);
    expect(byName.has('browser_click')).toBe(false);
  });
});
