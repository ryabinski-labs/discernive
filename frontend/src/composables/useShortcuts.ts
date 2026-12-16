import { computed, ref } from 'vue'
import type { Router } from 'vue-router'

/**
 * The single global keyboard-shortcut registry (frontend/README-design.md §
 * Keyboard model). Every global key the app responds to — `g`-then-key
 * navigation, `n`, `/`, `?` — is a `ShortcutDefinition` in this one Map,
 * registered once from App.vue via `registerCoreShortcuts`. Nothing else
 * attaches its own `window.addEventListener('keydown', …)` for a global
 * key: a screen that needs one calls `registerShortcut` instead, so the
 * `?` help overlay (ShortcutHelpOverlay.vue) — generated from this same
 * registry, never hand-written — always lists everything that's live.
 *
 * This intentionally does not cover widget-local keys (AppTable's ↑/↓/j/k
 * row navigation, AppModal's Escape-to-close) — those are scoped to one
 * component instance and stay owned by it.
 */
export interface ShortcutDefinition {
  /** Stable id, and the registry's Map key — re-registering the same id
   *  replaces the old entry instead of appending a duplicate to the help
   *  overlay. */
  id: string
  /** The literal key sequence, in press order: `['g', 'd']` for the chord
   *  "press g, then d"; `['/']` for a single key. Matched against
   *  `KeyboardEvent.key`, lower-cased. */
  keys: string[]
  /** Shown next to the key(s) in the `?` help overlay. */
  description: string
  handler: () => void
}

const registry = new Map<string, ShortcutDefinition>()
// A plain ref whose value is reassigned (not a `reactive` Map) so Vue's
// dependency tracking sees every register/unregister as a change — a
// `reactive(Map)` mutated via `.set`/`.delete` works too, but this keeps the
// registry itself framework-agnostic (importable and unit-testable with
// zero Vue runtime involved) while still driving the overlay reactively.
const registryVersion = ref(0)

const isHelpOpen = ref(false)

/** Registers (or replaces, by id) a shortcut in the global registry.
 *  Returns an unregister function — call it from `onBeforeUnmount` when the
 *  shortcut is only valid while some component is mounted. */
export function registerShortcut(entry: ShortcutDefinition): () => void {
  const collision = Array.from(registry.values()).find(
    (existing) => existing.id !== entry.id && sameSequence(existing.keys, entry.keys),
  )
  if (collision && import.meta.env.DEV) {
    console.warn(
      `useShortcuts: "${entry.id}" registers the same key sequence (${entry.keys.join(' ')}) as "${collision.id}" — the earlier registration wins.`,
    )
  }

  registry.set(entry.id, entry)
  registryVersion.value += 1
  return () => {
    if (registry.delete(entry.id)) registryVersion.value += 1
  }
}

/** Reactive, read-only view of every currently-registered shortcut — the
 *  one thing ShortcutHelpOverlay.vue renders, so its list can never drift
 *  from what's actually live. */
export function useShortcutRegistry() {
  return computed(() => {
    void registryVersion.value // establish the reactive dependency
    return Array.from(registry.values())
  })
}

export function useHelpOverlay() {
  return {
    isOpen: isHelpOpen,
    open: () => {
      isHelpOpen.value = true
    },
    close: () => {
      isHelpOpen.value = false
    },
    toggle: () => {
      isHelpOpen.value = !isHelpOpen.value
    },
  }
}

function sameSequence(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((key, index) => key === b[index])
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

/** How long a leading key in a chord (e.g. the `g` in `g d`) stays "pending"
 *  waiting for its second key before the sequence resets. */
const CHORD_TIMEOUT_MS = 1200

let pending: string[] = []
let pendingTimer: ReturnType<typeof setTimeout> | null = null

function resetPending(): void {
  pending = []
  if (pendingTimer !== null) {
    clearTimeout(pendingTimer)
    pendingTimer = null
  }
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented) return
  // Modifier combos are left to the browser/OS (Cmd+N, Ctrl+/, …) — this
  // registry only ever owns bare and Shift'd single keys.
  if (event.ctrlKey || event.metaKey || event.altKey) return
  if (isTypingTarget(event.target)) return

  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key
  const candidate = [...pending, key]
  const entries = Array.from(registry.values())

  const exact = entries.find((entry) => sameSequence(entry.keys, candidate))
  if (exact) {
    event.preventDefault()
    resetPending()
    exact.handler()
    return
  }

  const isPrefixOfSomeEntry = entries.some(
    (entry) =>
      entry.keys.length > candidate.length && sameSequence(entry.keys.slice(0, candidate.length), candidate),
  )
  if (isPrefixOfSomeEntry) {
    pending = candidate
    if (pendingTimer !== null) clearTimeout(pendingTimer)
    pendingTimer = setTimeout(resetPending, CHORD_TIMEOUT_MS)
    return
  }

  resetPending()
}

let listenerInstalled = false

/** Starts the one global keydown listener. Call once (App.vue's
 *  `onMounted`) — idempotent, so a second call (hot reload, a second
 *  mounted App instance in a test) never attaches a second listener. */
export function installShortcutListener(): void {
  if (listenerInstalled) return
  listenerInstalled = true
  window.addEventListener('keydown', handleKeydown)
}

/** Stops the listener and clears any in-flight chord. Pairs with
 *  `installShortcutListener` in `onBeforeUnmount`. */
export function uninstallShortcutListener(): void {
  if (!listenerInstalled) return
  listenerInstalled = false
  window.removeEventListener('keydown', handleKeydown)
  resetPending()
}

/**
 * Registers the app-wide shortcuts named in frontend/README-design.md §
 * Keyboard model: `g`-then-key navigation, `n` for a new project, `/` to
 * jump to search, `?` for this help overlay. Call once, from App.vue.
 * Returns a single function that unregisters all of them.
 */
export function registerCoreShortcuts(router: Router): () => void {
  const help = useHelpOverlay()

  const unregisterFns = [
    registerShortcut({
      id: 'core.help',
      keys: ['?'],
      description: 'Show keyboard shortcuts',
      handler: help.toggle,
    }),
    registerShortcut({
      id: 'core.nav.home',
      keys: ['g', 'o'],
      description: 'Go to overview',
      handler: () => void router.push({ name: 'home' }),
    }),
    registerShortcut({
      id: 'core.nav.dashboard',
      keys: ['g', 'd'],
      description: 'Go to dashboard',
      handler: () => void router.push({ name: 'dashboard' }),
    }),
    registerShortcut({
      id: 'core.new-project',
      keys: ['n'],
      description: 'New project',
      handler: () => void router.push({ name: 'new-project' }),
    }),
    registerShortcut({
      id: 'core.search',
      keys: ['/'],
      description: 'Jump to search',
      // No screen has a search field yet. A future one opts in by tagging
      // its input `data-global-search` — nothing else here needs to change.
      handler: () => {
        document.querySelector<HTMLElement>('[data-global-search]')?.focus()
      },
    }),
  ]

  return () => unregisterFns.forEach((unregister) => unregister())
}
