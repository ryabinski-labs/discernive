package projects

import "fmt"

// Scope preset names (PRD FR-8.1). "deep" is named in the PRD but not
// implemented in this milestone — only Quick and Standard have provisional
// defaults today; naming "deep" here without real numbers would materialize
// a made-up budget onto a project, which is worse than rejecting it.
const (
	ScopePresetQuick    = "quick"
	ScopePresetStandard = "standard"
)

// defaultScopePreset is applied when a create request omits scope_preset —
// Standard ("all capabilities, all dimensions") is the more complete run a
// caller who didn't think about scope presets at all is most likely to
// want; Quick is the one they have to ask for.
const defaultScopePreset = ScopePresetStandard

// scopeLimits is what a scope preset materializes onto a project: a cost
// ceiling, a turn ceiling, and a wall-clock timebox.
type scopeLimits struct {
	MaxBudgetUsd   float64
	MaxTurns       int
	TimeboxMinutes int
}

// scopePresets holds the provisional defaults named in this task's
// acceptance criteria. These are provisional (PRD §7.8/NFR-1/NFR-2 give
// ranges, not fixed numbers) — a later task may tune them, but every
// project's stored max_budget_usd/max_turns/timebox_minutes is a snapshot
// taken from this table at creation/update time, not a live reference to
// it (see db.Project's doc comment).
//
// Quick's MaxBudgetUsd was reset from 2.00 to 6.00 (task `live-capture-api-cli`,
// operator-directed, docs/PRD.md §2 decisions table: "provisional-from-M0-measurement").
// The M0 live-capture runs against samples/target-web measured $3.13-$4.46 per real
// comprehension+testing pair — a $2.00 ceiling sat below the cost of a single real
// Quick run and would have degraded every Quick run to `blocked (budget)` before
// FR-8.2's graceful-degrade path ever had a chance to do anything useful. See
// docs/m0-capture-log.md for the full per-archetype spend record, including
// target-api/target-cli once captured. Standard's $8.00/400 turns/90 min is left
// unchanged; it already has headroom over the measured per-run cost.
var scopePresets = map[string]scopeLimits{
	ScopePresetQuick:    {MaxBudgetUsd: 6.00, MaxTurns: 120, TimeboxMinutes: 20},
	ScopePresetStandard: {MaxBudgetUsd: 8.00, MaxTurns: 400, TimeboxMinutes: 90},
}

// resolveScopePreset looks up name's materialized limits. An empty name
// resolves to defaultScopePreset. An unrecognized non-empty name is the
// caller's error, not a silent fallback.
func resolveScopePreset(name string) (resolvedName string, limits scopeLimits, err error) {
	if name == "" {
		name = defaultScopePreset
	}
	limits, ok := scopePresets[name]
	if !ok {
		return "", scopeLimits{}, fmt.Errorf("unknown scope_preset %q, want one of [%s, %s]", name, ScopePresetQuick, ScopePresetStandard)
	}
	return name, limits, nil
}
