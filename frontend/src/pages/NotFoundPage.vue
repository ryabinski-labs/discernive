<script setup lang="ts">
import AppButton from '../components/AppButton.vue'
</script>

<template>
  <section class="not-found">
    <p class="not-found__code">404</p>
    <h1 class="not-found__title">Page not found</h1>
    <p class="not-found__description">The page you're looking for doesn't exist or may have moved.</p>
    <AppButton :to="{ name: 'home' }" variant="primary">Back to overview</AppButton>
  </section>
</template>

<style scoped>
.not-found {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: var(--space-3);
  padding: var(--space-10) var(--space-6);
}

.not-found__code {
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--color-accent);
  letter-spacing: 0.08em;
}

.not-found__title {
  font-size: var(--text-xl);
  font-weight: 700;
  color: var(--color-text);
}

.not-found__description {
  color: var(--color-text-muted);
  margin-bottom: var(--space-2);
}
</style>
