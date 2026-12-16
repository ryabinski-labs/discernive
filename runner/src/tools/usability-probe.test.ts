/**
 * The rules, the report, and the half of the report that is about what was not
 * measured.
 *
 * D3 grades a product on numbers a model will never see for itself, so two
 * kinds of defect matter here and they pull in opposite directions. A rule
 * that fires on correct markup files a defect against a product that does not
 * have one. A rule that never fires — or a report that prints an absent
 * measurement as a clean one — feeds the trap this whole dimension was held
 * back for: `internal/scoring` anchors a dimension with no findings at 5, so a
 * probe that quietly measures nothing publishes a perfect usability score.
 * Most of the assertions below are pairs for that reason: the markup that must
 * be caught, beside the correct markup that must not be.
 *
 * # What this file can and cannot prove
 *
 * `measureUsabilityInPage` runs inside the page, and the runner has no DOM
 * library, so these tests install a synthetic `document`/`window` answering
 * exactly the surface `usability-probe.ts` declares it uses — including a
 * small selector matcher covering the selectors the probe actually passes.
 * That makes the *rules* testable and it does not make the DOM real.
 *
 * Three things are therefore settled in `usability-live.probe.test.ts` against
 * real Chromium instead, because nothing here could catch them: whether
 * Playwright can carry these functions across the serialisation boundary at
 * all, whether a real engine agrees about `:focus-visible`, and whether the
 * real tab order matches what the static pass predicted.
 */
import { afterEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_USABILITY_VIEWPORT,
  formatUsabilityReport,
  MAX_ELEMENTS_SCANNED,
  MAX_OBSERVATIONS_PER_KIND,
  MAX_STOPS_BEFORE_MAIN,
  MAX_TAB_STOPS,
  measureUsabilityInPage,
  readFocusStopInPage,
  resetFocusInPage,
  SCAFFOLD_TITLES,
  serialisableFieldPurposes,
  settleAfterFocusInPage,
  SKIP_LINK_WITHIN_STOPS,
  USABILITY_FOCUSABLE_SELECTOR,
  USABILITY_INTERACTIVE_ROLES,
  USABILITY_TYPED_INPUT_TYPES,
  VAGUE_LINK_NAMES,
  type FocusStop,
  type FocusWalk,
  type UsabilityMeasurement,
  type UsabilityStatics,
} from './usability-probe.js';

// ---------------------------------------------------------------------------
// A synthetic DOM
// ---------------------------------------------------------------------------

interface Spec {
  tag: string;
  attrs?: Record<string, string>;
  text?: string;
  children?: Spec[];
  /** Children behind an open shadow root, which the probe walks and querySelectorAll does not reach. */
  shadow?: Spec[];
  style?: Record<string, string>;
  /** Styles for `::before`/`::after`, so a focus ring drawn on one can be measured. */
  pseudo?: Record<string, Record<string, string>>;
  rect?: { width: number; height: number };
}

const DEFAULT_STYLE: Record<string, string> = {
  display: 'block',
  visibility: 'visible',
  opacity: '1',
  outlineStyle: 'none',
  outlineWidth: '0px',
  outlineColor: 'rgb(0, 0, 0)',
  outlineOffset: '0px',
  boxShadow: 'none',
  borderColor: 'rgb(0, 0, 0)',
  borderWidth: '0px',
  borderStyle: 'none',
  backgroundColor: 'rgba(0, 0, 0, 0)',
  color: 'rgb(0, 0, 0)',
  textDecorationLine: 'none',
  filter: 'none',
  content: 'none',
};

class FakeElement {
  readonly tagName: string;
  readonly attrs: Record<string, string>;
  readonly own: string;
  readonly kids: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  readonly style: Record<string, string>;
  readonly pseudo: Record<string, Record<string, string>>;
  readonly rect: { width: number; height: number };

  constructor(spec: Spec) {
    this.tagName = spec.tag.toUpperCase();
    this.attrs = spec.attrs ?? {};
    this.own = spec.text ?? '';
    this.style = { ...DEFAULT_STYLE, ...(spec.style ?? {}) };
    this.pseudo = Object.fromEntries(
      Object.entries(spec.pseudo ?? {}).map(([key, value]) => [key, { ...DEFAULT_STYLE, ...value }]),
    );
    this.rect = spec.rect ?? { width: 120, height: 32 };
    if (spec.shadow !== undefined) {
      const hosted = spec.shadow.map((child) => new FakeElement(child));
      this.shadowRoot = {
        querySelectorAll: (selector: string) => selectAll(hosted.flatMap((n) => [n, ...n.descendants()]), selector),
        activeElement: null,
      };
    }
    for (const child of spec.children ?? []) {
      const node = new FakeElement(child);
      node.parentElement = this;
      this.kids.push(node);
    }
  }

  get textContent(): string {
    return [this.own, ...this.kids.map((kid) => kid.textContent)].join(' ');
  }

  getAttribute(name: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? (this.attrs[name] ?? '') : null;
  }

  hasAttribute(name: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.attrs, name);
  }

  getBoundingClientRect(): { width: number; height: number; top: number; left: number; bottom: number; right: number } {
    return { width: this.rect.width, height: this.rect.height, top: 0, left: 0, bottom: this.rect.height, right: this.rect.width };
  }

  descendants(): FakeElement[] {
    return this.kids.flatMap((kid) => [kid, ...kid.descendants()]);
  }

  matches(selector: string): boolean {
    return selector.split(',').some((part) => matchesCompound(this, part.trim()));
  }

  closest(selector: string): FakeElement | null {
    if (this.matches(selector)) return this;
    return this.parentElement === null ? null : this.parentElement.closest(selector);
  }

  querySelectorAll(selector: string): FakeElement[] {
    return selectAll(this.descendants(), selector);
  }

  shadowRoot: { querySelectorAll(selector: string): FakeElement[]; activeElement: FakeElement | null } | null = null;

  blur(): void {
    /* nothing focuses in a fake DOM */
  }

  contains(other: FakeElement | null): boolean {
    return other !== null && (other === this || this.descendants().includes(other));
  }
}

/**
 * Matches one compound selector — a tag name plus any number of attribute
 * clauses, plus the single `:not([type="hidden"])` the probe uses.
 *
 * Deliberately not a CSS engine. It covers exactly the selectors
 * `usability-probe.ts` passes and nothing else, so a future selector that this
 * cannot parse fails loudly here rather than silently matching nothing — which
 * is the failure mode that would make every test in this file pass against a
 * probe that had stopped working.
 */
