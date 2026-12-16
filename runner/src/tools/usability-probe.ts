/**
 * The measurement half of D3 (usability).
 *
 * Usability is the dimension most likely to become a model reading source and
 * opining. It has no equivalent of a stack trace, and the honest-sounding
 * questions — is this discoverable, is the cognitive load high, would a
 * first-time user understand it — are exactly the ones a model will answer
 * confidently from a repository it can read and an interface it never
 * operated. `internal/scoring` anchors a dimension with no findings at 5, so a
 * producer that cannot cite anything does not under-report usability; it
 * publishes a perfect usability score for every product ever tested. That is
 * the same trap D4, D5 and D6 each waited for an evidence path to avoid.
 *
 * So this probe measures the part of usability that is a property of what the
 * page shipped, and says nothing about the part that is not:
 *
 *   - Can the page be operated from a keyboard at all, and does it show you
 *     where you are while you do it? Measured by tabbing through it for real.
 *   - Do its controls have names? A button whose only content is an icon has
 *     no name, and a field labelled only by its placeholder loses its label
 *     the moment someone types.
 *   - Do its fields ask for what they want in the way the platform expects —
 *     the right input type, an autocomplete token — or does every visit cost
 *     the user the same retyping?
 *   - Can a reader tell where they are? Title, language, one h1, headings that
 *     descend in order, landmarks, and links that go somewhere.
 *
 * What it deliberately does not measure: whether the product is *good*.
 * Nothing here says a flow is intuitive, a label is well-worded, or a task is
 * easy. Those are real usability questions and this probe cannot answer any of
 * them, which is why `formatUsabilityReport` says so in the report rather than
 * letting a clean measurement be read as a clean product.
 *
 * It also never reads a field's value. It reads attributes, computed styles
 * and geometry; `.value` is not in the DOM surface declared below, so a probe
 * run against a form someone has typed into cannot carry what they typed into
 * an artifact.
 */

// ---------------------------------------------------------------------------
// Thresholds
// ---------------------------------------------------------------------------

/** How many Tab presses a walk makes before it stops. */
export const MAX_TAB_STOPS = 40;

/** Per-kind ceiling on listed observations, matching the layout probe's. */
export const MAX_OBSERVATIONS_PER_KIND = 8;

/** DOM walk ceiling, matching the layout probe's. */
export const MAX_ELEMENTS_SCANNED = 4_000;

/**
 * How many focus stops may precede the main landmark before the walk reports
 * it as friction. A keyboard user pays this cost on every single page load,
 * which is what a skip link exists to refund.
 */
export const MAX_STOPS_BEFORE_MAIN = 12;

/** Where a focus stop counts as within the first three, for skip-link detection. */
export const SKIP_LINK_WITHIN_STOPS = 3;

/**
 * The one viewport an interaction inspection runs at.
 *
 * Desktop rather than mobile because the thing being measured is a keyboard
 * traversal, and a phone has no Tab key. The width-dependent half of an
 * interface — targets too small to hit, text that overflows, contrast — is
 * measured at two widths by `inspect_layout` and belongs to D5.
 */
export const DEFAULT_USABILITY_VIEWPORT = { label: 'desktop', width: 1280, height: 800 } as const;

/**
 * Link names that describe the act of clicking rather than the destination.
 *
 * Matched whole, after lowercasing and stripping punctuation, so a link
 * reading "Read more about refunds" is not caught and one reading "Read more"
 * is. Listed here rather than inferred so a reader can check the finding
 * against the rule that produced it.
 */
export const VAGUE_LINK_NAMES: readonly string[] = [
  'click here',
  'here',
  'read more',
  'more',
  'learn more',
  'link',
  'this',
  'this link',
  'details',
  'go',
  'continue',
  'download',
];

/**
 * Titles that ship with a project scaffold and were never replaced.
 *
 * A page titled "React App" is not a styling nit: it is what the browser tab,
 * the bookmark, the history entry and the search result all say the product
 * is called.
 */
export const SCAFFOLD_TITLES: readonly string[] = [
  'react app',
  'vite app',
  'vite + react',
  'vite + react + ts',
  'create react app',
  'create next app',
  'next.js',
  'nuxt app',
  'svelte app',
  'vue app',
  'angular app',
  'document',
  'untitled',
  'untitled document',
  'app',
];

// ---------------------------------------------------------------------------
// What a measurement is
// ---------------------------------------------------------------------------

export type UsabilityObservationKind =
  | 'unreachable_control'
  | 'positive_tabindex'
  | 'unnamed_control'
  | 'unlabelled_field'
  | 'placeholder_as_label'
  | 'vague_link'
  | 'wrong_input_type'
  | 'missing_autocomplete'
  | 'heading_skip'
  | 'dead_link';

export interface UsabilityObservation {
  readonly kind: UsabilityObservationKind;
  /** A short, human-checkable path to the element, e.g. `main > form > button.submit`. */
  readonly selector: string;
  /** The fact, stated with the rule it breaks, e.g. `role="button" but not focusable and no tabindex`. */
  readonly detail: string;
  /** Trimmed visible text, where the element has any. */
  readonly text?: string;
}

/**
 * What the focus indicator did at one stop.
 *
 * Three values rather than a boolean, because the third one exists and
 * collapsing it into either of the others is a lie in one direction or the
 * other. `unmeasured` is a stop on an element the static pass never
 * enumerated, so there is no unfocused appearance to compare against:
 * reporting it as `unchanged` invents a defect, and reporting it as `changed`
 * lets the report say focus is visible throughout a page where it was never
 * checked.
 */
export type FocusIndicator = 'changed' | 'unchanged' | 'unmeasured';

/** One stop on the keyboard traversal. */
export interface FocusStop {
  /** 1-based position in the tab order. */
  readonly index: number;
  readonly selector: string;
  readonly tag: string;
  /** The accessible name, or the empty string when the control has none. */
  readonly name: string;
  /** False when the focused element is `display:none`, `visibility:hidden`, fully transparent or zero-sized. */
  readonly visible: boolean;
  /** False when the focused element sits outside the viewport rectangle. */
  readonly inViewport: boolean;
  /** `unchanged` is the finding: a keyboard user cannot see where they are. */
  readonly indicator: FocusIndicator;
  /**
   * True when focus landed on something that hosts its own focusable tree —
   * an iframe, or a shadow host. `document.activeElement` reports the host for
   * every stop inside it, so the walk sees the same element repeatedly without
   * being stuck. See `walkTabOrder`.
   */
  readonly opaque: boolean;
}

