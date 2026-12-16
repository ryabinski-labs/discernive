<script setup lang="ts">
// The public landing surface (docs/PRD.md § 13 M1 — "Go control plane,
// DynamoDB, magic-link auth, minimal Vue UI, Mode B (URL only), D1/D2 only,
// single tenant"). This page states exactly that scope and nothing wider:
// two scored dimensions, one input mode (a deployed non-production URL plus
// a signed non-production attestation, PRD § 7.2 Mode B), one sign-in
// action. It intentionally does not describe D3–D7, Mode A repo bring-up,
// or any auth/tenancy model beyond what has shipped — see the `notYet` list
// below, which exists so the page names its own limits rather than letting
// silence imply a wider surface than M1 has built.
import AppButton from '../components/AppButton.vue'
import AppCard from '../components/AppCard.vue'
import AppWordmark from '../components/AppWordmark.vue'

const dimensions = [
  {
    name: 'Functional correctness',
    detail: 'Happy path and worst-case/edge/compound conditions, tested end to end.',
  },
  {
    name: 'Reliability & error handling',
    detail: 'Graceful failure, validation, recovery, and state after interruption.',
  },
]

const notYet = [
  'Bringing your product up from its own source repository — supply a running URL instead.',
  'Scoring beyond functional correctness and reliability — further dimensions arrive in later releases.',
  'Comparing runs or tracking a score over time — this release reports one run at a time.',
]
</script>

<template>
  <section class="home">
    <div class="home__brand brand-standin"><AppWordmark /></div>

    <div class="home__hero">
      <p class="home__eyebrow">Discernive.com | deployed URL testing</p>
      <h1 class="home__title">Understand your running product, then test it with evidence.</h1>
      <p class="home__subtitle">
        Discernive maps capabilities from a deployed, non-production URL, tests them end to end, and reports
        functional correctness and reliability with reproducible evidence. You remain in control of the
        environment it can exercise and sign a non-production attestation before a run begins.
      </p>
      <AppButton :to="{ name: 'login' }" variant="primary">Start testing with Discernive</AppButton>
    </div>

    <div class="home__panels">
      <AppCard>
        <template #header>
          <h2 class="home__panel-title">Scored today</h2>
        </template>
        <ul class="home__dimensions" aria-label="Scored quality dimensions">
          <li v-for="dimension in dimensions" :key="dimension.name" class="home__dimension">
            <span class="home__dimension-name">{{ dimension.name }}</span>
            <span class="home__dimension-detail">{{ dimension.detail }}</span>
          </li>
        </ul>
      </AppCard>

      <AppCard>
        <template #header>
          <h2 class="home__panel-title">Not in this release</h2>
        </template>
        <ul class="home__scope" aria-label="Deliberately out of scope for this release">
          <li v-for="item in notYet" :key="item" class="home__scope-item">{{ item }}</li>
        </ul>
      </AppCard>
    </div>
  </section>
</template>

<style scoped>
.home {
  max-width: 60rem;
  margin: 0 auto;
  padding: var(--space-10) var(--space-6);
  display: flex;
  flex-direction: column;
  gap: var(--space-8);
}

/* `.home__brand` deliberately carries no `display`. Scoped styles compile to
 * `.home__brand[data-v-…]`, which outranks the plain `.brand-standin` utility
 * in main.css — redeclaring `display: flex` here would quietly beat the
 * utility's `display: none` and put the duplicate wordmark straight back. */

.home__hero {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-4);
  max-width: 42rem;
}

.home__eyebrow {
  font-size: var(--text-xs);
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--color-accent);
}

.home__title {
  font-size: var(--text-xl);
  font-weight: 700;
  letter-spacing: -0.01em;
  line-height: var(--leading-tight);
  color: var(--color-text);
}

.home__subtitle {
  font-size: var(--text-lg);
  color: var(--color-text-muted);
  line-height: var(--leading-normal);
}

.home__panels {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr));
  gap: var(--space-4);
  align-items: start;
}

.home__panel-title {
  font-size: var(--text-sm);
  font-weight: var(--weight-bold);
  color: var(--color-text);
}

.home__dimensions,
.home__scope {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  list-style: none;
  margin: 0;
  padding: 0;
}

.home__dimension {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.home__dimension-name {
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--color-text);
}

.home__dimension-detail,
.home__scope-item {
  font-size: var(--text-xs);
  color: var(--color-text-muted);
  line-height: var(--leading-normal);
}
</style>
