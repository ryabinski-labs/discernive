<script setup>
defineProps({
  // 'error' | 'success' | 'info'
  kind: { type: String, default: 'info' },
})
</script>

<template>
  <div class="alert" :class="`alert--${kind}`" role="alert">
    <slot />
  </div>
</template>

<style scoped>
.alert {
  padding: var(--space-3) var(--space-4);
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  font-size: 0.9rem;
  margin-bottom: var(--space-4);
}
.alert--error {
  background: var(--danger-soft);
  border-color: var(--danger);
  color: var(--danger);
}
.alert--success {
  background: var(--success-soft);
  border-color: var(--success);
  color: var(--success);
}
.alert--info {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: #7a3c17;
}
</style>
