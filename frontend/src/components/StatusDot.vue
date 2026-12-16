<script setup lang="ts">
import { computed } from 'vue'

// The five capability/finding status treatments used everywhere a row, card
// or badge needs to say "what state is this in": pass / warn / fail /
// blocked / untested (docs/CONVENTIONS.md invariant 6 — blocked must never
// read as passing). Each status pairs a distinct hue with a distinct SHAPE,
// so status is never conveyed by color alone (interface standard —
// accessible at a glance, including to colorblind readers).
//
// queued/running/completed/failed/cancelled are the run-lifecycle
// treatments (backend/internal/db.RunStatus*) — a separate set of five
// distinct shapes so a run's lifecycle state is never confused with a
// capability/finding's pass/warn/fail/blocked/untested judgment, even
// though both render through this one component (ui-dashboard AC6).
export type Status =
  | 'pass'
  | 'warn'
  | 'fail'
  | 'blocked'
  | 'untested'
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'

const STATUS_LABEL: Record<Status, string> = {
  pass: 'Pass',
  warn: 'Warning',
  fail: 'Fail',
  blocked: 'Blocked',
  untested: 'Untested',
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
}

const props = withDefaults(
  defineProps<{
    status: Status
    /** Overrides the default sr-only label (e.g. "Pass, 92/100"). */
    label?: string
    size?: 'sm' | 'md'
  }>(),
  { size: 'md', label: undefined },
)

// Computed, not a plain const: `status` changes while a run is live (a run
// goes queued -> running -> completed, a phase chip goes untested -> in
// progress -> completed, a capability row is marked as testing reaches it).
// Reading props once during setup froze the aria-label at whatever the
// status was on first render, so the dot's shape and hue updated while its
// accessible name did not — a live run header rendered the running dot while
// still announcing "Queued", and every phase chip announced "Untested" for
// the whole run. That breaks the one promise this component exists to make:
// that status is legible without relying on color.
const accessibleLabel = computed(() => props.label ?? STATUS_LABEL[props.status])
</script>

<template>
  <span
    class="status-dot"
    :class="[`status-dot--${status}`, `status-dot--${size}`]"
    role="img"
    :aria-label="accessibleLabel"
  >
  </span>
</template>

<style scoped>
.status-dot {
  display: inline-block;
  flex: none;
  width: 0.625rem;
  height: 0.625rem;
  background: currentColor;
}

.status-dot--sm {
  width: 0.5rem;
  height: 0.5rem;
}

/* pass — solid circle, green. The "everything is fine" default shape. */
.status-dot--pass {
  color: var(--color-pass);
  border-radius: var(--radius-full);
}

/* warn — solid triangle, amber. The universal caution shape. */
.status-dot--warn {
  color: var(--color-warn);
  clip-path: polygon(50% 0%, 100% 100%, 0% 100%);
}

/* fail — solid diamond, red. Deliberately angular against pass's circle. */
.status-dot--fail {
  color: var(--color-fail);
  clip-path: polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%);
}

/* blocked — solid octagon, violet. A "stop sign" shape: not tested, not a
 * pass, and never rendered in a hue anyone could mistake for pass's green. */
.status-dot--blocked {
  color: var(--color-blocked);
  clip-path: polygon(30% 0%, 70% 0%, 100% 30%, 100% 70%, 70% 100%, 30% 100%, 0% 70%, 0% 30%);
}

/* untested — hollow ring, neutral grey. The only status with no fill: "we
 * haven't looked" is a different claim from "we looked and it's fine". */
.status-dot--untested {
  color: var(--color-untested);
  background: transparent;
  border: 1.5px dashed currentColor;
  border-radius: var(--radius-full);
  box-sizing: border-box;
}

/* --- Run-lifecycle treatments (ui-dashboard AC6) — five more distinct
 * shapes, deliberately not reusing pass/warn/fail/blocked/untested's
 * shapes 1:1, so a run's lifecycle state is never visually confused with a
 * capability/finding judgment. */

/* queued — hollow square, neutral grey. Waiting, not yet judged. */
.status-dot--queued {
  color: var(--color-untested);
  background: transparent;
  border: 1.5px solid currentColor;
  box-sizing: border-box;
}

/* running — solid circle, accent color, pulsing. The one animated
 * treatment: "active right now" is a claim only motion can make at a
 * glance. */
.status-dot--running {
  color: var(--color-accent);
  border-radius: var(--radius-full);
  animation: status-dot-pulse 1.4s ease-in-out infinite;
}

/* completed — solid circle, pass green. A run's success shares pass's hue
 * (both mean "this went fine") but is reached only via the run-lifecycle
 * label, never mixed into the same list as a capability's pass. */
.status-dot--completed {
  color: var(--color-pass);
  border-radius: var(--radius-full);
}

/* failed — solid diamond, fail red. */
.status-dot--failed {
  color: var(--color-fail);
  clip-path: polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%);
}

/* cancelled — solid square, neutral grey. Deliberately flat/inert — a
 * cancelled run isn't a failure judgment, it's an operator decision. */
.status-dot--cancelled {
  color: var(--color-text-faint);
}

@keyframes status-dot-pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.35;
  }
}

@media (prefers-reduced-motion: reduce) {
  .status-dot--running {
    animation-duration: 2.8s;
  }
}
</style>
