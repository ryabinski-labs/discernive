import { describe, expect, it } from 'vitest'

import { DIMENSION_CODE, DIMENSION_NAME, DIMENSION_ORDER, dimensionLabel, dimensionName } from '../dimensions'

// One name per thing. Before this module the report said "Reliability & error
// handling (D2)", the finding detail said "Reliability", and the findings
// table printed the raw wire value "reliability" — three names for one
// dimension across three screens of the same drill-down, with the code
// visible on exactly one of them.
describe('dimension labels', () => {
  it('leads with the code and glosses it with the name', () => {
    expect(dimensionLabel('reliability')).toBe('D2 · Reliability & error handling')
    expect(dimensionLabel('security')).toBe('D7 · Security')
  })

  it('never renders a bare code, which is meaningful only to whoever wrote the weighting profile', () => {
    for (const dimension of DIMENSION_ORDER) {
      const label = dimensionLabel(dimension)
      expect(label).not.toBe(DIMENSION_CODE[dimension])
      expect(label).toContain(DIMENSION_NAME[dimension])
    }
  })

  it('gives the gloss alone for a column too narrow to carry both', () => {
    expect(dimensionName('functional')).toBe('Functional correctness')
  })

  // A dimension added to the wire format before this table learns it: an
  // unfamiliar name is readable, a blank cell is not.
  it('falls back to the raw value rather than to an empty string', () => {
    expect(dimensionLabel('accessibility')).toBe('accessibility')
    expect(dimensionName('accessibility')).toBe('accessibility')
  })

  it('covers all seven dimensions in PRD §6 order', () => {
    expect(DIMENSION_ORDER).toEqual([
      'functional',
      'reliability',
      'usability',
      'documentation',
      'visual',
      'performance',
      'security',
    ])
    expect(DIMENSION_ORDER.map((d) => DIMENSION_CODE[d])).toEqual(['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7'])
  })
})
