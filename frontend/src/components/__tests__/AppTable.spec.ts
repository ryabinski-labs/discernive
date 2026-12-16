import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { describe, expect, it } from 'vitest'

import { setViewportWidth } from '../../test/setup'
import AppTable, { type TableColumn } from '../AppTable.vue'

interface Row extends Record<string, unknown> {
  id: string
  name: string
  status: string
}

const columns: TableColumn[] = [
  { key: 'name', label: 'Name' },
  { key: 'status', label: 'Status', width: '8rem' },
]

const rows: Row[] = [
  { id: 'a', name: 'Alpha', status: 'Tested' },
  { id: 'b', name: 'Beta', status: 'Partial' },
]

describe('AppTable', () => {
  // stackBelow is opt-in: a table that omits it is a grid at every width and
  // must render exactly as it always has.
  it('renders the original unwrapped slot markup with no stackBelow prop', () => {
    setViewportWidth(320)
    const wrapper = mount(AppTable, {
      props: { columns, rows, rowKey: (row: Record<string, unknown>) => (row as Row).id, ariaLabel: 'Rows' },
    })

    expect(wrapper.classes()).not.toContain('app-table--stacked')
    expect(wrapper.find('.app-table__cell-label').exists()).toBe(false)
    expect(wrapper.find('.app-table__cell-value').exists()).toBe(false)
    expect(wrapper.text()).toContain('Alpha')
    expect(wrapper.text()).toContain('Tested')
  })

  it('renders per-cell labels, skipping the primary column, on a stackable table', () => {
    const wrapper = mount(AppTable, {
      props: {
        columns,
        rows,
        rowKey: (row: Record<string, unknown>) => (row as Row).id,
        ariaLabel: 'Rows',
        stackBelow: 'sm',
      },
    })

    const firstRow = wrapper.findAll('.app-table__row:not(.app-table__row--head)')[0]!
    const cells = firstRow.findAll('.app-table__cell')
    // Primary (first) column gets no visible label — its value is the row's title.
    expect(cells[0]!.find('.app-table__cell-label').exists()).toBe(false)
    expect(cells[0]!.classes()).toContain('app-table__cell--primary')
    // Every other column carries its column.label ahead of the value.
    expect(cells[1]!.find('.app-table__cell-label').text()).toBe('Status')
    expect(firstRow.text()).toContain('Alpha')
    expect(firstRow.text()).toContain('Tested')
  })
})

// The behavior these guard is why stacking is class-driven from matchMedia
// rather than written as a CSS @media block: vite.config.ts sets
// `test.css: false`, so a media query is invisible here and the previous
// implementation's actual layout switch had no coverage at all.
describe('stacking at a per-call-site breakpoint', () => {
  function mountAt(width: number, stackBelow: 'sm' | 'md' | 'lg') {
    setViewportWidth(width)
    return mount(AppTable, {
      props: {
        columns,
        rows,
        rowKey: (row: Record<string, unknown>) => (row as Row).id,
        ariaLabel: 'Rows',
        stackBelow,
      },
    })
  }

  it('stacks at and below its breakpoint, and not one pixel above it', () => {
    // Inclusive of the named width, matching how every @media (max-width: N)
    // rule in this codebase has always been written.
    expect(mountAt(480, 'sm').classes()).toContain('app-table--stacked')
    expect(mountAt(481, 'sm').classes()).not.toContain('app-table--stacked')
  })

  it('lets each call site choose its own width', () => {
    // The dashboard's four tracks sum to 696px and its container is only
    // 526px at an 800px viewport (AppShell's sidebar takes 14rem from 769px
    // up), so it stacks at `lg` where the report's capability table, whose
    // tracks fit, stays a grid down to `sm`.
    expect(mountAt(800, 'lg').classes()).toContain('app-table--stacked')
    expect(mountAt(800, 'sm').classes()).not.toContain('app-table--stacked')
  })

  it('follows a resize across the breakpoint in both directions', async () => {
    const wrapper = mountAt(1280, 'lg')
    expect(wrapper.classes()).not.toContain('app-table--stacked')

    setViewportWidth(900)
    await nextTick()
    expect(wrapper.classes()).toContain('app-table--stacked')

    setViewportWidth(1280)
    await nextTick()
    expect(wrapper.classes()).not.toContain('app-table--stacked')
  })

  it('keeps the row markup identical on both sides of the breakpoint', async () => {
    // The label/value wrappers are keyed on *can* stack, not *is* stacked, so
    // crossing the breakpoint swaps one class instead of rebuilding every row
    // under a user who is mid-scroll.
    const wrapper = mountAt(1280, 'lg')
    const wide = wrapper.findAll('.app-table__cell-label').map((cell) => cell.text())

    setViewportWidth(600)
    await nextTick()

    expect(wrapper.findAll('.app-table__cell-label').map((cell) => cell.text())).toEqual(wide)
    expect(wide).toEqual(['Status', 'Status'])
  })

  it('stays a grid when the environment has no matchMedia', () => {
    // Not hypothetical: jsdom ships none, and this component would otherwise
    // throw on mount in any consumer that renders it outside a browser.
    const original = window.matchMedia
    // @ts-expect-error — deliberately removing it for this assertion.
    delete window.matchMedia
    try {
      expect(mountAt(320, 'lg').classes()).not.toContain('app-table--stacked')
    } finally {
      window.matchMedia = original
    }
  })
})

// A dense table is scannable because its rows line up, so cells are one line
// by default. That is wrong for the column whose content *is* the row: the
// findings table clipped every finding statement it had, and a list whose
// purpose is to say what is broken read "Promo code silently ignored on che…"
// in every row.
describe('a column whose content is the row', () => {
  const rows = [
    { id: '1', title: 'A finding statement long enough to need more than one line to state', n: '3' },
  ]

  it('marks only the columns that asked to wrap', () => {
    const wrapper = mount(AppTable, {
      props: {
        ariaLabel: 'Findings',
        columns: [
          { key: 'title', label: 'Finding', wrap: true },
          { key: 'n', label: 'Count' },
        ],
        rows,
        rowKey: (row: Record<string, unknown>) => String(row.id),
      },
    })

    const cells = wrapper.findAll('.app-table__row:not(.app-table__row--head) .app-table__cell')
    expect(cells[0]?.classes()).toContain('app-table__cell--wrap')
    // The count beside it stays single-line: turning wrapping on everywhere
    // would let one long identifier reflow a row and destroy the alignment
    // that makes the rest of the table worth having.
    expect(cells[1]?.classes()).not.toContain('app-table__cell--wrap')
  })

  it('renders the whole statement, not a prefix', () => {
    const wrapper = mount(AppTable, {
      props: {
        ariaLabel: 'Findings',
        columns: [{ key: 'title', label: 'Finding', wrap: true }],
        rows,
        rowKey: (row: Record<string, unknown>) => String(row.id),
      },
    })

    // The clipping was CSS, so this cannot catch it directly (vite.config.ts
    // sets test.css: false). What it does hold is that nothing truncates the
    // text on the way in — a future "helpful" ellipsis in script would fail
    // here rather than silently shipping.
    expect(wrapper.text()).toContain('long enough to need more than one line to state')
  })
})
