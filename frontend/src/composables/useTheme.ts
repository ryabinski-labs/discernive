import { readonly, ref } from 'vue'

/**
 * The app's theme choice, as a three-state contract that matches
 * src/styles/tokens.css exactly:
 *
 *   'system' — no `data-theme` attribute is written, so the un-stamped
 *              document falls through to `prefers-color-scheme`. This is the
 *              default, and it is what most people actually get.
 *   'light'  — stamps data-theme="light", which beats a dark OS.
 *   'dark'   — stamps data-theme="dark", which beats a light OS.
 *
 * 'system' deliberately *removes* the attribute rather than resolving the OS
 * preference to a literal value and stamping that. Resolving it would freeze
 * the theme at page-load time, so a viewer whose OS flips to dark at sunset
 * would sit on a stale light theme until the next reload.
 */
export type ThemeChoice = 'system' | 'light' | 'dark'

const STORAGE_KEY = 'tp:ui:theme'
const CHOICES: readonly ThemeChoice[] = ['system', 'light', 'dark']

function isThemeChoice(value: unknown): value is ThemeChoice {
  return typeof value === 'string' && (CHOICES as readonly string[]).includes(value)
}

function readStoredChoice(): ThemeChoice {
  // localStorage throws in private-mode Safari and is absent during SSR/
  // prerender, and a theme preference is never worth failing a page load
  // over — fall back to 'system'.
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
    return isThemeChoice(raw) ? raw : 'system'
  } catch {
    return 'system'
  }
}

const choice = ref<ThemeChoice>(readStoredChoice())

function applyChoice(next: ThemeChoice): void {
  const root = globalThis.document?.documentElement
  if (!root) return
  if (next === 'system') root.removeAttribute('data-theme')
  else root.setAttribute('data-theme', next)
}

export function setTheme(next: ThemeChoice): void {
  choice.value = next
  applyChoice(next)
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, next)
  } catch {
    // A rejected write only costs persistence across reloads, not the
    // current page's theme — which applyChoice already set.
  }
}

/** Advances system → light → dark → system, so one control reaches all three. */
export function cycleTheme(): void {
  const index = CHOICES.indexOf(choice.value)
  setTheme(CHOICES[(index + 1) % CHOICES.length] as ThemeChoice)
}

/**
 * Re-applies the stored choice to <html>. Called once from main.ts before
 * mount so the attribute is in place for the first paint — doing it from a
 * component's onMounted would let one frame of the wrong theme through.
 */
export function initTheme(): void {
  applyChoice(choice.value)
}

export function useTheme() {
  return { theme: readonly(choice), setTheme, cycleTheme }
}
