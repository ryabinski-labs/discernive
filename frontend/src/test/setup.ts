import { createPinia, setActivePinia } from 'pinia'
import { beforeEach } from 'vitest'

// Every test gets a fresh, active Pinia instance before it runs so store state
// never leaks between spec files. A spec that needs to seed state can call
// setActivePinia()/createTestingPinia() itself afterward to override this.
beforeEach(() => {
  setActivePinia(createPinia())
})

// Node 22+'s built-in `localStorage` global (SQLite-backed, gated behind
// `--localstorage-file`) shadows jsdom's own implementation and throws
// ("--localstorage-file was provided without a valid path") the moment
// anything calls setItem/removeItem/clear — with no flag we control from
// vitest.config.ts. src/router/postLoginRedirect.ts (and anything else
// under src/ that reads/writes localStorage) needs a real, working Storage
// in tests, so this installs a plain in-memory polyfill on `window` and
// `globalThis` once, reset before every test.
class MemoryStorage implements Storage {
  #store = new Map<string, string>()

  get length(): number {
    return this.#store.size
  }
  clear(): void {
    this.#store.clear()
  }
  getItem(key: string): string | null {
    return this.#store.has(key) ? this.#store.get(key)! : null
  }
  key(index: number): string | null {
    return Array.from(this.#store.keys())[index] ?? null
  }
  removeItem(key: string): void {
    this.#store.delete(key)
  }
  setItem(key: string, value: string): void {
    this.#store.set(key, String(value))
  }
}

const memoryLocalStorage = new MemoryStorage()
for (const target of [globalThis, window]) {
  Object.defineProperty(target, 'localStorage', {
    value: memoryLocalStorage,
    configurable: true,
    writable: true,
  })
}

beforeEach(() => {
  memoryLocalStorage.clear()
})

// jsdom ships no matchMedia at all, and vite.config.ts sets `test.css: false`,
// so a component that reads the viewport has nothing to read. AppTable's
// stackBelow is exactly that (see its doc comment: the stacked layout is
// class-driven from script precisely so it can be asserted here rather than
// living in a media query jsdom cannot see).
//
// This is a real, if minimal, implementation rather than a stub returning
// `matches: false`: it parses `(max-width: Npx)` against a settable viewport
// width and notifies listeners when that width changes, so a test can drive a
// component across a breakpoint and assert both sides. Anything it cannot
// parse reports no match, which is the same safe default the components use.
const MAX_WIDTH = /\(\s*max-width:\s*(\d+)px\s*\)/
let viewportWidth = 1280
const listenersByQuery = new Map<string, Set<(event: MediaQueryListEvent) => void>>()

function queryMatches(query: string): boolean {
  const match = MAX_WIDTH.exec(query)
  return match ? viewportWidth <= Number(match[1]) : false
}

/** Set the width every matchMedia query in the current test resolves against,
 *  firing `change` on any listener whose result flipped. */
export function setViewportWidth(width: number): void {
  const before = new Map(Array.from(listenersByQuery.keys()).map((query) => [query, queryMatches(query)]))
  viewportWidth = width
  for (const [query, listeners] of listenersByQuery) {
    const matches = queryMatches(query)
    if (matches === before.get(query)) continue
    for (const listener of listeners) {
      listener({ matches, media: query } as MediaQueryListEvent)
    }
  }
}

Object.defineProperty(window, 'matchMedia', {
  configurable: true,
  writable: true,
  value: (query: string): MediaQueryList => {
    const listeners = listenersByQuery.get(query) ?? new Set()
    listenersByQuery.set(query, listeners)
    return {
      get matches() {
        return queryMatches(query)
      },
      media: query,
      onchange: null,
      addEventListener: (_: string, listener: (event: MediaQueryListEvent) => void) =>
        void listeners.add(listener),
      removeEventListener: (_: string, listener: (event: MediaQueryListEvent) => void) =>
        void listeners.delete(listener),
      addListener: (listener: (event: MediaQueryListEvent) => void) => void listeners.add(listener),
      removeListener: (listener: (event: MediaQueryListEvent) => void) => void listeners.delete(listener),
      dispatchEvent: () => false,
    } as MediaQueryList
  },
})

// A leaked width would silently change what an unrelated spec renders, so
// every test starts at a desktop viewport and owns its own narrowing.
beforeEach(() => {
  listenersByQuery.clear()
  viewportWidth = 1280
})