/** The keyboard traversal, as a whole. */
export interface FocusWalk {
  /**
   * False when the walk could not be driven at all — the first key press or
   * read threw. Its stops are then not "none found", they are unmeasured, and
   * the report says which.
   */
  readonly attempted: boolean;
  /**
   * Why the walk stopped early, when it stopped for a reason other than
   * reaching the end of the document or the press ceiling. A walk that fell
   * over after nine stops has measured nine stops and not the page, and the
   * report has to be able to say the difference.
   */
  readonly interrupted: string | null;
  /**
   * How many stops landed on an element hosting its own focusable tree, and
   * how many further presses moved around inside one. The content in there is
   * real, reachable, and not measured by this walk.
   */
  readonly opaqueStops: number;
  readonly pressesInsideOpaque: number;
  /**
   * Tab presses actually made. Larger than `stops.length` whenever a press
   * moved within an opaque host or ran off the end of the document, and saying
   * "N presses reached N stops" when it is not so is a small lie in a report
   * whose whole value is that its numbers are exact.
   */
  readonly presses: number;
  readonly stops: readonly FocusStop[];
  /** True when focus left the document before the ceiling — the page's tab order ends. */
  readonly reachedEnd: boolean;
  /**
   * True when the walk stopped moving: the same element took focus twice in a
   * row. A keyboard user in that position cannot leave without a mouse.
   */
  readonly trapped: boolean;
  /** True when the ceiling was reached with focus still inside the document. */
  readonly truncated: boolean;
  /** Stops taken before focus first entered the main landmark, or null when the page has none or never reached it. */
  readonly stopsBeforeMain: number | null;
  /** Focusable elements the static pass counted, for comparison with the stops actually taken. */
  readonly candidates: number;
}

/** Page-level facts, always reported whether or not they are defects. */
export interface PageIdentity {
  readonly title: string;
  /** Why the title is unusable, or null when it is a real one. */
  readonly titleProblem: 'empty' | 'scaffold' | null;
  readonly lang: string | null;
  readonly h1Count: number;
  readonly hasMain: boolean;
  readonly hasNav: boolean;
  readonly skipLink: boolean;
}

/** Everything the in-page pass can establish without pressing a key. */
export interface UsabilityStatics {
  readonly url: string;
  readonly viewportLabel: string;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly page: PageIdentity;
  readonly observations: readonly UsabilityObservation[];
  /** Observations found but not listed, per kind, because the per-kind ceiling was reached. */
  readonly suppressed: Readonly<Record<string, number>>;
  /** What the walk actually saw. A page with no observations and nothing scanned measured nothing. */
  readonly scanned: {
    readonly elements: number;
    readonly focusable: number;
    readonly controls: number;
    readonly fields: number;
    readonly links: number;
    readonly headings: number;
  };
  /** True when the DOM was larger than `MAX_ELEMENTS_SCANNED` and the walk stopped early. */
  readonly truncated: boolean;
}

export type UsabilityMeasurement = UsabilityStatics & { readonly focus: FocusWalk };

/** What one Tab press produced, as read from inside the page. */
export interface FocusStopReading {
  /** False when focus is on the body or nowhere — the tab order has run off the end of the document. */
  readonly focused: boolean;
  readonly selector: string;
  readonly tag: string;
  readonly name: string;
  readonly visible: boolean;
  readonly inViewport: boolean;
  readonly indicator: FocusIndicator;
  /** Position in the static pass's candidate list, or -1 for an element it never saw. */
  readonly candidateIndex: number;
  /** True when the focused element is inside the main landmark. */
  readonly inMain: boolean;
  /** True when the focused element hosts its own focusable tree (an iframe, or a shadow host). */
  readonly opaque: boolean;
  /**
   * True when the static pass's stash was gone — the page navigated or
   * replaced its realm under the walk. Distinct from `focused: false`, which
   * means the tab order genuinely ended: one is a measurement and the other is
   * the absence of one.
   */
  readonly stashMissing: boolean;
}

// ---------------------------------------------------------------------------
// The DOM, as much of it as this probe touches
// ---------------------------------------------------------------------------

/**
 * Declared rather than imported, for the reason `layout-probe.ts` gives at
 * length: the runner compiles with `"lib": ["ES2023"]` and no `DOM`, so that a
 * process with no `document` cannot typecheck a reference to one. The list
 * below is therefore also the complete, honest inventory of what a usability
 * measurement reads — note the absence of `value`.
 */
interface ProbeStyle {
  readonly display: string;
  readonly visibility: string;
  readonly opacity: string;
  readonly outlineStyle: string;
  readonly outlineWidth: string;
  readonly outlineColor: string;
  readonly outlineOffset: string;
  readonly boxShadow: string;
  readonly borderColor: string;
  readonly borderWidth: string;
  readonly borderStyle: string;
  readonly backgroundColor: string;
  readonly color: string;
  readonly textDecorationLine: string;
  readonly filter: string;
  /** Read only so that a ring drawn on `::before`/`::after` registers as a change. */
  readonly content: string;
}

interface ProbeRect {
  readonly width: number;
  readonly height: number;
  readonly top: number;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
}

interface ProbeElement {
  readonly tagName: string;
  /** An open shadow root, when the element hosts one. Walked, because modern design systems put every control inside one. */
  readonly shadowRoot: { querySelectorAll(selector: string): ArrayLike<ProbeElement>; readonly activeElement: ProbeElement | null } | null | undefined;
  blur(): void;
  readonly textContent: string | null;
  readonly parentElement: ProbeElement | null;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  getBoundingClientRect(): ProbeRect;
  matches(selector: string): boolean;
  closest(selector: string): ProbeElement | null;
  querySelectorAll(selector: string): ArrayLike<ProbeElement>;
  contains(other: ProbeElement | null): boolean;
}

/**
 * The handoff between the static pass and the tab walk.
 *
 * The two run as separate `page.evaluate` calls — the walk cannot run in one,
 * because between each stop Playwright has to press a key. So the static pass
 * leaves what the walk needs on the page: the candidate elements, the
 * appearance each one had while unfocused, and the three helpers that computed
 * them. Passing the *functions* rather than duplicating them is what keeps the
 * walk's idea of "the indicator changed" identical to the baseline it is
 * comparing against; two copies of `indicator` would be two things that can
 * drift apart, and the drift would read as a defect in the product.
 */
interface ProbeStash {
  readonly nodes: ProbeElement[];
  readonly baseline: string[];
  readonly main: ProbeElement | null;
  indicator(el: ProbeElement): string;
  describe(el: ProbeElement): string;
  name(el: ProbeElement): string;
  visible(el: ProbeElement): boolean;
}

interface ProbeGlobals {
  readonly document: {
    readonly body: ProbeElement | null;
    readonly title: string;
    readonly documentElement: ProbeElement;
    readonly activeElement: ProbeElement | null;
    querySelector(selector: string): ProbeElement | null;
    querySelectorAll(selector: string): ArrayLike<ProbeElement>;
    getElementById(id: string): ProbeElement | null;
  };
  readonly window: {
    readonly innerWidth: number;
    readonly innerHeight: number;
    readonly location: { readonly href: string };
    getComputedStyle(element: ProbeElement, pseudo?: string | null): ProbeStyle;
  };
  requestAnimationFrame(callback: () => void): void;
  __usabilityProbe?: ProbeStash;
}

