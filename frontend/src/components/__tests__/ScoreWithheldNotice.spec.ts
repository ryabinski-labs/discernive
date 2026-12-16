import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import ScoreWithheldNotice from '../ScoreWithheldNotice.vue'
import { SCORE_WITHHELD_REASON } from '../../utils/runMode'

// score-integrity-run-mode (FR-6.6) — the shared "why no score" surface
// ReportPage.vue (inside Score Integrity) and DashboardPage.vue (in place
// of a run row's ScoreSurface) both render for a run with no valid
// disclosed run mode.
describe('ScoreWithheldNotice', () => {
  it('renders a "Score withheld" title and the shared explanation, never a raw score/coverage/recall number', () => {
    const wrapper = mount(ScoreWithheldNotice)

    expect(wrapper.find('.score-withheld-notice').exists()).toBe(true)
    expect(wrapper.text()).toContain('Score withheld')
    expect(wrapper.text()).toContain(SCORE_WITHHELD_REASON)
  })

  it('exposes an accessible status role rather than a silent visual-only notice', () => {
    const wrapper = mount(ScoreWithheldNotice)
    expect(wrapper.attributes('role')).toBe('status')
  })
})
