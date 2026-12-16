/**
 * The measurement is the dimension.
 *
 * D5's whole claim is that the numbers it reports were established rather than
 * imagined, so the arithmetic behind them — contrast ratios, the large-text
 * threshold, the overflow slack, what counts as an interactive target — is the
 * part that has to be right. It is also the part nothing else checks: a wrong
 * contrast formula produces a plausible number, a finding, a severity and a
 * grade, and no downstream stage can tell it from a correct one.
 *
 * `measureLayoutInPage` runs in the page, so these tests install a synthetic
 * `globalThis.document`/`window` that answers exactly the surface the probe
 * declares it uses. That is a real test of the measurement and not of
 * Chromium; whether Playwright can carry the function across the serialisation
 * boundary at all is settled against a real browser in the live probe.
 */
import { afterEach, describe, expect, it } from 'vitest';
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
  type LayoutMeasurement,
} from './layout-probe.js';

// ---------------------------------------------------------------------------
// A synthetic page
// ---------------------------------------------------------------------------

interface FakeStyle {
  backgroundImage: string;
  backgroundColor: string;
  color: string;
  visibility: string;
  display: string;
  opacity: string;
  fontSize: string;
  fontWeight: string;
  overflow: string;
  overflowX: string;
  textOverflow: string;
}

const DEFAULT_STYLE: FakeStyle = {
  backgroundImage: 'none',
  backgroundColor: 'rgba(0, 0, 0, 0)',
  color: 'rgb(0, 0, 0)',
  visibility: 'visible',
  display: 'block',
  opacity: '1',
  fontSize: '16px',
  fontWeight: '400',
  overflow: 'visible',
  overflowX: 'visible',
  textOverflow: 'clip',
};

interface FakeSpec {
  readonly tag?: string;
  readonly id?: string;
  readonly className?: string;
  readonly text?: string;
  readonly width?: number;
  readonly height?: number;
  readonly right?: number;
  readonly style?: Partial<FakeStyle>;
  readonly interactive?: boolean;
  readonly scrollWidth?: number;
  readonly clientWidth?: number;
  readonly complete?: boolean;
  readonly naturalWidth?: number;
  readonly src?: string;
  readonly children?: readonly FakeSpec[];
}

class FakeEl {
  readonly tagName: string;
  readonly nodeType = 1;
  readonly childNodes: { nodeType: number; textContent: string | null }[] = [];
  readonly style: FakeStyle;
  parentElement: FakeEl | null = null;
  readonly children: FakeEl[] = [];
  private readonly spec: FakeSpec;

  constructor(spec: FakeSpec) {
    this.spec = spec;
    this.tagName = (spec.tag ?? 'div').toUpperCase();
    this.style = { ...DEFAULT_STYLE, ...spec.style };
    if (spec.text !== undefined) this.childNodes.push({ nodeType: 3, textContent: spec.text });
    for (const child of spec.children ?? []) {
      const el = new FakeEl(child);
      el.parentElement = this;
      this.children.push(el);
      this.childNodes.push(el);
    }
  }

  get textContent(): string {
    return [this.spec.text ?? '', ...this.children.map((c) => c.textContent)].join(' ').trim();
  }

  get scrollWidth(): number {
    return this.spec.scrollWidth ?? 0;
  }

  get clientWidth(): number {
    return this.spec.clientWidth ?? 0;
  }

  get complete(): boolean {
    return this.spec.complete ?? true;
  }

  get naturalWidth(): number {
    return this.spec.naturalWidth ?? 100;
  }

  getAttribute(name: string): string | null {
    if (name === 'id') return this.spec.id ?? null;
    if (name === 'class') return this.spec.className ?? null;
    if (name === 'src') return this.spec.src ?? null;
    return null;
  }

  getBoundingClientRect(): { width: number; height: number; right: number } {
    return { width: this.spec.width ?? 100, height: this.spec.height ?? 40, right: this.spec.right ?? 100 };
  }

  matches(): boolean {
    return this.spec.interactive === true;
  }

  descendants(): FakeEl[] {
    return this.children.flatMap((child) => [child, ...child.descendants()]);
  }