function matchesCompound(el: FakeElement, selector: string): boolean {
  let rest = selector;

  const not = /:not\(\[([a-zA-Z-]+)="([^"]*)"\]\)/.exec(rest);
  if (not !== null) {
    if (el.getAttribute(not[1] ?? '') === not[2]) return false;
    rest = rest.replace(not[0], '');
  }

  const tag = /^[a-zA-Z][a-zA-Z0-9]*/.exec(rest);
  if (tag !== null) {
    if (el.tagName.toLowerCase() !== tag[0].toLowerCase()) return false;
    rest = rest.slice(tag[0].length);
  }

  const clauses = rest.match(/\[[^\]]+\]/g) ?? [];
  for (const clause of clauses) {
    const pair = /^\[([a-zA-Z-]+)(?:="([^"]*)")?\]$/.exec(clause);
    if (pair === null) throw new Error(`the fake DOM cannot parse the selector clause ${clause}`);
    const value = el.getAttribute(pair[1] ?? '');
    if (value === null) return false;
    if (pair[2] !== undefined && value !== pair[2]) return false;
  }

  if (rest.replace(/\[[^\]]+\]/g, '').trim() !== '') {
    throw new Error(`the fake DOM cannot parse the selector ${selector}`);
  }
  return true;
}

/** Handles comma groups and the one descendant selector the probe uses (`svg title`). */
function selectAll(pool: FakeElement[], selector: string): FakeElement[] {
  if (selector === '*') return pool;
  const groups = selector.split(',').map((part) => part.trim());
  return pool.filter((el) =>
    groups.some((group) => {
      const parts = group.split(/\s+/);
      if (parts.length === 1) return matchesCompound(el, group);
      const [ancestor, target] = parts;
      return matchesCompound(el, target ?? '') && el.closest(ancestor ?? '') !== null;
    }),
  );
}

const LIMITS = {
  maxElements: MAX_ELEMENTS_SCANNED,
  maxPerKind: MAX_OBSERVATIONS_PER_KIND,
  skipLinkWithinStops: SKIP_LINK_WITHIN_STOPS,
  viewportLabel: DEFAULT_USABILITY_VIEWPORT.label,
  vagueNames: VAGUE_LINK_NAMES,
  scaffoldTitles: SCAFFOLD_TITLES,
  focusableSelector: USABILITY_FOCUSABLE_SELECTOR,
  interactiveRoles: USABILITY_INTERACTIVE_ROLES,
  typedInputTypes: USABILITY_TYPED_INPUT_TYPES,
  fieldPurposes: serialisableFieldPurposes(),
};

const saved = {
  document: (globalThis as Record<string, unknown>).document,
  window: (globalThis as Record<string, unknown>).window,
  probe: (globalThis as Record<string, unknown>).__usabilityProbe,
};

afterEach(() => {
  // Restored rather than deleted: `document` and `window` may legitimately not
  // exist in this process, and `performance` proves the general case — vitest
  // itself uses some of these.
  (globalThis as Record<string, unknown>).document = saved.document;
  (globalThis as Record<string, unknown>).window = saved.window;
  (globalThis as Record<string, unknown>).__usabilityProbe = saved.probe;
});

/** Installs a page and runs the static pass over it. */
function measure(body: Spec[], page: { title?: string; lang?: string | null; url?: string } = {}): UsabilityStatics {
  const root = new FakeElement({ tag: 'body', children: body });
  const html = new FakeElement({ tag: 'html', attrs: page.lang === null || page.lang === undefined ? {} : { lang: page.lang } });
  const all = root.descendants();

  (globalThis as Record<string, unknown>).document = {
    body: root,
    title: page.title ?? 'Account settings',
    documentElement: html,
    activeElement: null,
    querySelector: (selector: string) => selectAll(all, selector)[0] ?? null,
    querySelectorAll: (selector: string) => selectAll(all, selector),
    getElementById: (id: string) => all.find((el) => el.getAttribute('id') === id) ?? null,
  };
  (globalThis as Record<string, unknown>).window = {
    innerWidth: DEFAULT_USABILITY_VIEWPORT.width,
    innerHeight: DEFAULT_USABILITY_VIEWPORT.height,
    location: { href: page.url ?? 'https://target.test/settings' },
    getComputedStyle: (el: FakeElement, which?: string | null) =>
      which === undefined || which === null ? el.style : (el.pseudo[which] ?? DEFAULT_STYLE),
  };

  return measureUsabilityInPage(LIMITS);
}

const kinds = (statics: UsabilityStatics, kind: string): string[] =>
  statics.observations.filter((o) => o.kind === kind).map((o) => o.selector);

// ---------------------------------------------------------------------------

describe('measureUsabilityInPage — keyboard reachability', () => {
  it('finds a control that behaves interactive but cannot be reached, by role or by onclick', () => {
    const statics = measure([
      { tag: 'div', attrs: { id: 'by-role', role: 'button' }, text: 'Delete' },
      { tag: 'div', attrs: { id: 'by-onclick', onclick: 'remove()' }, text: 'Remove' },
    ]);
    expect(kinds(statics, 'unreachable_control')).toEqual(['div#by-role', 'div#by-onclick']);
  });

  it('leaves alone the same roles on elements a keyboard can actually reach', () => {
    // The pair that proves the rule discriminates. A native <button>, and a div
    // given an explicit tabindex, both take focus — neither is a defect.
    const statics = measure([
      { tag: 'button', attrs: { id: 'native' }, text: 'Delete' },
      { tag: 'div', attrs: { id: 'tabbable', role: 'button', tabindex: '0' }, text: 'Remove' },
    ]);
    expect(kinds(statics, 'unreachable_control')).toEqual([]);
  });

  it('does not report an invisible element as unreachable, because nobody was going to reach it', () => {
    const statics = measure([
      { tag: 'div', attrs: { id: 'hidden', role: 'button' }, text: 'In a closed menu', style: { display: 'none' } },
      { tag: 'div', attrs: { id: 'zero', role: 'button' }, text: 'Collapsed', rect: { width: 0, height: 0 } },
    ]);
    expect(kinds(statics, 'unreachable_control')).toEqual([]);
  });

  it('reports a positive tabindex, and counts an element with tabindex=-1 out of the tab candidates', () => {
    const statics = measure([
      { tag: 'button', attrs: { id: 'jumped', tabindex: '3' }, text: 'First' },
      { tag: 'button', attrs: { id: 'skipped', tabindex: '-1' }, text: 'Not in the order' },
      { tag: 'button', attrs: { id: 'normal' }, text: 'Normal' },
    ]);
    expect(kinds(statics, 'positive_tabindex')).toEqual(['button#jumped']);
    // `#skipped` is focusable-looking but explicitly removed from the order.
    expect(statics.scanned.focusable).toBe(2);
  });
});

