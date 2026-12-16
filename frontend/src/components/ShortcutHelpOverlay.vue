<script setup lang="ts">
// Pressing `?` anywhere opens this. It renders `useShortcutRegistry()`
// directly — a `v-for` over the live registry, nothing hand-written — so it
// can never drift from the shortcuts actually wired up (see
// src/composables/useShortcuts.ts and frontend/README-design.md § Keyboard
// model). Mounted once, from AppShell.vue, so every screen gets it.
import AppModal from './AppModal.vue'
import KeyboardHint from './KeyboardHint.vue'
import { useHelpOverlay, useShortcutRegistry } from '../composables/useShortcuts'

const { isOpen, close } = useHelpOverlay()
const shortcuts = useShortcutRegistry()
</script>

<template>
  <AppModal :open="isOpen" title="Keyboard shortcuts" @close="close">
    <ul class="shortcut-help__list" aria-label="Keyboard shortcuts">
      <li v-for="shortcut in shortcuts" :key="shortcut.id" class="shortcut-help__row">
        <KeyboardHint :keys="shortcut.keys" mode="sequence" />
        <span class="shortcut-help__description">{{ shortcut.description }}</span>
      </li>
    </ul>
  </AppModal>
</template>

<style scoped>
.shortcut-help__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  list-style: none;
}

.shortcut-help__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
}

.shortcut-help__description {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}
</style>
