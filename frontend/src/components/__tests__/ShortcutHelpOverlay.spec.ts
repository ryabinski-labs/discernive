import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'

import { registerShortcut, useHelpOverlay, useShortcutRegistry } from '../../composables/useShortcuts'
import ShortcutHelpOverlay from '../ShortcutHelpOverlay.vue'

describe('ShortcutHelpOverlay — AC4', () => {
  let unregister: (() => void) | null = null

  afterEach(() => {
    unregister?.()
    unregister = null
    useHelpOverlay().close()
  })

  it('renders exactly the registry — not a hand-written list — proven by registering a marker shortcut and seeing the row count and text change with it', async () => {
    const help = useHelpOverlay()
    help.open()

    const wrapper = mount(ShortcutHelpOverlay, { global: { stubs: { teleport: true } } })
    await wrapper.vm.$nextTick()

    const rowsBefore = wrapper.findAll('.shortcut-help__row')
    expect(rowsBefore).toHaveLength(useShortcutRegistry().value.length)

    unregister = registerShortcut({
      id: 'test.marker-shortcut',
      keys: ['g', 'm'],
      description: 'Marker shortcut only a test registers',
      handler: () => {},
    })
    await wrapper.vm.$nextTick()

    const rowsAfter = wrapper.findAll('.shortcut-help__row')
    expect(rowsAfter).toHaveLength(rowsBefore.length + 1)
    expect(rowsAfter).toHaveLength(useShortcutRegistry().value.length)
    expect(wrapper.text()).toContain('Marker shortcut only a test registers')

    unregister()
    await wrapper.vm.$nextTick()

    expect(wrapper.findAll('.shortcut-help__row')).toHaveLength(rowsBefore.length)
    expect(wrapper.text()).not.toContain('Marker shortcut only a test registers')
  })

  it("shows each entry's key sequence and description", async () => {
    const help = useHelpOverlay()
    help.open()
    unregister = registerShortcut({
      id: 'test.example',
      keys: ['g', 'x'],
      description: 'Example destination',
      handler: () => {},
    })

    const wrapper = mount(ShortcutHelpOverlay, { global: { stubs: { teleport: true } } })
    await wrapper.vm.$nextTick()

    expect(wrapper.text()).toContain('Example destination')
    const keys = wrapper.findAll('.keyboard-hint__key').map((k) => k.text())
    expect(keys).toEqual(expect.arrayContaining(['g', 'x']))
  })
})
