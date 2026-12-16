import { describe, expect, it } from 'vitest'

import { groupFindings, groupNote, type GroupableFinding } from '../findingGroups'

function finding(overrides: Partial<GroupableFinding> & { capability_key: string }): GroupableFinding {
  return {
    dimension: 'documentation',
    finding_type: 'missing-api-docs',
    severity: 'medium',
    location: { kind: 'doc', value: 'backend/README.md' },
    ...overrides,
  }
}

describe('groupFindings', () => {
  // The exact shape of the run that prompted this: four of ten findings were
  // one observation about one file, counted once per capability, in a report
  // whose value proposition is a prioritized list.
  it('collapses one observation recorded against four capabilities', () => {
    const groups = groupFindings([
      finding({ capability_key: 'api:capabilities:list-capabilities' }),
      finding({ capability_key: 'api:evidence:list-evidence' }),
      finding({ capability_key: 'api:github:list-installations' }),
      finding({ capability_key: 'api:projects:create-project' }),
    ])

    expect(groups).toHaveLength(1)
    expect(groups[0]?.members).toHaveLength(4)
    expect(groups[0]?.lead.capability_key).toBe('api:capabilities:list-capabilities')
    expect(groups[0]?.capabilityKeys).toHaveLength(4)
  })

  // Names them rather than counting them. Which four APIs are undocumented is
  // the whole content of the finding; a count would collapse that away.
  it('names the other capabilities instead of counting them', () => {
    const groups = groupFindings([
      finding({ capability_key: 'api:evidence:list-evidence' }),
      finding({ capability_key: 'api:projects:create-project' }),
    ])

    expect(groupNote(groups[0]!)).toContain('api:projects:create-project')
    expect(groupNote(groups[0]!)).toContain('1 other capability')
  })

  it('leaves a finding that duplicates nothing exactly as it was', () => {
    const groups = groupFindings([
      finding({ capability_key: 'api:evidence:list-evidence' }),
      finding({
        capability_key: 'web:home:view-home',
        dimension: 'functional',
        finding_type: 'missing-redirect',
      }),
    ])

    expect(groups).toHaveLength(2)
    expect(groupNote(groups[0]!)).toBeNull()
    expect(groupNote(groups[1]!)).toBeNull()
  })

  // The failure that would be worse than the one being fixed. A reader who
  // cannot see a finding cannot act on it; a duplicate is at least visible.
  it('refuses to merge on a shared location alone', () => {
    const groups = groupFindings([
      finding({ capability_key: 'api:a:one', finding_type: 'missing-api-docs' }),
      finding({ capability_key: 'api:b:two', finding_type: 'stale-example' }),
    ])
    expect(groups).toHaveLength(2)
  })

  it('does not merge a critical with a low that otherwise matches', () => {
    const groups = groupFindings([
      finding({ capability_key: 'api:a:one', severity: 'critical' }),
      finding({ capability_key: 'api:b:two', severity: 'low' }),
    ])
    expect(groups).toHaveLength(2)
  })

  // finding_type is optional in the schema. A missing one is not evidence of
  // sameness, and grouping on `undefined` would merge every untyped finding
  // at a shared location.
  it('never groups findings that carry no type', () => {
    const groups = groupFindings([
      finding({ capability_key: 'api:a:one', finding_type: undefined }),
      finding({ capability_key: 'api:b:two', finding_type: undefined }),
    ])
    expect(groups).toHaveLength(2)
    expect(groups[0]?.key).not.toBe(groups[1]?.key)
  })
})
