<script setup lang="ts">
import AppBadge from './AppBadge.vue'

// The one severity primitive — finding.severity carries the qa-agent
// triage vocabulary (skills/qa-agent/SKILL.md § "Assign severity by user
// impact": Critical/High/Medium/Low), rendered through AppBadge rather than
// a screen re-implementing its own colored pill. Severity isn't one of
// AppBadge's pass/warn/fail/blocked/untested capability-result tones (it
// judges a defect's user impact, not a test outcome), so it maps onto the
// four tones that read as a clear severity gradient and hides AppBadge's
// StatusDot — the dot's built-in "Fail"/"Warning" label would contradict
// the severity word sitting right next to it.
export type Severity = 'critical' | 'high' | 'medium' | 'low'

const TONE: Record<Severity, 'fail' | 'warn' | 'severity-medium' | 'neutral'> = {
  critical: 'fail',
  high: 'warn',
  // Not `accent`. That is the interactive blue, and a Medium badge wearing it
  // was the one piece of semantic colour on screen claiming to be a control —
  // while the supposed gradient it sat in (red, amber, blue, grey) was not a
  // gradient at all, since blue reads as neither more nor less severe than
  // amber. See --color-severity-medium-* in tokens.css.
  medium: 'severity-medium',
  low: 'neutral',
}

const LABEL: Record<Severity, string> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
}

const props = defineProps<{ severity: Severity }>()
</script>

<template>
  <AppBadge :tone="TONE[props.severity]" hide-dot>{{ LABEL[props.severity] }}</AppBadge>
</template>
