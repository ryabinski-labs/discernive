/**
 * What a scope preset actually selects (PRD FR-8.1).
 *
 * The preset already materialized a cost ceiling, a turn ceiling and a
 * timebox onto the project (`backend/internal/projects/scope.go`), and the
 * dispatcher passes all three to the runner — those halves were enforced. The
 * half that was not: `--scope` reached the runner and only appeared in a log
 * line, so Quick and Standard tested exactly the same capabilities and
 * differed by three numbers alone.
 *
 * That is not a missing feature, it is a false statement. The project screen
 * sells Quick as "a fast pass over the highest-signal capabilities"
 * (`frontend/src/utils/scopePresets.ts`), and the product did no such thing.
 * FR-8.1 defines Quick as the *critical* capabilities, and the Capability Map
 * has carried a `criticality` on every capability since Phase 1 existed — the
 * information to honour it was always there.
 *
 * Nothing here drops a capability. A capability outside the preset is still
 * reported, as `blocked` with a `scope:` reason, exactly like a capability the
 * budget ran out for — FR-8.2's "never silently skipped" does not have an
 * exception for "the customer chose a smaller preset".
 */
import type { Capability } from './schemas/index.js';

export const SCOPE_PRESET_QUICK = 'quick';
export const SCOPE_PRESET_STANDARD = 'standard';

/** Highest signal first — the order `quick` walks when no capability is marked `critical`. */
const CRITICALITY_ORDER = ['critical', 'high', 'medium', 'low'] as const;

export interface ScopeSelection {
  /** Capabilities this preset will actually exercise. Never empty when the map is non-empty. */
  readonly selected: Capability[];
  /** Capabilities the preset excluded. Blocked with `outOfScopeReason`, never dropped. */
  readonly outOfScope: Capability[];
  /** `blocked_reason` text for everything in `outOfScope`; null when nothing was excluded. */
  readonly outOfScopeReason: string | null;
  /** The criticality tier `quick` settled on, for the run's notes. Null for a preset that selects everything. */
  readonly selectedTier: string | null;
}

function everything(capabilities: readonly Capability[]): ScopeSelection {
  return { selected: [...capabilities], outOfScope: [], outOfScopeReason: null, selectedTier: null };
}

/**
 * Partitions `capabilities` into what `preset` exercises and what it does not.
 *
 * `quick` takes the capabilities marked `critical`. When a map has none — a
 * real possibility, since criticality is the comprehension model's judgement
 * and nothing forces it to use the top tier — it falls to the highest tier
 * that is populated rather than selecting nothing, because a Quick run that
 * tests zero capabilities is a broken run, not a fast one. The tradeoff is
 * that on a map whose top tier is large, Quick is not much faster than
 * Standard; the run says which tier it settled on so that is visible rather
 * than surprising.
 *
 * Every other preset (including `standard`, an unset value, and an
 * unrecognised one) selects everything. An unknown preset is the control
 * plane's error to reject at project-creation time — down here, testing every
 * capability is the safe reading, because the alternative is silently
 * assessing less of the product than the customer asked for.
 */
export function selectCapabilitiesForScope(
  capabilities: readonly Capability[],
  preset: string | undefined,
): ScopeSelection {
  if (preset !== SCOPE_PRESET_QUICK || capabilities.length === 0) {
    return everything(capabilities);
  }

  const tier = CRITICALITY_ORDER.find((candidate) => capabilities.some((c) => c.criticality === candidate));
  if (tier === undefined) {
    // No capability carried a recognised criticality at all. Selecting on a
    // field nothing populated would exclude the whole map.
    return everything(capabilities);
  }

  const selected = capabilities.filter((capability) => capability.criticality === tier);
  const outOfScope = capabilities.filter((capability) => capability.criticality !== tier);
  if (outOfScope.length === 0) {
    return { selected, outOfScope, outOfScopeReason: null, selectedTier: tier };
  }

  return {
    selected,
    outOfScope,
    outOfScopeReason:
      `scope: the "${SCOPE_PRESET_QUICK}" preset exercises only the highest-signal capabilities ` +
      `(criticality "${tier}" on this map); this capability was not tested. Run the "${SCOPE_PRESET_STANDARD}" ` +
      'preset to assess every capability.',
    selectedTier: tier,
  };
}

/**
 * What the run was actually configured to do and what that configuration
 * produced — stamped onto the hand-off so a report reader never has to infer
 * the scope from the shape of the results. The ceilings are the values the
 * run enforced, not the ones a project record holds today: a project edited
 * after a run must not retroactively change what that run says it did.
 */
export interface EffectiveConfig {
  readonly scope_preset: string | null;
  readonly max_budget_usd: number;
  readonly max_turns: number | null;
  readonly timebox_minutes: number | null;
  /** Capabilities the Capability Map contained. */
  readonly capabilities_mapped: number;
  /** Capabilities the preset selected for testing. */
  readonly capabilities_selected: number;
  /** Capabilities excluded by the preset — blocked with a `scope:` reason, never absent. */
  readonly capabilities_out_of_scope: number;
  /** The criticality tier a `quick` run settled on, else null. */
  readonly selected_criticality: string | null;
}
