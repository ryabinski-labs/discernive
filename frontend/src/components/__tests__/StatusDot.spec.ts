import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import StatusDot from '../StatusDot.vue'

// StatusDot exists to make status legible without relying on color: a
// distinct shape per status, plus an accessible name for readers who get
// neither shape nor hue. The shape is bound reactively through :class, so it
// tracks the prop for free — the accessible name is the half that has to be
// asserted, because nothing about a passing visual test would reveal that it
// had gone stale.
describe('StatusDot', () => {
  it.each([
    ['queued', 'Queued'],
    ['running', 'Running'],
    ['completed', 'Completed'],
    ['failed', 'Failed'],
    ['cancelled', 'Cancelled'],
    ['pass', 'Pass'],
    ['warn', 'Warning'],
    ['fail', 'Fail'],
    ['blocked', 'Blocked'],
    ['untested', 'Untested'],
  ] as const)('names %s as "%s"', (status, label) => {
    const wrapper = mount(StatusDot, { props: { status } })
    expect(wrapper.attributes('aria-label')).toBe(label)
  })

  // The regression this file was written for. Every live surface in the
  // product re-binds this prop as a run progresses — the run header goes
  // queued -> running -> completed, each phase chip advances, each capability
  // row is marked as testing reaches it. Reading props once during setup left
  // the aria-label frozen at first render, so a run observed in production
  // showed the running dot while still announcing "Queued", and announced
  // "Untested" for six phases that had visibly moved on.
  it('updates its accessible name when the status changes mid-run', async () => {
    const wrapper = mount(StatusDot, { props: { status: 'queued' } })
    expect(wrapper.attributes('aria-label')).toBe('Queued')

    await wrapper.setProps({ status: 'running' })
    expect(wrapper.attributes('aria-label')).toBe('Running')

    await wrapper.setProps({ status: 'completed' })
    expect(wrapper.attributes('aria-label')).toBe('Completed')
  })

  // The shape channel and the name channel must not disagree — that is the
  // failure mode, not either one alone being wrong.
  it('keeps the shape class and the accessible name on the same status', async () => {
    const wrapper = mount(StatusDot, { props: { status: 'untested' } })

    await wrapper.setProps({ status: 'pass' })

    expect(wrapper.classes()).toContain('status-dot--pass')
    expect(wrapper.attributes('aria-label')).toBe('Pass')
  })

  it('lets an explicit label override the default and still track changes', async () => {
    const wrapper = mount(StatusDot, { props: { status: 'pass', label: 'Pass, 92/100' } })
    expect(wrapper.attributes('aria-label')).toBe('Pass, 92/100')

    await wrapper.setProps({ label: 'Pass, 94/100' })
    expect(wrapper.attributes('aria-label')).toBe('Pass, 94/100')
  })

  it('falls back to the status name when an explicit label is removed', async () => {
    const wrapper = mount(StatusDot, { props: { status: 'blocked', label: 'Blocked by login' } })
    expect(wrapper.attributes('aria-label')).toBe('Blocked by login')

    await wrapper.setProps({ label: undefined })
    expect(wrapper.attributes('aria-label')).toBe('Blocked')
  })
})
