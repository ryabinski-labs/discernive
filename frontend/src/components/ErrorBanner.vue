<script setup lang="ts">
// The one page/section-level error primitive — a failed request, a blocked
// run, a config rejected at input time. Always states what happened and
// what to do next (interface standard: never a bare status code or stack
// trace); `retry` is optional because not every error is retryable.
withDefaults(
  defineProps<{
    title: string
    description: string
    retryLabel?: string
  }>(),
  { retryLabel: undefined },
)

const emit = defineEmits<{
  retry: []
}>()
</script>

<template>
  <div class="error-banner" role="alert">
    <svg class="error-banner__icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
      <path
        d="M10 2 1.5 17h17L10 2Z"
        fill="none"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linejoin="round"
      />
      <path d="M10 8v4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
      <circle cx="10" cy="14.5" r="0.9" fill="currentColor" />
    </svg>
    <div class="error-banner__body">
      <p class="error-banner__title">{{ title }}</p>
      <p class="error-banner__description">{{ description }}</p>
    </div>
    <button v-if="retryLabel" type="button" class="error-banner__retry" @click="emit('retry')">
      {{ retryLabel }}
    </button>
  </div>
</template>

<style scoped>
.error-banner {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  padding: var(--space-4);
  background: var(--color-fail-wash);
  border: 1px solid var(--color-fail);
  border-radius: var(--radius-md);
}

.error-banner__icon {
  flex: none;
  margin-top: 0.1rem;
  color: var(--color-fail);
}

.error-banner__body {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}

.error-banner__title {
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
  color: var(--color-fail-text);
}

.error-banner__description {
  font-size: var(--text-sm);
  color: var(--color-fail-text);
  line-height: var(--leading-normal);
}

.error-banner__retry {
  flex: none;
  height: var(--space-7);
  padding: 0 var(--space-3);
  background: var(--color-surface);
  color: var(--color-fail-text);
  border: 1px solid var(--color-fail);
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  cursor: pointer;
}

.error-banner__retry:hover {
  background: var(--color-fail-wash);
}

.error-banner__retry:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}
</style>
