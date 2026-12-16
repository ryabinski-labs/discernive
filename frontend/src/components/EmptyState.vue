<script setup lang="ts">
// The one empty-state primitive for the app: what belongs here, and how to put
// it there. Reused by every list/panel instead of each screen inventing its own
// "nothing here" copy — see docs/CONVENTIONS.md interface standard.
defineProps<{
  title: string
  description: string
}>()
</script>

<template>
  <div class="empty-state" role="status">
    <div class="empty-state__icon" aria-hidden="true">
      <slot name="icon" />
    </div>
    <p class="empty-state__title">{{ title }}</p>
    <p class="empty-state__description">{{ description }}</p>
    <div v-if="$slots.action" class="empty-state__action">
      <slot name="action" />
    </div>
  </div>
</template>

<style scoped>
.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: var(--space-2);
  padding: var(--space-8) var(--space-4);
  border: 1px dashed var(--color-border-strong);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
}

.empty-state__icon {
  color: var(--color-text-faint);
}

.empty-state__title {
  font-size: var(--text-base);
  font-weight: 600;
  color: var(--color-text);
}

.empty-state__description {
  max-width: 32ch;
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}

.empty-state__action {
  margin-top: var(--space-2);
}
</style>