  querySelectorAll(): FakeEl[] {
    return this.descendants();
  }
}

let restore: (() => void) | null = null;

/** Installs a synthetic page and returns the measurement of it. */
function measure(spec: FakeSpec, options?: { viewportWidth?: number; viewportHeight?: number; documentScrollWidth?: number; url?: string; title?: string }): LayoutMeasurement {
  const body = new FakeEl({ tag: 'body', children: [spec] });
  const width = options?.viewportWidth ?? 390;
  const globals = globalThis as unknown as Record<string, unknown>;
  const previousDocument = globals.document;
  const previousWindow = globals.window;
  globals.document = {
    body,
    title: options?.title ?? 'Test page',
    documentElement: { scrollWidth: options?.documentScrollWidth ?? width },
  };
  globals.window = {
    innerWidth: width,
    innerHeight: options?.viewportHeight ?? 844,
    location: { href: options?.url ?? 'https://target.example/checkout' },
    getComputedStyle: (el: FakeEl) => el.style,
  };
  restore = () => {
    globals.document = previousDocument;
    globals.window = previousWindow;
  };

  return measureLayoutInPage({
    contrastNormal: CONTRAST_AA_NORMAL,
    contrastLarge: CONTRAST_AA_LARGE,
    largeTextPx: LARGE_TEXT_PX,
    largeTextBoldPx: LARGE_TEXT_BOLD_PX,
    minTapTargetPx: MIN_TAP_TARGET_PX,
    minLegibleTextPx: MIN_LEGIBLE_TEXT_PX,
    maxPerKind: MAX_OBSERVATIONS_PER_KIND,
    maxElements: MAX_ELEMENTS_SCANNED,
    overflowSlackPx: OVERFLOW_SLACK_PX,
    viewportLabel: 'mobile',
  });
}

afterEach(() => {
  restore?.();
  restore = null;
});

const kinds = (measurement: LayoutMeasurement): string[] => measurement.observations.map((o) => o.kind);

// ---------------------------------------------------------------------------

describe('measureLayoutInPage — contrast is computed, not guessed', () => {
  it('passes black on white and does not report it', () => {
    const measurement = measure({ tag: 'p', text: 'Readable', style: { color: 'rgb(0, 0, 0)', backgroundColor: 'rgb(255, 255, 255)' } });
    expect(kinds(measurement)).not.toContain('low_contrast');
  });

  it('reports light grey on white, and states the ratio and the threshold it missed', () => {
    const measurement = measure({ tag: 'p', text: 'Faint label', style: { color: 'rgb(200, 200, 200)', backgroundColor: 'rgb(255, 255, 255)' } });
    const found = measurement.observations.find((o) => o.kind === 'low_contrast');
    expect(found).toBeDefined();
    // #c8c8c8 on white is 1.67:1 by the WCAG formula.
    expect(found?.detail).toContain('1.67:1');
    expect(found?.detail).toContain('#c8c8c8 text on #ffffff');
    expect(found?.detail).toContain(`requires ${String(CONTRAST_AA_NORMAL)}:1`);
    expect(found?.text).toBe('Faint label');
  });

  it('holds large text to the lower threshold, so text that fails at 16px passes at 24px', () => {
    // 3.95:1 — under AA normal, over AA large.
    const style = { color: 'rgb(255, 255, 255)', backgroundColor: 'rgb(128, 128, 128)' };
    expect(kinds(measure({ tag: 'p', text: 'Heading', style: { ...style, fontSize: '16px' } }))).toContain('low_contrast');
    expect(kinds(measure({ tag: 'p', text: 'Heading', style: { ...style, fontSize: '24px' } }))).not.toContain('low_contrast');
  });

  it('treats bold text as large from 18.66px, so weight changes the threshold', () => {
    const style = { color: 'rgb(255, 255, 255)', backgroundColor: 'rgb(128, 128, 128)', fontSize: '19px' };
    expect(kinds(measure({ tag: 'p', text: 'Heavy', style: { ...style, fontWeight: '400' } }))).toContain('low_contrast');
    expect(kinds(measure({ tag: 'p', text: 'Heavy', style: { ...style, fontWeight: '700' } }))).not.toContain('low_contrast');
  });

  it('composites a translucent text colour onto the background before judging it', () => {
    // Black at 10% alpha over white is #e6e6e6 — 1.27:1, not the 21:1 the raw colour would imply.
    const measurement = measure({ tag: 'p', text: 'Ghost', style: { color: 'rgba(0, 0, 0, 0.1)', backgroundColor: 'rgb(255, 255, 255)' } });
    const found = measurement.observations.find((o) => o.kind === 'low_contrast');
    expect(found?.detail).toContain('#e6e6e6 text on #ffffff');
  });

  it('finds the background on an ancestor when the element paints none of its own', () => {
    const measurement = measure({
      tag: 'section',
      style: { backgroundColor: 'rgb(20, 20, 20)' },
      children: [{ tag: 'p', text: 'Dark on dark', style: { color: 'rgb(40, 40, 40)' } }],
    });
    const found = measurement.observations.find((o) => o.kind === 'low_contrast');
    expect(found?.detail).toContain('on #141414');
  });

  it('says nothing about contrast over a background image, rather than guessing a backdrop', () => {
    const measurement = measure({
      tag: 'section',
      style: { backgroundImage: 'url(hero.jpg)' },
      children: [{ tag: 'p', text: 'Over a photo', style: { color: 'rgb(250, 250, 250)' } }],
    });
    expect(kinds(measurement)).not.toContain('low_contrast');
  });
});

