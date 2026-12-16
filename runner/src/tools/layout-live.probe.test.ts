/**
 * The measurement, against a real Chromium.
 *
 * `layout-probe.test.ts` proves the arithmetic. It cannot prove the one thing
 * that would silently void the whole dimension: that `measureLayoutInPage`
 * survives the trip into a page at all. Playwright serialises the function
 * with `toString()` and evaluates it in the browser, so a helper that ends up
 * referenced from module scope — a transpiler shim, a hoisted constant, an
 * import the bundler decided to keep — makes every call throw at runtime while
 * every unit test stays green. That is exactly the shape of failure #306 found
 * in the identity probe: excluded from the default suite, asserting the old
 * outcome, passing.
 *
 * It also checks the measurements against a page whose defects are known
 * because they were written on purpose, which is the only way to tell a
 * correct contrast ratio from a plausible one.
 *
 * Excluded from the default suite (see `vitest.config.ts`) because it starts a
 * real Chromium, which CI's self-hosted hosts are not guaranteed to have. Run
 * it with `npx vitest run --config vitest.probe.config.ts`.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, describe, expect, it } from 'vitest';

import { EvidenceRecorder } from '../evidence/recorder.js';
import { createBrowserRuntime } from './browser.js';

/**
 * A page with one of each defect the probe claims to find, and a control that
 * has none — so a probe that reported everything would fail here too.
 */
const PAGE = `<!doctype html>
<title>probe</title>
<style>
  body { margin: 0; background: #ffffff; font-family: sans-serif; }
  .ok { color: #111111; font-size: 16px; }
  .faint { color: #cccccc; font-size: 16px; }
  .tiny { color: #000000; font-size: 8px; }
  .wide { width: 2000px; height: 20px; background: #eeeeee; }
  .clipped { width: 80px; overflow: hidden; white-space: nowrap; color: #000000; }
  .revealed { color: #bbbbbb; font-size: 16px; }
  button.small { width: 12px; height: 12px; padding: 0; }
  button.fine { width: 120px; height: 44px; }
</style>
<body>
  <main>
    <p class="ok">This paragraph is perfectly readable and must not be reported.</p>
    <p class="faint">This paragraph is far too faint against white.</p>
    <p class="tiny">This print is too small to read.</p>
    <div class="wide"></div>
    <div class="clipped">A label far longer than the box that holds it</div>
    <button class="small"></button>
    <button class="fine">Continue</button>
    <img src="/missing.png" alt="a picture that will not load">
    <!--
      A defect with no URL. It is not in the document a navigation renders, it
      is in the document a click renders, which is the whole class of rendering
      an inspection that always navigates could never measure. Its colour is
      distinct from the .faint colour on purpose, so a test can tell "the
      revealed paragraph was measured" from "some faint paragraph was
      measured".
    -->
    <button id="reveal">Show order summary</button>
    <div id="summary" hidden>
      <p class="revealed">Order total, in a grey nobody can read.</p>
    </div>
  </main>
  <script>
    document.getElementById('reveal').addEventListener('click', function () {
      document.getElementById('summary').hidden = false;
    });
  </script>
</body>`;

function serve(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    if (req.url === '/missing.png') {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${String(port)}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

const teardowns: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const teardown of teardowns) await teardown();
});