describe('measureUsabilityInPage — names', () => {
  it('resolves a name the way a browser would, in the order a browser would', () => {
    const statics = measure([
      { tag: 'span', attrs: { id: 'label-node' }, text: 'Delete account' },
      { tag: 'button', attrs: { id: 'by-labelledby', 'aria-labelledby': 'label-node' } },
      { tag: 'button', attrs: { id: 'by-aria-label', 'aria-label': 'Close' } },
      { tag: 'button', attrs: { id: 'by-text' }, text: 'Save' },
      { tag: 'button', attrs: { id: 'by-title', title: 'Print' } },
      { tag: 'button', attrs: { id: 'by-alt' }, children: [{ tag: 'img', attrs: { alt: 'Print' } }] },
      { tag: 'input', attrs: { id: 'by-value', type: 'submit', value: 'Send' } },
    ]);
    expect(kinds(statics, 'unnamed_control')).toEqual([]);
  });

  it('finds the icon button whose only content has no text of any kind', () => {
    const statics = measure([
      { tag: 'button', attrs: { id: 'icon' }, children: [{ tag: 'svg' }] },
      { tag: 'a', attrs: { id: 'bare-link', href: '/x' }, children: [{ tag: 'svg' }] },
    ]);
    expect(kinds(statics, 'unnamed_control')).toEqual(['button#icon', 'a#bare-link']);
  });

  it('flags a link named for the click and leaves a link named for its destination alone', () => {
    const statics = measure([
      { tag: 'a', attrs: { id: 'vague', href: '/refunds' }, text: 'Read more' },
      { tag: 'a', attrs: { id: 'punctuated', href: '/refunds' }, text: 'Click here!' },
      { tag: 'a', attrs: { id: 'specific', href: '/refunds' }, text: 'Read more about refunds' },
      { tag: 'a', attrs: { id: 'named', href: '/refunds' }, text: 'Our refund policy' },
    ]);
    expect(kinds(statics, 'vague_link')).toEqual(['a#vague', 'a#punctuated']);
  });
});

describe('measureUsabilityInPage — fields', () => {
  it('separates a field with no label at all from one labelled only by its placeholder', () => {
    const statics = measure([
      { tag: 'input', attrs: { id: 'nothing', type: 'text' } },
      { tag: 'input', attrs: { id: 'placeholder-only', type: 'text', placeholder: 'Your name' } },
    ]);
    expect(kinds(statics, 'unlabelled_field')).toEqual(['input#nothing']);
    expect(kinds(statics, 'placeholder_as_label')).toEqual(['input#placeholder-only']);
  });

  it('accepts a label that points at the field and a label that wraps it', () => {
    const statics = measure([
      { tag: 'label', attrs: { for: 'pointed' }, text: 'Full name' },
      { tag: 'input', attrs: { id: 'pointed', type: 'text', placeholder: 'Jane Doe' } },
      { tag: 'label', children: [{ tag: 'span', text: 'Nickname' }, { tag: 'input', attrs: { id: 'wrapped', type: 'text' } }] },
    ]);
    expect(kinds(statics, 'unlabelled_field')).toEqual([]);
    expect(kinds(statics, 'placeholder_as_label')).toEqual([]);
  });

  it('finds a known purpose asked for through a plain text box with no autocomplete', () => {
    const statics = measure([
      { tag: 'label', attrs: { for: 'bad' }, text: 'Email address' },
      { tag: 'input', attrs: { id: 'bad', name: 'email', type: 'text' } },
    ]);
    expect(kinds(statics, 'wrong_input_type')).toEqual(['input#bad']);
    expect(kinds(statics, 'missing_autocomplete')).toEqual(['input#bad']);
  });

  it('leaves a field that already asks correctly entirely alone', () => {
    const statics = measure([
      { tag: 'label', attrs: { for: 'good' }, text: 'Email address' },
      { tag: 'input', attrs: { id: 'good', name: 'email', type: 'email', autocomplete: 'email' } },
    ]);
    expect(statics.observations).toEqual([]);
  });

  it('does not ask a surname to stop being a text box, because that is what a surname is', () => {
    // `expectedType: null` on a purpose has to mean "no type is implied", not
    // "any type is wrong". A rule that told teams to change type on every named
    // field would be noise that discredits the ones that matter.
    const statics = measure([
      { tag: 'label', attrs: { for: 'surname' }, text: 'Last name' },
      { tag: 'input', attrs: { id: 'surname', name: 'last_name', type: 'text', autocomplete: 'family-name' } },
    ]);
    expect(kinds(statics, 'wrong_input_type')).toEqual([]);
    expect(kinds(statics, 'missing_autocomplete')).toEqual([]);
  });

  it('never reads what someone typed into a field', () => {
    // The probe's DOM surface deliberately excludes `.value`. This asserts the
    // absence, because the consequence of it appearing is a password or a card
    // number in a run artifact — see the platform's evidence rules.
    const spy = { read: false };
    const statics = measure([{ tag: 'input', attrs: { id: 'secret', type: 'password' } }]);
    const doc = (globalThis as Record<string, unknown>).document as { getElementById(id: string): FakeElement | null };
    const field = doc.getElementById('secret');
    Object.defineProperty(field, 'value', {
      get() {
        spy.read = true;
        return 'hunter2';
      },
    });
    measureUsabilityInPage(LIMITS);
    expect(spy.read).toBe(false);
    expect(statics.scanned.fields).toBe(1);
  });
});

