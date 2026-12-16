/**
 * The measurement half of D5 — what a run can honestly say about how a
 * product *looks*.
 *
 * # Why this is measured rather than looked at
 *
 * `AgentTool.run` returns a string. Every tool in this runner hands the model
 * text, and there is no channel on either provider adapter that carries an
 * image back into a turn — `browser_screenshot` returns an `evidence_id`, not
 * pixels. A visual producer built on the tools as they stand would therefore
 * be a model scoring a rendering it never saw, and `internal/scoring` anchors
 * a dimension with no findings at 5. That is the same shape as the bug
 * `capture_doc` was written to close: the failure mode is not an
 * under-reported dimension, it is a published perfect score.
 *
 * So D5 does not ask a model what a page looks like. It measures the rendered
 * page in the page's own JavaScript context — geometry, computed colour,
 * computed type size, hit-target size, overflow — and hands the model the
 * measurements. Those are facts the run actually established, they are
 * reproducible, and a human can check every one of them against the
 * screenshot captured in the same call at the same viewport.
 *
 * # What that can and cannot see
 *
 * It cannot see taste. Nothing here knows whether a layout is ugly, whether a
 * brand's colours clash, or whether an illustration is the wrong one. Those
 * are real visual defects and this dimension will not report them, which is
 * why the producer's prompt says so and why the rationale it writes is
 * required to say what was measured rather than what was judged.
 *
 * What it can see is the class of visual defect that actually reaches users
 * and is invisible to a functional test: text nobody can read against its
 * background, a page that scrolls sideways on a phone, a control too small to
 * hit with a thumb, a label clipped by its own container, an image that never
 * loaded. Every one of those passes D1 — the capability works — and every one
 * of them is a visual failure.
 *
 * # Why the thresholds are the ones they are
 *
 * They are WCAG's, not this platform's. 4.5:1 and 3:1 are AA contrast for
 * normal and large text; 24×24 CSS pixels is WCAG 2.2 AA 2.5.8 for target
 * size. Borrowing a published threshold rather than inventing one is what
 * makes a finding arguable with the product's team instead of a matter of
 * this platform's opinion.
 */

/** WCAG 2.1 AA contrast minimum for normal-size text. */
export const CONTRAST_AA_NORMAL = 4.5;
/** WCAG 2.1 AA contrast minimum for large text. */
export const CONTRAST_AA_LARGE = 3;
/** At or above this computed size, text is "large" for contrast purposes (WCAG: 18pt = 24px). */
export const LARGE_TEXT_PX = 24;
/** Bold text is "large" from 14pt = 18.66px. */
export const LARGE_TEXT_BOLD_PX = 18.66;
/** WCAG 2.2 AA 2.5.8 minimum target size, in CSS pixels. */
export const MIN_TAP_TARGET_PX = 24;
/** Below this computed font size, body text is not reliably legible on a phone. */
export const MIN_LEGIBLE_TEXT_PX = 12;
/** Per-kind ceiling on reported observations. The count of what was suppressed is always reported with them. */
export const MAX_OBSERVATIONS_PER_KIND = 8;
/** Ceiling on elements walked, so a pathological DOM cannot hang the probe. */
export const MAX_ELEMENTS_SCANNED = 4000;
/** Slack allowed before an element counts as overflowing, absorbing sub-pixel layout noise. */
export const OVERFLOW_SLACK_PX = 2;

/** The measurable visual defects this probe can establish. */
export type LayoutObservationKind =
  | 'horizontal_overflow'
  | 'low_contrast'
  | 'tiny_text'
  | 'small_tap_target'
  | 'clipped_text'
  | 'broken_image';

export interface LayoutObservation {
  readonly kind: LayoutObservationKind;
  /** A short, human-checkable path to the element, e.g. `main > form > button.submit`. */
  readonly selector: string;
  /** The measurement itself, stated with its threshold, e.g. `contrast 2.1:1 against #f0f0f0 (AA needs 4.5:1)`. */
  readonly detail: string;
  /** Trimmed visible text, where the element has any — what a reader would look for on the screenshot. */
  readonly text?: string;
}

/** One viewport's worth of measurement. */
export interface LayoutMeasurement {
  readonly viewportLabel: string;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly url: string;
  readonly title: string;
  /** How wide the document actually is. Greater than the viewport means the page scrolls sideways. */
  readonly documentScrollWidth: number;
  readonly observations: readonly LayoutObservation[];
  /** Observations found but not listed, per kind, because the per-kind ceiling was reached. */
  readonly suppressed: Readonly<Record<string, number>>;
  /** What the probe actually walked. A page with no observations and no elements measured nothing. */
  readonly scanned: { readonly elements: number; readonly textElements: number; readonly interactive: number; readonly images: number };
  /** True when the DOM was larger than `MAX_ELEMENTS_SCANNED` and the walk stopped early. */
  readonly truncated: boolean;
}

