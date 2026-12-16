# 0016 — The "Calibration" design system replaces the light-only Linear-like direction

## Status

Accepted. Operator-directed.

## Context

`docs/CONVENTIONS.md` § UI rules fixed the interface direction as:

> Linear-like: dense rows, restrained neutral palette with one sharp accent,
> small confident type, keyboard-first navigation, measurement-instrument tone.
> **Light theme only; no dark mode.** `frontend-design` pushes for divergent
> aesthetics — this direction overrides it, and every screen must look like the
> same product.

That rule was mirrored in `frontend/README-design.md`, in `tokens.css`'s header,
and enforced by `src/styles/__tests__/light-theme-only.spec.ts`. It was a
deliberate decision, and it was reversed deliberately: the operator asked for a
full visual reset and, when shown the convention that forbade one, chose to
override it rather than work inside it.

A visual QA pass over all 12 routes at six widths (91 screenshots, recorded in
`.qa-evidence/`) found the app technically clean — **0 console errors, 0 page
errors, 0 horizontal overflow** — so nothing here is a rescue job. What it did
find was that the weaknesses were in hierarchy and information design, not in
the palette:

- The score — the entire output of a run — rendered at `--text-xl` (24px), the
  same size as a section heading, because the type scale stopped there.
- The Capability Map's primary column collapsed to roughly one word per line
  (see "Consequences" below), making the column that says *what a capability
  is* the least readable thing on the page.
- A solid fail-red `Remove` button repeated on all eleven capability rows,
  making the destructive action the most visually dominant element on a page
  whose subject is the capabilities.

## Decision

Adopt **"Calibration"**: Discernive issues verdicts backed by reproducible
evidence, so the interface reads as a precision instrument's readout and the
certificate it prints. Dark is the working surface; light is the report. Both
are first-class.

1. **Dark mode is now supported**, as a three-state contract (`system` /
   `light` / `dark`) defined once in `tokens.css` and reachable from a control
   in `AppShell`. `system` removes the `data-theme` attribute rather than
   resolving the OS preference to a literal, so a viewer whose OS flips at
   sunset is not frozen on a stale theme until the next reload.
2. **Three self-hosted variable typefaces** replace the system stack: Archivo
   (display), Public Sans (body), JetBrains Mono (data). Self-hosted and
   bundled by Vite, not linked from a CDN — the original no-webfont rule was
   justified by FOUT and third-party-fetch risk, and bundling addresses both
   without giving up the typography.
3. **The type scale grows from six steps to nine** — `2xs` (11px) for table
   eyebrows, `2xl` (32px) and `display` (56px) for the score readout.
4. **The interactive accent moves from `#2954ff` to a deep instrument teal.**
   The constraint that decides this value is not taste: the accent must
   collide with none of the five status hues, and the old blue sat close
   enough to `blocked` violet to blur at badge size.
5. **The five status hues, their shape-coding, and the "blocked is not
   failure" invariant are unchanged.** They were well-reasoned, they are
   load-bearing for `CONVENTIONS.md` hard invariant 6, and a visual reset is
   not a reason to relitigate them. They gain dark-theme counterparts,
   re-picked against the dark ground rather than reused — `#1a7f45` on
   `#0d1012` fails contrast.

Every custom-property **name** from the previous system is still defined, so no
component had to change to keep working. Only the values changed, plus the
additions above.

## Consequences

**`light-theme-only.spec.ts` is deleted and replaced by `theme-contract.spec.ts`.**
The old guard's reasoning was never wrong:

> A half-built dark theme is worse than none: the tokens are the single source
> of truth for color, so a rule that redefines a handful of them behind
> `prefers-color-scheme` leaves every component that was styled from the others
> rendering one theme's text on the other theme's ground.

That concern is preserved by inverting the test. It no longer bans a dark
variant; it requires that the dark variant be **complete** — every non-alias
color token defined for light must be redefined in both dark blocks — that
`color-scheme` is declared so native UA chrome follows, and that no component
or page branches on theme itself. It caught a genuine omission on its first
run (`--color-inverse-hover` missing from one of the two dark blocks).

**The Capability Map's grid was fixed as part of this work.** Its six fixed
tracks totalled 51rem (816px) plus gaps, more than the ~730px the table
actually gets inside the shell at a 1280px viewport, and `.capmap__cell` sets
`min-width: 0`, which removed the only floor the sole `fr` track had. The
column absorbed the shortfall by collapsing. The fix is `minmax(18rem, 2.4fr)`
plus trimmed fixed tracks, so the table fits at 1280px and hands overflow to
the `overflow-x: auto` scroller below that — the failure mode the markup was
already built for. This was a pre-existing defect, not one introduced here.

**Risks accepted:**

- Three variable fonts are now bundled: 213 KB of `.woff2` across 11 files in
  `dist/assets`, of which a browser fetches only the unicode-range subsets it
  needs — **~102 KB for a latin-only page** (JetBrains Mono 40 KB, Archivo 35 KB,
  Public Sans 27 KB). That is a real bytes-on-the-wire increase over a system
  stack and it is the cost of the decision above. `font-display` is
  `@fontsource`'s default (`swap`), so text paints immediately in the fallback
  and reflows once — the FOUT the old no-webfont rule was written to avoid,
  now traded knowingly rather than by omission.
- Dark mode doubles the surface every future component must be checked
  against. `theme-contract.spec.ts` catches missing *tokens*; it cannot catch a
  component that uses the wrong token for its surface. Screenshot review in
  both themes is now part of visual QA.
- Reversing this decision means reverting `tokens.css`, this ADR, the
  `CONVENTIONS.md` and `README-design.md` edits, and restoring the old test.