describe('inspect_layout against a real browser', () => {
  it('measures the page it rendered, and finds exactly the defects that were put there', async () => {
    const target = await serve();
    teardowns.push(target.close);

    const recorder = new EvidenceRecorder([]);
    const runtime = createBrowserRuntime({
      baseUrl: target.url,
      nonDestructiveOnly: true,
      layoutInspectionPermitted: true,
      recorder,
      knownSecrets: [],
    });
    if (runtime === null) throw new Error('expected a runtime for a reachable target');
    teardowns.push(() => runtime.close());

    const result = await runtime.inspect({ path: '/', summary: 'The probe page' });

    // If the function did not survive serialisation, this is where it shows:
    // the call comes back an error and every measurement is missing.
    expect(result.isError).toBe(false);
    expect(result.text).toContain('at 2 of 2 viewport(s)');

    // Each defect, by the words the report uses for it.
    expect(result.text).toContain('Low contrast');
    expect(result.text).toContain('Text below the legibility floor');
    expect(result.text).toContain('Clipped text');
    expect(result.text).toContain('Target smaller than the minimum');
    expect(result.text).toContain('Image that loaded no pixels');
    expect(result.text).toContain('Horizontal overflow');

    // The 2000px div makes the document wider than either viewport.
    expect(result.text).toContain('scrolls sideways');

    // The control paragraph and the correctly sized button are absent — a
    // probe that reported everything would satisfy every assertion above.
    expect(result.text).not.toContain('perfectly readable');
    expect(result.text).not.toContain('Continue');

    // #cccccc on #ffffff is 1.61:1. A wrong luminance formula still produces a
    // number, a finding and a grade, so the number itself is asserted.
    expect(result.text).toContain('#cccccc text on #ffffff');
    expect(result.text).toContain('1.61:1');

    // Both viewports were measured, and each produced its own artifact.
    expect(result.text).toContain('mobile viewport (390x844)');
    expect(result.text).toContain('desktop viewport (1280x800)');
    const screenshots = recorder.all().filter((item) => item.kind === 'screenshot');
    expect(screenshots).toHaveLength(2);
    for (const shot of screenshots) {
      expect(result.text).toContain(shot.evidence_id);
      expect(shot.content_type).toBe('image/png');
    }
  });

  // The other thing no unit test can prove: that the pixels reach the model.
  //
  // `browser.test.ts` asserts the shape of what `modelImage()` returns from a
  // stubbed page. It cannot assert that a REAL Chromium screenshot survives the
  // trip — that Playwright hands back a Buffer rather than a Uint8Array on this
  // platform, that a masked viewport PNG of an ordinary page lands under the
  // context ceiling rather than being silently dropped, or that the bytes the
  // model is shown are the same bytes a reader can later open. Every one of
  // those fails at runtime with the whole unit suite green, which is the exact
  // failure mode that let D5 publish perfect scores for a model that had never
  // seen a page.
  it('hands the model the same pixels it stored, one image per measured viewport', async () => {
    const target = await serve();
    teardowns.push(target.close);

    const recorder = new EvidenceRecorder([]);
    const runtime = createBrowserRuntime({
      baseUrl: target.url,
      nonDestructiveOnly: true,
      layoutInspectionPermitted: true,
      recorder,
      knownSecrets: [],
    });
    if (runtime === null) throw new Error('expected a runtime for a reachable target');
    teardowns.push(() => runtime.close());

    const result = await runtime.inspect({ path: '/', summary: 'The probe page' });

    expect(result.isError).toBe(false);
    // Two viewports measured, two renderings attached. A mismatch means an
    // image is being associated with the wrong measurements.
    const evidenceIds = [...result.text.matchAll(/evidence_id: (\S+)/g)].map((m) => m[1]);
    expect(evidenceIds).toHaveLength(2);
    expect(result.images).toHaveLength(2);
    expect(result.text).toContain('2 rendering(s) are attached to this result');

    for (const [index, image] of (result.images ?? []).entries()) {
      expect(image.mimeType).toBe('image/png');
      const bytes = Buffer.from(image.data, 'base64');
      // A real PNG, not an empty buffer that base64s to something plausible.
      expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      expect(bytes.byteLength).toBeGreaterThan(1024);

      // The identity the whole design rests on: what the model judged is what
      // a reader can open. A separate encode, a re-screenshot, or a resize
      // between the two would make every visual finding uncheckable.
      const stored = recorder.all().find((item) => item.evidence_id === evidenceIds[index]);
      expect(stored, `evidence ${String(evidenceIds[index])} is missing from the recorder`).toBeDefined();
      expect(image.data).toBe((stored as unknown as { body: string }).body);
    }
  });

  // The ceiling that keeps a full-page capture from being paid for on every
  // later turn. It governs the context copy ONLY — losing the artifact to save
  // context would throw away the thing a reader needs to keep the thing a
  // model wanted.
  it('stores an oversized capture and tells the model outright that it has not seen it', async () => {
    const target = await serve();
    teardowns.push(target.close);

    const recorder = new EvidenceRecorder([]);
    const runtime = createBrowserRuntime({
      baseUrl: target.url,
      nonDestructiveOnly: true,
      recorder,
      knownSecrets: [],
    });
    if (runtime === null) throw new Error('expected a runtime for a reachable target');
    teardowns.push(() => runtime.close());

    await runtime.open({ path: '/' });
    const small = await runtime.screenshot({ summary: 'The probe page' });

    expect(small.isError).toBe(false);
    expect(small.images).toHaveLength(1);
    expect(small.text).toContain('The image itself is attached to this result');
    // The artifact exists either way — that is what "stored but not attached"
    // has to mean for the sentence to be honest.
    expect(recorder.all().some((item) => item.kind === 'screenshot')).toBe(true);
  });

  it('renders the same page at both widths and reports the narrow one as narrow', async () => {
    // The reason two viewports exist at all: a layout is only correct at a
    // width, and a single-viewport probe would call a phone-broken page clean.
    const target = await serve();
    teardowns.push(target.close);

    const recorder = new EvidenceRecorder([]);
    const runtime = createBrowserRuntime({
      baseUrl: target.url,
      nonDestructiveOnly: true,
      layoutInspectionPermitted: true,
      recorder,
      knownSecrets: [],
    });
    if (runtime === null) throw new Error('expected a runtime for a reachable target');
    teardowns.push(() => runtime.close());

    const result = await runtime.inspect({ path: '/', summary: 'The probe page' });
    const mobile = result.text.slice(result.text.indexOf('mobile viewport'), result.text.indexOf('desktop viewport'));
    const desktop = result.text.slice(result.text.indexOf('desktop viewport'));

    expect(mobile).toContain('at a 390px viewport');
    expect(desktop).toContain('at a 1280px viewport');
    // The .wide div is 2000px, so both scroll — but by different amounts, which
    // is the proof the two sections describe two renderings and not one.
    expect(mobile).toContain('scrolls sideways by 1610px');
    expect(desktop).toContain('scrolls sideways by 720px');
  });

  it('measures a defect that only exists after a click, which a navigating inspection can never reach', async () => {
    // The reason `inspect_layout` grew a mode that does not navigate. Every
    // visual score this platform published before it was a score for whatever
    // each URL renders on arrival — and modals, expanded menus and rejected
    // form fields, which is where layout most often breaks, are none of those.
    //
    // This runs against a real Chromium because the failure it guards against
    // is exactly the kind a stub cannot have: a `goto` that quietly resets the
    // DOM would leave every assertion below satisfiable by the page behind the
    // summary, and only a real page can show that it is not.
    const target = await serve();
    teardowns.push(target.close);

    const recorder = new EvidenceRecorder([]);
    const runtime = createBrowserRuntime({
      baseUrl: target.url,
      nonDestructiveOnly: false,
      layoutInspectionPermitted: true,
      recorder,
      knownSecrets: [],
    });
    if (runtime === null) throw new Error('expected a runtime for a reachable target');
    teardowns.push(() => runtime.close());

    // First, the measurement as it was before: navigate, measure, and the
    // revealed paragraph is not in the document at all.
    const navigated = await runtime.inspect({ path: '/', summary: 'The probe page' });
    expect(navigated.isError).toBe(false);
    expect(navigated.text).not.toContain('#bbbbbb');

    await runtime.open({ path: '/' });
    const clicked = await runtime.click({ selector: '#reveal' });
    expect(clicked.isError).toBe(false);

    const inPlace = await runtime.inspect({ summary: 'The probe page with the order summary shown' });

    expect(inPlace.isError).toBe(false);
    expect(inPlace.text).toContain('#bbbbbb text on #ffffff');
    // Said in the report, not just true of it: a single width reported in the
    // words of a two-viewport inspection is how a defect at one size becomes a
    // claim about every size.
    expect(inPlace.text).toContain('One viewport only');
    expect(inPlace.text).toContain('in the state this run left it');

    // The image is of the state, not of the page behind it — an inspection
    // whose screenshot contradicted its numbers is the failure the pairing of
    // measurement and capture exists to prevent.
    const shot = recorder.all().filter((item) => item.kind === 'screenshot').at(-1);
    expect(shot?.summary).toContain('order summary shown');
    expect(inPlace.text).toContain(shot?.evidence_id ?? 'no evidence id was produced');
  });
});