describe('measureUsabilityInPage — the rules that fire on correct code if they are careless', () => {
  it('does not take a form control\'s own content as its name', () => {
    // A <select>'s textContent is every option label run together and a
    // <textarea>'s is whatever it was rendered holding. Using either as a name
    // both invents one and copies the field's content into an artifact, which
    // is the one thing this probe must never do.
    const statics = measure([
      { tag: 'select', attrs: { id: 'country' }, children: [{ tag: 'option', text: 'United Kingdom' }, { tag: 'option', text: 'France' }] },
      { tag: 'textarea', attrs: { id: 'notes' }, text: 'a draft someone had already typed' },
    ]);
    expect(kinds(statics, 'unlabelled_field')).toEqual(['select#country', 'textarea#notes']);
    for (const observation of statics.observations) {
      expect(observation.detail).not.toContain('United Kingdom');
      expect(observation.detail).not.toContain('a draft someone had already typed');
      expect(observation.text ?? '').not.toContain('a draft someone had already typed');
    }
  });

  it('does not print an input type on elements that have none', () => {
    const statics = measure([{ tag: 'select', attrs: { id: 'country' } }, { tag: 'textarea', attrs: { id: 'notes' } }]);
    for (const observation of statics.observations) expect(observation.detail).not.toContain('type="text"');
  });

  it('treats an aria-labelledby pointing at nothing as no label at all', () => {
    // The most common labelling defect there is, and the one an
    // attribute-presence check cannot see: the attribute is there, the id it
    // names is not, and the browser announces the field as "edit text".
    const statics = measure([
      { tag: 'input', attrs: { id: 'broken', type: 'text', 'aria-labelledby': 'a-label-that-does-not-exist' } },
      { tag: 'span', attrs: { id: 'real-label' }, text: 'Full name' },
      { tag: 'input', attrs: { id: 'sound', type: 'text', 'aria-labelledby': 'real-label' } },
    ]);
    expect(kinds(statics, 'unlabelled_field')).toEqual(['input#broken']);
  });

  it('does not count a disabled or inert control as a tab stop that was never reached', () => {
    // The candidate count is printed beside the number of stops the walk took.
    // Counting controls that can never take focus makes a complete traversal
    // look like it missed things.
    const statics = measure([
      { tag: 'button', attrs: { id: 'live' }, text: 'Save' },
      { tag: 'button', attrs: { id: 'off', disabled: '' }, text: 'Save' },
      { tag: 'div', attrs: { inert: '' }, children: [{ tag: 'button', attrs: { id: 'behind' }, text: 'Hidden panel' }] },
    ]);
    expect(statics.scanned.focusable).toBe(1);
  });

  it('leaves the aria-activedescendant pattern alone, because its children are correctly not focusable', () => {
    // A listbox that carries aria-activedescendant keeps focus on itself and
    // moves a virtual cursor over its children. Flagging the children as
    // unreachable files a defect against the standard implementation.
    const statics = measure([
      {
        tag: 'div',
        attrs: { id: 'listbox', role: 'listbox', tabindex: '0', 'aria-activedescendant': 'opt-1' },
        children: [
          { tag: 'div', attrs: { id: 'opt-1', role: 'menuitem' }, text: 'Alpha' },
          { tag: 'div', attrs: { id: 'opt-2', role: 'menuitem' }, text: 'Beta' },
        ],
      },
    ]);
    expect(kinds(statics, 'unreachable_control')).toEqual([]);
  });

  it('does not ask a checkbox or a file picker for an autocomplete token', () => {
    // `billing_address_same` is a checkbox, not a street address. Advice that
    // is simply wrong is how a whole report gets disbelieved.
    const statics = measure([
      { tag: 'label', attrs: { for: 'same' }, text: 'Billing address is the same' },
      { tag: 'input', attrs: { id: 'same', name: 'billing_address_same', type: 'checkbox' } },
      { tag: 'label', attrs: { for: 'proof' }, text: 'Proof of address' },
      { tag: 'input', attrs: { id: 'proof', name: 'address_proof', type: 'file' } },
    ]);
    expect(kinds(statics, 'missing_autocomplete')).toEqual([]);
    expect(kinds(statics, 'wrong_input_type')).toEqual([]);
  });

  it('sees a focus ring drawn on a pseudo-element as a focus ring', () => {
    // ::after { box-shadow } is a common way to draw focus, because it
    // survives overflow:hidden where an outline does not. Reading only the
    // element's own style would report every control in such a design system
    // as having no visible focus indicator.
    const onAfter = measure([
      { tag: 'button', attrs: { id: 'ringed' }, text: 'Save', pseudo: { '::after': { boxShadow: 'none' } } },
    ]);
    const baseline = onAfter.scanned.focusable;
    expect(baseline).toBe(1);

    // The same element with the ring present must produce a different
    // indicator string, which is what the walk compares against.
    const focused = measure([
      { tag: 'button', attrs: { id: 'ringed' }, text: 'Save', pseudo: { '::after': { boxShadow: 'rgb(0, 90, 170) 0px 0px 0px 3px' } } },
    ]);
    expect(focused.scanned.focusable).toBe(1);
    // Compared through the stash the static pass leaves behind, which is
    // exactly what `readFocusStopInPage` reads.
    const stash = (globalThis as Record<string, unknown>).__usabilityProbe as { baseline: string[] };
    expect(stash.baseline[0]).toContain('rgb(0, 90, 170)');
  });
});

describe('measureUsabilityInPage — structure and orientation', () => {
  it('reports a heading level skipped and accepts one that descends in order', () => {
    const skipped = measure([{ tag: 'h1', text: 'Settings' }, { tag: 'h3', attrs: { id: 'jump' }, text: 'Contact' }]);
    expect(skipped.observations.filter((o) => o.kind === 'heading_skip')).toHaveLength(1);

    const ordered = measure([{ tag: 'h1', text: 'Settings' }, { tag: 'h2', text: 'Contact' }, { tag: 'h3', text: 'Email' }]);
    expect(ordered.observations.filter((o) => o.kind === 'heading_skip')).toEqual([]);
  });

  it('going back up heading levels is not a skip', () => {
    const statics = measure([
      { tag: 'h1', text: 'Settings' },
      { tag: 'h2', text: 'Contact' },
      { tag: 'h3', text: 'Email' },
      { tag: 'h2', text: 'Billing' },
    ]);
    expect(statics.observations.filter((o) => o.kind === 'heading_skip')).toEqual([]);
  });

  it('finds links that go nowhere, in each form they take', () => {
    const statics = measure([
      { tag: 'a', attrs: { id: 'hash', href: '#' }, text: 'Nowhere' },
      { tag: 'a', attrs: { id: 'empty', href: '' }, text: 'Nowhere' },
      { tag: 'a', attrs: { id: 'js', href: 'javascript:void(0)' }, text: 'Nowhere' },
      { tag: 'a', attrs: { id: 'no-href' }, text: 'Not a link' },
      { tag: 'a', attrs: { id: 'anchor', href: '#section-2' }, text: 'Jump to section 2' },
      { tag: 'a', attrs: { id: 'real', href: '/refunds' }, text: 'Refunds' },
    ]);
    expect(kinds(statics, 'dead_link')).toEqual(['a#hash', 'a#empty', 'a#js', 'a#no-href']);
  });

  it('reads the page identity, and names a scaffold title as one', () => {
    const scaffold = measure([{ tag: 'h1', text: 'Hi' }], { title: 'React App', lang: null });
    expect(scaffold.page.titleProblem).toBe('scaffold');
    expect(scaffold.page.lang).toBeNull();
    expect(scaffold.page.h1Count).toBe(1);

    const real = measure([{ tag: 'main', children: [{ tag: 'h1', text: 'Hi' }] }], { title: 'Account settings', lang: 'en' });
    expect(real.page.titleProblem).toBeNull();
    expect(real.page.lang).toBe('en');
    expect(real.page.hasMain).toBe(true);

    expect(measure([], { title: '   ' }).page.titleProblem).toBe('empty');
  });

  it('finds a skip link only when it is among the first stops', () => {
    const early = measure([
      { tag: 'a', attrs: { id: 'skip', href: '#content' }, text: 'Skip to content' },
      { tag: 'a', attrs: { href: '/a' }, text: 'Alpha' },
    ]);
    expect(early.page.skipLink).toBe(true);

    const buried = measure([
      ...Array.from({ length: SKIP_LINK_WITHIN_STOPS + 1 }, (_u, i) => ({ tag: 'a', attrs: { href: `/n${String(i)}` }, text: `Nav ${String(i)}` })),
      { tag: 'a', attrs: { href: '#content' }, text: 'Skip to content' },
    ]);
    // A skip link nobody can reach before the navigation is not a skip link.
    expect(buried.page.skipLink).toBe(false);
  });

  it('stops at the element ceiling and says the walk was truncated', () => {
    const many = Array.from({ length: 12 }, () => ({ tag: 'span', text: 'x' }));
    const statics = measureWithCeiling(many, 5);
    expect(statics.truncated).toBe(true);
    expect(statics.scanned.elements).toBe(5);
  });

  it('caps the observations it lists per kind and counts the rest as suppressed', () => {
    const links = Array.from({ length: MAX_OBSERVATIONS_PER_KIND + 3 }, (_u, i) => ({
      tag: 'a',
      attrs: { id: `dead-${String(i)}`, href: '#' },
      text: 'Nowhere',
    }));
    const statics = measure(links);
    expect(kinds(statics, 'dead_link')).toHaveLength(MAX_OBSERVATIONS_PER_KIND);
    expect(statics.suppressed.dead_link).toBe(3);
  });
});

