<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'

// The one modal primitive — confirmation dialogs, the New Project wizard
// steps, anything that needs to interrupt the page. Traps focus, closes on
// Escape and backdrop click, and restores focus to whatever opened it.
const props = withDefaults(
  defineProps<{
    open: boolean
    title: string
    /** Renders the dialog inline, without the Teleport/fixed-backdrop
     *  overlay — for the /_design gallery, where a real full-screen overlay
     *  would hide every other primitive on the page. Not used outside
     *  documentation; a real call site always leaves this false. */
    static?: boolean
    /** `default` is the reading-width box every confirmation and wizard step
     *  wants. `full` gives the dialog the whole overlay — the viewport minus
     *  its inset — and hands the body's height to the slot instead of
     *  scrolling it, for content whose whole value is being seen at size.
     *  See the note beside `.app-modal__body--full`. */
    size?: 'default' | 'full'
  }>(),
  { static: false, size: 'default' },
)

const emit = defineEmits<{
  close: []
}>()

const uid = useId()
const titleId = `app-modal-title-${uid}`

const dialogRef = ref<HTMLElement | null>(null)
let lastFocused: HTMLElement | null = null

function focusableElements(): HTMLElement[] {
  const root = dialogRef.value
  if (!root) return []
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  )
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
    return
  }
  if (event.key !== 'Tab') return

  const focusable = focusableElements()
  if (focusable.length === 0) return
  const first = focusable[0]!
  const last = focusable[focusable.length - 1]!
  const active = document.activeElement

  if (event.shiftKey && active === first) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && active === last) {
    event.preventDefault()
    first.focus()
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      lastFocused = document.activeElement as HTMLElement | null
      requestAnimationFrame(() => {
        const [first] = focusableElements()
        ;(first ?? dialogRef.value)?.focus()
      })
    } else {
      lastFocused?.focus()
    }
  },
)

onMounted(() => {
  if (props.open) {
    const [first] = focusableElements()
    ;(first ?? dialogRef.value)?.focus()
  }
})

onBeforeUnmount(() => {
  lastFocused?.focus()
})
</script>

<template>
  <Teleport to="body" :disabled="static">
    <div
      v-if="open || static"
      class="app-modal"
      :class="{ 'app-modal--static': static, 'app-modal--full': size === 'full' }"
    >
      <div class="app-modal__backdrop" @click="emit('close')" />
      <div
        ref="dialogRef"
        class="app-modal__dialog"
        :class="{ 'app-modal__dialog--full': size === 'full' }"
        role="dialog"
        aria-modal="true"
        :aria-labelledby="titleId"
        tabindex="-1"
        @keydown="onKeydown"
      >
        <header class="app-modal__header">
          <h2 :id="titleId" class="app-modal__title">{{ title }}</h2>
          <button type="button" class="app-modal__close" aria-label="Close" @click="emit('close')">
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path
                d="M2 2l12 12M14 2 2 14"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
              />
            </svg>
          </button>
        </header>
        <div class="app-modal__body" :class="{ 'app-modal__body--full': size === 'full' }">
          <slot />
        </div>
        <footer v-if="$slots.footer" class="app-modal__footer">
          <slot name="footer" />
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.app-modal {
  position: fixed;
  inset: 0;
  z-index: var(--z-modal);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-6);
}

.app-modal__backdrop {
  position: absolute;
  inset: 0;
  z-index: var(--z-modal-backdrop);
  background: var(--color-backdrop);
}

/* Gallery-only: render as a bounded inline preview instead of a full-screen
 * overlay, so it can sit alongside every other primitive on /_design. */
.app-modal--static {
  position: relative;
  inset: auto;
  padding: 0;
}
.app-modal--static .app-modal__backdrop {
  display: none;
}
.app-modal--static .app-modal__dialog {
  max-height: none;
}

.app-modal__dialog {
  position: relative;
  z-index: var(--z-modal);
  width: min(32rem, 100%);
  max-height: calc(100vh - var(--space-12));
  display: flex;
  flex-direction: column;
  background: var(--color-surface);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
}

/* `align-self: stretch` rather than a `100vh` height: the overlay is already
 * `position: fixed; inset: 0`, so stretching against it lands on exactly the
 * viewport minus the overlay's own padding, and stays right on mobile where
 * `100vh` overshoots the visible area. The width still caps — past ~96rem a
 * wider dialog only adds dead space beside a centred capture. */
.app-modal__dialog--full {
  width: min(96rem, 100%);
  align-self: stretch;
}

.app-modal__dialog:focus-visible {
  outline: none;
  box-shadow: var(--shadow-lg), var(--focus-ring);
}

.app-modal__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-5) var(--space-5) var(--space-3);
  border-bottom: var(--border-hairline);
}

.app-modal__title {
  font-size: var(--text-lg);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
}

.app-modal__close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--space-7);
  height: var(--space-7);
  background: transparent;
  border: none;
  border-radius: var(--radius-md);
  color: var(--color-text-muted);
  cursor: pointer;
}

.app-modal__close:hover {
  background: var(--color-surface-sunken);
  color: var(--color-text);
}

.app-modal__close:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

.app-modal__body {
  padding: var(--space-5);
  overflow-y: auto;
  font-size: var(--text-sm);
  color: var(--color-text);
  line-height: var(--leading-normal);
}

/* A scroll container here is what made the old lightbox overflow: its
 * min-content width stops propagating out to the dialog, so the slot could
 * ask for 60rem, get a 32rem dialog, and be clipped inside it. At `full` the
 * body scrolls nothing and stretches nothing — it hands its box to the slot,
 * which is responsible for fitting itself. */
.app-modal__body--full {
  display: flex;
  min-height: 0;
  overflow: hidden;
  padding: var(--space-4) var(--space-5) var(--space-5);
}

.app-modal__footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-5) var(--space-5);
}

/* Breakpoint literal mirrors BREAKPOINTS.md — see src/styles/breakpoints.ts.
 * On a phone the overlay's desktop inset is a quarter of the width the
 * content had to fit into, and `full` is the one size that needs it back. */
@media (max-width: 768px) {
  .app-modal--full {
    padding: var(--space-3);
  }

  .app-modal--full .app-modal__header {
    padding: var(--space-4) var(--space-4) var(--space-3);
  }

  .app-modal__body--full {
    padding: var(--space-3) var(--space-4) var(--space-4);
  }
}
</style>
