<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, useId } from 'vue'
import { useRouter } from 'vue-router'

import AppWordmark from './AppWordmark.vue'
import ShortcutHelpOverlay from './ShortcutHelpOverlay.vue'
import {
  installShortcutListener,
  registerCoreShortcuts,
  uninstallShortcutListener,
} from '../composables/useShortcuts'
import { useTheme } from '../composables/useTheme'

// The one page-chrome primitive: a fixed dense sidebar (wordmark, primary
// nav, session footer) plus a scrollable main content area. Every real
// screen composes this instead of rolling its own header/nav — see App.vue.
// `collapsed` renders the mark-only rail used at narrow widths or when a
// screen wants maximum content width; it's a prop (not internal state) so
// the call site decides based on its own breakpoint/preference logic.
//
// Two shell-wide concerns live here, once, rather than per-screen:
//  1. The global keyboard-shortcut model (frontend/README-design.md §
//     Keyboard model) — installed on mount, torn down on unmount, and its
//     `?` help overlay rendered alongside the shell so it's reachable from
//     every screen this component wraps.
//  2. A viewport breakpoint (`@media` below) collapsing the sidebar behind
//     a toggle at narrow widths, since a fixed 14rem rail eats well over
//     half of a 390px phone viewport.
withDefaults(
  defineProps<{
    collapsed?: boolean
    /** Gallery/documentation-only: forces the same layout the `@media`
     *  rule below applies at narrow viewports, so /_design can demonstrate
     *  "sidebar collapsed behind a toggle" inside a small fixed-width
     *  preview frame without the whole browser window actually being
     *  narrow. Mirrors the `forceState` convention on AppButton/TextField/
     *  AppCard — never used outside documentation. */
    previewMobileNav?: boolean
  }>(),
  { collapsed: false, previewMobileNav: false },
)

const router = useRouter()
const uid = useId()
const sidebarId = `app-shell-sidebar-${uid}`

// The theme control lives in the shell because the shell is the one thing
// every screen renders through — including /login while signed out, which is
// where someone on a dark OS first meets the product.
const { theme, cycleTheme } = useTheme()
const THEME_LABEL = { system: 'Match system', light: 'Light', dark: 'Dark' } as const

const mobileNavOpen = ref(false)
const toggleRef = ref<HTMLButtonElement | null>(null)
const sidebarRef = ref<HTMLElement | null>(null)

async function toggleMobileNav() {
  mobileNavOpen.value = !mobileNavOpen.value
  if (mobileNavOpen.value) {
    await nextTick()
    sidebarRef.value?.querySelector<HTMLElement>('a, button')?.focus()
  }
}

async function closeMobileNav() {
  if (!mobileNavOpen.value) return
  mobileNavOpen.value = false
  await nextTick()
  toggleRef.value?.focus()
}

let unregisterCoreShortcuts: () => void = () => {}

onMounted(() => {
  installShortcutListener()
  unregisterCoreShortcuts = registerCoreShortcuts(router)
})

onBeforeUnmount(() => {
  unregisterCoreShortcuts()
  uninstallShortcutListener()
})
</script>

