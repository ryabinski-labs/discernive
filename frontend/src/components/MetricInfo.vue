<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue'

import { GLOSSARY, type GlossaryKey } from '../utils/glossary'

/**
 * The "what does this number mean" affordance beside a metric label.
 *
 * Deliberately a <button>, not a `title` attribute and not a hover-only
 * tooltip. A `title` is invisible to touch entirely and announced
 * inconsistently by screen readers; a hover-only popover is unreachable by
 * keyboard and unreachable on a phone, which is where a third of this
 * report is read. So: a real focusable control, opened by click or Enter,
 * closed by Escape, by clicking away, or by clicking it again.
 *
 * The panel is rendered inline (not teleported) and positioned absolutely
 * against its wrapper, so it inherits the surrounding stacking context and
 * cannot outlive its label the way a body-level tooltip can when the row it
 * describes scrolls away.
 */
const props = defineProps<{
  metric: GlossaryKey
  /** Overrides the accessible name. Defaults to the glossary term. */
  label?: string
}>()

const entry = computed(() => GLOSSARY[props.metric])
const open = ref(false)

const uid = useId()
const panelId = `metric-info-${uid}`

const triggerRef = ref<HTMLButtonElement | null>(null)
const wrapperRef = ref<HTMLElement | null>(null)

function close() {
  open.value = false
}

function toggle() {
  open.value = !open.value
}

// Escape closes and returns focus to the trigger — otherwise a keyboard
// reader who dismisses the panel is left with focus on <body> and has to
// tab from the top of the document to get back to where they were.
function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return
  event.stopPropagation()
  close()
  triggerRef.value?.focus()
}

function onDocumentPointerDown(event: MouseEvent) {
  const wrapper = wrapperRef.value
  if (wrapper && event.target instanceof Node && !wrapper.contains(event.target)) close()
}

// Bound only while open. A listener per glossary term on every report render
// would be ~15 permanent document listeners on a page that already carries a
// table of 48 rows.
watch(open, (isOpen) => {
  if (isOpen) {
    document.addEventListener('pointerdown', onDocumentPointerDown)
  } else {
    document.removeEventListener('pointerdown', onDocumentPointerDown)
  }
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown)
})
</script>

<template>
  <span ref="wrapperRef" class="metric-info" @keydown="onKeydown">
    <button
      ref="triggerRef"
      type="button"
      class="metric-info__trigger"
      :aria-expanded="open"
      :aria-controls="panelId"
      :aria-label="`What ${label ?? entry.term} means`"
      @click="toggle"
    >
      <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
        <circle cx="8" cy="8" r="6.6" fill="none" stroke="currentColor" stroke-width="1.3" />
        <path d="M8 7.1v4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" fill="none" />
        <circle cx="8" cy="4.9" r="0.85" fill="currentColor" />
      </svg>
    </button>
    <span v-if="open" :id="panelId" class="metric-info__panel" role="note">
      <span class="metric-info__term">{{ entry.term }}</span>
      <span class="metric-info__what">{{ entry.what }}</span>
      <span class="metric-info__action">{{ entry.action }}</span>
    </span>
  </span>
</template>

<style scoped>
.metric-info {
  position: relative;
  display: inline-flex;
  vertical-align: middle;
}

.metric-info__trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  /* 24px, WCAG 2.2's minimum pointer target, even though the drawn glyph is
     13px — the icon reads as a quiet annotation while the hit area stays
     usable with a thumb. */
  width: 1.5rem;
  height: 1.5rem;
  padding: 0;
  border: 0;
  border-radius: var(--radius-full);
  background: none;
  color: var(--color-text-faint);
  cursor: pointer;
}

.metric-info__trigger:hover,
.metric-info__trigger[aria-expanded='true'] {
  color: var(--color-accent);
  background: var(--color-accent-wash);
}

.metric-info__trigger:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 1px;
}

.metric-info__panel {
  position: absolute;
  top: calc(100% + var(--space-1));
  left: 0;
  z-index: var(--z-dropdown);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  width: max-content;
  max-width: min(22rem, calc(100vw - var(--space-8)));
  padding: var(--space-3);
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  box-shadow: var(--shadow-md, 0 6px 20px rgba(0, 0, 0, 0.12));
  text-align: left;
  white-space: normal;
}

.metric-info__term {
  font-size: var(--text-xs);
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--color-text-faint);
}

.metric-info__what {
  font-size: var(--text-sm);
  font-weight: 400;
  line-height: 1.5;
  color: var(--color-text);
}

/* The action line is the half a reader actually needs, so it is set apart
   rather than run on as a third sentence in the same paragraph. */
.metric-info__action {
  font-size: var(--text-sm);
  font-weight: 400;
  line-height: 1.5;
  padding-top: var(--space-2);
  border-top: 1px solid var(--color-border);
  color: var(--color-text-muted);
}
</style>
