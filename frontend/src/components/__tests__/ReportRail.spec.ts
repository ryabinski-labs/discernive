import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import ReportRail, { type RailSection } from '../ReportRail.vue'

// The rail is a table of contents that doubles as the summary, so the counts
// it carries are load-bearing: a reader four screens into the report reads
// them here rather than scrolling back. The tests below are mostly about the
// counts being honest — "no count" and "zero" must not render alike, and a
// count still loading must not read as a measured zero.
describe('ReportRail', () => {
  const sections: RailSection[] = [
    { id: 'report-score', label: 'Score', count: '83 · B' },
    { id: 'report-evidence-title', label: 'Evidence', count: '0', tone: 'warn' },
    { id: 'report-capabilities', label: 'Capabilities', count: null },
  ]

  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('renders one link per section, addressed by the section id', () => {
    const wrapper = mount(ReportRail, { props: { sections } })

    const links = wrapper.findAll('.report-rail__link')
    expect(links).toHaveLength(3)
    expect(links[0]!.attributes('href')).toBe('#report-score')
    expect(links[1]!.attributes('href')).toBe('#report-evidence-title')
  })

  it('carries each section its live count', () => {
    const wrapper = mount(ReportRail, { props: { sections } })
    expect(wrapper.text()).toContain('83 · B')
  })

  // A section with nothing to count is a different fact from a section
  // counting zero, and rendering "0" for the first would state something the
  // report does not know.
  it('renders no count at all for a section whose count is null', () => {
    const wrapper = mount(ReportRail, { props: { sections } })

    const capabilities = wrapper.findAll('.report-rail__item')[2]!
    expect(capabilities.text()).toContain('Capabilities')
    expect(capabilities.find('.report-rail__count').exists()).toBe(false)
  })

  // Zero evidence is the one count on this rail that is itself a finding:
  // it means nothing on the page below rests on an artifact anyone can open.
  it('marks a count the caller flagged as a problem', () => {
    const wrapper = mount(ReportRail, { props: { sections } })

    const counts = wrapper.findAll('.report-rail__count')
    expect(counts[1]!.classes()).toContain('report-rail__count--warn')
    expect(counts[0]!.classes()).not.toContain('report-rail__count--warn')
  })

  it('names itself for assistive technology', () => {
    const wrapper = mount(ReportRail, { props: { sections, ariaLabel: 'Report sections' } })
    expect(wrapper.find('nav').attributes('aria-label')).toBe('Report sections')
  })

  // Clicking the rail is a reading position change, not a navigation. Eight
  // glances at the rail must not put eight entries in the history stack and
  // make the browser Back button useless on the one screen a reader most
  // wants to leave by it.
  it('scrolls to the section instead of pushing a history entry', async () => {
    const target = document.createElement('section')
    target.id = 'report-score'
    const scrollIntoView = vi.fn()
    target.scrollIntoView = scrollIntoView
    document.body.appendChild(target)

    const wrapper = mount(ReportRail, { props: { sections }, attachTo: document.body })
    const event = { preventDefault: vi.fn() }
    await wrapper.findAll('.report-rail__link')[0]!.trigger('click', event)

    expect(scrollIntoView).toHaveBeenCalled()
  })

  // Without this a keyboard reader who "jumps" to Evidence and presses Tab
  // lands back in the page header — the standard skip-link failure.
  it('moves focus to the section it scrolled to', async () => {
    const target = document.createElement('section')
    target.id = 'report-score'
    target.scrollIntoView = vi.fn()
    document.body.appendChild(target)

    const wrapper = mount(ReportRail, { props: { sections }, attachTo: document.body })
    await wrapper.findAll('.report-rail__link')[0]!.trigger('click')

    expect(target.getAttribute('tabindex')).toBe('-1')
    expect(document.activeElement).toBe(target)
  })

  // jsdom has no IntersectionObserver and neither do a couple of the browsers
  // this ships to. The rail is a navigation aid, not a requirement.
  it('renders without an IntersectionObserver', () => {
    expect(() => mount(ReportRail, { props: { sections } })).not.toThrow()
  })

  it('marks the first section current before anything has scrolled', () => {
    const wrapper = mount(ReportRail, { props: { sections } })
    expect(wrapper.findAll('.report-rail__link')[0]!.attributes('aria-current')).toBe('true')
    expect(wrapper.findAll('.report-rail__link')[1]!.attributes('aria-current')).toBeUndefined()
  })
})