describe('measureLayoutInPage — the other five measurements', () => {
  it('stops the selector at an id, which is the shortest thing that finds the element again', () => {
    const measurement = measure({
      tag: 'section',
      children: [{ tag: 'div', id: 'totals', className: 'row', width: 500, right: 520 }],
    }, { viewportWidth: 390 });
    expect(measurement.observations[0]?.selector).toBe('div#totals');
  });

  it('reports an element extending past the viewport, and says by how much', () => {
    const measurement = measure({ tag: 'div', className: 'wide', width: 500, right: 520 }, { viewportWidth: 390 });
    const found = measurement.observations.find((o) => o.kind === 'horizontal_overflow');
    expect(found?.detail).toContain('extends 130px past the 390px viewport');
    expect(found?.selector).toContain('div.wide');
  });

  it('absorbs sub-pixel overshoot rather than reporting it', () => {
    const measurement = measure({ tag: 'div', right: 390 + OVERFLOW_SLACK_PX }, { viewportWidth: 390 });
    expect(kinds(measurement)).not.toContain('horizontal_overflow');
  });

  it('reports an interactive target under the minimum size', () => {
    const measurement = measure({ tag: 'button', text: 'x', interactive: true, width: 16, height: 16 });
    const found = measurement.observations.find((o) => o.kind === 'small_tap_target');
    expect(found?.detail).toContain(`16x16px, under the ${String(MIN_TAP_TARGET_PX)}x${String(MIN_TAP_TARGET_PX)}px minimum`);
  });

  it('exempts text entry fields, whose height is set by their type rather than by a tap area', () => {
    const measurement = measure({ tag: 'input', interactive: true, width: 200, height: 18 });
    expect(kinds(measurement)).not.toContain('small_tap_target');
  });

  it('reports text below the legibility floor', () => {
    const measurement = measure({ tag: 'small', text: 'terms apply', style: { fontSize: '9px' } });
    const found = measurement.observations.find((o) => o.kind === 'tiny_text');
    expect(found?.detail).toContain(`9px, under the ${String(MIN_LEGIBLE_TEXT_PX)}px legibility floor`);
  });

  it('reports text clipped by its own container, and says how much is unreadable', () => {
    const measurement = measure({ tag: 'span', text: 'A very long label', style: { overflow: 'hidden' }, scrollWidth: 300, clientWidth: 120 });
    const found = measurement.observations.find((o) => o.kind === 'clipped_text');
    expect(found?.detail).toContain('300px wide inside a 120px box');
    expect(found?.detail).toContain('180px of it is not readable');
  });

  it('reports an image that finished loading with no pixels, and names its source', () => {
    const measurement = measure({ tag: 'img', complete: true, naturalWidth: 0, src: '/logo.svg' });
    const found = measurement.observations.find((o) => o.kind === 'broken_image');
    expect(found?.detail).toContain('src: /logo.svg');
  });

  it('says nothing about an image that has not finished loading', () => {
    const measurement = measure({ tag: 'img', complete: false, naturalWidth: 0 });
    expect(kinds(measurement)).not.toContain('broken_image');
  });
});

