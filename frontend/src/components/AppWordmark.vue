<script setup lang="ts">
// The product wordmark. `markOnly` renders just the dial-and-check mark (used
// in the collapsed AppShell sidebar rail); the default renders mark + text.
// All color comes from tokens.css custom properties via the scoped classes
// below — never a literal hex value, so the mark tracks the palette if the
// accent ever changes.
withDefaults(
  defineProps<{
    markOnly?: boolean
  }>(),
  { markOnly: false },
)
</script>

<template>
  <span class="wordmark" :class="{ 'wordmark--mark-only': markOnly }">
    <svg class="wordmark__mark" viewBox="0 0 32 32" width="24" height="24" role="img" aria-label="Discernive">
      <rect class="wordmark__mark-bg" x="0" y="0" width="32" height="32" rx="8" />
      <circle
        class="wordmark__mark-dial"
        cx="16"
        cy="16"
        r="10"
        fill="none"
        stroke-width="2"
        stroke-linecap="round"
        stroke-dasharray="47 15.8"
        transform="rotate(-90 16 16)"
      />
      <path
        class="wordmark__mark-check"
        d="M10.5 16.5 L14 20 L21.5 11.5"
        fill="none"
        stroke-width="2.75"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
    <span v-if="!markOnly" class="wordmark__text">Discernive</span>
  </span>
</template>

<style scoped>
.wordmark {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}

.wordmark__mark-bg {
  fill: var(--color-accent);
}

.wordmark__mark-dial {
  stroke: var(--color-accent-contrast);
  stroke-opacity: 0.5;
}

.wordmark__mark-check {
  stroke: var(--color-accent-contrast);
}

.wordmark__text {
  font-size: var(--text-md);
  font-weight: var(--weight-bold);
  letter-spacing: -0.01em;
  color: var(--color-text);
  white-space: nowrap;
}
</style>