/** The ceiling is a constant in production; this varies it rather than building 4000 nodes. */
function measureWithCeiling(body: Spec[], ceiling: number): UsabilityStatics {
  measure(body);
  return measureUsabilityInPage({ ...LIMITS, maxElements: ceiling });
}

describe('measureUsabilityInPage — the parts a light-DOM walk cannot see', () => {
  it('walks into an open shadow root, because that is where a design system keeps its controls', () => {
    // `document.querySelectorAll('*')` does not enter a shadow root. A probe
    // that only walked the light DOM would report a product built on custom
    // elements as having no controls at all — which the report then has no
    // choice but to render as a page with nothing wrong with it.
    const statics = measure([
      { tag: 'div', attrs: { id: 'host' }, shadow: [{ tag: 'button', attrs: { id: 'inner' }, children: [{ tag: 'svg' }] }] },
    ]);
    expect(statics.scanned.focusable).toBe(1);
    expect(kinds(statics, 'unnamed_control')).toEqual(['button#inner']);
  });

  it('checks a submit input for a name, which neither the control check nor the field check used to', () => {
    const statics = measure([
      { tag: 'input', attrs: { id: 'bare', type: 'submit' } },
      { tag: 'input', attrs: { id: 'named', type: 'submit', value: 'Place order' } },
    ]);
    expect(kinds(statics, 'unnamed_control')).toEqual(['input#bare']);
  });

  it('describes an element by its nearest ancestors when it has no id of its own', () => {
    // The selector is what a human uses to find the element on the page. One
    // that is only ever a bare tag name is not findable.
    const statics = measure([
      {
        tag: 'main',
        attrs: { class: 'content wide' },
        children: [{ tag: 'form', children: [{ tag: 'button', attrs: { class: 'submit' }, children: [{ tag: 'svg' }] }] }],
      },
    ]);
    expect(kinds(statics, 'unnamed_control')).toEqual(['main.content > form > button.submit']);
  });
});

describe('resetFocusInPage', () => {
  function withActive(active: FakeElement | null): { blurred: string[] } {
    const blurred: string[] = [];
    if (active !== null) active.blur = (): void => void blurred.push(String(active.getAttribute('id')));
    const body = new FakeElement({ tag: 'body' });
    (globalThis as Record<string, unknown>).document = { body, activeElement: active };
    return { blurred };
  }

  it('takes focus off an autofocused element and names what had it', () => {
    // Two silent defects live here. The static pass records the *focused*
    // appearance of an autofocused field as its unfocused baseline, so the
    // walk later finds no change and reports a missing focus indicator on a
    // page that has one. And Tab continues from wherever focus already is, so
    // the whole prefix of the tab order is never walked.
    const field = new FakeElement({ tag: 'input', attrs: { id: 'search' } });
    const { blurred } = withActive(field);
    expect(resetFocusInPage()).toBe('input');
    expect(blurred).toEqual(['search']);
  });

  it('does nothing when the page focused nothing', () => {
    withActive(null);
    expect(resetFocusInPage()).toBeNull();

    const body = new FakeElement({ tag: 'body' });
    (globalThis as Record<string, unknown>).document = { body, activeElement: body };
    expect(resetFocusInPage()).toBeNull();

    const html = new FakeElement({ tag: 'html' });
    (globalThis as Record<string, unknown>).document = { body, activeElement: html };
    expect(resetFocusInPage()).toBeNull();
  });

  it('measures a page that refuses to give focus up rather than failing on it', () => {
    const stubborn = new FakeElement({ tag: 'input', attrs: { id: 'held' } });
    stubborn.blur = (): void => {
      throw new Error('this page keeps focus');
    };
    const body = new FakeElement({ tag: 'body' });
    (globalThis as Record<string, unknown>).document = { body, activeElement: stubborn };
    expect(resetFocusInPage()).toBe('input');
  });
});

