<script setup>
const props = defineProps({
  page: { type: Number, required: true },
  totalPages: { type: Number, required: true },
})
const emit = defineEmits(['change'])

function go(delta) {
  const next = props.page + delta
  if (next >= 1 && next <= props.totalPages) emit('change', next)
}
</script>

<template>
  <nav class="pagination" aria-label="Notes pages">
    <button
      type="button"
      class="btn btn--secondary"
      :disabled="page <= 1"
      @click="go(-1)"
    >
      ← Previous
    </button>
    <span class="pagination__status">Page {{ page }} of {{ totalPages }}</span>
    <button
      type="button"
      class="btn btn--secondary"
      :disabled="page >= totalPages"
      @click="go(1)"
    >
      Next →
    </button>
  </nav>
</template>

<style scoped>
.pagination {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-4);
  margin-top: var(--space-5);
}
.pagination__status {
  color: var(--ink-soft);
  font-size: 0.85rem;
  font-variant-numeric: tabular-nums;
}
</style>
