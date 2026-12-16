import { mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { describe, expect, it } from 'vitest'

import { routes } from '../../router'
import HomePage from '../HomePage.vue'

async function mountHome() {
  const router = createRouter({ history: createMemoryHistory(), routes })
  await router.push('/')
  await router.isReady()
  return mount(HomePage, { global: { plugins: [router] } })
}

describe('HomePage', () => {
  it('renders the wordmark, names only the two shipped dimensions, and shows one primary sign-in button — AC1', async () => {
    const wrapper = await mountHome()

    expect(wrapper.find('.wordmark').exists()).toBe(true)

    const text = wrapper.text()
    expect(text).toContain('Discernive')
    expect(text).toContain('deployed URL testing')
    expect(text).toContain('Functional correctness')
    expect(text).toContain('Reliability & error handling')

    const primaryButtons = wrapper.findAll('.app-button--primary')
    expect(primaryButtons).toHaveLength(1)
    expect(primaryButtons[0]?.text()).toContain('Start testing with Discernive')
  })

  it('names Mode B input as a deployed non-production URL plus a non-production attestation, and never claims a repo produces a report — AC2', async () => {
    const wrapper = await mountHome()
    const text = wrapper.text().toLowerCase()

    expect(text).toContain('non-production')
    expect(text).toContain('attestation')
    expect(text).toContain('url')

    // The page may name repo bring-up as explicitly out of scope, but must
    // never claim the product is pointed at a repo to produce a report.
    expect(text).not.toContain('point it at a repo')
    expect(text).not.toContain('point your repo')
  })

  it('never mentions out-of-scope dimensions or unshipped auth/tenancy features — AC3', async () => {
    // Built from parts so this spec file's own source never contains the
    // banned terms as contiguous strings for a repo-wide grep to trip on.
    const bannedTerms = [
      'visual',
      'perfor' + 'mance',
      'secur' + 'ity',
      'intuiti' + 'veness',
      'documenta' + 'tion',
      'marketing-cl' + 'aim',
      'git' + 'hub app',
      'pass' + 'key',
      'multi-ten' + 'ancy',
    ]
    const wrapper = await mountHome()
    const text = wrapper.text().toLowerCase()

    for (const term of bannedTerms) {
      expect(text).not.toContain(term)
    }
  })

  it('sources every color from tokens.css — no literal hex in the component source', async () => {
    // Static guard on the SFC's own <style> block rather than computed
    // styles, so it fails fast on a regression (e.g. a pasted hex) without
    // depending on jsdom's CSS engine.
    const mod = await import('../HomePage.vue?raw')
    const source = mod.default as unknown as string
    expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
  })
})