/** A viewport the probe renders at. */
export interface ProbeViewport {
  readonly label: string;
  readonly width: number;
  readonly height: number;
}

/**
 * The two viewports every inspection runs at.
 *
 * Two rather than one because almost every visual defect worth reporting is a
 * defect at *a* width — a layout that is correct at 1280 and scrolls sideways
 * at 390 is the single most common real visual failure, and a single-viewport
 * probe would report the product perfect. Two rather than five because each
 * one costs a re-render, a re-measure and a screenshot, and the marginal
 * width finds much less than the first narrow one does.
 */
export const DEFAULT_PROBE_VIEWPORTS: readonly ProbeViewport[] = [
  { label: 'mobile', width: 390, height: 844 },
  { label: 'desktop', width: 1280, height: 800 },
];

// ---------------------------------------------------------------------------
// The DOM, as much of it as this probe touches
// ---------------------------------------------------------------------------

/**
 * The runner compiles against Node's libraries and nothing else
 * (`tsconfig.json`: `"lib": ["ES2023"]`), which is deliberate — adding `DOM`
 * would put `document` and `window` in scope for every module in a process
 * that has neither, and the first thing that costs is a real bug typechecking
 * clean.
 *
 * So the page side declares exactly what it uses. The list below is a
 * complete inventory of the DOM surface this probe depends on, which makes it
 * the honest documentation of what a layout measurement actually reads.
 */
interface ProbeStyle {
  readonly backgroundImage: string;
  readonly backgroundColor: string;
  readonly color: string;
  readonly visibility: string;
  readonly display: string;
  readonly opacity: string;
  readonly fontSize: string;
  readonly fontWeight: string;
  readonly overflow: string;
  readonly overflowX: string;
  readonly textOverflow: string;
}

interface ProbeRect {
  readonly width: number;
  readonly height: number;
  readonly right: number;
}

interface ProbeNode {
  readonly nodeType: number;
  readonly textContent: string | null;
}

interface ProbeElement extends ProbeNode {
  readonly tagName: string;
  readonly parentElement: ProbeElement | null;
  readonly childNodes: ArrayLike<ProbeNode>;
  readonly scrollWidth: number;
  readonly clientWidth: number;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): ProbeRect;
  matches(selector: string): boolean;
  querySelectorAll(selector: string): ArrayLike<ProbeElement>;
}

/** An `<img>`, once the tag name says it is one. */
interface ProbeImage extends ProbeElement {
  readonly complete: boolean;
  readonly naturalWidth: number;
}

interface ProbeGlobals {
  readonly document: {
    readonly body: ProbeElement | null;
    readonly title: string;
    readonly documentElement: { readonly scrollWidth: number };
  };
  readonly window: {
    readonly innerWidth: number;
    readonly innerHeight: number;
    readonly location: { readonly href: string };
    getComputedStyle(element: ProbeElement): ProbeStyle;
  };
}

/**
 * Runs inside the page under test. Self-contained by necessity: Playwright
 * serialises this function and evaluates it in the browser, so it closes over
 * nothing and every helper it needs is nested in it.
 *
 * Takes its thresholds as an argument rather than reading the module
 * constants, for the same reason — the constants do not exist on the other
 * side of the serialisation boundary.
 */
