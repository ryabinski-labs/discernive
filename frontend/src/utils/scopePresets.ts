/**
 * Client-side mirror of backend/internal/projects/scope.go's scopePresets
 * table (PRD FR-8.1). There is no config endpoint exposing these — the
 * scope-preset cards on NewProjectPage.vue need the numbers to render
 * (AC5) before a project is ever created, so they're duplicated here.
 * Keep in sync by hand with scope.go if those provisional defaults change;
 * the server is authoritative regardless (a project's stored
 * max_budget_usd/max_turns/timebox_minutes always come from the backend
 * response, never from this file, once a project exists).
 *
 * Quick's maxBudgetUsd was reset from $2.00 to $6.00 (task
 * `live-capture-api-cli`, operator-directed) — the M0 live-capture runs
 * measured $3.13-$4.46 per real comprehension+testing pair, above the old
 * $2.00 Quick ceiling, which would have degraded every Quick run to
 * `blocked (budget)`. Both presets are provisional-from-M0-measurement
 * (docs/PRD.md §2 decisions table), not a final pricing/scoping decision.
 */

export const SCOPE_PRESET_QUICK = 'quick' as const
export const SCOPE_PRESET_STANDARD = 'standard' as const

export type ScopePresetName = typeof SCOPE_PRESET_QUICK | typeof SCOPE_PRESET_STANDARD

export interface ScopePresetOption {
  name: ScopePresetName
  label: string
  description: string
  maxBudgetUsd: number
  maxTurns: number
  timeboxMinutes: number
}

export const SCOPE_PRESETS: readonly ScopePresetOption[] = [
  {
    name: SCOPE_PRESET_QUICK,
    label: 'Quick',
    description:
      'A fast pass over the highest-signal capabilities. Good for a first look or a re-check after a fix.',
    maxBudgetUsd: 6.0,
    maxTurns: 120,
    timeboxMinutes: 20,
  },
  {
    name: SCOPE_PRESET_STANDARD,
    label: 'Standard',
    description: 'All capabilities, all in-scope dimensions. The default for a first full run of a project.',
    maxBudgetUsd: 8.0,
    maxTurns: 400,
    timeboxMinutes: 90,
  },
] as const

export const DEFAULT_SCOPE_PRESET: ScopePresetName = SCOPE_PRESET_STANDARD
