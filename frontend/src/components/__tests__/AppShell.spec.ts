import { mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { routes } from '../../router'
import { useShortcutRegistry } from '../../composables/useShortcuts'
import { setTheme } from '../../composables/useTheme'
import AppShell from '../AppShell.vue'
import ShortcutHelpOverlay from '../ShortcutHelpOverlay.vue'

async function mountShell() {
  const router = createRouter({ history: createMemoryHistory(), routes })
  await router.push('/')
  await router.isReady()
  return mount(AppShell, { global: { plugins: [router] } })
}

describe('AppShell — responsive sidebar toggle (AC5)', () => {
  let wrapper: Awaited<ReturnType<typeof mountShell>>

  beforeEach(async () => {
    wrapper = await mountShell()
  })
  afterEach(() => {
    wrapper.unmount()
  })

  it('renders a nav toggle, closed by default, that opens/closes the sidebar', async () => {
    const toggle = wrapper.find('.app-shell__nav-toggle')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(wrapper.classes()).not.toContain('app-shell--nav-open')

    await toggle.trigger('click')
    expect(wrapper.find('.app-shell').classes()).toContain('app-shell--nav-open')
    expect(wrapper.find('.app-shell__nav-toggle').exists()).toBe(false)

    await wrapper.find('.app-shell__nav-close').trigger('click')
    expect(wrapper.find('.app-shell').classes()).not.toContain('app-shell--nav-open')
    expect(wrapper.find('.app-shell__nav-toggle').attributes('aria-expanded')).toBe('false')
  })

  it('closes on Escape and on backdrop click', async () => {
    await wrapper.find('.app-shell__nav-toggle').trigger('click')
    expect(wrapper.find('.app-shell').classes()).toContain('app-shell--nav-open')

    await wrapper.find('aside').trigger('keydown.esc')
    expect(wrapper.find('.app-shell').classes()).not.toContain('app-shell--nav-open')

    await wrapper.find('.app-shell__nav-toggle').trigger('click')
    await wrapper.find('.app-shell__backdrop').trigger('click')
    expect(wrapper.find('.app-shell').classes()).not.toContain('app-shell--nav-open')
  })

  it('provides a visible drawer close control while mobile navigation is open', async () => {
    await wrapper.find('.app-shell__nav-toggle').trigger('click')

    const close = wrapper.find('.app-shell__nav-close')
    expect(close.exists()).toBe(true)
    expect(close.attributes('aria-label')).toBe('Close navigation')
    expect(wrapper.find('.app-shell__nav-toggle').exists()).toBe(false)

    await close.trigger('click')
    expect(wrapper.find('.app-shell').classes()).not.toContain('app-shell--nav-open')
  })

  it('applies the preview-mobile class only when previewMobileNav is set (gallery documentation)', async () => {
    expect(wrapper.find('.app-shell').classes()).not.toContain('app-shell--preview-mobile')

    const previewWrapper = mount(AppShell, {
      props: { previewMobileNav: true },
      global: {
        plugins: [(await import('vue-router')).createRouter({ history: createMemoryHistory(), routes })],
      },
    })
    expect(previewWrapper.find('.app-shell').classes()).toContain('app-shell--preview-mobile')
    previewWrapper.unmount()
  })
})

describe('AppShell — global shortcut model wiring', () => {
  it('installs the core shortcut registry while mounted and tears it down on unmount', async () => {
    const before = useShortcutRegistry().value.map((s) => s.id)
    expect(before).not.toContain('core.help')

    const wrapper = await mountShell()
    const mounted = useShortcutRegistry().value.map((s) => s.id)
    expect(mounted).toEqual(
      expect.arrayContaining([
        'core.help',
        'core.nav.home',
        'core.nav.dashboard',
        'core.new-project',
        'core.search',
      ]),
    )

    wrapper.unmount()
    const after = useShortcutRegistry().value.map((s) => s.id)
    expect(after).not.toContain('core.help')
  })

  it('renders ShortcutHelpOverlay so ? works from any screen wrapped by the shell', async () => {
    const wrapper = await mountShell()
    expect(wrapper.findComponent(ShortcutHelpOverlay).exists()).toBe(true)
    wrapper.unmount()
  })
})

describe('AppShell — theme control', () => {
  beforeEach(() => {
    setTheme('system')
  })
  afterEach(() => {
    setTheme('system')
    localStorage.clear()
  })

  it('cycles all three theme states from one control and labels the current one', async () => {
    const wrapper = await mountShell()
    const button = () => wrapper.find('.app-shell__theme')

    expect(button().attributes('title')).toBe('Theme: Match system')
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false)

    await button().trigger('click')
    expect(button().attributes('title')).toBe('Theme: Light')
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')

    await button().trigger('click')
    expect(button().attributes('title')).toBe('Theme: Dark')
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')

    // Back to the start: the control has to reach all three states, since it
    // is the only theme affordance in the shell.
    await button().trigger('click')
    expect(button().attributes('title')).toBe('Theme: Match system')
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false)

    wrapper.unmount()
  })
})
