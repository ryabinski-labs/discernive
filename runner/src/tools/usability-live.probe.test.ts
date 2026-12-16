/**
 * The interaction inspection, against a real Chromium and a page built to be
 * awkward on purpose.
 *
 * `usability-probe.test.ts` proves the rules against a synthetic DOM. It
 * cannot prove the two things that would void the whole dimension without
 * failing a single unit test.
 *
 * The first is serialisation: Playwright carries `measureUsabilityInPage` and
 * `readFocusStopInPage` into the page with `toString()`, so a reference that
 * ends up pointing at module scope makes every call throw at runtime while the
 * unit suite stays green.
 *
 * The second is `:focus-visible`, which is how a correctly built product draws
 * its focus ring and which no synthetic DOM can evaluate. A probe that read it
 * wrongly would hand a high-severity "no visible focus indicator" finding to
 * every product that styles focus properly — a false positive filed against
 * the products that got it right.
 *
 * So this page has two buttons that differ in exactly one way: one styles
 * `:focus-visible` correctly and one suppresses its focus ring with
 * `outline: none`. The test that matters asserts the probe separates them,
 * against the real engine, on a real key press.
 *
 * (Measured, so that nobody re-derives it from first principles: Chromium
 * matches `:focus-visible` on programmatic `.focus()` too, with or without a
 * prior pointer interaction. The tab walk uses real key presses for the
 * reasons in `walkTabOrder` — order, reachability and traps — not for this
 * one.)
 *
 * Excluded from the default suite (see `vitest.config.ts`) because it starts a
 * real Chromium. Run it with `npx vitest run --config vitest.probe.config.ts`.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, describe, expect, it } from 'vitest';

import { EvidenceRecorder } from '../evidence/recorder.js';
import { createBrowserRuntime } from './browser.js';
import { MAX_STOPS_BEFORE_MAIN } from './usability-probe.js';

/** Enough to put `<main>` past `MAX_STOPS_BEFORE_MAIN`, since there is no skip link. */
const NAV_LINKS = MAX_STOPS_BEFORE_MAIN + 2;

const NAV = Array.from(
  { length: NAV_LINKS },
  (_unused, index) => `<a id="nav-${String(index)}" href="/section-${String(index)}">Section ${String(index)}</a>`,
).join('\n      ');

/**
 * Note what is deliberately CORRECT here as well as what is wrong. Every rule
 * this page triggers has a control beside it that must not trigger — a probe
 * that flagged both would be as useless as one that flagged neither, and only
 * the pairs prove the rule discriminates.
 */
const PAGE = `<!doctype html>
<html>
<head>
  <title>React App</title>
  <style>
    body { margin: 0; font-family: sans-serif; }
    /* The control: a focus ring drawn the modern, correct way. */
    #save:focus-visible { outline: 3px solid #00aa55; outline-offset: 2px; }
    /* The defect: the ring suppressed and nothing put in its place. */
    #cancel:focus { outline: none; }
  </style>
</head>
<body>
  <header>
    <button id="menu" tabindex="2" aria-label="Open menu">=</button>
  </header>
  <nav>
      ${NAV}
  </nav>
  <main id="content">
    <h1>Account settings</h1>
    <h3>Contact details</h3>

    <form>
      <label for="good-email">Email address</label>
      <input id="good-email" name="email" type="email" autocomplete="email">

      <input id="bad-email" name="email_address" type="text" placeholder="Email">

      <input id="nameless" type="text">

      <button id="save">Save</button>
      <button id="cancel">Cancel</button>
    </form>

    <button id="icon-only"><svg width="16" height="16" viewBox="0 0 16 16"></svg></button>
    <div id="fake-button" role="button">Delete account</div>
    <div id="hidden-menu" role="button" tabindex="-1">Archive</div>

    <!-- Two focus sub-contexts. document.activeElement retargets to the host
         for every stop inside either, so a walk that keys "did focus move?"
         on the host sees the same element repeatedly. -->
    <iframe id="card" title="Card details" width="200" height="80" srcdoc="&lt;input id='cc-a'&gt;&lt;input id='cc-b'&gt;"></iframe>
    <my-widget id="widget"></my-widget>
    <script>
      customElements.define('my-widget', class extends HTMLElement {
        connectedCallback() {
          const root = this.attachShadow({ mode: 'open' });
          root.innerHTML = '<style>button:focus-visible { outline: 3px solid #0055aa; }</style>' +
            '<button id="shadow-one">Shadow one</button><button id="shadow-two">Shadow two</button>';
        }
      });
    </script>

    <p>
      <a id="vague" href="/refunds">Read more</a>
      <a id="nowhere" href="#">Nowhere</a>
      <a id="real" href="/refunds">Our refund policy</a>
    </p>
  </main>
</body>
</html>`;

