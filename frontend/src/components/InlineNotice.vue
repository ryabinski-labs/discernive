<script setup lang="ts">
// The one inline-feedback primitive: form errors, success confirmations and
// API failures all render through this instead of ad-hoc colored <p> tags.
withDefaults(
  defineProps<{
    tone?: 'danger' | 'warn' | 'success' | 'neutral'
  }>(),
  { tone: 'neutral' },
)
</script>

<template>
  <p class="inline-notice" :class="`inline-notice--${tone}`" role="status">
    <slot />
  </p>
</template>

<style scoped>
.inline-notice {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
  border-radius: var(--radius-md);
  font-size: var(--text-sm);
  line-height: var(--leading-tight);
}

.inline-notice--neutral {
  background: var(--color-surface-sunken);
  color: var(--color-text-muted);
}

.inline-notice--danger {
  background: var(--color-danger-wash);
  color: var(--color-danger);
}

/* For the notices that report a cost or a caveat rather than a failure —
 * a run that overspent its ceiling is not the same event as a run that lost
 * coverage, and painting both in danger red taught operators to read the
 * cheaper one as the more expensive one. Takes --color-warn-text rather than
 * --color-warn: the wash is light, and only the -text variant clears
 * contrast against it. */
.inline-notice--warn {
  background: var(--color-warn-wash);
  color: var(--color-warn-text);
}

.inline-notice--success {
  background: var(--color-success-wash);
  color: var(--color-success);
}
</style>
