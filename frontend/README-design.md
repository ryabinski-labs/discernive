# Design system

Source of truth: `src/styles/tokens.css`. Everything else — `src/styles/main.css`, every
component in `src/components/`, every page — consumes those custom properties and never a
literal color, spacing or type value. See `/_design` (route `design-gallery`,
`src/pages/DesignGalleryPage.vue`) for every primitive rendered in its default, hover, focus,
disabled and error states.

Direction: **"Calibration"** (`docs/adr/0016-calibration-design-system.md`) — Discernive issues
verdicts backed by reproducible evidence, so the interface reads as a precision instrument's
readout and the certificate it prints. Dense rows, one interactive accent, measurement-instrument
tone, keyboard-first navigation.

**Dark and light are both first-class.** The contract has three states, not two, and it lives in
`tokens.css`:

| State | What is stamped on `<html>` | Which block applies |
|---|---|---|
| `system` (default) | nothing | bare `:root`, then `@media (prefers-color-scheme: dark)` |
| `light` | `data-theme="light"` | bare `:root` — the `:not([data-theme='light'])` guard keeps a dark OS out |
| `dark` | `data-theme="dark"` | `:root[data-theme='dark']` — wins over a light OS |

`system` deliberately *removes* the attribute rather than resolving the OS preference to a literal
value: resolving it would freeze the theme at page-load time, so an OS that flips to dark at
sunset would leave a stale light theme until the next reload. `src/composables/useTheme.ts` owns
this; `initTheme()` runs in `main.ts` before `createApp` so the attribute is present for the first
paint.

Never give a color its only definition inside a media or `[data-theme]` block — a token defined
only there is undefined in the un-stamped default state, which is what most viewers actually get.
`src/styles/__tests__/theme-contract.spec.ts` fails the build if any light color token is missing
from either dark block.

## Tokens

### Color

- Two surfaces (`--color-bg`, `--color-surface`), one sunken surface, two border weights, three
  text steps (`--color-text`, `--color-text-muted`, `--color-text-faint`).
- One accent (`--color-accent` + `-hover` / `-active` / `-contrast` / `-wash`). Never introduce a
  second accent hue. The value is constrained, not chosen by taste: it must collide with none of
  the five status hues below. The previous `#2954ff` sat close enough to `blocked` violet to blur
  at badge size, which is why it is now a deep instrument teal (bright cyan in dark).
- Five status colors, each a distinct hue **and**, in `StatusDot`/`Badge`, a distinct shape, so
  status is never conveyed by color alone: `--color-pass` (circle), `--color-warn` (triangle),
  `--color-fail` (diamond), `--color-blocked` (octagon, violet — never green, never mistaken for
  `pass`), `--color-untested` (hollow ring — "we haven't looked" reads differently from "we
  looked and it's fine"). Each has a `-wash` (background tint) and `-text` (accessible-contrast
  foreground) pair.

### Type scale — exactly nine sizes, nothing outside

| Token           | Size  | For |
| --------------- | ----- | --- |
| `--text-2xs`    | 11px  | table eyebrows, row meta |
| `--text-xs`     | 12px  | |
| `--text-sm`     | 13px  | |
| `--text-base`   | 14px  | body default |
| `--text-md`     | 16px  | |
| `--text-lg`     | 20px  | |
| `--text-xl`     | 24px  | |
| `--text-2xl`    | 32px  | |
| `--text-display`| 56px  | the score readout |

The scale used to stop at 24px, which meant the score — the entire output of a run — rendered at
the same size as a section heading. `2xl` and `display` exist for that readout.

Three self-hosted variable faces, imported once in `main.css` and bundled by Vite (no CDN link, so
no third-party fetch from a page showing a customer's capability map, and no render-blocking
external request):

| Token | Face | For |
|---|---|---|
| `--font-display` | Archivo | headings, and above all the score readout |
| `--font-sans` | Public Sans | body and UI text |
| `--font-mono` | JetBrains Mono | capability keys, endpoints, scoring strategies (`step@1`), `KeyboardHint` |

`main.css` sets `--font-display` on `h1`–`h4` and `--font-mono` (with `tabular-nums`) on
`code`/`kbd`/`samp`/`pre`/`.mono` globally, so a screen never has to reach for a face itself.

### Space scale — strict 4px grid

`--space-0` through `--space-16`, each exactly `N × 4px` (`--space-1` = 4px, `--space-4` = 16px,
`--space-8` = 32px, …). Never write a raw pixel/rem value in a component — compose from this
scale, even for a one-off gap.

### Row height

`--row-height-dense` (32px) is the default for `Table` rows and any dense list; the acceptable
band is `--row-height-min` (28px) to `--row-height-max` (32px). Nothing outside that band.

### Borders, radius, shadow, motion, z-index

One border width (`--border-width`: 1px, hairline everywhere) in three color weights
(`--border-hairline`, `-strong`, `-accent`). Four radii (`sm` 4px → `full`). Three shadow steps.
Two durations (`fast` 120ms, `normal` 180ms) with one easing curve. A named z-index scale
(`--z-dropdown` → `--z-toast`) — never guess a z-index per component.

### Focus ring

`--focus-ring` is the one visible-focus treatment used everywhere: a 2px surface-color "moat"
then a 2px accent ring, applied globally via `:focus-visible` in `main.css`. A custom-role
element that manages its own focus (Table's active row, Select's listbox) applies the same ring
programmatically via a state class instead of relying on the browser default — see
`AppTable.vue`'s `.app-table__row--active` and its comment.

## Primitives (`src/components/`)