<template>
  <a class="app-shell__skip-link" href="#app-shell-main">Skip to content</a>
  <div
    class="app-shell"
    :class="{
      'app-shell--collapsed': collapsed,
      'app-shell--nav-open': mobileNavOpen,
      'app-shell--preview-mobile': previewMobileNav,
    }"
  >
    <button
      v-if="!mobileNavOpen"
      ref="toggleRef"
      type="button"
      class="app-shell__nav-toggle"
      :aria-expanded="mobileNavOpen"
      :aria-controls="sidebarId"
      :aria-label="mobileNavOpen ? 'Close navigation' : 'Open navigation'"
      @click="toggleMobileNav"
    >
      <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
        <path d="M2 4h12M2 8h12M2 12h12" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
      </svg>
    </button>

    <div v-if="mobileNavOpen" class="app-shell__backdrop" @click="closeMobileNav" />

    <aside
      :id="sidebarId"
      ref="sidebarRef"
      class="app-shell__sidebar"
      aria-label="Sidebar"
      @keydown.esc="closeMobileNav"
    >
      <button
        v-if="mobileNavOpen"
        type="button"
        class="app-shell__nav-close"
        aria-label="Close navigation"
        title="Close navigation"
        @click="closeMobileNav"
      >
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
          <path d="m3 3 10 10M13 3 3 13" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
        </svg>
      </button>
      <div class="app-shell__brand">
        <AppWordmark :mark-only="collapsed" />
      </div>

      <nav class="app-shell__nav" aria-label="Primary" @click="closeMobileNav">
        <slot name="nav" />
      </nav>

      <button
        type="button"
        class="app-shell__theme"
        :title="`Theme: ${THEME_LABEL[theme]}`"
        @click="cycleTheme"
      >
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <!-- One glyph per state rather than a single icon that only changes
               color: the control cycles through three values, and a viewer
               has to be able to tell "match system" from a committed choice. -->
          <template v-if="theme === 'dark'">
            <path d="M13 9.6A5.4 5.4 0 0 1 6.4 3a5.5 5.5 0 1 0 6.6 6.6Z" fill="currentColor" />
          </template>
          <template v-else-if="theme === 'light'">
            <circle cx="8" cy="8" r="3.1" fill="currentColor" />
            <path
              d="M8 .8v1.9M8 13.3v1.9M.8 8h1.9M13.3 8h1.9M2.9 2.9l1.35 1.35M11.75 11.75l1.35 1.35M13.1 2.9l-1.35 1.35M4.25 11.75 2.9 13.1"
              stroke="currentColor"
              stroke-width="1.3"
              stroke-linecap="round"
            />
          </template>
          <template v-else>
            <rect
              x="1.2"
              y="2.6"
              width="13.6"
              height="9.4"
              rx="1.4"
              fill="none"
              stroke="currentColor"
              stroke-width="1.3"
            />
            <path d="M5.4 14.2h5.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
          </template>
        </svg>
        <span class="app-shell__theme-label">{{ THEME_LABEL[theme] }}</span>
      </button>

      <div v-if="$slots.footer" class="app-shell__footer">
        <slot name="footer" />
      </div>
    </aside>

    <main id="app-shell-main" class="app-shell__main">
      <slot />
    </main>
  </div>

  <ShortcutHelpOverlay />
</template>

<style scoped>
.app-shell__skip-link {
  position: absolute;
  left: -999px;
  top: 0;
  z-index: var(--z-modal);
  padding: var(--space-2) var(--space-4);
  background: var(--color-accent);
  color: var(--color-accent-contrast);
  border-radius: var(--radius-md);
}
.app-shell__skip-link:focus {
  left: var(--space-4);
  top: var(--space-4);
}

.app-shell {
  position: relative;
  display: flex;
  min-height: 100%;
}

.app-shell__nav-toggle {
  display: none;
  position: absolute;
  top: var(--space-3);
  left: var(--space-3);
  z-index: var(--z-sticky);
  align-items: center;
  justify-content: center;
  width: var(--space-8);
  height: var(--space-8);
  background: var(--color-surface);
  border: var(--border-hairline-strong);
  border-radius: var(--radius-md);
  color: var(--color-text-muted);
  cursor: pointer;
  box-shadow: var(--shadow-sm);
}
.app-shell__nav-toggle:hover {
  color: var(--color-text);
  border-color: var(--color-accent);
}
.app-shell__nav-toggle:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

.app-shell__nav-close {
  display: none;
}

.app-shell__backdrop {
  display: none;
}

.app-shell__sidebar {
  flex: none;
  width: 14rem;
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding: var(--space-4) var(--space-3);
  background: var(--color-surface);
  border-right: var(--border-hairline);
  transition: width var(--duration-normal) var(--ease-standard);
}

.app-shell--collapsed .app-shell__sidebar {
  width: 3.5rem;
  align-items: center;
}

.app-shell__brand {
  padding: 0 var(--space-2);
}