/**
 * Every tag that takes focus without being given a tabindex. Used both to find
 * the tab candidates and, by negation, to find controls that behave like
 * controls but cannot be reached by anything except a mouse.
 */
const FOCUSABLE_SELECTOR =
  'a[href], button, input:not([type="hidden"]), select, textarea, summary, ' +
  '[tabindex], [contenteditable=""], [contenteditable="true"], audio[controls], video[controls]';

/** ARIA roles that promise the thing is operable. */
const INTERACTIVE_ROLES = [
  'button',
  'link',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'combobox',
  'slider',
  'spinbutton',
  'textbox',
  'searchbox',
];

/**
 * Field purposes the platform has a name for, as `[pattern, autocomplete
 * token, expected input type]`. The pattern is matched against the field's
 * name, id and placeholder together.
 *
 * `expectedType` is null where the purpose does not imply one — a surname is a
 * `text` field and should be. Payment fields are absent on purpose: this
 * platform stores what it sees, and the smallest reason to walk a card field
 * is a reason to be near one.
 */
const FIELD_PURPOSES: readonly {
  readonly test: RegExp;
  /** Names that contain the purpose word and are not it. `ip address` is not a street address. */
  readonly except?: RegExp;
  readonly token: string;
  readonly expectedType: string | null;
}[] = [
  { test: /e-?mail/i, token: 'email', expectedType: 'email' },
  { test: /(^|[^a-z])(tel(ephone)?|phone|mobile|cell)([^a-z]|$)/i, token: 'tel', expectedType: 'tel' },
  { test: /(website|homepage|(^|[^a-z])url([^a-z]|$))/i, token: 'url', expectedType: 'url' },
  { test: /(first|given)[\s_-]*name/i, token: 'given-name', expectedType: null },
  { test: /(last|family|sur)[\s_-]*name/i, token: 'family-name', expectedType: null },
  {
    test: /(street|address)/i,
    // Every one of these is a real field name in a real product, and each one
    // would otherwise be told to declare itself a street address.
    except: /(e-?mail|ip|mac|wallet|server|host|contract|crypto|bitcoin|eth|onion|url|web)[\s_-]*address/i,
    token: 'street-address',
    expectedType: null,
  },
  { test: /(^|[^a-z])(zip|postcode|postal)/i, token: 'postal-code', expectedType: null },
  { test: /(^|[^a-z])city([^a-z]|$)/i, token: 'address-level2', expectedType: null },
  { test: /(^|[^a-z])country([^a-z]|$)/i, token: 'country-name', expectedType: null },
  { test: /(one[\s_-]*time|otp|verification[\s_-]*code)/i, token: 'one-time-code', expectedType: null },
];

/**
 * Input types that take typed text, and are therefore the only ones an
 * autocomplete token or an input-type correction can sensibly apply to.
 *
 * A checkbox named `billing_address_same` is not a street-address field, and
 * telling a team to put `autocomplete="street-address"` on it is the kind of
 * confidently wrong advice that gets a whole report disbelieved.
 */
const TYPED_INPUT_TYPES = ['text', 'email', 'tel', 'url', 'search', 'number', 'password', 'date', 'month', 'week', ''];

// ---------------------------------------------------------------------------
// The static pass
// ---------------------------------------------------------------------------

/**
 * Runs inside the page under test. Self-contained by necessity: Playwright
 * serialises this function with `toString()` and evaluates it in the browser,
 * so it closes over nothing — every helper it uses is nested inside it and
 * every threshold arrives as an argument. A reference to module scope here
 * typechecks, passes every unit test, and fails only against real Chromium.
 */