describe('measureLayoutInPage — what it refuses to measure', () => {
  it('skips elements that are not rendered, so a hidden menu is not a page of defects', () => {
    const measurement = measure({
      tag: 'nav',
      style: { display: 'none' },
      children: [{ tag: 'a', text: 'Hidden', interactive: true, width: 4, height: 4, style: { color: 'rgb(250, 250, 250)', backgroundColor: 'rgb(255, 255, 255)' } }],
    });
    // The nav itself is skipped; its child is still walked, because `display:
    // none` on a parent is not something a computed style on the child reports.
    // What matters is that the nav contributed nothing of its own.
    expect(measurement.observations.every((o) => !o.selector.startsWith('nav'))).toBe(true);
  });

  it('skips zero-area and fully transparent elements', () => {
    expect(measure({ tag: 'div', text: 'x', width: 0, height: 0 }).scanned.textElements).toBe(0);
    expect(measure({ tag: 'div', text: 'x', style: { opacity: '0' } }).scanned.textElements).toBe(0);
    expect(measure({ tag: 'div', text: 'x', style: { visibility: 'hidden' } }).scanned.textElements).toBe(0);
  });

  it('counts only elements that carry their own text, not every ancestor of some', () => {
    const measurement = measure({ tag: 'section', children: [{ tag: 'p', text: 'Only this one' }] });
    expect(measurement.scanned.textElements).toBe(1);
  });
});

describe('measureLayoutInPage — nothing is dropped silently', () => {
  it('caps observations per kind and counts what it suppressed', () => {
    const many = Array.from({ length: MAX_OBSERVATIONS_PER_KIND + 5 }, () => ({
      tag: 'p' as const,
      text: 'faint',
      style: { color: 'rgb(210, 210, 210)', backgroundColor: 'rgb(255, 255, 255)' },
    }));
    const measurement = measure({ tag: 'section', style: { backgroundColor: 'rgb(255, 255, 255)' }, children: many });
    expect(measurement.observations.filter((o) => o.kind === 'low_contrast')).toHaveLength(MAX_OBSERVATIONS_PER_KIND);
    expect(measurement.suppressed.low_contrast).toBe(5);
  });

  it('stops at the element ceiling and says the walk was truncated', () => {
    const children = Array.from({ length: 12 }, () => ({ tag: 'div' as const }));
    const globals = globalThis as unknown as Record<string, unknown>;
    const body = new FakeEl({ tag: 'body', children });
    const previousDocument = globals.document;
    const previousWindow = globals.window;
    globals.document = { body, title: 't', documentElement: { scrollWidth: 390 } };
    globals.window = { innerWidth: 390, innerHeight: 844, location: { href: 'https://target.example/' }, getComputedStyle: (el: FakeEl) => el.style };
    restore = () => {
      globals.document = previousDocument;
      globals.window = previousWindow;
    };

    const measurement = measureLayoutInPage({
      contrastNormal: CONTRAST_AA_NORMAL,
      contrastLarge: CONTRAST_AA_LARGE,
      largeTextPx: LARGE_TEXT_PX,
      largeTextBoldPx: LARGE_TEXT_BOLD_PX,
      minTapTargetPx: MIN_TAP_TARGET_PX,
      minLegibleTextPx: MIN_LEGIBLE_TEXT_PX,
      maxPerKind: MAX_OBSERVATIONS_PER_KIND,
      maxElements: 5,
      overflowSlackPx: OVERFLOW_SLACK_PX,
      viewportLabel: 'mobile',
    });
    expect(measurement.truncated).toBe(true);
    expect(measurement.scanned.elements).toBe(5);
  });

  it('records what it walked even on a page with nothing wrong, so a clean result is distinguishable from an absent one', () => {
    const measurement = measure({
      tag: 'main',
      style: { backgroundColor: 'rgb(255, 255, 255)' },
      children: [
        { tag: 'p', text: 'Fine', style: { color: 'rgb(0, 0, 0)' } },
        { tag: 'button', text: 'Go', interactive: true, width: 120, height: 44, style: { color: 'rgb(0, 0, 0)' } },
        { tag: 'img', src: '/a.png' },
      ],
    });
    expect(measurement.observations).toHaveLength(0);
    expect(measurement.scanned.elements).toBe(4);
    expect(measurement.scanned.textElements).toBe(2);
    expect(measurement.scanned.interactive).toBe(1);
    expect(measurement.scanned.images).toBe(1);
  });

  it('carries the page identity the report is about', () => {
    const measurement = measure({ tag: 'div' }, { url: 'https://target.example/pricing', title: 'Pricing', documentScrollWidth: 900, viewportWidth: 390 });
    expect(measurement.url).toBe('https://target.example/pricing');
    expect(measurement.title).toBe('Pricing');
    expect(measurement.documentScrollWidth).toBe(900);
    expect(measurement.viewportWidth).toBe(390);
    expect(measurement.viewportLabel).toBe('mobile');
  });
});