export function measureLayoutInPage(limits: {
  contrastNormal: number;
  contrastLarge: number;
  largeTextPx: number;
  largeTextBoldPx: number;
  minTapTargetPx: number;
  minLegibleTextPx: number;
  maxPerKind: number;
  maxElements: number;
  overflowSlackPx: number;
  viewportLabel: string;
}): LayoutMeasurement {
  const globals = globalThis as unknown as ProbeGlobals;
  const doc = globals.document;
  const win = globals.window;
  const viewportWidth = win.innerWidth;
  const viewportHeight = win.innerHeight;

  const observations: LayoutObservation[] = [];
  const perKind: Record<string, number> = {};
  const suppressed: Record<string, number> = {};

  function add(kind: LayoutObservationKind, selector: string, detail: string, text?: string): void {
    const seen = perKind[kind] ?? 0;
    perKind[kind] = seen + 1;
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

  function visibleText(el: ProbeElement): string {
    const raw = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    return raw.length > 80 ? `${raw.slice(0, 77)}...` : raw;
  }

  function parseColor(value: string): { r: number; g: number; b: number; a: number } | null {
    const match = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)/.exec(value);
    if (match === null) return null;
    return {
      r: Number(match[1]),
      g: Number(match[2]),
      b: Number(match[3]),
      a: match[4] === undefined ? 1 : Number(match[4]),
    };
  }

  function toHex(c: { r: number; g: number; b: number }): string {
    const hex = (n: number): string => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0');
    return `#${hex(c.r)}${hex(c.g)}${hex(c.b)}`;
  }

  function over(fg: { r: number; g: number; b: number; a: number }, bg: { r: number; g: number; b: number }): { r: number; g: number; b: number } {
    return {
      r: fg.r * fg.a + bg.r * (1 - fg.a),
      g: fg.g * fg.a + bg.g * (1 - fg.a),
      b: fg.b * fg.a + bg.b * (1 - fg.a),
    };
  }

  function luminance(c: { r: number; g: number; b: number }): number {
    const channel = (v: number): number => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
  }

  function contrast(a: { r: number; g: number; b: number }, b: { r: number; g: number; b: number }): number {
    const la = luminance(a);
    const lb = luminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }

  /**
   * The colour actually behind `el`, by compositing every ancestor background
   * down onto white. Returns null when an ancestor paints an image or a
   * gradient — a contrast number against an unknown backdrop would be a
   * guess, and a guessed finding is worse than a missing one.
   */
  function effectiveBackground(el: ProbeElement): { r: number; g: number; b: number } | null {
    const layers: { r: number; g: number; b: number; a: number }[] = [];
    let node: ProbeElement | null = el;
    while (node !== null) {
      const style = win.getComputedStyle(node);
      if (style.backgroundImage !== 'none' && style.backgroundImage !== '') return null;
      const color = parseColor(style.backgroundColor);
      if (color !== null && color.a > 0) {
        layers.push(color);
        if (color.a >= 1) break;
      }
      node = node.parentElement;
    }
    let base = { r: 255, g: 255, b: 255 };
    for (let i = layers.length - 1; i >= 0; i -= 1) {
      const layer = layers[i];
      if (layer === undefined) continue;
      base = over(layer, base);
    }
    return base;
  }

  function hasOwnText(el: ProbeElement): boolean {
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === 3 && (child.textContent ?? '').trim() !== '') return true;
    }
    return false;
  }

  const interactiveSelector = 'a[href], button, input, select, textarea, [role="button"], [role="link"], [onclick]';

  let elements = 0;
  let textElements = 0;
  let interactive = 0;
  let images = 0;
  let truncated = false;

  const all: ProbeElement[] = doc.body === null ? [] : Array.from(doc.body.querySelectorAll('*'));
  for (const el of all) {
    if (elements >= limits.maxElements) {
      truncated = true;
      break;
    }
    elements += 1;

    const rect = el.getBoundingClientRect();
    const style = win.getComputedStyle(el);
    const rendered = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
    if (!rendered) continue;

    // --- horizontal overflow: an element whose right edge is past the viewport
    if (rect.right > viewportWidth + limits.overflowSlackPx && rect.width <= viewportWidth * 3) {
      add(
        'horizontal_overflow',
        describe(el),
        `extends ${String(Math.round(rect.right - viewportWidth))}px past the ${String(viewportWidth)}px viewport (right edge at ${String(Math.round(rect.right))}px)`,
        visibleText(el),
      );
    }

    // --- broken image
    if (el.tagName === 'IMG') {
      images += 1;
      const img = el as ProbeImage;
      if (img.complete && img.naturalWidth === 0) {
        add('broken_image', describe(el), `renders at ${String(Math.round(rect.width))}x${String(Math.round(rect.height))} but its source loaded no pixels (src: ${img.getAttribute('src') ?? 'none'})`);
      }
    }

    // --- tap target
    if (el.matches(interactiveSelector)) {
      interactive += 1;
      const inputType = el.tagName === 'INPUT' ? (el.getAttribute('type') ?? 'text').toLowerCase() : '';
      const isTextEntry = el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && inputType !== 'checkbox' && inputType !== 'radio' && inputType !== 'button' && inputType !== 'submit');
      if (!isTextEntry && (rect.width < limits.minTapTargetPx || rect.height < limits.minTapTargetPx)) {
        add(
          'small_tap_target',
          describe(el),
          `hit area is ${String(Math.round(rect.width))}x${String(Math.round(rect.height))}px, under the ${String(limits.minTapTargetPx)}x${String(limits.minTapTargetPx)}px minimum`,
          visibleText(el),
        );
      }
    }

    if (!hasOwnText(el)) continue;
    textElements += 1;

    const fontSize = Number.parseFloat(style.fontSize);
    const weight = Number.parseInt(style.fontWeight, 10);
    const bold = Number.isFinite(weight) ? weight >= 700 : style.fontWeight === 'bold';

    // --- tiny text
    if (Number.isFinite(fontSize) && fontSize > 0 && fontSize < limits.minLegibleTextPx) {
      add('tiny_text', describe(el), `renders at ${String(Math.round(fontSize * 10) / 10)}px, under the ${String(limits.minLegibleTextPx)}px legibility floor`, visibleText(el));
    }

    // --- clipped text
    if (style.overflow === 'hidden' || style.overflowX === 'hidden' || style.textOverflow === 'ellipsis') {
      if (el.scrollWidth > el.clientWidth + limits.overflowSlackPx && el.clientWidth > 0) {
        add('clipped_text', describe(el), `content is ${String(el.scrollWidth)}px wide inside a ${String(el.clientWidth)}px box with overflow hidden, so ${String(el.scrollWidth - el.clientWidth)}px of it is not readable`, visibleText(el));
      }
    }

    // --- contrast
    const fg = parseColor(style.color);
    const bg = effectiveBackground(el);
    if (fg !== null && bg !== null && fg.a > 0) {
      const composited = over(fg, bg);
      const ratio = contrast(composited, bg);
      const large = Number.isFinite(fontSize) && (fontSize >= limits.largeTextPx || (bold && fontSize >= limits.largeTextBoldPx));
      const required = large ? limits.contrastLarge : limits.contrastNormal;
      if (ratio < required) {
        add(
          'low_contrast',
          describe(el),
          `${String(Math.round(ratio * 100) / 100)}:1 — ${toHex(composited)} text on ${toHex(bg)}, at ${String(Math.round(fontSize * 10) / 10)}px${bold ? ' bold' : ''}, where WCAG AA requires ${String(required)}:1`,
          visibleText(el),
        );
      }
    }
  }

  return {
    viewportLabel: limits.viewportLabel,
    viewportWidth,
    viewportHeight,
    url: win.location.href,
    title: doc.title,
    documentScrollWidth: doc.documentElement.scrollWidth,
    observations,
    suppressed,
    scanned: { elements, textElements, interactive, images },
    truncated,
  };
}