export function measureUsabilityInPage(limits: {
  maxElements: number;
  maxPerKind: number;
  skipLinkWithinStops: number;
  viewportLabel: string;
  vagueNames: readonly string[];
  scaffoldTitles: readonly string[];
  focusableSelector: string;
  interactiveRoles: readonly string[];
  typedInputTypes: readonly string[];
  fieldPurposes: readonly {
    source: string;
    flags: string;
    exceptSource: string | null;
    exceptFlags: string;
    token: string;
    expectedType: string | null;
  }[];
}): UsabilityStatics {
  const globals = globalThis as unknown as ProbeGlobals;
  const doc = globals.document;
  const win = globals.window;

  const observations: UsabilityObservation[] = [];
  const counts = new Map<string, number>();
  const suppressed: Record<string, number> = {};

  function note(kind: UsabilityObservationKind, selector: string, detail: string, text?: string): void {
    const seen = counts.get(kind) ?? 0;
    counts.set(kind, seen + 1);
    if (seen >= limits.maxPerKind) {
      suppressed[kind] = (suppressed[kind] ?? 0) + 1;
      return;
    }
    observations.push(text === undefined || text === '' ? { kind, selector, detail } : { kind, selector, detail, text });
  }

  /** A short, readable path — enough for a human to find the element, not a guaranteed-unique selector. */
  function describe(el: ProbeElement): string {
    const parts: string[] = [];
    let node: ProbeElement | null = el;
    for (let depth = 0; node !== null && depth < 3; depth += 1) {
      let part = node.tagName.toLowerCase();
      const id = node.getAttribute('id');
      if (id !== null && id !== '') {
        part += `#${id}`;
        parts.unshift(part);
        break;
      }
      const cls = (node.getAttribute('class') ?? '').trim().split(/\s+/).filter((c) => c !== '')[0];
      if (cls !== undefined) part += `.${cls}`;
      parts.unshift(part);
      node = node.parentElement;
    }
    return parts.join(' > ');
  }

  function trimText(raw: string): string {
    const collapsed = raw.replace(/\s+/g, ' ').trim();
    return collapsed.length > 80 ? `${collapsed.slice(0, 77)}...` : collapsed;
  }

  function visibleText(el: ProbeElement): string {
    return trimText(el.textContent ?? '');
  }

  function visible(el: ProbeElement): boolean {
    const style = win.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  /**
   * The accessible name, computed close enough to the platform's algorithm to
   * be checkable and not so close as to be a second implementation of it. The
   * order matters: it is the order a browser resolves them in, so a control
   * this returns "" for is one a screen reader announces as its tag name.
   */
  function accessibleName(el: ProbeElement): string {
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy !== null && labelledBy !== '') {
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => doc.getElementById(id))
        .filter((node): node is ProbeElement => node !== null)
        .map((node) => visibleText(node));
      const joined = trimText(parts.join(' '));
      if (joined !== '') return joined;
    }

    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel !== null && ariaLabel.trim() !== '') return trimText(ariaLabel);

    const tag = el.tagName.toLowerCase();

    if (tag === 'img') return trimText(el.getAttribute('alt') ?? '');

    if (tag === 'input' || tag === 'select' || tag === 'textarea') {
      const type = (el.getAttribute('type') ?? 'text').toLowerCase();
      if (tag === 'input' && (type === 'submit' || type === 'button' || type === 'reset')) {
        const value = el.getAttribute('value');
        if (value !== null && value.trim() !== '') return trimText(value);
      }
      const labelText = labelFor(el);
      if (labelText !== '') return labelText;
      // Stop here. A form control's `textContent` is not its name: a
      // `<select>`'s is every option label run together, and a `<textarea>`'s
      // is whatever text it was rendered holding. Falling through would both
      // invent a name and copy the field's own content into the report — which
      // this probe must never do.
      return '';
    }

    const own = visibleText(el);
    if (own !== '') return own;

    // An icon button's whole name is often its child image's alt text.
    const images = el.querySelectorAll('img[alt], svg title');
    for (let i = 0; i < images.length; i += 1) {
      const image = images[i];
      if (image === undefined) continue;
      const alt = trimText(image.getAttribute('alt') ?? image.textContent ?? '');
      if (alt !== '') return alt;
    }

    const title = el.getAttribute('title');
    if (title !== null && title.trim() !== '') return trimText(title);

    return '';
  }

  /** A field's `<label>` text, whether the label wraps it or points at it. */
  function labelFor(el: ProbeElement): string {
    const id = el.getAttribute('id');
    if (id !== null && id !== '') {
      const labels = doc.querySelectorAll('label[for]');
      for (let i = 0; i < labels.length; i += 1) {
        const label = labels[i];
        if (label !== undefined && label.getAttribute('for') === id) {
          const text = visibleText(label);
          if (text !== '') return text;
        }
      }
    }
    const wrapping = el.closest('label');
    if (wrapping !== null) {
      const text = visibleText(wrapping);
      if (text !== '') return text;
    }
    return '';
  }

  /**
   * Everything about an element's appearance that a focus ring could plausibly
   * change, including the two pseudo-elements a ring is commonly drawn on.
   *
   * The pseudo-elements are not a refinement. A design system that draws focus
   * with `::after { box-shadow: 0 0 0 3px }` — a common pattern, because it
   * survives `overflow: hidden` where an outline does not — would otherwise
   * show no change on the element itself, and every control in that system
   * would be reported as having no visible focus indicator.
   */
  function indicator(el: ProbeElement): string {
    const parts: string[] = [];
    for (const pseudo of [null, '::before', '::after']) {
      let style: ProbeStyle;
      try {
        style = win.getComputedStyle(el, pseudo);
      } catch {
        continue;
      }
      parts.push(
        style.outlineStyle,
        style.outlineWidth,
        style.outlineColor,
        style.outlineOffset,
        style.boxShadow,
        style.borderColor,
        style.borderWidth,
        style.borderStyle,
        style.backgroundColor,
        style.color,
        style.textDecorationLine,
        style.filter,
        style.content,
      );
    }
    return parts.join('|');
  }

  function normalise(value: string): string {
    return value.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  const purposes = limits.fieldPurposes.map((purpose) => ({
    test: new RegExp(purpose.source, purpose.flags),
    except: purpose.exceptSource === null ? null : new RegExp(purpose.exceptSource, purpose.exceptFlags),
    token: purpose.token,
    expectedType: purpose.expectedType,
  }));

  // -- page identity --------------------------------------------------------

  const title = doc.title.trim();
  const titleProblem: 'empty' | 'scaffold' | null =
    title === '' ? 'empty' : limits.scaffoldTitles.includes(normalise(title)) ? 'scaffold' : null;

  const langAttr = doc.documentElement.getAttribute('lang');
  const lang = langAttr === null || langAttr.trim() === '' ? null : langAttr.trim();

  const main = doc.querySelector('main, [role="main"]');
  const nav = doc.querySelector('nav, [role="navigation"]');
  const h1Count = doc.querySelectorAll('h1, [role="heading"][aria-level="1"]').length;

  // -- the elements ---------------------------------------------------------

  // The body's descendants, not the document's: `document.querySelectorAll('*')`
  // always returns at least html/head/title/body, so a count taken from it can
  // never be zero and the "this page rendered nothing" guard below could never
  // fire on the client-rendered app it exists for.
  //
  // Shadow trees are walked too. A design system built on custom elements puts
  // every control the user operates inside one, and a probe that only walked
  // the light DOM would report such a product as having no controls at all —
  // which reads as a page with nothing wrong with it.
  const body = doc.body;
  const light: ProbeElement[] = body === null ? [] : Array.from(body.querySelectorAll('*'));
  const all: ProbeElement[] = [];
  for (const el of light) {
    all.push(el);
    const shadow = el.shadowRoot;
    if (shadow !== null && shadow !== undefined && all.length < limits.maxElements) {
      for (const inner of Array.from(shadow.querySelectorAll('*'))) all.push(inner);
    }
  }
  const scannedElements = Math.min(all.length, limits.maxElements);
  const truncated = all.length > limits.maxElements;

  const candidates: ProbeElement[] = [];
  let controls = 0;
  let fields = 0;
  let links = 0;
  let headings = 0;
  let lastHeadingLevel = 0;

  for (let i = 0; i < scannedElements; i += 1) {
    const el = all[i];
    if (el === undefined) continue;
    const tag = el.tagName.toLowerCase();
    const role = (el.getAttribute('role') ?? '').toLowerCase();
    const shown = visible(el);

    // -- headings, in document order ---------------------------------------
    const headingLevel =
      /^h[1-6]$/.test(tag) ? Number(tag.slice(1)) : role === 'heading' ? Number(el.getAttribute('aria-level') ?? '0') : 0;
    if (headingLevel > 0) {
      headings += 1;
      if (lastHeadingLevel > 0 && headingLevel > lastHeadingLevel + 1) {
        note(
          'heading_skip',
          describe(el),
          `h${String(headingLevel)} follows h${String(lastHeadingLevel)}, skipping h${String(lastHeadingLevel + 1)}`,
          visibleText(el),
        );
      }
      lastHeadingLevel = headingLevel;
    }

    // -- tab candidates ----------------------------------------------------
    const nativelyFocusable = el.matches(limits.focusableSelector);
    const tabindexAttr = el.getAttribute('tabindex');
    const parsedTabindex = tabindexAttr === null ? null : Number(tabindexAttr);
    const tabindex = parsedTabindex !== null && Number.isInteger(parsedTabindex) ? parsedTabindex : null;
    // A disabled or inert control is not a tab stop, and counting it as a
    // candidate inflates the number the report contrasts against the stops the
    // walk actually took — making a complete traversal look like it missed
    // things.
    const inactive = el.getAttribute('disabled') !== null || el.closest('[inert]') !== null;
    if (nativelyFocusable && shown && tabindex !== -1 && !inactive) candidates.push(el);

    if (tabindex !== null && Number.isFinite(tabindex) && tabindex > 0) {
      note(
        'positive_tabindex',
        describe(el),
        `tabindex="${String(tabindex)}" pulls this element out of document order, so the tab sequence no longer follows the page`,
        visibleText(el),
      );
    }

    // -- controls that are not reachable -----------------------------------
    //
    // `tabindex="-1"` is the case worth being careful about. It puts an
    // element in `FOCUSABLE_SELECTOR` — it matches `[tabindex]` — while doing
    // the exact opposite of making it reachable: it takes the element out of
    // the tab order and leaves it focusable only from script. Treating that as
    // "focusable, therefore fine" would silence this rule on the elements it
    // most needs to fire on.
    const keyboardReachable = nativelyFocusable && tabindex !== -1;
    const behavesInteractive = limits.interactiveRoles.includes(role) || el.hasAttribute('onclick');
    // A listbox, menu or tablist that carries `aria-activedescendant` keeps
    // focus on itself and moves a virtual cursor over its children. Its
    // children are correctly not focusable, and reporting them as unreachable
    // would file a defect against the standard implementation of the pattern.
    const managedByComposite = el.closest('[aria-activedescendant]') !== null;
    if (behavesInteractive && shown && !keyboardReachable && !managedByComposite) {
      const why =
        tabindex === -1
          ? 'has tabindex="-1", which takes it out of the tab order entirely'
          : `is a <${tag}> with no tabindex, so it is not focusable`;
      note(
        'unreachable_control',
        describe(el),
        role !== ''
          ? `role="${role}" but it ${why}, so a keyboard cannot reach it`
          : `has an onclick handler but it ${why}, so a keyboard cannot reach it`,
        visibleText(el),
      );
    }

    // -- names -------------------------------------------------------------
    const isLink = tag === 'a' && el.hasAttribute('href');
    // `<input type="submit">` is a control with a name, and it fell through
    // both checks: the name check ran for <button> and <a>, and the field
    // check excludes submit/button/reset. A submit input with no `value` and
    // no label is announced as "Submit" or as nothing, and nothing was looking.
    const isButtonInput = tag === 'input' && ['submit', 'button', 'reset'].includes((el.getAttribute('type') ?? '').toLowerCase());
    const isButton = tag === 'button' || role === 'button' || isButtonInput;
    const isField = tag === 'input' || tag === 'select' || tag === 'textarea';
    const inputType = isField ? (el.getAttribute('type') ?? 'text').toLowerCase() : '';
    const isHiddenInput = tag === 'input' && inputType === 'hidden';

    if (isLink) links += 1;
    if (isButton || isLink) controls += 1;
    if (isField && !isHiddenInput) fields += 1;

    if (shown && (isButton || isLink)) {
      const name = accessibleName(el);
      if (name === '') {
        note(
          'unnamed_control',
          describe(el),
          `<${tag}>${role === '' ? '' : ` role="${role}"`} has no accessible name — no text, no aria-label, no titled image inside it`,
        );
      } else if (isLink && limits.vagueNames.includes(normalise(name))) {
        note(
          'vague_link',
          describe(el),
          `link name "${name}" names the action rather than the destination, so a list of this page's links does not say where they go`,
        );
      }
    }

    // -- fields ------------------------------------------------------------
    if (shown && isField && !isHiddenInput && inputType !== 'submit' && inputType !== 'button' && inputType !== 'reset') {
      const placeholder = (el.getAttribute('placeholder') ?? '').trim();
      // Resolved, not merely present. An `aria-labelledby` pointing at an id
      // that does not exist is the single most common labelling defect there
      // is, and checking for the attribute rather than for the name it
      // produces is exactly the check that cannot see it.
      const named = accessibleName(el) !== '';

      if (!named && placeholder === '') {
        note(
          'unlabelled_field',
          describe(el),
          `<${tag}${tag === 'input' && inputType !== '' ? ` type="${inputType}"` : ''}> has no label, no aria-label and no placeholder`,
        );
      } else if (!named && placeholder !== '') {
        note(
          'placeholder_as_label',
          describe(el),
          `named only by its placeholder "${trimText(placeholder)}", which disappears as soon as the field is typed into`,
        );
      }

      // Only fields someone types into. An autocomplete token on a checkbox or
      // a file picker is advice that is simply wrong.
      if (tag !== 'input' || limits.typedInputTypes.includes(inputType)) {
        // Split camelCase before matching, so `phoneNumber`, `firstName` and
        // `countryCode` are seen the same way `phone_number` is. Without it
        // every camelCase codebase — most of them — matches nothing.
        const hint = `${el.getAttribute('name') ?? ''} ${el.getAttribute('id') ?? ''} ${placeholder} ${labelFor(el)}`.replace(
          /([a-z0-9])([A-Z])/g,
          '$1 $2',
        );
        for (const purpose of purposes) {
          if (!purpose.test.test(hint)) continue;
          if (purpose.except !== null && purpose.except.test(hint)) continue;
          if (tag === 'input' && purpose.expectedType !== null && inputType === 'text') {
            note(
              'wrong_input_type',
              describe(el),
              `asks for ${purpose.token} but is type="text", so a phone shows a full keyboard and the browser validates nothing`,
            );
          }
          if (!el.hasAttribute('autocomplete')) {
            note(
              'missing_autocomplete',
              describe(el),
              `asks for ${purpose.token} but has no autocomplete attribute, so every visit is retyped by hand (expected autocomplete="${purpose.token}")`,
            );
          }
          break;
        }
      }
    }

    // -- links that go nowhere ---------------------------------------------
    if (shown && tag === 'a') {
      const href = el.getAttribute('href');
      const dead =
        href === null
          ? 'has no href, so it is not a link at all — it is text a screen reader will not announce as one'
          : href.trim() === '' || href.trim() === '#'
            ? `href="${href.trim()}" goes nowhere`
            : /^javascript:\s*(void\s*\(\s*0\s*\)|;)?\s*$/i.test(href.trim())
              ? `href="${trimText(href)}" goes nowhere`
              : null;
      if (dead !== null && role !== 'button') note('dead_link', describe(el), dead, visibleText(el));
    }
  }

  // -- skip link ------------------------------------------------------------

  let skipLink = false;
  for (let i = 0; i < Math.min(candidates.length, limits.skipLinkWithinStops); i += 1) {
    const el = candidates[i];
    if (el === undefined) continue;
    const href = el.getAttribute('href') ?? '';
    if (el.tagName.toLowerCase() === 'a' && href.startsWith('#') && /skip|jump/i.test(accessibleName(el))) {
      skipLink = true;
      break;
    }
  }

  // The tab walk runs as its own evaluate per key press, so what it needs to
  // compare against has to survive between calls. See `ProbeStash`.
  globals.__usabilityProbe = {
    nodes: candidates,
    baseline: candidates.map((el) => indicator(el)),
    main,
    indicator,
    describe,
    name: accessibleName,
    visible,
  };

  return {
    url: win.location.href,
    viewportLabel: limits.viewportLabel,
    viewportWidth: win.innerWidth,
    viewportHeight: win.innerHeight,
    page: { title, titleProblem, lang, h1Count, hasMain: main !== null, hasNav: nav !== null, skipLink },
    observations,
    suppressed,
    scanned: { elements: scannedElements, focusable: candidates.length, controls, fields, links, headings },
    truncated,
  };
}

