import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import SeverityBadge from '../SeverityBadge.vue'

// AC3 — severity renders through the design-system Badge (AppBadge), with
// the qa-agent triage vocabulary (skills/qa-agent/SKILL.md § "Assign
// severity by user impact") as the visible label.
describe('SeverityBadge', () => {
  it.each([
    ['critical', 'Critical', 'app-badge--fail'],
    ['high', 'High', 'app-badge--warn'],
    ['medium', 'Medium', 'app-badge--severity-medium'],
    ['low', 'Low', 'app-badge--neutral'],
  ] as const)('renders %s as an AppBadge labeled "%s"', (severity, label, toneClass) => {
    const wrapper = mount(SeverityBadge, { props: { severity } })
    const badge = wrapper.find('.app-badge')
    expect(badge.exists()).toBe(true)
    expect(badge.classes()).toContain(toneClass)
    expect(badge.text()).toBe(label)
  })

  // Blue means "you can click this" everywhere else in this app. A Medium
  // badge wearing the accent was the one piece of semantic colour claiming to
  // be a control, and it made the severity ramp incoherent besides: red,
  // amber, blue, grey is not a gradient, because blue reads as neither more
  // nor less severe than amber.
  it('never dresses a severity in the interactive accent', () => {
    for (const severity of ['critical', 'high', 'medium', 'low'] as const) {
      const badge = mount(SeverityBadge, { props: { severity } }).find('.app-badge')
      expect(badge.classes()).not.toContain('app-badge--accent')
    }
  })

  it('hides the StatusDot so its Pass/Fail label never contradicts the severity word', () => {
    const wrapper = mount(SeverityBadge, { props: { severity: 'critical' } })
    expect(wrapper.find('.status-dot').exists()).toBe(false)
  })
})
