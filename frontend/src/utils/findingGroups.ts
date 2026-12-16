// Findings that are one finding.
//
// A self-test run produced ten findings. Four of them were "Capabilities API
// is undocumented", "Evidence retrieval APIs are undocumented", "GitHub
// integration APIs are completely undocumented" and "Project creation API is
// undocumented" - same dimension, same finding_type, same severity, same
// location (`backend/README.md`), same evidence artifact, one remedy. Forty
// per cent of the run's output was one observation counted four times, in a
// report whose value proposition is a *prioritized* list.
//
// The duplication is not a bug in the data. `finding.schema.json` ties a
// finding to exactly one capability_key, and each of those four genuinely is
// a fact about its own capability: an integrator looking up the Evidence API
// wants to be told it is undocumented. What is wrong is only the presentation
// - four entries where a reader needs one entry that names four capabilities.
// So this groups at the point of reading rather than changing what a producer
// emits, and every member survives inside its group.
//
// The key is deliberately strict. Two findings are the same finding when they
// share a dimension, a type, a severity AND a location; drop any one of those
// and unrelated defects start merging, which is a worse failure than the one
// being fixed - a reader who cannot see a finding cannot act on it, and at
// least a duplicate is visible.

/** The subset of a finding this module reads. Structural, so every page's own DTO satisfies it. */
export interface GroupableFinding {
  capability_key: string
  dimension: string
  finding_type?: string
  severity: string
  location: { kind: string; value: string; line?: number }
}

export interface FindingGroup<T extends GroupableFinding> {
  /** Stable identity for the cluster - safe as a list key. */
  key: string
  /**
   * The member a reader sees. First in input order, so a caller that sorted
   * its findings gets the one its own ordering put first rather than an
   * arbitrary pick.
   */
  lead: T
  /** Every member including the lead, in input order. Never empty. */
  members: T[]
  /** Every capability this cluster is a fact about, deduplicated, in input order. */
  capabilityKeys: string[]
}

/**
 * The identity two findings must share to be the same finding.
 *
 * Returns null for a finding with no `finding_type`. The field is optional in
 * the schema, and a missing one is not evidence of sameness - grouping on
 * `undefined` would merge every untyped finding at a shared location into one
 * entry, which is exactly the reader-cannot-see-it failure this module must
 * not cause.
 */
function groupKey(finding: GroupableFinding): string | null {
  const type = finding.finding_type?.trim()
  if (!type) return null
  return [finding.dimension, type, finding.severity, finding.location.kind, finding.location.value].join(' ')
}

/**
 * Clusters findings that are the same finding about different capabilities.
 *
 * Order is preserved: groups appear where their lead appeared, and a finding
 * that groups with nothing comes back as a group of one. A caller can
 * therefore render the result unconditionally and get its original list back
 * when nothing duplicates.
 */
export function groupFindings<T extends GroupableFinding>(findings: readonly T[]): FindingGroup<T>[] {
  const groups: FindingGroup<T>[] = []
  const byKey = new Map<string, FindingGroup<T>>()

  for (const finding of findings) {
    const key = groupKey(finding)
    const existing = key === null ? undefined : byKey.get(key)

    if (existing) {
      existing.members.push(finding)
      if (!existing.capabilityKeys.includes(finding.capability_key)) {
        existing.capabilityKeys.push(finding.capability_key)
      }
      continue
    }

    const group: FindingGroup<T> = {
      // An ungrouped finding still needs a unique key for a list render, and
      // its capability_key plus position is the only thing guaranteed unique.
      key: key ?? ` ungrouped ${String(groups.length)} ${finding.capability_key}`,
      lead: finding,
      members: [finding],
      capabilityKeys: [finding.capability_key],
    }
    groups.push(group)
    if (key !== null) {
      byKey.set(key, group)
    }
  }

  return groups
}

/**
 * The sentence a grouped finding carries instead of its duplicates, or null
 * when it has none.
 *
 * Names the capabilities rather than counting them. "Also affects 3 other
 * capabilities" tells a reader a number; the point of the four documentation
 * findings was always *which* four APIs were undocumented, and collapsing
 * them must not cost that.
 */
export function groupNote<T extends GroupableFinding>(group: FindingGroup<T>): string | null {
  if (group.capabilityKeys.length < 2) return null
  const others = group.capabilityKeys.slice(1)
  return `The same defect was recorded against ${String(others.length)} other ${
    others.length === 1 ? 'capability' : 'capabilities'
  }: ${others.join(', ')}. One observation, one fix.`
}
