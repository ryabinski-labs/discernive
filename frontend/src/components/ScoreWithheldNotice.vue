<script setup lang="ts">
// The one place a *withheld* score renders — the mirror image of
// ScoreSurface.vue's "the one place a score renders" contract
// (CONVENTIONS.md invariant 7 / PRD UX-2, UX-8). A run whose disclosed
// run_mode is missing or unrecognised (see utils/runMode.ts's
// isValidRunMode) cannot be labelled live vs replay, so no score, grade,
// coverage % or recall estimate renders for it anywhere — this is what
// shows in its place instead, identically on the Report screen (inside the
// Score Integrity block) and the Dashboard (in place of that run's
// ScoreSurface), so an operator sees the same explanation regardless of
// which screen they're on.
import { SCORE_WITHHELD_REASON } from '../utils/runMode'

// A score can be withheld for two different reasons now, and the reader needs
// the one that applies: an unrecognised run mode (the default below), or the
// backend withholding ProductScore because no capability scored — which sends
// its own sentence naming whether the map was empty, wholly excluded, or
// wholly blocked. Defaulted rather than required so existing call sites keep
// the run-mode wording without change.
// `title` exists because "Score withheld" is the wrong headline for one of
// these cases. A voided run did not fail to produce a score — it produced one
// and the score was withdrawn, by a person, for a stated reason. Reading
// "Score withheld" over that sends the reader looking for a measurement
// problem in a run whose problem was already diagnosed.
const props = withDefaults(defineProps<{ reason?: string; title?: string }>(), {
  reason: SCORE_WITHHELD_REASON,
  title: 'Score withheld',
})
</script>

<template>
  <div class="score-withheld-notice" role="status">
    <svg class="score-withheld-notice__icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
      <path
        d="M10 2 1.5 17h17L10 2Z"
        fill="none"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linejoin="round"
      />
      <path d="M10 8v4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
      <circle cx="10" cy="14.5" r="0.9" fill="currentColor" />
    </svg>
    <div class="score-withheld-notice__body">
      <p class="score-withheld-notice__title">{{ props.title }}</p>
      <p class="score-withheld-notice__description">{{ props.reason }}</p>
    </div>
  </div>
</template>

<style scoped>
.score-withheld-notice {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  padding: var(--space-4);
  background: var(--color-warn-wash);
  border: 1px solid var(--color-warn);
  border-radius: var(--radius-md);
}

.score-withheld-notice__icon {
  flex: none;
  margin-top: 0.1rem;
  color: var(--color-warn);
}

.score-withheld-notice__body {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}

.score-withheld-notice__title {
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
  color: var(--color-warn-text);
}

.score-withheld-notice__description {
  font-size: var(--text-sm);
  color: var(--color-warn-text);
  line-height: var(--leading-normal);
}
</style>
