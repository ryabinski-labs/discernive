<script setup lang="ts" generic="Row extends Record<string, unknown>">
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue'

import { below, type BreakpointName } from '../styles/breakpoints'

export interface TableColumn {
  key: string
  label: string
  align?: 'left' | 'right' | 'center'
  /**
   * CSS grid track size, e.g. "8rem" or "minmax(8rem, 1.3fr)" — left unset for
   * `minmax(0, 1fr)`.
   *
   * Must be *definite*: a rem/px length, an `fr`, or a `minmax()` of those.
   * Content-based keywords (`max-content`, `min-content`, `auto`, `fit-content`)
   * do not work here, and fail quietly rather than loudly. Each row below is
   * its own `display: grid` — the header is a sibling of the body rows, not
   * their ancestor — so a content-based track is resolved separately per row
   * against that row's own cells. DashboardPage hit this with `max-content` on
   * its actions column: the header row (holding the word "Actions") sized it at
   * 82px, the body rows (holding three controls) at 282px, and every column
   * boundary in the table drifted 68px between the header and the rows under
   * it. Definite sizes resolve identically in every row, which is what keeps
   * the columns lined up.
   */
  width?: string
  /**
   * Let this column's text wrap onto more lines instead of being clipped to
   * one with an ellipsis.
   *
   * Cells are single-line by default, which is right for a status, a score, or
   * an identifier — a dense table is scannable because its rows line up. It is
   * wrong for a column whose content *is* the row: the findings table clipped
   * every finding statement it had, so a list whose purpose is to say what is
   * broken said "Promo code silently ignored on che…" in every row, and the
   * severity and dimension beside it were the only fully-legible things on a
   * screen nobody opened to read severities.
   *
   * Opt-in per column rather than on by default, because turning it on
   * globally would let a long identifier reflow a row to four lines and
   * destroy the alignment that makes the rest of the table worth having.
   */
  wrap?: boolean
}

// The one dense-table primitive: sticky header, hairline rows, and a roving
// active row driven by the keyboard (interface standard — every interactive
// primitive is keyboard-reachable). The table itself owns focus (a single
// tabbable container, not one tab stop per row) and moves an `.is-active`
// row with:
//   ArrowDown / j — next row        ArrowUp / k — previous row
//   Enter / Space  — activate the active row (emits `activate`)
// This is the same "container manages focus programmatically" pattern
// main.css documents for custom-role elements that can't rely on the
// browser's native :focus-visible ring alone.
const props = withDefaults(
  defineProps<{
    columns: TableColumn[]
    rows: Row[]
    rowKey: (row: Row, index: number) => string
    ariaLabel: string
    /** Controlled active row key (v-model:activeKey). Falls back to internal
     *  state when omitted. */
    activeKey?: string
    /** Forces the active row to render even without container focus, for the
     *  /_design gallery to show the selected state statically. */
    forceActive?: boolean
    /**
     * Stack this table into one card per row at and below the named
     * breakpoint: the sticky header hides, each row becomes a column of
     * label/value pairs (label from `column.label`, skipped for the
     * first/primary column since its value already reads as the row's title),
     * and cell text wraps instead of clipping. Omit it and the table is a
     * grid at every width, which is right for a table whose tracks are narrow
     * enough to always fit.
     *
     * Pick the breakpoint from where the declared tracks stop fitting the
     * *container*, not the viewport — AppShell's sidebar is 14rem of the
     * viewport at 769px and up, and only leaves flow at 768px and below, so
     * the container jumps ~224px narrower going from 768px to 769px. The
     * dashboard table measured 696px of definite tracks against a 526px
     * container at a 800px viewport: a table can fit at 768px, break at
     * 800px, and fit again at 1000px. Measure both sides of 768px before
     * choosing a value here.
     *
     * Driven by `matchMedia` rather than a CSS `@media` block. Three reasons:
     * a media query cannot be parameterised per call site without repeating
     * the whole stacking rule set once per breakpoint; the breakpoint then
     * comes from `styles/breakpoints.ts` instead of a fourth hard-coded
     * literal; and the stacked state becomes assertable in a unit test, which
     * it never was before (vite.config.ts sets `test.css: false`, so jsdom
     * cannot see a media query at all and the old prop's only coverage was
     * that it rendered some extra markup).
     */
    stackBelow?: BreakpointName | null
  }>(),
  { activeKey: undefined, forceActive: false, stackBelow: null },
)

