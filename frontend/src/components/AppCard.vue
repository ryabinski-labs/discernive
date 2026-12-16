<script setup lang="ts">
// The one surface-container primitive — every card-shaped panel in the app
// (project cards, capability groups, run summaries) composes this rather
// than rolling its own border/radius/shadow. `interactive` adds hover/focus
// affordances for cards that are really links/buttons in disguise.
withDefaults(
  defineProps<{
    interactive?: boolean
    /** Statically applies the :hover / :focus-visible look for the
     *  /_design gallery — see AppButton.vue for the same convention. */
    forceState?: 'hover' | 'focus'
  }>(),
  { interactive: false, forceState: undefined },
)
</script>

<template>
  <component
    :is="interactive ? 'button' : 'div'"
    class="app-card"
    :class="{
      'app-card--interactive': interactive,
      'app-card--force-hover': forceState === 'hover',
      'app-card--force-focus': forceState === 'focus',
    }"
    :type="interactive ? 'button' : undefined"
  >
    <header v-if="$slots.header" class="app-card__header">
      <slot name="header" />
    </header>
    <div class="app-card__body">
      <slot />
    </div>
    <footer v-if="$slots.footer" class="app-card__footer">
      <slot name="footer" />
    </footer>
  </component>
</template>

<style scoped>
.app-card {
  display: block;
  width: 100%;
  text-align: left;
  background: var(--color-surface);
  border: var(--border-hairline);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-sm);
  font: inherit;
  color: inherit;
  padding: var(--space-5);
}

.app-card__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  margin-bottom: var(--space-3);
  padding-bottom: var(--space-3);
  border-bottom: var(--border-hairline);
}

.app-card__footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-2);
  margin-top: var(--space-3);
  padding-top: var(--space-3);
  border-top: var(--border-hairline);
}

.app-card--interactive {
  cursor: pointer;
  transition:
    border-color var(--duration-fast) var(--ease-standard),
    box-shadow var(--duration-fast) var(--ease-standard);
}

.app-card--interactive:hover {
  border-color: var(--color-border-strong);
  box-shadow: var(--shadow-md);
}

.app-card--interactive:focus-visible {
  outline: none;
  border-color: var(--color-accent);
  box-shadow: var(--focus-ring);
}

.app-card--force-hover {
  border-color: var(--color-border-strong);
  box-shadow: var(--shadow-md);
}

.app-card--force-focus {
  outline: none;
  border-color: var(--color-accent);
  box-shadow: var(--focus-ring);
}
</style>
