<script setup lang="ts">
import { computed } from 'vue'
import { RouterLink, type RouteLocationRaw } from 'vue-router'

const props = withDefaults(
  defineProps<{
    variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-quiet'
    type?: 'button' | 'submit'
    disabled?: boolean
    /** Shows a spinner and disables the control without changing its size. */
    loading?: boolean
    /** When set, renders as a RouterLink styled identically to the button —
     *  the one primitive covers both cases so nothing nests an <a> inside a
     *  <button> (invalid HTML, breaks keyboard/AT navigation). */
    to?: RouteLocationRaw
    /** Statically applies the :hover / :focus-visible look for the /_design
     *  gallery, where a state must render without a pointer/keyboard driving
     *  it. Mirrors the real pseudo-class rules 1:1 (see <style> below) — not
     *  used outside documentation. */
    forceState?: 'hover' | 'focus'
  }>(),
  {
    variant: 'primary',
    type: 'button',
    disabled: false,
    loading: false,
    to: undefined,
    forceState: undefined,
  },
)

const isLink = computed(() => props.to !== undefined)
const isInactive = computed(() => props.disabled || props.loading)
</script>

<template>
  <component
    :is="isLink ? RouterLink : 'button'"
    v-bind="isLink ? { to } : { type, disabled: isInactive }"
    class="app-button"
    :class="[
      `app-button--${variant}`,
      {
        'app-button--inactive': isLink && isInactive,
        'app-button--force-hover': forceState === 'hover',
        'app-button--force-focus': forceState === 'focus',
      },
    ]"
    :aria-disabled="isLink && isInactive ? 'true' : undefined"
    :tabindex="isLink && isInactive ? -1 : undefined"
    :aria-busy="loading"
  >
    <span v-if="loading" class="app-button__spinner" aria-hidden="true" />
    <slot />
  </component>
</template>

<style scoped>
.app-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  height: 2.25rem;
  padding: 0 var(--space-4);
  border-radius: var(--radius-md);
  border: 1px solid transparent;
  font-size: var(--text-sm);
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
  transition:
    background-color var(--duration-fast) var(--ease-standard),
    border-color var(--duration-fast) var(--ease-standard),
    color var(--duration-fast) var(--ease-standard);
}

.app-button:disabled,
.app-button--inactive {
  cursor: not-allowed;
  opacity: 0.55;
}

.app-button--primary {
  background: var(--color-accent);
  color: var(--color-accent-contrast);
}
.app-button--primary:not(:disabled):not(.app-button--inactive):hover {
  background: var(--color-accent-hover);
}

.app-button--secondary {
  background: var(--color-surface);
  color: var(--color-text);
  border-color: var(--color-border-strong);
}
.app-button--secondary:not(:disabled):not(.app-button--inactive):hover {
  border-color: var(--color-accent);
  color: var(--color-accent-hover);
}

.app-button--ghost {
  background: transparent;
  color: var(--color-text-muted);
}
.app-button--ghost:not(:disabled):not(.app-button--inactive):hover {
  background: var(--color-surface-sunken);
  color: var(--color-text);
}

.app-button--danger {
  background: var(--color-fail);
  color: var(--color-accent-contrast);
}
.app-button--danger:not(:disabled):not(.app-button--inactive):hover {
  background: var(--color-fail-text);
}

/* The quiet destructive variant, for a destructive action that repeats once
 * per row.
 *
 * `danger` is a solid fail-red fill, which is right for the single confirming
 * button in a modal — the one place a destructive action should be the most
 * prominent thing on screen. It was wrong in the capability map, where the
 * same fill repeated on all eleven rows and made "Remove" the loudest element
 * on a page whose subject is the capabilities themselves. A row action should
 * be legible and unmistakably destructive, not the first thing the eye lands
 * on; this one carries the fail hue in its text and border and only commits to
 * the fill on hover/focus, at which point exactly one is highlighted. */
.app-button--danger-quiet {
  background: transparent;
  border: 1px solid var(--color-border);
  color: var(--color-fail-text);
}
.app-button--danger-quiet:not(:disabled):not(.app-button--inactive):hover {
  background: var(--color-fail);
  border-color: var(--color-fail);
  color: var(--color-accent-contrast);
}

/* `forceState` mirrors the real :hover / :focus-visible rules above so the
 * /_design gallery can show every state at once without simulated pointer
 * or keyboard events. Kept as a single source of truth per variant instead
 * of duplicating the visual rule — see the two lines below. */
.app-button--force-hover.app-button--primary {
  background: var(--color-accent-hover);
}
.app-button--force-hover.app-button--secondary {
  border-color: var(--color-accent);
  color: var(--color-accent-hover);
}
.app-button--force-hover.app-button--ghost {
  background: var(--color-surface-sunken);
  color: var(--color-text);
}
.app-button--force-hover.app-button--danger {
  background: var(--color-fail-text);
}
.app-button--force-hover.app-button--danger-quiet {
  background: var(--color-fail);
  border-color: var(--color-fail);
  color: var(--color-accent-contrast);
}
.app-button--force-focus {
  outline: none;
  box-shadow: var(--focus-ring);
}

.app-button__spinner {
  width: 0.8em;
  height: 0.8em;
  border-radius: 50%;
  border: 2px solid currentColor;
  border-top-color: transparent;
  opacity: 0.8;
  animation: app-button-spin 700ms linear infinite;
}

@keyframes app-button-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .app-button__spinner {
    animation-duration: 1400ms;
  }
}
</style>