.app-shell__nav {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.app-shell__theme {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  min-height: var(--row-height-dense);
  padding: 0 var(--space-2);
  background: transparent;
  border: none;
  border-radius: var(--radius-sm);
  color: var(--color-text-muted);
  font-size: var(--text-xs);
  text-align: left;
  cursor: pointer;
}

.app-shell__theme:hover {
  background: var(--color-surface-sunken);
  color: var(--color-text);
}

.app-shell__theme:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

/* Collapsed to the mark-only rail, the label would wrap under a 14px icon —
 * the title attribute still names the control for a pointer, and the label
 * text remains in the accessible name for assistive tech. */
.app-shell--collapsed .app-shell__theme {
  justify-content: center;
}

.app-shell--collapsed .app-shell__theme-label {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
}

.app-shell__footer {
  padding-top: var(--space-3);
  border-top: var(--border-hairline);
}

.app-shell__main {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  background: var(--color-bg);
}

/* ---------------------------------------------------------------------
 * Responsive: below --breakpoint-sidebar-collapse (768px — documented in
 * frontend/README-design.md § Breakpoints and src/styles/breakpoints.ts)
 * the sidebar leaves flow and becomes an off-canvas panel reachable via
 * .app-shell__nav-toggle, instead of a permanently-docked 14rem rail
 * eating well over half of a 390px viewport. Positioned `absolute` against
 * `.app-shell` (not `fixed` against the viewport) so the identical rule
 * set also renders correctly inside a bounded preview frame — see
 * .app-shell--preview-mobile below, used by /_design.
 * --------------------------------------------------------------------- */
@media (max-width: 768px) {
  .app-shell__nav-toggle {
    display: inline-flex;
  }

  .app-shell__sidebar {
    position: absolute;
    inset-block: 0;
    left: 0;
    z-index: var(--z-modal);
    width: min(16rem, 84%);
    box-shadow: var(--shadow-lg);
    transform: translateX(-100%);
    transition: transform var(--duration-normal) var(--ease-standard);
  }

  .app-shell__nav-close {
    display: inline-flex;
    position: absolute;
    top: var(--space-3);
    right: var(--space-3);
    align-items: center;
    justify-content: center;
    width: var(--space-8);
    height: var(--space-8);
    padding: 0;
    background: var(--color-surface);
    border: var(--border-hairline-strong);
    border-radius: var(--radius-md);
    color: var(--color-text-muted);
    cursor: pointer;
  }

  .app-shell__nav-close:hover {
    color: var(--color-text);
    border-color: var(--color-accent);
  }

  .app-shell__nav-close:focus-visible {
    outline: none;
    box-shadow: var(--focus-ring);
  }

  .app-shell--nav-open .app-shell__sidebar {
    transform: translateX(0);
  }

  .app-shell--nav-open .app-shell__backdrop {
    display: block;
    position: absolute;
    inset: 0;
    z-index: calc(var(--z-modal) - 1);
    background: var(--color-backdrop);
  }

  .app-shell__main {
    padding-top: var(--space-12);
  }
}

/* Gallery/documentation-only mirror of the @media block above — see the
 * `previewMobileNav` prop comment. Never used outside /_design. */
.app-shell--preview-mobile .app-shell__nav-toggle {
  display: inline-flex;
}

.app-shell--preview-mobile .app-shell__sidebar {
  position: absolute;
  inset-block: 0;
  left: 0;
  z-index: var(--z-modal);
  width: min(16rem, 84%);
  box-shadow: var(--shadow-lg);
  transform: translateX(-100%);
  transition: transform var(--duration-normal) var(--ease-standard);
}

.app-shell--preview-mobile.app-shell--nav-open .app-shell__sidebar {
  transform: translateX(0);
}

.app-shell--preview-mobile.app-shell--nav-open .app-shell__backdrop {
  display: block;
  position: absolute;
  inset: 0;
  z-index: calc(var(--z-modal) - 1);
  background: var(--color-backdrop);
}

.app-shell--preview-mobile .app-shell__main {
  padding-top: var(--space-12);
}
</style>
