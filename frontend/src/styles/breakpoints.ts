/**
 * The shell-wide breakpoint scale (frontend/README-design.md § Breakpoints),
 * mirrored from src/styles/tokens.css's `--breakpoint-*` custom properties.
 * CSS media/container queries can't consume a custom property
 * (`@media (max-width: var(--x))` isn't valid CSS), so every real `@media`
 * rule hard-codes the matching literal and must be kept in sync by hand if
 * a value here ever changes — see tokens.css's comment for the full list of
 * duplicate sites.
 *
 * Every screen built after ui-login must consume this scale (or the CSS
 * custom properties it mirrors) rather than inventing its own breakpoint
 * numbers, so the shell collapses consistently across the app.
 */
export const BREAKPOINTS = {
  sm: 480,
  md: 768,
  lg: 1024,
  xl: 1280,
  '2xl': 1536,
} as const

export type BreakpointName = keyof typeof BREAKPOINTS

/**
 * The one breakpoint with real behavior wired to it today: below this
 * width, AppShell's sidebar leaves flow and becomes an off-canvas panel
 * behind a toggle (AppShell.vue's `@media (max-width: 768px)` rule and its
 * `.app-shell--preview-mobile` gallery-preview mirror). Equal to
 * `BREAKPOINTS.md` — kept as its own export because call sites already
 * reference it by this name.
 *
 * Exported for anything driven from script rather than CSS alone — a test
 * asserting on the breakpoint, or a future `matchMedia`-based check —
 * rather than each call site re-hardcoding the number.
 */
export const BREAKPOINT_SIDEBAR_COLLAPSE_PX = BREAKPOINTS.md

/**
 * The media query matching "narrower than the named breakpoint", in the one
 * form every script-driven responsive check in the app should use.
 *
 * `max-width` is exclusive of the named width by one pixel, matching how the
 * `@media (max-width: 480px)` rules in CSS have always been written here: at
 * exactly `BREAKPOINTS.sm` the narrow layout still applies, and the wide one
 * starts at 481. Kept as a function so a caller names a breakpoint rather
 * than repeating an off-by-one that is easy to get wrong in one direction and
 * never notice in the other.
 */
export function below(breakpoint: BreakpointName): string {
  return `(max-width: ${BREAKPOINTS[breakpoint]}px)`
}