// ---------------------------------------------------------------------------

describe('formatLayoutReport — absence is never rendered as completeness', () => {
  const base: LayoutMeasurement = {
    viewportLabel: 'mobile',
    viewportWidth: 390,
    viewportHeight: 844,
    url: 'https://target.example/checkout',
    title: 'Checkout',
    documentScrollWidth: 390,
    observations: [],
    suppressed: {},
    scanned: { elements: 120, textElements: 40, interactive: 12, images: 3 },
    truncated: false,
  };

  it('states what was walked before it states what was found', () => {
    const report = formatLayoutReport(base);
    expect(report).toContain('Measured 120 rendered element(s): 40 carrying text, 12 interactive, 3 image(s).');
    expect(report).toContain('No measurable visual defect was found at this viewport.');
  });

  it('says the page does not scroll sideways when it does not', () => {
    expect(formatLayoutReport(base)).toContain('does not scroll sideways');
  });

  it('says by how much a page scrolls sideways when it does', () => {
    const report = formatLayoutReport({ ...base, documentScrollWidth: 512 });
    expect(report).toContain('512px wide at a 390px viewport, so this page scrolls sideways by 122px');
  });

  it('names a truncated walk as unmeasured rather than clean', () => {
    const report = formatLayoutReport({ ...base, truncated: true });
    expect(report).toContain('UNMEASURED');
    expect(report).toContain('do not read its absence from this report as a clean result');
  });

  it('reports the full count of a kind even when only some are listed', () => {
    const report = formatLayoutReport({
      ...base,
      observations: [
        { kind: 'low_contrast', selector: 'p.a', detail: '2.1:1' },
        { kind: 'low_contrast', selector: 'p.b', detail: '2.2:1' },
      ],
      suppressed: { low_contrast: 38 },
    });
    expect(report).toContain('Low contrast — 40 found, 2 listed:');
    expect(report).toContain('and 38 more of this kind that are not listed here');
    expect(report).toContain('Report the extent, not only the examples.');
  });

  it('groups by kind and carries each observation’s text', () => {
    const report = formatLayoutReport({
      ...base,
      observations: [
        { kind: 'tiny_text', selector: 'small', detail: '9px', text: 'terms apply' },
        { kind: 'broken_image', selector: 'img', detail: 'no pixels' },
      ],
    });
    expect(report).toContain('Text below the legibility floor — 1 found:');
    expect(report).toContain('[text: "terms apply"]');
    expect(report).toContain('Image that loaded no pixels — 1 found:');
  });
});

describe('DEFAULT_PROBE_VIEWPORTS', () => {
  it('measures a phone width and a desktop width, because a layout is only correct at a width', () => {
    expect(DEFAULT_PROBE_VIEWPORTS.map((v) => v.label)).toEqual(['mobile', 'desktop']);
    expect(DEFAULT_PROBE_VIEWPORTS[0]?.width).toBeLessThan(400);
    expect(DEFAULT_PROBE_VIEWPORTS[1]?.width).toBeGreaterThan(1000);
  });
});