describe('readFocusStopInPage', () => {
  function stash(active: FakeElement | null, nodes: FakeElement[], baseline: string[], main: FakeElement | null = null): void {
    const body = new FakeElement({ tag: 'body' });
    (globalThis as Record<string, unknown>).document = { body, activeElement: active };
    (globalThis as Record<string, unknown>).window = { innerWidth: 1280, innerHeight: 800 };
    (globalThis as Record<string, unknown>).__usabilityProbe = {
      nodes,
      baseline,
      main,
      indicator: (el: FakeElement) => el.style.outlineStyle ?? 'none',
      describe: (el: FakeElement) => `${el.tagName.toLowerCase()}#${String(el.getAttribute('id'))}`,
      name: (el: FakeElement) => el.own,
      visible: (el: FakeElement) => el.style.display !== 'none',
    };
  }

  it('reports the appearance changing when it changed, and not when it did not', () => {
    const changed = new FakeElement({ tag: 'button', attrs: { id: 'save' }, text: 'Save', style: { outlineStyle: 'solid' } });
    stash(changed, [changed], ['none']);
    expect(readFocusStopInPage().indicator).toBe('changed');

    const same = new FakeElement({ tag: 'button', attrs: { id: 'cancel' }, text: 'Cancel' });
    stash(same, [same], ['none']);
    expect(readFocusStopInPage().indicator).toBe('unchanged');
  });

  it('says focus left the document when the body has it, so an ended tab order is not a stop', () => {
    stash(null, [], []);
    expect(readFocusStopInPage().focused).toBe(false);

    const body = new FakeElement({ tag: 'body' });
    (globalThis as Record<string, unknown>).document = { body, activeElement: body };
    expect(readFocusStopInPage().focused).toBe(false);
  });

  it('does not claim a missing indicator for an element the static pass never saw', () => {
    // An element that appeared after the static pass has no baseline. Reporting
    // "no indicator" for it would be a defect invented out of not having looked.
    const late = new FakeElement({ tag: 'button', attrs: { id: 'late' }, text: 'Late' });
    stash(late, [], []);
    const reading = readFocusStopInPage();
    expect(reading.candidateIndex).toBe(-1);
    // Neither 'changed' nor 'unchanged'. One would invent a defect and the
    // other would let the report claim focus is visible at a stop nobody
    // compared against anything.
    expect(reading.indicator).toBe('unmeasured');
  });

  it('answers with nothing at all when the stash is gone, rather than throwing into the walk', () => {
    const orphan = new FakeElement({ tag: 'button', attrs: { id: 'x' } });
    (globalThis as Record<string, unknown>).document = { body: new FakeElement({ tag: 'body' }), activeElement: orphan };
    (globalThis as Record<string, unknown>).__usabilityProbe = undefined;
    expect(readFocusStopInPage().focused).toBe(false);
  });

  it('knows whether the stop is inside the main landmark', () => {
    const button = new FakeElement({ tag: 'button', attrs: { id: 'in-main' } });
    const main = new FakeElement({ tag: 'main', children: [] });
    main.kids.push(button);
    button.parentElement = main;
    stash(button, [button], ['none'], main);
    expect(readFocusStopInPage().inMain).toBe(true);
  });
});

describe('the two helpers that only ever run inside a browser', () => {
  it('settleAfterFocusInPage waits two animation frames before anything reads a rectangle', async () => {
    // One frame is not enough: a `scroll-behavior: smooth` page is still
    // moving, and every stop then reads as sitting outside the viewport — a
    // finding about this probe's timing rather than about the product.
    const frames: (() => void)[] = [];
    (globalThis as Record<string, unknown>).requestAnimationFrame = (callback: () => void): void => void frames.push(callback);

    let settled = false;
    const waiting = settleAfterFocusInPage().then(() => {
      settled = true;
    });

    frames.shift()?.();
    await Promise.resolve();
    expect(settled).toBe(false);

    frames.shift()?.();
    await waiting;
    expect(settled).toBe(true);
  });

  it('measures a page whose engine refuses to compute a pseudo-element style', () => {
    // `getComputedStyle(el, '::after')` is allowed to throw. Losing the whole
    // indicator over it would report every control on the page as having no
    // visible focus.
    const button = new FakeElement({ tag: 'button', attrs: { id: 'save' }, text: 'Save' });
    const body = new FakeElement({ tag: 'body' });
    body.kids.push(button);
    button.parentElement = body;
    (globalThis as Record<string, unknown>).document = {
      body,
      title: 'Settings',
      documentElement: new FakeElement({ tag: 'html', attrs: { lang: 'en' } }),
      activeElement: null,
      querySelector: () => null,
      querySelectorAll: (selector: string) => selectAll([button], selector),
      getElementById: () => null,
    };
    (globalThis as Record<string, unknown>).window = {
      innerWidth: 1280,
      innerHeight: 800,
      location: { href: 'https://target.test/' },
      getComputedStyle: (el: FakeElement, which?: string | null) => {
        if (which !== undefined && which !== null) throw new Error('this engine has no pseudo-element styles');
        return el.style;
      },
    };

    expect(() => measureUsabilityInPage(LIMITS)).not.toThrow();
    const stash = (globalThis as Record<string, unknown>).__usabilityProbe as { baseline: string[] };
    expect(stash.baseline[0]).toBeDefined();
  });

  it('readFocusStopInPage descends to the element focus actually landed on inside a shadow root', () => {
    // `document.activeElement` reports the host. Comparing the host against
    // the stash finds no baseline, so every control in a design system built
    // on custom elements reads as unmeasured.
    const inner = new FakeElement({ tag: 'button', attrs: { id: 'inner' }, text: 'Inner', style: { outlineStyle: 'solid' } });
    const host = new FakeElement({ tag: 'div', attrs: { id: 'host' } });
    host.shadowRoot = { querySelectorAll: () => [inner], activeElement: inner };

    const body = new FakeElement({ tag: 'body' });
    (globalThis as Record<string, unknown>).document = { body, activeElement: host };
    (globalThis as Record<string, unknown>).window = { innerWidth: 1280, innerHeight: 800 };
    (globalThis as Record<string, unknown>).__usabilityProbe = {
      nodes: [inner],
      baseline: ['none'],
      main: null,
      indicator: (el: FakeElement) => el.style.outlineStyle ?? 'none',
      describe: (el: FakeElement) => `${el.tagName.toLowerCase()}#${String(el.getAttribute('id'))}`,
      name: (el: FakeElement) => el.own,
      visible: () => true,
    };

    const reading = readFocusStopInPage();
    expect(reading.selector).toBe('button#inner');
    expect(reading.candidateIndex).toBe(0);
    expect(reading.indicator).toBe('changed');
    // Pierced, so it is not opaque: only a nested browsing context is.
    expect(reading.opaque).toBe(false);
  });
});