function serve(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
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

let cached: { text: string; recorder: EvidenceRecorder } | null = null;

/**
 * One inspection, shared. It presses Tab twenty-odd times against a real
 * browser; running that once per assertion would make this file the slowest
 * thing in the repository for no extra coverage.
 */
async function inspectProbePage(): Promise<{ text: string; recorder: EvidenceRecorder }> {
  if (cached !== null) return cached;

  const target = await serve();
  teardowns.push(target.close);

  const recorder = new EvidenceRecorder([]);
  const runtime = createBrowserRuntime({
    baseUrl: target.url,
    nonDestructiveOnly: true,
    usabilityInspectionPermitted: true,
    recorder,
    knownSecrets: [],
  });
  if (runtime === null) throw new Error('expected a runtime for a reachable target');
  teardowns.push(() => runtime.close());

  const result = await runtime.usability({ path: '/', summary: 'The usability probe page' });
  expect(result.isError).toBe(false);
  cached = { text: result.text, recorder };
  return cached;
}

/** The line listing the stops with no focus indicator, or '' when the report says there are none. */
function noIndicatorLine(text: string): string {
  const line = text.split('\n').find((candidate) => candidate.includes('NO VISIBLE FOCUS INDICATOR'));
  return line ?? '';
}

/**
 * The numbered lines of the measured tab order, and nothing else. Bounded to
 * the numbered lines on purpose: the observation sections come after the tab
 * order in the report and mention the same selectors, so an unbounded search
 * would find a control in the section that says it is unreachable and conclude
 * it was reached.
 */
function tabOrderLines(text: string): string[] {
  return text
    .slice(text.indexOf('Tab order as measured:'))
    .split('\n')
    .filter((line) => /^\s+\d+\. </.test(line));
}

/** One stop's line out of the measured tab order, by selector. */
function stopLine(text: string, selector: string): string {
  return tabOrderLines(text).find((candidate) => candidate.includes(` ${selector}`)) ?? '';
}

/** Everything the report says about defects, i.e. the report minus the tab order listing. */
function observationSections(text: string): string {
  return tabOrderLines(text).reduce((rest, line) => rest.replace(line, ''), text);
}

describe('inspect_usability against a real browser', () => {
  it('inspects the page it navigated to, at the interaction viewport', async () => {
    const { text } = await inspectProbePage();

    // If either serialised function did not survive the boundary, this is
    // where it shows.
    expect(text).toContain('Interaction inspection of /');
    expect(text).toContain('desktop viewport (1280x800)');
  });

  it('separates a suppressed focus ring from a correct :focus-visible one', async () => {
    // Both elements are buttons in the same form, reached by the same walk.
    // The only difference between them is that one styles :focus-visible and
    // the other sets outline:none. If the probe cannot tell them apart it is
    // useless in both directions at once: silent about the products that
    // suppress their focus ring, and accusing about the ones that do not.
    const { text } = await inspectProbePage();

    const flagged = noIndicatorLine(text);
    expect(flagged).not.toBe('');
    expect(flagged).toContain('button#cancel');
    expect(flagged).not.toContain('button#save');

    // And the same fact from the other direction, in the listed tab order.
    expect(stopLine(text, 'button#cancel')).toContain('no focus indicator');
    expect(stopLine(text, 'button#save')).not.toContain('no focus indicator');
  });

  it('measures a tab order by pressing Tab, and reports it in the order it happened', async () => {
    const { text } = await inspectProbePage();

    expect(text).toContain('Tab order as measured:');

    // A positive tabindex is not a style preference: it takes the element out
    // of document order and puts it first, ahead of everything in the page.
    // The measured order is the evidence for that, so the header button must
    // actually be stop 1 despite being written after nothing at all.
    const order = text.slice(text.indexOf('Tab order as measured:'));
    const first = order.split('\n')[1] ?? '';
    expect(first).toContain('button#menu');

    expect(tabOrderLines(text).length).toBeGreaterThan(NAV_LINKS);
  });

  it('counts what a keyboard pays to reach the content, and says there is no skip link', async () => {
    const { text } = await inspectProbePage();

    const reach = /(\d+) Tab press\(es\) are needed to reach <main>/.exec(text);
    expect(reach).not.toBeNull();
    expect(Number(reach?.[1])).toBeGreaterThan(MAX_STOPS_BEFORE_MAIN);
  });

  it('finds the control a keyboard cannot reach at all', async () => {
    const { text } = await inspectProbePage();

    const section = text.slice(text.indexOf('Control a keyboard cannot reach'));
    expect(section).toContain('div#fake-button');
    // It is also absent from the tab order, which is the same fact measured a
    // second way rather than asserted from the same code path.
    expect(stopLine(text, 'div#fake-button')).toBe('');
  });

  it('finds the control with no accessible name and leaves the named ones alone', async () => {
    const { text } = await inspectProbePage();

    const section = text.slice(text.indexOf('Control with no accessible name'));
    const listed = section.slice(0, section.indexOf('\n\n'));
    expect(listed).toContain('button#icon-only');
    // aria-label is a name. #save and #cancel have text. None may appear.
    expect(listed).not.toContain('button#menu');
    expect(listed).not.toContain('button#save');
  });

  it('separates a field labelled only by its placeholder from a properly labelled one', async () => {
    const { text } = await inspectProbePage();

    const placeholders = text.slice(text.indexOf('Field labelled only by its placeholder'));
    expect(placeholders.slice(0, placeholders.indexOf('\n\n'))).toContain('input#bad-email');

    const unlabelled = text.slice(text.indexOf('Field with no label of any kind'));
    expect(unlabelled.slice(0, unlabelled.indexOf('\n\n'))).toContain('input#nameless');

    // The control: a real <label for>, the right type and an autocomplete
    // token. It is a stop in the tab order like any other focusable field, and
    // it must appear in none of the defect sections.
    expect(stopLine(text, 'input#good-email')).toContain('"Email address"');
    expect(observationSections(text)).not.toContain('input#good-email');
  });

  it('finds the field asking for an email through a plain text box with no autocomplete', async () => {
    const { text } = await inspectProbePage();

    const wrongType = text.slice(text.indexOf('wrong input type'));
    expect(wrongType.slice(0, wrongType.indexOf('\n\n'))).toContain('input#bad-email');

    const noAutocomplete = text.slice(text.indexOf('no autocomplete'));
    expect(noAutocomplete.slice(0, noAutocomplete.indexOf('\n\n'))).toContain('input#bad-email');
  });

  it('finds the link that goes nowhere and the one named for the click', async () => {
    const { text } = await inspectProbePage();

    const vague = text.slice(text.indexOf('Link named for the click'));
    const vagueListed = vague.slice(0, vague.indexOf('\n\n'));
    expect(vagueListed).toContain('a#vague');
    expect(vagueListed).not.toContain('a#real');

    const dead = text.slice(text.indexOf('Link that goes nowhere'));
    expect(dead.slice(0, dead.indexOf('\n\n'))).toContain('a#nowhere');
  });

  it('reads the page identity the browser actually rendered', async () => {
    const { text } = await inspectProbePage();

    expect(text).toContain('this is a project scaffold\'s default');
    expect(text).toContain('Language: NOT DECLARED');
    expect(text).toContain('one h1');
    expect(text).toContain('<main> present');
    expect(text).toContain('h3 follows h1');
    expect(text).toContain('tabindex="2"');
  });

  it('does not call an iframe a focus trap, and says what it could not see inside one', async () => {
    // Reproduced live during review: keying the trap test on the top
    // document's activeElement makes every embedded payment field, captcha or
    // video into a fabricated `critical` focus trap, and abandons the rest of
    // the page. The producer prompt grades a focus trap critical, so this is a
    // false finding of the most damaging severity there is.
    const { text } = await inspectProbePage();

    expect(text).not.toContain('FOCUS TRAP');
    expect(text).toContain('stop(s) landed on an iframe');
    // The walk must carry on past it: the last control on the page is reached.
    expect(stopLine(text, 'a#real')).not.toBe('');
  });

  it('walks into a shadow root and measures the controls inside it', async () => {
    // Also reproduced live: without piercing, a design system built on custom
    // elements has scanned.focusable of 0, every stop unmeasured, and a report
    // that reads as a clean page. These two buttons style :focus-visible
    // correctly, so they must be measured AND found correct.
    const { text } = await inspectProbePage();

    expect(stopLine(text, 'button#shadow-one')).toContain('Shadow one');
    expect(stopLine(text, 'button#shadow-one')).not.toContain('unmeasured');
    expect(stopLine(text, 'button#shadow-two')).not.toContain('no focus indicator');
  });

  it('reports a control put out of the tab order by tabindex="-1" as unreachable', async () => {
    // tabindex="-1" matches the focusable selector while doing the opposite of
    // making the element reachable. The rule has to fire on exactly this.
    const { text } = await inspectProbePage();

    const section = text.slice(text.indexOf('Control a keyboard cannot reach'));
    expect(section.slice(0, section.indexOf('\n\n'))).toContain('div#hidden-menu');
    expect(stopLine(text, 'div#hidden-menu')).toBe('');
  });

  it('records the inspection itself as the artifact a finding cites, alongside the screenshot', async () => {
    const { text, recorder } = await inspectProbePage();

    const inspections = recorder.all().filter((item) => item.kind === 'test_output');
    expect(inspections).toHaveLength(1);
    expect(inspections[0]?.summary).toContain('Interaction inspection');
    expect(text).toContain(`evidence_id: ${String(inspections[0]?.evidence_id)} (kind: test_output)`);

    expect(recorder.all().filter((item) => item.kind === 'screenshot')).toHaveLength(1);
  });
});

/**
 * The in-place walk, against a real Chromium.
 *
 * The stub suite in `browser.test.ts` proves the runtime does not navigate and
 * says which mode it ran. It cannot prove the thing the mode exists for: that a
 * control which is not in the document's tab order at the entrance IS in it
 * after a click, and that walking in place finds it.
 *
 * That is the whole claim. A dialog's controls, a validation message's
 * association — none of it exists at the URL, all of it exists in the state,
 * and until this mode there was no way to measure any of it. The page below is
 * built so the difference between the two walks is a control that only one of
 * them can possibly reach.
 */
const STATEFUL_PAGE = `<!doctype html>
<html>
<head>
  <title>Capabilities</title>
  <style>
    body { margin: 0; font-family: sans-serif; }
    [hidden] { display: none; }
    button:focus-visible { outline: 3px solid #00aa55; }
  </style>
</head>
<body>
  <main>
    <h1>Capabilities</h1>
    <button id="open-delete">Delete capability</button>

    <!-- Not in the tab order until it is shown: display:none removes it from
         the document's focusable set entirely, which is what makes the two
         walks differ by exactly this. -->
    <div id="dialog" role="dialog" aria-label="Confirm deletion" hidden>
      <p>This cannot be undone.</p>
      <button id="confirm-delete">Delete it</button>
      <button id="cancel-delete">Keep it</button>
    </div>
  </main>
  <script>
    document.getElementById('open-delete').addEventListener('click', () => {
      document.getElementById('dialog').hidden = false;
    });
  </script>
</body>
</html>`;

function serveStateful(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(STATEFUL_PAGE);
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

describe('inspect_usability in place, against a real browser', () => {
  let both: { entrance: string; state: string; recorder: EvidenceRecorder } | null = null;

  /** Both walks of the same page, in one browser: the entrance, then the state. */
  async function walkBoth(): Promise<{ entrance: string; state: string; recorder: EvidenceRecorder }> {
    if (both !== null) return both;

    const target = await serveStateful();
    teardowns.push(target.close);

    const recorder = new EvidenceRecorder([]);
    const runtime = createBrowserRuntime({
      baseUrl: target.url,
      // The target's operator permitted actions. Without this the click below
      // is refused and there is no state to walk.
      nonDestructiveOnly: false,
      usabilityInspectionPermitted: true,
      recorder,
      knownSecrets: [],
    });
    if (runtime === null) throw new Error('expected a runtime for a reachable target');
    teardowns.push(() => runtime.close());

    const entrance = await runtime.usability({ path: '/', summary: 'Capabilities list' });
    expect(entrance.isError).toBe(false);

    const clicked = await runtime.click({ selector: '#open-delete' });
    expect(clicked.isError).toBe(false);

    const state = await runtime.usability({ summary: 'Capabilities list, delete confirmation open' });
    expect(state.isError).toBe(false);

    both = { entrance: entrance.text, state: state.text, recorder };
    return both;
  }

  it('reaches a control that does not exist at the URL, which is the entire point of the mode', async () => {
    const { entrance, state } = await walkBoth();

    // The control the whole change exists for. Absent from the entrance walk
    // because it is absent from the document; present in the state walk
    // because the click put it there.
    expect(stopLine(entrance, 'button#confirm-delete')).toBe('');
    expect(stopLine(state, 'button#confirm-delete')).toContain('Delete it');
    expect(stopLine(state, 'button#cancel-delete')).toContain('Keep it');

    // And the control that OPENED it is not in the state walk — which is a
    // fact about the browser, not an omission. `blur()` clears
    // `document.activeElement` but not the sequential focus navigation
    // starting point, which the click set; so the traversal resumes from the
    // opener rather than restarting at the top of the document.
    //
    // Pinned here because the report says so in words, and a report that said
    // the opposite would turn "two stops after the opener" into "this page has
    // two focusable controls" — a clean bill of health for a document nobody
    // walked.
    expect(stopLine(state, 'button#open-delete')).toBe('');
    expect(stopLine(entrance, 'button#open-delete')).toContain('Delete capability');
    expect(state).toContain('resumed from wherever this state left');
  });

  it('navigates nothing, so the state survives the measurement that describes it', async () => {
    const { state } = await walkBoth();

    expect(state).toContain('IN PLACE');
    expect(state).toContain('not what / loads on its own');
    expect(state).toContain('Interaction inspection of / in the state this run left it');
  });

  it('captions the capture with the token that is the only witness outside this process', async () => {
    const { recorder } = await walkBoth();

    const shots = recorder.all().filter((item) => item.kind === 'screenshot');
    expect(shots).toHaveLength(2);
    expect(shots[0]?.summary).toContain('interaction viewport 1280x800');
    expect(shots[1]?.summary).toContain('as opened');
  });

  it('files the state walk as its own citable artifact, distinct from the entrance', async () => {
    // Two reports, not one amended. A finding about the dialog cites the walk
    // of the dialog, and a reader who opens it is looking at the dialog.
    const { recorder } = await walkBoth();

    const reports = recorder.all().filter((item) => item.kind === 'test_output');
    expect(reports).toHaveLength(2);
    expect(reports[0]?.summary).toContain('HTTP 200');
    expect(reports[1]?.summary).toContain('in the state this run left it');
    expect(reports[1]?.body).toContain('button#confirm-delete');
  });
});