`AppWordmark`, `AppButton`, `AppBadge`, `StatusDot`, `TextField`, `SelectField`, `AppCheckbox`,
`AppCard`, `AppTable`, `EmptyState`, `LoadingSkeleton`, `ErrorBanner`, `InlineNotice`, `AppModal`,
`AppToast`, `KeyboardHint`, `AppShell`. Every one is documented and rendered in every relevant
state at `/_design`.

Interactive primitives that need to show `hover` / `focus` without a script driving real
pointer/keyboard events (for the gallery, and for anyone diffing a screenshot) accept a
`forceState="hover" | "focus"` prop that mirrors the real `:hover` / `:focus-visible` CSS rule
1:1. It is documentation-only — never pass it at a real call site.

`AppTable` is the dense-table primitive: sticky header, hairline rows, 28–32px row height. It
owns a single tab stop and moves an active row with the keyboard — `↑`/`↓` or `j`/`k`, `Enter` or
`Space` to activate (emits `activate`). Render a status column via the `#cell-<key>` scoped slot
(usually `AppBadge`), not a plain string, whenever the value is a pass/warn/fail/blocked/untested
judgment.

## Keyboard model

One global keyboard-shortcut registry, decided once, owns every app-wide key — `src/composables/
useShortcuts.ts`. It is installed from `AppShell.vue` (`onMounted`/`onBeforeUnmount`), which every
screen renders through (see `App.vue`), so the model below is live everywhere, including while
signed out on `/login`. A screen that needs a global key calls `registerShortcut()` instead of
attaching its own `window.addEventListener('keydown', …)` — that's how the `?` help overlay
(`ShortcutHelpOverlay.vue`) can render its list straight from the registry (`v-for` over
`useShortcutRegistry()`) rather than a hand-written one that can drift from what's actually wired
up.

| Keys    | Action                | Registry id            |
| ------- | ---------------------- | ----------------------- |
| `g` `o` | Go to overview          | `core.nav.home`         |
| `g` `d` | Go to dashboard         | `core.nav.dashboard`    |
| `n`     | New project             | `core.new-project`      |
| `/`     | Jump to search           | `core.search`           |
| `?`     | Open this shortcut list  | `core.help`             |

- **`g`-then-key** is a chord, not two independent shortcuts: pressing `g` arms a ~1.2s window
  (`CHORD_TIMEOUT_MS` in `useShortcuts.ts`) during which the next key completes the navigation;
  any other key, or the window expiring, cancels it silently. This is the pattern to extend for
  any future `g <letter>` destination — register `{ keys: ['g', '<letter>'] }`, nothing else
  changes.
- **`n`** navigates to `/projects/new` (`{ name: 'new-project' }`).
- **`/`** focuses the first element on the page carrying `data-global-search` — no screen has a
  search field yet, so today it's a no-op; a future one opts in with that one attribute.
- Shortcuts are suppressed while focus is inside an `input`/`textarea`/`select`/
  `contenteditable`, and whenever a modifier (`Ctrl`/`Cmd`/`Alt`) is held — those are left to the
  browser/OS.
- This registry is deliberately global-only. Widget-local keys — `AppTable`'s `↑`/`↓`/`j`/`k`/
  `Enter`, `AppModal`'s `Escape`-to-close — stay owned by that component instance; they don't
  register here.

## Breakpoints

A five-step scale, defined once as `--breakpoint-*` custom properties in `src/styles/tokens.css`
and mirrored as the `BREAKPOINTS` object in `src/styles/breakpoints.ts` for anything driven from
script:

| Name | Value |
|---|---|
| `sm` | `480px` |
| `md` | `768px` |
| `lg` | `1024px` |
| `xl` | `1280px` |
| `2xl` | `1536px` |

**Every screen built after `ui-login` must consume this scale — `BREAKPOINTS` from
`breakpoints.ts`, or the matching `--breakpoint-*` custom property — rather than inventing its own
breakpoint numbers.** CSS media queries can't read a custom property
(`@media (max-width: var(--x))` isn't valid CSS), so a real `@media` rule still has to hard-code
the matching literal; keep it in sync by hand if a value here ever changes.

`md` (`768px`) is the one breakpoint with real behavior wired to it today, also exported as
`BREAKPOINT_SIDEBAR_COLLAPSE_PX` (an alias for `BREAKPOINTS.md`, kept because existing call sites
use that name). Below it, `AppShell`'s sidebar leaves flow and becomes an off-canvas panel behind a
toggle button instead of a permanently-docked 14rem rail eating well over half of a 390px viewport;
at or above it, the sidebar renders as the normal static rail. `AppShell.vue`'s
`@media (max-width: 768px)` rule is the one place this is actually enforced — the identical
`768px` literal is duplicated there, in its `.app-shell--preview-mobile` gallery-preview mirror
(see `/_design`'s "AppShell — responsive" example), in `tokens.css`'s `--breakpoint-sidebar-collapse`
and `--breakpoint-md`, and in `breakpoints.ts`. All must be kept in sync by hand if this value ever
changes.

## The rule

**Screens compose primitives. They do not restyle them.** A screen file may lay primitives out
(flex/grid, gaps from the space scale, a heading) but must not override a primitive's own colors,
borders, radii or type inside a `<style>` block — if a primitive is missing an option a screen
needs (a new `Button` variant, a `Card` density), add the option to the primitive and use it
everywhere, rather than reaching for a one-off class on the call site. This is also why no
component file may contain a literal hex color: every value must trace back to
`src/styles/tokens.css`, so a palette change is one file, not a grep-and-replace.

## Verifying

```bash
cd frontend
npm run type-check   # vue-tsc --noEmit
npm run lint
npm test             # vitest run
npm run dev           # visit /_design at the printed port
```