// ---------------------------------------------------------------------------
// The tab walk
// ---------------------------------------------------------------------------

/**
 * Drops focus to the document before anything is measured, and reports what
 * had it.
 *
 * Two defects live here and both are silent. A page that autofocuses a field
 * has that field focused while the static pass runs, so the *focused*
 * appearance is recorded as its unfocused baseline — and the walk then finds
 * no change at that stop and reports a missing focus indicator on a page that
 * has one. And Tab continues from wherever focus already is, so the whole
 * prefix of the tab order before the autofocused element is never walked, and
 * the stop counts and the distance to `<main>` are measurements of a
 * traversal that did not start at the beginning.
 *
 * Blurring is not an interaction in the sense the non-destructive policy cares
 * about: it activates nothing and sends nothing. What had focus is returned
 * rather than discarded, because a page that autofocuses is a usability fact
 * worth reporting rather than one worth erasing.
 */
export function resetFocusInPage(): string | null {
  const globals = globalThis as unknown as ProbeGlobals;
  const active = globals.document.activeElement;
  if (active === null || active === globals.document.body) return null;
  const tag = active.tagName.toLowerCase();
  if (tag === 'html') return null;
  try {
    active.blur();
  } catch {
    /* A page that refuses to give focus up is measured as it is. */
  }
  return tag;
}


