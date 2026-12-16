<script setup lang="ts">
// A small "here's the shortcut" chip — e.g. next to the Table's empty state,
// in a footer bar ("↑↓ / j k navigate · ↵ open · esc close"), or a row in
// ShortcutHelpOverlay. Renders each key in its own <kbd> so a sequence like
// "⌘K" is visually distinct from a combo like "j / k". `mode` picks the
// separator's meaning: "or" (default) for alternative keys that each do the
// same thing ("↑ / ↓"), "sequence" for a chord where order matters ("g → d"
// — press g, then d).
withDefaults(
  defineProps<{
    keys: string[]
    mode?: 'or' | 'sequence'
  }>(),
  { mode: 'or' },
)
</script>

<template>
  <span class="keyboard-hint">
    <template v-for="(key, index) in keys" :key="key + index">
      <kbd class="keyboard-hint__key">{{ key }}</kbd>
      <span v-if="index < keys.length - 1" class="keyboard-hint__sep" aria-hidden="true">{{
        mode === 'sequence' ? '→' : '/'
      }}</span>
    </template>
    <span v-if="$slots.default" class="keyboard-hint__label"><slot /></span>
  </span>
</template>

<style scoped>
.keyboard-hint {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}

.keyboard-hint__key {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 1.25rem;
  height: 1.25rem;
  padding: 0 var(--space-1);
  background: var(--color-surface-sunken);
  border: var(--border-hairline-strong);
  border-radius: var(--radius-sm);
  font-family: var(--font-mono);
  font-size: 0.6875rem;
  line-height: 1;
  color: var(--color-text-muted);
}

.keyboard-hint__sep {
  color: var(--color-text-faint);
}

.keyboard-hint__label {
  margin-left: var(--space-1);
}
</style>
