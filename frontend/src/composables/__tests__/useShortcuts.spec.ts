import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  installShortcutListener,
  registerShortcut,
  uninstallShortcutListener,
  useHelpOverlay,
  useShortcutRegistry,
} from '../useShortcuts'

function press(key: string, init: KeyboardEventInit = {}, target: EventTarget = window) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(event)
  return event
}

describe('useShortcuts registry', () => {
  it('lists a registered shortcut and drops it again once unregistered', () => {
    const shortcuts = useShortcutRegistry()
    const before = shortcuts.value.length

    const unregister = registerShortcut({
      id: 'test.one',
      keys: ['z'],
      description: 'Test shortcut one',
      handler: vi.fn(),
    })

    expect(shortcuts.value).toHaveLength(before + 1)
    expect(shortcuts.value.map((s) => s.id)).toContain('test.one')

    unregister()

    expect(shortcuts.value).toHaveLength(before)
  })

  it('replaces rather than duplicates when the same id registers twice', () => {
    const shortcuts = useShortcutRegistry()
    const before = shortcuts.value.length

    const unregisterA = registerShortcut({
      id: 'test.dup',
      keys: ['y'],
      description: 'first',
      handler: vi.fn(),
    })
    const unregisterB = registerShortcut({
      id: 'test.dup',
      keys: ['y'],
      description: 'second',
      handler: vi.fn(),
    })

    expect(shortcuts.value).toHaveLength(before + 1)
    expect(shortcuts.value.find((s) => s.id === 'test.dup')?.description).toBe('second')

    unregisterB()
    // The second registration already replaced the first, so a redundant
    // unregisterA() call must not remove an entry that isn't there under
    // that closure's original reference semantics — it's a no-op since the
    // id is already gone.
    unregisterA()
    expect(shortcuts.value).toHaveLength(before)
  })
})

describe('useShortcuts global keydown listener', () => {
  let unregister: (() => void) | null = null

  beforeEach(() => {
    installShortcutListener()
  })

  afterEach(() => {
    unregister?.()
    unregister = null
    uninstallShortcutListener()
  })

  it('invokes the handler for a single-key shortcut', () => {
    const handler = vi.fn()
    unregister = registerShortcut({ id: 'test.single', keys: ['?'], description: 'Help', handler })

    press('?')

    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('invokes the handler only once the full g-then-key chord completes', () => {
    const handler = vi.fn()
    unregister = registerShortcut({
      id: 'test.chord',
      keys: ['g', 'd'],
      description: 'Go dashboard',
      handler,
    })

    press('g')
    expect(handler).not.toHaveBeenCalled()

    press('d')
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('resets the pending chord on an unrelated key instead of firing', () => {
    const handler = vi.fn()
    unregister = registerShortcut({
      id: 'test.chord2',
      keys: ['g', 'd'],
      description: 'Go dashboard',
      handler,
    })

    press('g')
    press('x')
    press('d')

    // 'x' broke the chord, so this final 'd' is its own (non-matching)
    // single keypress, not the second half of "g d".
    expect(handler).not.toHaveBeenCalled()
  })

  it('expires a pending chord after the timeout', () => {
    vi.useFakeTimers()
    try {
      const handler = vi.fn()
      unregister = registerShortcut({
        id: 'test.chord3',
        keys: ['g', 'd'],
        description: 'Go dashboard',
        handler,
      })

      press('g')
      vi.advanceTimersByTime(5000)
      press('d')

      expect(handler).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores the shortcut while the user is typing in a text field', () => {
    const input = document.createElement('input')
    document.body.appendChild(input)
    try {
      const handler = vi.fn()
      unregister = registerShortcut({ id: 'test.typing', keys: ['n'], description: 'New project', handler })

      press('n', {}, input)

      expect(handler).not.toHaveBeenCalled()
    } finally {
      input.remove()
    }
  })

  it('ignores the shortcut when a modifier key is held', () => {
    const handler = vi.fn()
    unregister = registerShortcut({ id: 'test.modifier', keys: ['n'], description: 'New project', handler })

    press('n', { metaKey: true })

    expect(handler).not.toHaveBeenCalled()
  })
})

describe('useHelpOverlay', () => {
  it('toggles independently of open()/close()', () => {
    const help = useHelpOverlay()
    help.close()
    expect(help.isOpen.value).toBe(false)

    help.toggle()
    expect(help.isOpen.value).toBe(true)

    help.toggle()
    expect(help.isOpen.value).toBe(false)

    help.open()
    expect(help.isOpen.value).toBe(true)
    help.close()
  })
})