/**
 * Waits two animation frames, so a `scroll-behavior: smooth` page has finished
 * moving before the focused element's rectangle is read.
 *
 * Without it every stop on such a page is measured mid-scroll and reported as
 * sitting outside the viewport — a finding that describes the probe's timing
 * and not the product.
 */
export function settleAfterFocusInPage(): Promise<void> {
  const globals = globalThis as unknown as ProbeGlobals;
  return new Promise<void>((resolve) => {
    globals.requestAnimationFrame(() => {
      globals.requestAnimationFrame(() => {
        resolve();
      });
    });
  });
}

/**
 * Reads whatever the last Tab press focused. Runs inside the page, once per
 * key press, and is serialised the same way the static pass is — so it closes
 * over nothing and reaches everything through the stash that pass left behind.
 *
 * Returns `focused: false` when the active element is the body or nothing,
 * which is how the browser reports that the tab order has run off the end of
 * the document and into its chrome.
 */
export function readFocusStopInPage(): FocusStopReading {
  const globals = globalThis as unknown as ProbeGlobals;
  const stash = globals.__usabilityProbe;
  const active = globals.document.activeElement;
  const empty: FocusStopReading = {
    focused: false,
    selector: '',
    tag: '',
    name: '',
    visible: false,
    inViewport: false,
    indicator: 'unmeasured',
    candidateIndex: -1,
    inMain: false,
    opaque: false,
    stashMissing: stash === undefined,
  };

  if (stash === undefined || active === null) return empty;
  if (active === globals.document.body || active.tagName.toLowerCase() === 'html') return empty;

  // `document.activeElement` retargets: focus inside an open shadow root is
  // reported as the host. Descending gets the element the user is actually on,
  // which is the one the static pass enumerated when it walked the shadow tree
  // — without this, every stop inside a design system has no baseline, and the
  // report says the focus indicator was unmeasured everywhere.
  let deepest: ProbeElement = active;
  for (let depth = 0; depth < 8; depth += 1) {
    const inner = deepest.shadowRoot?.activeElement ?? null;
    if (inner === null) break;
    deepest = inner;
  }

  const index = stash.nodes.indexOf(deepest);
  const baseline = index >= 0 ? stash.baseline[index] : undefined;
  const rect = deepest.getBoundingClientRect();
  const tag = deepest.tagName.toLowerCase();

  return {
    focused: true,
    selector: stash.describe(deepest),
    tag,
    name: stash.name(deepest),
    visible: stash.visible(deepest),
    inViewport:
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < globals.window.innerHeight &&
      rect.left < globals.window.innerWidth,
    // An element the static pass never saw has no baseline, so there is
    // nothing to compare the focused appearance against. That is a third
    // outcome and it is reported as one: calling it `unchanged` would invent a
    // defect, and calling it `changed` would let the report state that focus
    // is visible at a stop nobody checked.
    indicator: baseline === undefined ? 'unmeasured' : stash.indicator(deepest) !== baseline ? 'changed' : 'unchanged',
    candidateIndex: index,
    inMain: stash.main !== null && stash.main.contains(deepest),
    stashMissing: false,
    // An iframe or a shadow host is reported by `document.activeElement` for
    // every stop *inside* it, so the walk would otherwise see one element
    // repeatedly and conclude focus was stuck.
    // Shadow hosts are pierced above, so what remains opaque is a nested
    // browsing context: `page.evaluate` runs in the main frame and cannot see
    // into one.
    opaque: tag === 'iframe' || tag === 'frame' || tag === 'object' || tag === 'embed',
  };
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

const KIND_LABELS: Record<UsabilityObservationKind, string> = {
  unreachable_control: 'Control a keyboard cannot reach',
  positive_tabindex: 'Positive tabindex',
  unnamed_control: 'Control with no accessible name',
  unlabelled_field: 'Field with no label of any kind',
  placeholder_as_label: 'Field labelled only by its placeholder',
  vague_link: 'Link named for the click, not the destination',
  wrong_input_type: 'Field asking for a known purpose with the wrong input type',
  missing_autocomplete: 'Field asking for a known purpose with no autocomplete',
  heading_skip: 'Heading level skipped',
  dead_link: 'Link that goes nowhere',
};

/**
 * Renders the measurement as the text the model reads and the artifact a
 * finding cites.
 *
 * The rule this follows is the one D6's report follows: absence is never
 * printed as a good result. A page whose walk found nothing, a page that was
 * never walked, and a page whose walk was cut short are three different
 * things, and a report that prints "no issues" for all three has told the
 * reader something false about two of them.
 */
export function formatUsabilityReport(measurement: UsabilityMeasurement): string {
  const lines: string[] = [];
  const { page, scanned, focus } = measurement;

  lines.push(`Interaction inspection — ${measurement.url}`);
  lines.push(
    `${measurement.viewportLabel} viewport (${String(measurement.viewportWidth)}x${String(measurement.viewportHeight)}). ` +
      'Keyboard traversal is the measurement, so this runs at one width; the width-dependent half of an interface is inspect_layout\'s job.',
  );
  lines.push('');
  lines.push(
    'What this measures is what the page shipped: whether its controls can be reached, whether they have names, ' +
      'whether its fields ask for what they want the way the platform expects, and whether a reader can tell where they are. ' +
      'It does NOT measure whether the product is intuitive, whether its wording is clear, or whether a task is easy. ' +
      'A clean report here is not a good usability score — it is the absence of the defects this probe can see.',
  );

  // -- what was walked ------------------------------------------------------

  lines.push('');
  lines.push(
    `Walked ${String(scanned.elements)} element(s): ${String(scanned.focusable)} focusable, ${String(scanned.controls)} button(s)/link(s), ` +
      `${String(scanned.fields)} form field(s), ${String(scanned.headings)} heading(s).`,
  );
  if (measurement.truncated) {
    lines.push(
      `The page has more than ${String(MAX_ELEMENTS_SCANNED)} elements, so the walk stopped there. Everything below that point in the document is UNMEASURED — its absence from this report is not a clean result.`,
    );
  }
  if (scanned.elements === 0) {
    lines.push(
      'Nothing rendered. This page was not measured, and no usability claim can be made from this report — do not read an empty result as a page with no problems.',
    );
  } else if (scanned.focusable === 0 && scanned.controls === 0 && scanned.fields === 0 && scanned.headings === 0) {
    // A document with elements but no control, field or heading anywhere is
    // almost always a page that had not finished rendering when the probe ran
    // — a client-rendered app measured before it mounted. Its report would
    // otherwise be a clean bill of health for an empty screen.
    lines.push(
      'This document contains no control, no form field and no heading at all. That is far more likely to be a page this probe measured before it finished rendering than a real interface, so treat this page as UNMEASURED rather than as one with nothing wrong with it.',
    );
  }

  // -- where you are --------------------------------------------------------

  lines.push('');
  lines.push('Orientation:');
  lines.push(
    page.titleProblem === 'empty'
      ? '  - Title: EMPTY. The browser tab, the bookmark and the history entry for this page have no name.'
      : page.titleProblem === 'scaffold'
        ? `  - Title: "${page.title}" — this is a project scaffold's default, not a name for this product.`
        : `  - Title: "${page.title}".`,
  );
  lines.push(
    page.lang === null
      ? '  - Language: NOT DECLARED on <html>, so a screen reader reads this page in whatever voice it defaulted to.'
      : `  - Language: "${page.lang}".`,
  );
  lines.push(
    page.h1Count === 0
      ? '  - Headings: no h1. Nothing on this page states what it is.'
      : page.h1Count === 1
        ? '  - Headings: one h1.'
        : `  - Headings: ${String(page.h1Count)} h1 elements, so the page states what it is more than once.`,
  );
  lines.push(
    page.hasMain
      ? `  - Landmarks: <main> present${page.hasNav ? ', <nav> present' : ', no <nav>'}.`
      : `  - Landmarks: no <main> landmark${page.hasNav ? ', <nav> present' : ' and no <nav>'}, so there is nothing to skip to.`,
  );

  // -- the keyboard ---------------------------------------------------------

  lines.push('');
  if (!focus.attempted) {
    lines.push(
      'Keyboard traversal: NOT ATTEMPTED — the walk could not be driven. This page\'s keyboard operability is UNMEASURED. That is not the same as operable, and must not be reported as one.',
    );
  } else if (focus.stops.length === 0) {
    lines.push(
      `Keyboard traversal: pressing Tab focused nothing at all, against ${String(focus.candidates)} focusable element(s) found in the DOM. ` +
        (focus.candidates > 0
          ? 'A page whose controls exist but do not take focus cannot be operated without a mouse.'
          : 'This page has nothing to focus, so there is nothing here a keyboard could operate.'),
    );
  } else {
    const invisible = focus.stops.filter((stop) => !stop.visible);
    const offscreen = focus.stops.filter((stop) => stop.visible && !stop.inViewport);
    const unnamed = focus.stops.filter((stop) => stop.name === '');
    const noIndicator = focus.stops.filter((stop) => stop.indicator === 'unchanged');
    const unknownIndicator = focus.stops.filter((stop) => stop.indicator === 'unmeasured');

    lines.push(
      `Keyboard traversal: ${String(focus.presses)} Tab press(es) reached ${String(focus.stops.length)} distinct stop(s), against ${String(focus.candidates)} focusable element(s) found in the DOM.` +
        (focus.reachedEnd ? ' Focus then left the document, so the tab order ends.' : ''),
    );
    if (focus.trapped) {
      lines.push(
        '  - FOCUS TRAP: Tab stopped moving — the same element took focus twice in a row, and it is not an iframe or a shadow host. Someone using a keyboard here cannot leave this control without a mouse. The walk stopped there, so the rest of this page\'s tab order is UNMEASURED.',
      );
    }
    if (focus.interrupted !== null) {
      lines.push(
        `  - The walk stopped early because it failed: ${focus.interrupted}. It measured ${String(focus.stops.length)} stop(s) and then nothing. The rest of this page's tab order is UNMEASURED, which is not the same as clean.`,
      );
    }
    if (focus.opaqueStops > 0) {
      lines.push(
        `  - ${String(focus.opaqueStops)} stop(s) landed on an iframe, which hosts its own document` +
          (focus.pressesInsideOpaque > 0 ? `, and ${String(focus.pressesInsideOpaque)} further Tab press(es) moved around inside one` : '') +
          '. Whatever is focusable in there is reachable by a keyboard and is NOT measured here, so the stops above are a lower bound on what a keyboard user passes through.',
      );
    }
    if (focus.truncated) {
      lines.push(
        `  - The walk stopped at the ${String(MAX_TAB_STOPS)}-press ceiling with focus still inside the page, so the rest of the tab order is UNMEASURED.`,
      );
    }
    if (noIndicator.length > 0) {
      lines.push(
        `  - NO VISIBLE FOCUS INDICATOR at ${String(noIndicator.length)} of ${String(focus.stops.length)} stop(s): nothing about the element's appearance changed when it took focus, so a keyboard user cannot see where they are. ` +
          `Stops: ${noIndicator.map((stop) => stop.selector).slice(0, MAX_OBSERVATIONS_PER_KIND).join(', ')}.`,
      );
    } else if (unknownIndicator.length === focus.stops.length) {
      lines.push(
        `  - The focus indicator is UNMEASURED at every stop: none of them was an element this probe had recorded an unfocused appearance for, so there was nothing to compare against. This says nothing about whether focus is visible on this page.`,
      );
    } else {
      lines.push(
        `  - Every stop whose appearance could be compared changed when focused, so focus is visible across ${String(focus.stops.length - unknownIndicator.length)} of ${String(focus.stops.length)} measured stop(s).`,
      );
    }
    if (unknownIndicator.length > 0 && unknownIndicator.length < focus.stops.length) {
      lines.push(
        `  - The focus indicator is UNMEASURED at ${String(unknownIndicator.length)} stop(s), which appeared after the page was first walked: ${unknownIndicator.map((stop) => stop.selector).slice(0, MAX_OBSERVATIONS_PER_KIND).join(', ')}. Not a defect and not a pass.`,
      );
    }
    if (invisible.length > 0) {
      lines.push(
        `  - FOCUS ON A HIDDEN ELEMENT at ${String(invisible.length)} stop(s): ${invisible.map((stop) => stop.selector).slice(0, MAX_OBSERVATIONS_PER_KIND).join(', ')}. ` +
          'Tab moves to something the user cannot see, which usually means an off-screen menu or dialog was never removed from the tab order.',
      );
    }
    if (offscreen.length > 0) {
      lines.push(
        `  - Focus moved outside the viewport at ${String(offscreen.length)} stop(s): ${offscreen.map((stop) => stop.selector).slice(0, MAX_OBSERVATIONS_PER_KIND).join(', ')}.`,
      );
    }
    if (unnamed.length > 0) {
      lines.push(
        `  - ${String(unnamed.length)} stop(s) have no accessible name: ${unnamed.map((stop) => stop.selector).slice(0, MAX_OBSERVATIONS_PER_KIND).join(', ')}. ` +
          'A screen reader announces these as their tag name and nothing else.',
      );
    }
    // A skip link is claimed only when the traversal actually landed on one.
    // `page.skipLink` comes from the static pass's candidate list, which is a
    // prediction; a link that is in the markup but never takes focus is not a
    // bypass, and saying it is would excuse the very cost it is meant to
    // remove.
    const skipStop = focus.stops
      .slice(0, SKIP_LINK_WITHIN_STOPS)
      .find((stop) => /skip|jump/i.test(stop.name) && stop.tag === 'a');
    if (skipStop !== undefined) {
      lines.push(`  - A skip link ("${skipStop.name}") is stop ${String(skipStop.index)}, so the navigation can be bypassed.`);
    } else if (page.skipLink) {
      lines.push(
        '  - This page has a skip link in its markup, but the traversal never focused it. A skip link a keyboard user cannot reach is not a bypass.',
      );
    }
    if (page.hasMain && focus.stopsBeforeMain === null) {
      // The worst case, and the one a `!== null` guard alone stays silent for:
      // the walk never got into the content at all.
      lines.push(
        `  - Focus never entered <main> in ${String(focus.stops.length)} Tab press(es). The cost of reaching this page's content is at least that, and this walk did not establish what it actually is.`,
      );
    } else if (focus.stopsBeforeMain !== null && focus.stopsBeforeMain > MAX_STOPS_BEFORE_MAIN && skipStop === undefined) {
      lines.push(
        `  - ${String(focus.stopsBeforeMain)} Tab press(es) are needed to reach <main>, and no skip link was reached. A keyboard user pays that on every page load.`,
      );
    }

    lines.push('');
    lines.push('  Tab order as measured:');
    for (const stop of focus.stops) {
      const flags = [
        stop.indicator === 'unchanged' ? 'no focus indicator' : stop.indicator === 'unmeasured' ? 'focus indicator unmeasured' : null,
        stop.visible ? null : 'hidden',
        stop.visible && !stop.inViewport ? 'outside the viewport' : null,
        stop.opaque ? 'hosts its own focusable content, not measured' : null,
      ].filter((flag): flag is string => flag !== null);
      lines.push(
        `    ${String(stop.index)}. <${stop.tag}> ${stop.selector}${stop.name === '' ? ' — (no name)' : ` — "${stop.name}"`}${flags.length === 0 ? '' : ` [${flags.join('; ')}]`}`,
      );
    }
  }

  // -- everything else ------------------------------------------------------

  lines.push('');
  if (measurement.observations.length === 0) {
    lines.push(
      scanned.elements === 0
        ? 'No structural observation was made, because nothing was walked.'
        : measurement.truncated
          ? `No structural defect was found in the first ${String(scanned.elements)} elements, which is where the walk stopped. This is not a clean page — it is a clean prefix of one.`
          : 'No structural defect of the kinds this probe measures was found — names, labels, input types, autocomplete, heading order and dead links all checked out on this page.',
    );
  } else {
    const byKind = new Map<UsabilityObservationKind, UsabilityObservation[]>();
    for (const observation of measurement.observations) {
      const bucket = byKind.get(observation.kind);
      if (bucket === undefined) byKind.set(observation.kind, [observation]);
      else bucket.push(observation);
    }
    for (const [kind, group] of byKind) {
      const missing = measurement.suppressed[kind] ?? 0;
      lines.push(`${KIND_LABELS[kind]} — ${String(group.length + missing)} found${missing > 0 ? `, ${String(group.length)} listed` : ''}:`);
      for (const observation of group) {
        lines.push(`  - ${observation.selector}: ${observation.detail}${observation.text === undefined ? '' : ` [text: "${observation.text}"]`}`);
      }
      if (missing > 0) {
        lines.push(`  ... and ${String(missing)} more of this kind that are not listed here. Report the extent, not only the examples.`);
      }
      lines.push('');
    }
  }

  return lines.join('\n').trimEnd();
}

/**
 * The `fieldPurposes` argument in the shape the serialisation boundary allows.
 *
 * A `RegExp` does not survive `JSON`-style structured cloning into the page —
 * it arrives as `{}` and matches nothing, silently, for every field on every
 * page. So the source and flags travel as strings and the probe rebuilds them
 * on the other side.
 */
export function serialisableFieldPurposes(): readonly {
  source: string;
  flags: string;
  exceptSource: string | null;
  exceptFlags: string;
  token: string;
  expectedType: string | null;
}[] {
  return FIELD_PURPOSES.map((purpose) => ({
    source: purpose.test.source,
    flags: purpose.test.flags,
    exceptSource: purpose.except === undefined ? null : purpose.except.source,
    exceptFlags: purpose.except === undefined ? '' : purpose.except.flags,
    token: purpose.token,
    expectedType: purpose.expectedType,
  }));
}

/** Input types an autocomplete token or a type correction can apply to. */
export const USABILITY_TYPED_INPUT_TYPES: readonly string[] = TYPED_INPUT_TYPES;

/** The selector and role lists, exported so the browser layer passes exactly what the probe compiles against. */
export const USABILITY_FOCUSABLE_SELECTOR = FOCUSABLE_SELECTOR;
export const USABILITY_INTERACTIVE_ROLES: readonly string[] = INTERACTIVE_ROLES;
