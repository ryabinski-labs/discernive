<script setup lang="ts">
import StatusDot from './StatusDot.vue'
import type { Status } from './StatusDot.vue'

// A labeled pill. `tone` accepts the five status treatments (pass/warn/
// fail/blocked/untested — each a distinct hue + StatusDot shape) plus two
// non-status tones (`neutral`, `accent`) for tags that aren't a pass/fail
// judgment (roles, surfaces, provenance labels).
type Tone = Status | 'neutral' | 'accent' | 'severity-medium'

const STATUS_TONES: Status[] = ['pass', 'warn', 'fail', 'blocked', 'untested']

const props = withDefaults(
  defineProps<{
    tone?: Tone
    /** Hides the leading StatusDot even for a status tone — for contexts
     *  (e.g. inside a StatusDot-led table cell) where it would duplicate. */
    hideDot?: boolean
  }>(),
  { tone: 'neutral', hideDot: false },
)

const isStatusTone = (tone: Tone): tone is Status => (STATUS_TONES as Tone[]).includes(tone)
</script>

<template>
  <span class="app-badge" :class="`app-badge--${tone}`">
    <StatusDot v-if="isStatusTone(props.tone) && !hideDot" :status="props.tone" size="sm" />
    <slot />
  </span>
</template>

<style scoped>
.app-badge {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  height: 1.25rem;
  padding: 0 var(--space-2);
  border-radius: var(--radius-full);
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  line-height: 1;
  white-space: nowrap;
}

.app-badge--pass {
  background: var(--color-pass-wash);
  color: var(--color-pass-text);
}

.app-badge--warn {
  background: var(--color-warn-wash);
  color: var(--color-warn-text);
}

.app-badge--fail {
  background: var(--color-fail-wash);
  color: var(--color-fail-text);
}

.app-badge--blocked {
  background: var(--color-blocked-wash);
  color: var(--color-blocked-text);
}

.app-badge--untested {
  background: var(--color-untested-wash);
  color: var(--color-untested-text);
  border: 1px dashed var(--color-border-strong);
}

.app-badge--neutral {
  background: var(--color-surface-sunken);
  color: var(--color-text-muted);
}

/* Severity's middle step — see tokens.css. Not `accent`, which is the
   interactive blue and must not double as a severity. */
.app-badge--severity-medium {
  background: var(--color-severity-medium-wash);
  color: var(--color-severity-medium-text);
}

.app-badge--accent {
  background: var(--color-accent-wash);
  color: var(--color-accent-hover);
}
</style>
