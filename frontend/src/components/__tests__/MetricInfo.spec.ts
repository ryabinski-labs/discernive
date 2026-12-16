import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import MetricInfo from '../MetricInfo.vue'
import { GLOSSARY } from '../../utils/glossary'

// The decoder affordance beside a metric label. The point of the component is
// that the explanation is reachable — by keyboard, on a phone, and by a
// screen reader — so those are what the tests are about, not the styling.
describe('MetricInfo', () => {
  it('is a real focusable control, not a title attribute', () => {
    const wrapper = mount(MetricInfo, { props: { metric: 'coverage' } })

    const trigger = wrapper.find('button')
    expect(trigger.exists()).toBe(true)
    expect(trigger.attributes('type')).toBe('button')
    // A `title` is invisible to touch and announced inconsistently; a
    // hover-only popover is unreachable by keyboard entirely.
    expect(wrapper.attributes('title')).toBeUndefined()
  })

  it('starts closed and opens on activation', async () => {
    const wrapper = mount(MetricInfo, { props: { metric: 'coverage' } })

    expect(wrapper.find('.metric-info__panel').exists()).toBe(false)
    expect(wrapper.find('button').attributes('aria-expanded')).toBe('false')

    await wrapper.find('button').trigger('click')

    expect(wrapper.find('.metric-info__panel').exists()).toBe(true)
    expect(wrapper.find('button').attributes('aria-expanded')).toBe('true')
  })

  // Both halves matter, and the second is the one a reader actually needs:
  // "what it means" without "what you do about it" is a definition, not help.
  it('carries both the definition and the action', async () => {
    const wrapper = mount(MetricInfo, { props: { metric: 'coverage' } })
    await wrapper.find('button').trigger('click')

    expect(wrapper.text()).toContain(GLOSSARY.coverage.what)
    expect(wrapper.text()).toContain(GLOSSARY.coverage.action)
  })

  it('closes on Escape', async () => {
    const wrapper = mount(MetricInfo, { props: { metric: 'recall' } })
    await wrapper.find('button').trigger('click')
    expect(wrapper.find('.metric-info__panel').exists()).toBe(true)

    await wrapper.find('.metric-info').trigger('keydown', { key: 'Escape' })

    expect(wrapper.find('.metric-info__panel').exists()).toBe(false)
  })

  it('names the term it explains, so an icon-only control is not an unlabelled one', () => {
    const wrapper = mount(MetricInfo, { props: { metric: 'recall' } })
    expect(wrapper.find('button').attributes('aria-label')).toContain(GLOSSARY.recall.term)
  })

  it('lets a caller override the announced name for a label that differs on screen', () => {
    const wrapper = mount(MetricInfo, { props: { metric: 'not_measured', label: 'Not measured' } })
    expect(wrapper.find('button').attributes('aria-label')).toBe('What Not measured means')
  })

  it('associates the panel with its trigger', async () => {
    const wrapper = mount(MetricInfo, { props: { metric: 'budget' } })
    await wrapper.find('button').trigger('click')

    const controls = wrapper.find('button').attributes('aria-controls')
    expect(controls).toBeTruthy()
    expect(wrapper.find('.metric-info__panel').attributes('id')).toBe(controls)
  })

  // A term with no `action` line would ship a control that opens onto half an
  // answer. Cheap to assert once here rather than per call site.
  it('has both lines for every term in the glossary', () => {
    for (const [key, entry] of Object.entries(GLOSSARY)) {
      expect(entry.term, key).toBeTruthy()
      expect(entry.what, key).toBeTruthy()
      expect(entry.action, key).toBeTruthy()
    }
  })
})
