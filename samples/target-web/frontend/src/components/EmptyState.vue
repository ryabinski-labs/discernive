<script setup>
defineProps({
  title: { type: String, required: true },
  hint: { type: String, default: '' },
})
</script>

<template>
  <div class="empty">
    <h3>{{ title }}</h3>
    <p v-if="hint">{{ hint }}</p>
    <slot />
  </div>
</template>

<style scoped>
.empty {
  text-align: center;
  padding: var(--space-8) var(--space-4);
  color: var(--ink-soft);
  border: 1px dashed var(--line-strong);
  border-radius: var(--radius-lg);
}
.empty h3 {
  color: var(--ink);
}
</style>
