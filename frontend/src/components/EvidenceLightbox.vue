<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import AppModal from './AppModal.vue'

/**
 * A captured screenshot at a size worth looking at, with prev/next through
 * the rest of the run's screenshots.
 *
 * Screenshots are the one artifact whose entire value is being *seen*. The
 * accordion the report has today shows them one at a time, at whatever width
 * the card happens to be, and getting from the first to the fourth means
 * collapsing three panels. Reviewing a run's screenshots is a sweep, not a
 * series of lookups, so it gets a surface built for sweeping.
 *
 * The bytes come from the control plane, already fetched by the parent —
 * this component never issues a request and never treats a model-authored
 * string as an address. See ReportPage's note beside `openEvidenceImage`.
 */
export interface LightboxItem {
  evidence_id: string
  caption?: string
  kind: string
  sha256?: string
  size_bytes?: number
}

const props = defineProps<{
  open: boolean
  items: LightboxItem[]
  index: number
  /** A `data:` URL for the current item, or null while it is being fetched. */
  src: string | null
  errorMessage?: string
}>()

const emit = defineEmits<{
  close: []
  'update:index': [number]
}>()

const current = computed<LightboxItem | null>(() => props.items[props.index] ?? null)
const hasPrev = computed(() => props.index > 0)
const hasNext = computed(() => props.index < props.items.length - 1)

/**
 * Fit-to-screen is the default and actual size is the exception, not the
 * other way round: the first thing a reader wants from a capture is the
 * whole page at once, and only then a legible look at one control on it. A
 * full-page capture is several thousand pixels tall, so "actual size" is
 * always a scroll — which is the cost of asking for it, not the price of
 * opening the viewer.
 */
const actualSize = ref(false)

// Zoom belongs to the screenshot being looked at, not to the viewer. Stepping
// to the next capture, or reopening the viewer, starts from fit again.
watch(
  () => [props.index, props.open],
  () => {
    actualSize.value = false
  },
)

function go(delta: number) {
  const next = props.index + delta
  if (next < 0 || next >= props.items.length) return
  emit('update:index', next)
}

// Arrow keys are what a person reaches for in a viewer without being told.
// AppModal already owns Escape and the focus trap, so this only adds the
// two keys it does not handle — and only while the dialog has focus, which
// it does, because AppModal traps it there.
function onKeydown(event: KeyboardEvent) {
  if (event.key === 'ArrowLeft') {
    event.preventDefault()
    go(-1)
  } else if (event.key === 'ArrowRight') {
    event.preventDefault()
    go(1)
  }
}

function formatBytes(size: number | undefined): string {
  if (typeof size !== 'number') return ''
  if (size < 1024) return `${size} B`
  return `${(size / 1024).toFixed(1)} KB`
}
</script>

<template>
  <!-- `size="full"` because a capture is only evidence if it can be seen:
       the default reading-width dialog is narrower than the screenshots it
       was being asked to hold. -->
  <AppModal
    :open="open"
    size="full"
    :title="current?.caption || current?.evidence_id || 'Captured screenshot'"
    @close="emit('close')"
  >
    <div class="evidence-lightbox" :class="{ 'evidence-lightbox--actual': actualSize }" @keydown="onKeydown">
      <div class="evidence-lightbox__stage">
        <button
          type="button"
          class="evidence-lightbox__step evidence-lightbox__step--prev"
          :disabled="!hasPrev"
          aria-label="Previous screenshot"
          @click="go(-1)"
        >
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <path
              d="M10 2 4 8l6 6"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </button>

        <!-- The frame, not the image, owns the box. It takes whatever height
             the dialog has left and the image is fitted inside it, so a
             capture of any shape lands whole instead of pushing the panel
             wider or taller than the viewport. At actual size the same frame
             becomes the scroller. -->
        <div
          class="evidence-lightbox__frame"
          :tabindex="actualSize ? 0 : undefined"
          :role="actualSize ? 'group' : undefined"
          :aria-label="actualSize ? 'Screenshot at actual size — scrollable' : undefined"
        >
          <p v-if="errorMessage" class="evidence-lightbox__message">{{ errorMessage }}</p>
          <!-- Alt text falls back to the caption the capture recorded: a
               screenshot with no accessible description is evidence only for
               readers who can see it. -->
          <img
            v-else-if="src"
            class="evidence-lightbox__image"
            :src="src"
            :alt="current?.caption || 'Screenshot captured during this run'"
            @click="actualSize = !actualSize"
          />
          <p v-else class="evidence-lightbox__message">Loading screenshot…</p>
        </div>

        <button
          type="button"
          class="evidence-lightbox__step evidence-lightbox__step--next"
          :disabled="!hasNext"
          aria-label="Next screenshot"
          @click="go(1)"
        >
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <path
              d="M6 2l6 6-6 6"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </button>
      </div>

      <footer class="evidence-lightbox__foot">
        <div class="evidence-lightbox__meta">
          <span class="evidence-lightbox__position" role="status">
            Screenshot {{ index + 1 }} of {{ items.length }}
          </span>
          <!-- The keyboard-reachable half of the zoom affordance; clicking
               the capture itself is the other. Only offered once there are
               bytes to zoom into. -->
          <button
            v-if="src && !errorMessage"
            type="button"
            class="evidence-lightbox__zoom"
            :aria-pressed="actualSize"
            @click="actualSize = !actualSize"
          >
            {{ actualSize ? 'Fit to screen' : 'Actual size' }}
          </button>
        </div>
        <!-- Same reason the accordion shows it: the digest was computed by
             the control plane over exactly these bytes, so a reader can
             verify the artifact rather than take our word for it. -->
        <span v-if="current?.sha256" class="evidence-lightbox__digest">
          sha256 <code>{{ current.sha256 }}</code>
          <template v-if="current.size_bytes"> · {{ formatBytes(current.size_bytes) }}</template>
        </span>
      </footer>
    </div>
  </AppModal>