describe('serialisableFieldPurposes', () => {
  it('survives the serialisation boundary as source and flags, not as a RegExp', () => {
    // A RegExp structured-clones into the page as `{}` and matches nothing,
    // silently, for every field on every page — a probe that finds no field
    // problems anywhere and reports the product clean.
    for (const purpose of serialisableFieldPurposes()) {
      expect(typeof purpose.source).toBe('string');
      expect(typeof purpose.flags).toBe('string');
      expect(() => new RegExp(purpose.source, purpose.flags)).not.toThrow();
    }
  });

  it('matches the field names it is meant to and not the ones it is not', () => {
    const match = (raw: string): string | null => {
      const hint = raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
      for (const purpose of serialisableFieldPurposes()) {
        if (!new RegExp(purpose.source, purpose.flags).test(hint)) continue;
        if (purpose.exceptSource !== null && new RegExp(purpose.exceptSource, purpose.exceptFlags).test(hint)) continue;
        return purpose.token;
      }
      return null;
    };

    expect(match('email')).toBe('email');
    expect(match('user_e-mail address')).toBe('email');
    expect(match('phone_number')).toBe('tel');
    expect(match('postal_code')).toBe('postal-code');
    expect(match('one_time_code')).toBe('one-time-code');

    // The near misses. Each of these is a real field name that a looser
    // pattern catches, and every catch here is a defect filed against a
    // product that does not have one.
    expect(match('hotel_name')).toBeNull();
    expect(match('countryside_photo')).toBeNull();
    expect(match('mobility_aid')).toBeNull();
    expect(match('search_query')).toBeNull();

    // camelCase is how most of these are written in most codebases. Without
    // splitting it, every purpose silently matches nothing and the probe finds
    // no field problems anywhere.
    expect(match('telephone')).toBe('tel');
    expect(match('phoneNumber')).toBe('tel');
    expect(match('firstName')).toBe('given-name');
    expect(match('countryCode')).toBe('country-name');
    expect(match('cityName')).toBe('address-level2');

    // The exclusions. Each of these contains a purpose word and is not that
    // purpose, and each would otherwise be told to declare itself one.
    expect(match('ip_address')).toBeNull();
    expect(match('wallet_address')).toBeNull();
    expect(match('server_address')).toBeNull();
    // `email_address` contains "address" and is an email, so the email purpose
    // must win rather than street-address.
    expect(match('email_address')).toBe('email');
  });
});

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

const EMPTY_STATICS: UsabilityStatics = {
  url: 'https://target.test/settings',
  viewportLabel: DEFAULT_USABILITY_VIEWPORT.label,
  viewportWidth: DEFAULT_USABILITY_VIEWPORT.width,
  viewportHeight: DEFAULT_USABILITY_VIEWPORT.height,
  page: { title: 'Account settings', titleProblem: null, lang: 'en', h1Count: 1, hasMain: true, hasNav: true, skipLink: false },
  observations: [],
  suppressed: {},
  scanned: { elements: 40, focusable: 5, controls: 3, fields: 2, links: 1, headings: 2 },
  truncated: false,
};

const WALKED: FocusWalk = {
  attempted: true,
  interrupted: null,
  opaqueStops: 0,
  pressesInsideOpaque: 0,
  presses: 2,
  stops: [{ index: 1, selector: 'button#save', tag: 'button', name: 'Save', visible: true, inViewport: true, indicator: 'changed', opaque: false }],
  reachedEnd: true,
  trapped: false,
  truncated: false,
  stopsBeforeMain: 1,
  candidates: 5,
};

const report = (over: Partial<UsabilityMeasurement> = {}): string =>
  formatUsabilityReport({ ...EMPTY_STATICS, focus: WALKED, ...over });