const emit = defineEmits<{
  'update:activeKey': [key: string]
  activate: [row: Row, index: number]
}>()

const internalActiveKey = ref<string | undefined>(
  props.activeKey ?? (props.rows[0] ? props.rowKey(props.rows[0], 0) : undefined),
)
const hasFocus = ref(false)
// Stable id prefix for row elements — generated once, independent of
// `ariaLabel`'s text, so a label containing spaces or punctuation never
// produces an invalid element id (see aria-activedescendant below).
const uid = useId()

// Whether the table is currently rendering as a stack of cards (see
// `stackBelow`). Evaluated synchronously here, before the first paint, so a
// narrow viewport never shows one frame of the overflowing grid.
const isStacked = ref(false)
let query: MediaQueryList | null = null
function onQueryChange(event: MediaQueryListEvent) {
  isStacked.value = event.matches
}
function unwatchQuery() {
  query?.removeEventListener('change', onQueryChange)
  query = null
}
watch(
  () => props.stackBelow,
  (breakpoint) => {
    unwatchQuery()
    // No matchMedia in a non-DOM environment; a table that never stacks is
    // the safe reading, since the grid is what every call site declares.
    if (!breakpoint || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      isStacked.value = false
      return
    }
    query = window.matchMedia(below(breakpoint))
    isStacked.value = query.matches
    query.addEventListener('change', onQueryChange)
  },
  { immediate: true },
)
onBeforeUnmount(unwatchQuery)

// The label/value markup is keyed on *can* stack, not *is* stacked, so
// resizing past the breakpoint only swaps a class and never rebuilds the
// row's DOM under the user.
const canStack = computed(() => props.stackBelow !== null && props.stackBelow !== undefined)

watch(
  () => props.activeKey,
  (next) => {
    if (next !== undefined) internalActiveKey.value = next
  },
)

const activeIndex = computed(() => {
  const key = props.activeKey ?? internalActiveKey.value
  const index = props.rows.findIndex((row, i) => props.rowKey(row, i) === key)
  return index === -1 ? 0 : index
})

function setActive(index: number) {
  const clamped = Math.max(0, Math.min(props.rows.length - 1, index))
  const row = props.rows[clamped]
  if (!row) return
  const key = props.rowKey(row, clamped)
  internalActiveKey.value = key
  emit('update:activeKey', key)
}

function onKeydown(event: KeyboardEvent) {
  if (props.rows.length === 0) return
  switch (event.key) {
    case 'ArrowDown':
    case 'j':
      event.preventDefault()
      setActive(activeIndex.value + 1)
      break
    case 'ArrowUp':
    case 'k':
      event.preventDefault()
      setActive(activeIndex.value - 1)
      break
    case 'Enter':
    case ' ': {
      event.preventDefault()
      const row = props.rows[activeIndex.value]
      if (row) emit('activate', row, activeIndex.value)
      break
    }
    default:
      break
  }
}

function onRowClick(row: Row, index: number) {
  setActive(index)
  emit('activate', row, index)
}

const gridTemplate = computed(() => props.columns.map((column) => column.width ?? 'minmax(0, 1fr)').join(' '))
</script>

