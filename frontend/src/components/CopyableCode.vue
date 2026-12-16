<script setup lang="ts">
import { useCopyToClipboard } from '../composables/useCopyToClipboard'

// The one "monospace value you'd want to paste somewhere else" primitive —
// a file path, a route, a location string. Renders the value as <code> and
// a copy-to-clipboard button; the call site decides what happens on success
// (a Toast, most often) by listening for `copied` rather than this
// component owning any notification UI itself (docs/CONVENTIONS.md — screens
// compose primitives, primitives don't reach past their own surface).
const props = withDefaults(
  defineProps<{
    value: string
    /** Used to build the button's accessible name ("Copy recommendation
     *  location") and the sr-only failure note. */
    label?: string
  }>(),
  { label: 'value' },
)

const emit = defineEmits<{
  copied: []
}>()

// The copy behaviour lives in a composable because a second surface needed it
// for content that is not a single inline value (FindingDetailPage's
// reproduction steps). This component is still the primitive for "a monospace
// value you'd want to paste somewhere else" — it just no longer owns the
// clipboard plumbing.
const { copy: copyText, justCopied } = useCopyToClipboard()

async function copy() {
  if (await copyText(props.value)) emit('copied')
}
</script>

<template>
  <span class="copyable-code">
    <code class="copyable-code__text">{{ value }}</code>
    <button type="button" class="copyable-code__button" :aria-label="`Copy ${label}`" @click="copy">
      <svg v-if="!justCopied" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
        <rect
          x="5.5"
          y="5.5"
          width="8"
          height="8"
          rx="1.5"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
        />
        <path
          d="M2.5 10.5v-7A1 1 0 0 1 3.5 2.5h7"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
        />
      </svg>
      <svg v-else viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
        <path
          d="M3 8.5 6.5 12l6.5-8"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    </button>
  </span>
</template>

<style scoped>
.copyable-code {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  gap: var(--space-2);
  padding: var(--space-1) var(--space-1) var(--space-1) var(--space-3);
  background: var(--color-surface-sunken);
  border: var(--border-hairline);
  border-radius: var(--radius-md);
}

.copyable-code__text {
  min-width: 0;
  overflow-wrap: anywhere;
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  color: var(--color-text);
}

.copyable-code__button {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--space-6);
  height: var(--space-6);
  background: transparent;
  border: none;
  border-radius: var(--radius-sm);
  color: var(--color-text-muted);
  cursor: pointer;
}

.copyable-code__button:hover {
  background: var(--color-surface);
  color: var(--color-accent);
}

.copyable-code__button:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}
</style>