describe('formatUsabilityReport — never letting absence read as completeness', () => {
  it('states the boundary of the dimension, every time, whatever it found', () => {
    // The one sentence that stops a clean measurement being read as a good
    // product. It has to be unconditional, because the run where it matters
    // most is exactly the run that found nothing.
    expect(report()).toContain('It does NOT measure whether the product is intuitive');
    expect(report()).toContain('A clean report here is not a good usability score');
  });

  it('distinguishes a walk that found nothing from a walk that never ran', () => {
    const notRun = report({ focus: { ...WALKED, attempted: false, stops: [] } });
    expect(notRun).toContain('NOT ATTEMPTED');
    expect(notRun).toContain('UNMEASURED');
    expect(notRun).toContain('That is not the same as operable');
    expect(notRun).not.toContain('changed when focused');

    const ran = report();
    expect(ran).not.toContain('NOT ATTEMPTED');
  });

  it('says a page whose controls exist but never take focus cannot be operated', () => {
    const nothingFocused = report({ focus: { ...WALKED, stops: [], candidates: 9 } });
    expect(nothingFocused).toContain('pressing Tab focused nothing at all');
    expect(nothingFocused).toContain('cannot be operated without a mouse');
  });

  it('does not turn an empty page into a page with nothing wrong with it', () => {
    const nothing = report({ scanned: { elements: 0, focusable: 0, controls: 0, fields: 0, links: 0, headings: 0 } });
    expect(nothing).toContain('Nothing rendered');
    expect(nothing).toContain('no usability claim can be made');
    expect(nothing).toContain('No structural observation was made, because nothing was walked.');
  });

  it('says a truncated walk leaves the rest of the document unmeasured', () => {
    expect(report({ truncated: true })).toContain('UNMEASURED');
    expect(report({ truncated: true })).toContain('is not a clean result');
  });

  it('says a truncated tab order stopped at a ceiling rather than at the end of the page', () => {
    const cut = report({ focus: { ...WALKED, truncated: true, reachedEnd: false } });
    expect(cut).toContain(`${String(MAX_TAB_STOPS)}-press ceiling`);
    expect(cut).not.toContain('the tab order ends');
  });

  it('reports a focus trap as the thing it is', () => {
    expect(report({ focus: { ...WALKED, trapped: true } })).toContain('FOCUS TRAP');
    expect(report()).not.toContain('FOCUS TRAP');
  });

  it('names the stops with no focus indicator, and says so plainly when every stop had one', () => {
    const bad: FocusStop = { index: 2, selector: 'button#cancel', tag: 'button', name: 'Cancel', visible: true, inViewport: true, indicator: 'unchanged', opaque: false };
    const flagged = report({ focus: { ...WALKED, stops: [...WALKED.stops, bad] } });
    expect(flagged).toContain('NO VISIBLE FOCUS INDICATOR at 1 of 2 stop(s)');
    expect(flagged).toContain('button#cancel');

    expect(report()).toContain('Every stop whose appearance could be compared changed when focused');
  });

  it('reports focus landing on something the user cannot see', () => {
    const hidden: FocusStop = { index: 2, selector: 'a#offscreen-menu', tag: 'a', name: 'Menu', visible: false, inViewport: false, indicator: 'changed', opaque: false };
    const text = report({ focus: { ...WALKED, stops: [...WALKED.stops, hidden] } });
    expect(text).toContain('FOCUS ON A HIDDEN ELEMENT');
    expect(text).toContain('a#offscreen-menu');
  });

  it('charges the keyboard cost of reaching the content, and credits a skip link only when the walk reached one', () => {
    const far = { ...WALKED, stopsBeforeMain: MAX_STOPS_BEFORE_MAIN + 4 };
    expect(report({ focus: far })).toContain('are needed to reach <main>');

    // In the markup but never focused. `page.skipLink` is a prediction from
    // the static pass; the walk is the measurement. A link a keyboard user
    // cannot reach does not refund the cost, and excusing it on the strength
    // of its presence is how a real defect gets written off.
    const claimedOnly = report({ focus: far, page: { ...EMPTY_STATICS.page, skipLink: true } });
    expect(claimedOnly).toContain('the traversal never focused it');
    expect(claimedOnly).toContain('are needed to reach <main>');

    // Actually reached, so the bypass is real.
    const reached = report({
      focus: {
        ...far,
        stops: [
          { index: 1, selector: 'a#skip', tag: 'a', name: 'Skip to content', visible: true, inViewport: true, indicator: 'changed', opaque: false },
          ...WALKED.stops,
        ],
      },
      page: { ...EMPTY_STATICS.page, skipLink: true },
    });
    expect(reached).toContain('A skip link ("Skip to content") is stop 1');
    expect(reached).not.toContain('are needed to reach <main>');
  });

  it('says the walk never reached the content, which is the case a null check stays silent for', () => {
    const never = report({ focus: { ...WALKED, stopsBeforeMain: null } });
    expect(never).toContain('Focus never entered <main>');
    expect(never).toContain('did not establish what it actually is');
  });

  it('says a walk that fell over measured a prefix, not a page', () => {
    const broke = report({ focus: { ...WALKED, interrupted: 'Target page, context or browser has been closed', reachedEnd: false } });
    expect(broke).toContain('stopped early because it failed');
    expect(broke).toContain('UNMEASURED, which is not the same as clean');
  });

  it('says what an iframe hid from it rather than counting it as measured', () => {
    const framed = report({ focus: { ...WALKED, opaqueStops: 1, pressesInsideOpaque: 3 } });
    expect(framed).toContain('1 stop(s) landed on an iframe');
    expect(framed).toContain('3 further Tab press(es) moved around inside one');
    expect(framed).toContain('lower bound');
  });

  it('does not print a clean structural bill over a walk that stopped at the element ceiling', () => {
    const cut = report({ truncated: true });
    expect(cut).toContain('clean prefix of one');
    expect(cut).not.toContain('all checked out on this page');
  });

  it('treats a document with no control, field or heading as unmeasured rather than as flawless', () => {
    const shell = report({ scanned: { elements: 12, focusable: 0, controls: 0, fields: 0, links: 0, headings: 0 } });
    expect(shell).toContain('no control, no form field and no heading at all');
    expect(shell).toContain('treat this page as UNMEASURED');
  });

  it('states the page identity as a fact whether or not it is a defect', () => {
    const good = report();
    expect(good).toContain('Title: "Account settings"');
    expect(good).toContain('Language: "en"');
    expect(good).toContain('one h1');
    expect(good).toContain('<main> present');

    const bad = report({
      page: { title: 'React App', titleProblem: 'scaffold', lang: null, h1Count: 0, hasMain: false, hasNav: false, skipLink: false },
    });
    expect(bad).toContain("project scaffold's default");
    expect(bad).toContain('Language: NOT DECLARED');
    expect(bad).toContain('no h1');
    expect(bad).toContain('no <main> landmark');
  });

  it('reports the focus indicator as unmeasured everywhere when nothing had a baseline to compare against', () => {
    // The worst version of this dimension's failure: a page whose controls all
    // live somewhere the static pass never enumerated. Neither "no indicator"
    // nor "visible throughout" is true, and printing either is a claim about a
    // page nobody looked at.
    const blind = report({
      focus: {
        ...WALKED,
        stops: WALKED.stops.map((stop) => ({ ...stop, indicator: 'unmeasured' as const })),
      },
    });
    expect(blind).toContain('UNMEASURED at every stop');
    expect(blind).toContain('says nothing about whether focus is visible');
    expect(blind).not.toContain('NO VISIBLE FOCUS INDICATOR');
  });

  it('separates the stops it could not compare from the ones it could', () => {
    const mixed = report({
      focus: {
        ...WALKED,
        stops: [
          ...WALKED.stops,
          { index: 2, selector: 'div#late', tag: 'div', name: 'Late', visible: true, inViewport: true, indicator: 'unmeasured' as const, opaque: false },
        ],
      },
    });
    expect(mixed).toContain('focus is visible across 1 of 2 measured stop(s)');
    expect(mixed).toContain('UNMEASURED at 1 stop(s), which appeared after the page was first walked');
    expect(mixed).toContain('Not a defect and not a pass');
  });

  it('names the stops that are off-screen or nameless', () => {
    const rough = report({
      focus: {
        ...WALKED,
        stops: [
          { index: 1, selector: 'a#drawer', tag: 'a', name: '', visible: true, inViewport: false, indicator: 'changed' as const, opaque: false },
        ],
      },
    });
    expect(rough).toContain('Focus moved outside the viewport at 1 stop(s): a#drawer');
    expect(rough).toContain('1 stop(s) have no accessible name: a#drawer');
    expect(rough).toContain('announces these as their tag name');
  });

  it('groups observations by kind rather than listing them in the order they were found', () => {
    const grouped = report({
      observations: [
        { kind: 'dead_link', selector: 'a#one', detail: 'href="#" goes nowhere' },
        { kind: 'vague_link', selector: 'a#two', detail: 'link name "Read more" names the action' },
        { kind: 'dead_link', selector: 'a#three', detail: 'href="#" goes nowhere' },
      ],
    });
    const deadLinks = grouped.slice(grouped.indexOf('Link that goes nowhere'));
    expect(deadLinks).toContain('a#one');
    expect(deadLinks).toContain('a#three');
    expect(grouped).toContain('2 found');
  });

  it('reports the extent of a suppressed kind rather than only the examples', () => {
    const text = report({
      observations: [{ kind: 'dead_link', selector: 'a#one', detail: 'href="#" goes nowhere' }],
      suppressed: { dead_link: 11 },
    });
    expect(text).toContain('12 found, 1 listed');
    expect(text).toContain('and 11 more of this kind');
    expect(text).toContain('Report the extent, not only the examples');
  });

  it('says what it checked when it found nothing, so a clean page is not an unwalked one', () => {
    const text = report();
    expect(text).toContain('No structural defect of the kinds this probe measures was found');
    expect(text).toContain('names, labels, input types, autocomplete, heading order and dead links all checked out');
  });
});