<template>
  <div class="app-table" :class="{ 'app-table--stacked': isStacked }">
    <div
      class="app-table__scroll"
      role="grid"
      :aria-label="ariaLabel"
      :aria-activedescendant="rows.length ? `app-table-${uid}-row-${activeIndex}` : undefined"
      tabindex="0"
      @keydown="onKeydown"
      @focus="hasFocus = true"
      @blur="hasFocus = false"
    >
      <div
        class="app-table__row app-table__row--head"
        role="row"
        :style="{ gridTemplateColumns: gridTemplate }"
      >
        <div
          v-for="column in columns"
          :key="column.key"
          class="app-table__cell app-table__cell--head"
          :class="`app-table__cell--${column.align ?? 'left'}`"
          role="columnheader"
        >
          {{ column.label }}
        </div>
      </div>

      <div
        v-for="(row, index) in rows"
        :id="`app-table-${uid}-row-${index}`"
        :key="rowKey(row, index)"
        class="app-table__row"
        role="row"
        :class="{ 'app-table__row--active': (hasFocus || forceActive) && index === activeIndex }"
        :aria-selected="index === activeIndex"
        :style="{ gridTemplateColumns: gridTemplate }"
        @click="onRowClick(row, index)"
      >
        <div
          v-for="(column, columnIndex) in columns"
          :key="column.key"
          class="app-table__cell"
          :class="[
            `app-table__cell--${column.align ?? 'left'}`,
            { 'app-table__cell--primary': canStack && columnIndex === 0 },
            { 'app-table__cell--wrap': column.wrap },
          ]"
          role="gridcell"
        >
          <!-- Stackable tables only (stackBelow prop — see its doc comment):
               a visible label ahead of the value, skipped for the
               primary/first column since its value already reads as the
               row's title (e.g. no "Project: Foo"), plus a value wrapper so
               the label/value pair can lay out as a row once stacked. Every
               AppTable that omits stackBelow keeps the original unwrapped
               slot — zero markup change, zero rendering risk. -->
          <template v-if="canStack">
            <span v-if="columnIndex !== 0" class="app-table__cell-label">{{ column.label }}</span>
            <span class="app-table__cell-value">
              <slot :name="`cell-${column.key}`" :row="row" :index="index">
                {{ row[column.key] }}
              </slot>
            </span>
          </template>
          <slot v-else :name="`cell-${column.key}`" :row="row" :index="index">
            {{ row[column.key] }}
          </slot>
        </div>
      </div>

      <div v-if="rows.length === 0" class="app-table__empty" role="row">
        <slot name="empty">No rows to show.</slot>
      </div>
    </div>
  </div>
</template>

<style scoped>
.app-table {
  border: var(--border-hairline);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
  overflow: hidden;
}

.app-table__scroll:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

/* No max-height, deliberately.
 *
 * This used to cap at 22rem and scroll inside itself, which cost two things
 * and bought none. A run enumerating 14 capabilities rendered 10 of them into
 * a 352px box against 480px of content; the heading said "Capabilities (14)"
 * and the list showed ten, with nothing on screen reconciling the two —
 * macOS and iOS hide overlay scrollbars until something is already scrolling,
 * so the remaining four were not merely below the fold but unadvertised. The
 * same box on touch is a scroll trap: a drag started over the table moves the
 * table, and once it hits its end the gesture is spent rather than handed to
 * the page.
 *
 * Nothing here needed pinning. A scroll region inside a scrolling page earns
 * its keep when the surrounding content must stay put — a side panel, a
 * toolbar — and this is a plain page section, so the page's own scrollbar is
 * the honest and already-familiar control. The sticky header below is what
 * actually makes a long table readable, and it still applies.
 *
 * CapabilityMapPage.vue reached the same conclusion for its own table below
 * 480px (`max-height: none`) before this did; this simply stops making the
 * exception conditional on viewport width, because the reasoning never was.
 */
.app-table__scroll {
  overflow-x: auto;
}

.app-table__row {
  display: grid;
  align-items: center;
  min-height: var(--row-height-dense);
  border-bottom: var(--border-hairline);
}

.app-table__row:last-child {
  border-bottom: none;
}