</template>

<style scoped>
/* Fills the dialog body rather than asking it for a width. The old
 * `min-width: min(60rem, 80vw)` could never work: AppModal's body scrolls, so
 * a min-content demand from in here never reached the dialog — it produced a
 * 32rem panel with 60rem of content clipped inside it. */
.evidence-lightbox {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.evidence-lightbox__stage {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: stretch;
  gap: var(--space-3);
}

.evidence-lightbox__frame {
  flex: 1;
  min-width: 0;
  display: flex;
  overflow: auto;
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
}

.evidence-lightbox__frame:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}

/* Two rules doing the work the old `max-height: 70vh` could not: the capture
 * is bounded by the frame it is in, not by a fraction of the viewport the
 * dialog's own chrome then has to share.
 *
 * `margin: auto` rather than `justify-content: center` — it centres the
 * capture and still lets both overflow edges be scrolled to at actual size,
 * which centring a flex item does not. The border sits on the capture rather
 * than the frame, because a tall page fitted to height leaves the frame
 * mostly empty and an outline drawn round that reads as the screenshot
 * being that shape. */
.evidence-lightbox__image {
  margin: auto;
  display: block;
  max-width: 100%;
  max-height: 100%;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  cursor: zoom-in;
}

/* Actual size lifts the fit and hands the overflow to the frame's scroller.
 * Nothing upscales in either mode — a capture smaller than the frame stays
 * at its own size, because a blown-up screenshot is not more evidence. */
.evidence-lightbox--actual .evidence-lightbox__image {
  max-width: none;
  max-height: none;
  cursor: zoom-out;
}

.evidence-lightbox__message {
  margin: auto;
  padding: var(--space-6);
  text-align: center;
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}

.evidence-lightbox__step {
  flex: none;
  align-self: center;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2.5rem;
  height: 2.5rem;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-full);
  background: var(--color-surface);
  color: var(--color-text);
  cursor: pointer;
}

.evidence-lightbox__step:hover:not(:disabled) {
  background: var(--color-surface-sunken);
}

.evidence-lightbox__step:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}

.evidence-lightbox__step:disabled {
  opacity: 0.35;
  cursor: default;
}

.evidence-lightbox__foot {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-2);
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}

.evidence-lightbox__meta {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.evidence-lightbox__position {
  font-variant-numeric: tabular-nums;
}

.evidence-lightbox__zoom {
  flex: none;
  padding: var(--space-1) var(--space-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  color: var(--color-text-muted);
  font: inherit;
  cursor: pointer;
}

.evidence-lightbox__zoom:hover {
  background: var(--color-surface-sunken);
  color: var(--color-text);
}

.evidence-lightbox__zoom:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}

.evidence-lightbox__digest {
  /* Never truncated: the digest is the reader's only way to check that these
     bytes are the bytes the control plane hashed. It wraps onto its own line
     on a narrow viewport rather than being cut short. */
  flex: 1 1 20rem;
  min-width: 0;
  text-align: right;
  color: var(--color-text-faint);
  /* A 64-character hex digest has no break opportunities of its own, so
     without this it forces the dialog wider than the viewport. */
  overflow-wrap: anywhere;
}

/* Breakpoint literal mirrors BREAKPOINTS.md — see src/styles/breakpoints.ts. */
@media (max-width: 768px) {
  .evidence-lightbox__stage {
    gap: var(--space-2);
  }

  .evidence-lightbox__digest {
    flex-basis: 100%;
    text-align: left;
  }
}
</style>
