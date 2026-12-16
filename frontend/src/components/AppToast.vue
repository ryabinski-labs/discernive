<script setup lang="ts">
// A single toast — transient, non-blocking confirmation ("Run started",
// "Saved") or a recoverable error. Screens don't position these themselves;
// a future ToastHost stacks them at a fixed corner. This primitive only
// owns its own card: role, tone and dismiss.
withDefaults(
  defineProps<{
    tone?: 'neutral' | 'success' | 'danger'
    title: string
    description?: string
    dismissible?: boolean
  }>(),
  { tone: 'neutral', description: undefined, dismissible: true },
)

const emit = defineEmits<{
  dismiss: []
}>()
</script>

<template>
  <div class="app-toast" :class="`app-toast--${tone}`" role="status" aria-live="polite">
    <span class="app-toast__indicator" aria-hidden="true" />
    <div class="app-toast__body">
      <p class="app-toast__title">{{ title }}</p>
      <p v-if="description" class="app-toast__description">{{ description }}</p>
    </div>
    <button
      v-if="dismissible"
      type="button"
      class="app-toast__dismiss"
      aria-label="Dismiss notification"
      @click="emit('dismiss')"
    >
      <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
        <path d="M2 2l12 12M14 2 2 14" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
      </svg>
    </button>
  </div>
</template>

<style scoped>
.app-toast {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  width: 20rem;
  max-width: 100%;
  padding: var(--space-3) var(--space-4);
  background: var(--color-text);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-lg);
}

.app-toast__indicator {
  flex: none;
  margin-top: 0.35rem;
  width: 0.5rem;
  height: 0.5rem;
  border-radius: var(--radius-full);
  background: var(--color-accent);
}

.app-toast--success .app-toast__indicator {
  background: var(--color-pass);
}

.app-toast--danger .app-toast__indicator {
  background: var(--color-fail);
}

.app-toast__body {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}

.app-toast__title {
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
  color: var(--color-surface);
}

.app-toast__description {
  font-size: var(--text-xs);
  color: var(--color-border);
  line-height: var(--leading-normal);
}

.app-toast__dismiss {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--space-6);
  height: var(--space-6);
  background: transparent;
  border: none;
  border-radius: var(--radius-sm);
  color: var(--color-border);
  cursor: pointer;
}

.app-toast__dismiss:hover {
  background: var(--color-inverse-hover);
  color: var(--color-surface);
}

.app-toast__dismiss:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}
</style>
