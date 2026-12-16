<script setup lang="ts">
// The one loading-state primitive. Every panel that fetches data renders N of
// these in the shape of what's coming (a row, a card, a line of text) rather
// than a spinner — a shape-matched skeleton reads as "this specific content
// is on its way," a spinner reads as "something, somewhere, is happening."
withDefaults(
  defineProps<{
    /** Preset shapes match the primitives most screens actually wait on. */
    variant?: 'text' | 'row' | 'card'
    width?: string
  }>(),
  { variant: 'text', width: undefined },
)
</script>

<template>
  <div
    class="loading-skeleton"
    :class="`loading-skeleton--${variant}`"
    :style="width ? { width } : undefined"
    role="status"
    aria-label="Loading"
  >
    <span class="sr-only">Loading…</span>
  </div>
</template>

<style scoped>
.loading-skeleton {
  border-radius: var(--radius-sm);
  background: linear-gradient(
    100deg,
    var(--color-surface-sunken) 30%,
    var(--color-border) 50%,
    var(--color-surface-sunken) 70%
  );
  background-size: 200% 100%;
  animation: loading-skeleton-shimmer 1.4s ease-in-out infinite;
}

.loading-skeleton--text {
  height: 0.75rem;
  width: 100%;
}

.loading-skeleton--row {
  height: var(--row-height-dense);
  width: 100%;
  border-radius: var(--radius-md);
}

.loading-skeleton--card {
  height: 6rem;
  width: 100%;
  border-radius: var(--radius-lg);
}

@keyframes loading-skeleton-shimmer {
  0% {
    background-position: 200% 0;
  }
  100% {
    background-position: -200% 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .loading-skeleton {
    animation-duration: 3s;
  }
}
</style>