.app-table__row--head {
  position: sticky;
  top: 0;
  z-index: var(--z-sticky);
  background: var(--color-surface-sunken);
  border-bottom: var(--border-hairline-strong);
}

.app-table__row--active {
  background: var(--color-accent-wash);
  box-shadow: var(--focus-ring-inset);
  border-radius: var(--radius-sm);
}

.app-table__row:not(.app-table__row--head):not(.app-table__row--active):hover {
  background: var(--color-surface-sunken);
}

.app-table__cell {
  padding: 0 var(--space-3);
  font-size: var(--text-sm);
  color: var(--color-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* Paired with min-height rather than height on the row, so a wrapped cell
 * grows its row instead of overflowing it. `align-items: start` keeps a
 * three-line statement's first line level with the badge beside it — centring
 * it would leave the severity floating in the middle of the row with nothing
 * at its baseline. */
.app-table__cell--wrap {
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  overflow-wrap: anywhere;
  align-self: center;
  padding-top: var(--space-2);
  padding-bottom: var(--space-2);
}

.app-table__cell--head {
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  color: var(--color-text-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.app-table__cell--right {
  text-align: right;
}

.app-table__cell--center {
  text-align: center;
}

.app-table__empty {
  padding: var(--space-6) var(--space-4);
  text-align: center;
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}

/* --- Stacked rows (stackBelow prop) --------------------------------------
   Written once and gated on a class rather than repeated inside one @media
   block per breakpoint — `.app-table--stacked` is applied from matchMedia in
   script (see stackBelow's doc comment), which is what lets each call site
   pick its own width without duplicating any of this.

   Above its breakpoint a stackable table renders byte-identical to the
   default grid: the label stays `display: none` and the value wrapper stays
   `display: contents` (transparent to layout — same as no wrapper at all).
   A table that omits stackBelow never gets the class and is untouched by
   every rule below. */

.app-table__cell-label {
  display: none;
}

.app-table__cell-value {
  display: contents;
}

.app-table--stacked .app-table__row--head {
  display: none;
}

.app-table--stacked .app-table__row:not(.app-table__row--head) {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  min-height: 0;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
}

.app-table--stacked .app-table__cell {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-1) var(--space-3);
  padding: 0;
  white-space: normal;
  overflow: visible;
  text-overflow: unset;
  text-align: left;
}

.app-table--stacked .app-table__cell--primary {
  justify-content: flex-start;
}

/* `--wrap` sets `align-self: center` to hold a multi-line statement's first
 * line level with the badge beside it. That is a *vertical* instruction only
 * while the row is a grid; a stacked row is `flex-direction: column`, so the
 * cross axis is horizontal and the very same declaration centres the cell and
 * shrinks it to its content. It showed up on the findings list as one card in
 * four whose title sat indented 9px with a ragged right edge — precisely the
 * cards whose statement was short enough to fit one line, which is why it read
 * as an inconsistency rather than as a rule. */
.app-table--stacked .app-table__cell--wrap {
  align-self: stretch;
}

.app-table--stacked .app-table__cell-label {
  display: block;
  flex: none;
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  color: var(--color-text-faint);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.app-table--stacked .app-table__cell-value {
  display: block;
  flex: 1 1 auto;
  min-width: 0;
  text-align: right;
  /* `anywhere`, not the default `normal`. A stacked cell drops the grid's
   * `overflow: hidden` + ellipsis, so there is nothing left to stop a value
   * with no space in it from setting the row's width — and the values this
   * product shows are mostly of that shape: repo paths, base URLs, capability
   * keys, run ids. One project named with a 120-character unbroken string made
   * its row 1119px wide inside a 356px card and pushed every other row
   * sideways with it, behind an overlay scrollbar macOS does not draw until
   * you are already scrolling. */
  overflow-wrap: anywhere;
}

.app-table--stacked .app-table__cell--primary .app-table__cell-value {
  text-align: left;
}
</style>