/** Human-readable label for each kind, used in the report the model reads. */
const KIND_LABELS: Record<LayoutObservationKind, string> = {
  horizontal_overflow: 'Horizontal overflow',
  low_contrast: 'Low contrast',
  tiny_text: 'Text below the legibility floor',
  small_tap_target: 'Target smaller than the minimum',
  clipped_text: 'Clipped text',
  broken_image: 'Image that loaded no pixels',
};

/**
 * Renders one viewport's measurement as the text the model reads.
 *
 * States what was measured even when nothing was found, and states what was
 * suppressed when the per-kind ceiling was hit. A page that came back clean
 * and a page that was never walked produce very different reports here, on
 * purpose: without the counts, "no observations" reads as "looks fine" in
 * both cases, and one of them is a measurement that did not happen.
 */
export function formatLayoutReport(measurement: LayoutMeasurement): string {
  const lines: string[] = [];
  lines.push(
    `${measurement.viewportLabel} viewport (${String(measurement.viewportWidth)}x${String(measurement.viewportHeight)}) — ${measurement.url}`,
  );
  lines.push(
    `Measured ${String(measurement.scanned.elements)} rendered element(s): ${String(measurement.scanned.textElements)} carrying text, ${String(measurement.scanned.interactive)} interactive, ${String(measurement.scanned.images)} image(s).`,
  );
  if (measurement.truncated) {
    lines.push(
      `The page has more than ${String(MAX_ELEMENTS_SCANNED)} elements, so the walk stopped there. Everything below that point in the document is UNMEASURED — do not read its absence from this report as a clean result.`,
    );
  }

  const sideways = measurement.documentScrollWidth - measurement.viewportWidth;
  if (sideways > OVERFLOW_SLACK_PX) {
    lines.push(
      `The document is ${String(measurement.documentScrollWidth)}px wide at a ${String(measurement.viewportWidth)}px viewport, so this page scrolls sideways by ${String(sideways)}px.`,
    );
  } else {
    lines.push(`The document fits the viewport width (${String(measurement.documentScrollWidth)}px), so this page does not scroll sideways.`);
  }

  if (measurement.observations.length === 0) {
    lines.push('No measurable visual defect was found at this viewport.');
  } else {
    const byKind = new Map<LayoutObservationKind, LayoutObservation[]>();
    for (const observation of measurement.observations) {
      const bucket = byKind.get(observation.kind);
      if (bucket === undefined) byKind.set(observation.kind, [observation]);
      else bucket.push(observation);
    }
    for (const [kind, group] of byKind) {
      const missing = measurement.suppressed[kind] ?? 0;
      lines.push('');
      lines.push(`${KIND_LABELS[kind]} — ${String(group.length + missing)} found${missing > 0 ? `, ${String(group.length)} listed` : ''}:`);
      for (const observation of group) {
        lines.push(`  - ${observation.selector}: ${observation.detail}${observation.text === undefined ? '' : ` [text: "${observation.text}"]`}`);
      }
      if (missing > 0) {
        lines.push(`  ... and ${String(missing)} more of this kind that are not listed here. Report the extent, not only the examples.`);
      }
    }
  }

  return lines.join('\n');
}
