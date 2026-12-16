// The seven scoring dimensions, named the same way everywhere.
//
// Before this file each screen carried its own map and they disagreed:
// ReportPage rendered "Reliability & error handling (D2)", FindingDetailPage
// rendered "Reliability", FindingsListPage's filter offered "Reliability" and
// its table cell printed the raw wire value "reliability". A reader moving
// score -> capability -> finding crossed three different names for one thing,
// and the code — the part that maps onto PRD §6 and onto how the team
// actually talks — appeared on exactly one of those screens.
//
// The canonical form leads with the code, because the code is the short
// handle people use in conversation and the name is the gloss:
//
//   D2 · Reliability & error handling
//
// Never the bare code on its own. "D2" is meaningful to whoever wrote the
// weighting profile and to nobody else, and the report is read by people who
// did not.

import type { Finding } from '../api'

export type Dimension = Finding['dimension']

/** PRD §6 order — D1 through D7. The order `weights` arrives in. */
export const DIMENSION_ORDER: readonly Dimension[] = [
  'functional',
  'reliability',
  'usability',
  'documentation',
  'visual',
  'performance',
  'security',
]

export const DIMENSION_CODE: Record<Dimension, string> = {
  functional: 'D1',
  reliability: 'D2',
  usability: 'D3',
  documentation: 'D4',
  visual: 'D5',
  performance: 'D6',
  security: 'D7',
}

/** The gloss, without the code. For a column too narrow to carry both. */
export const DIMENSION_NAME: Record<Dimension, string> = {
  functional: 'Functional correctness',
  reliability: 'Reliability & error handling',
  usability: 'Usability',
  documentation: 'Documentation',
  visual: 'Visual quality',
  performance: 'Performance',
  security: 'Security',
}

/**
 * `D2 · Reliability & error handling` — the canonical label.
 *
 * An unrecognised value (a dimension added to the wire format before this
 * table learns it) returns the raw value rather than an empty string or a
 * thrown error: an unfamiliar name is readable, a blank cell is not.
 */
export function dimensionLabel(dimension: string): string {
  const code = DIMENSION_CODE[dimension as Dimension]
  const name = DIMENSION_NAME[dimension as Dimension]
  return code && name ? `${code} · ${name}` : dimension
}

/** The gloss alone, for narrow contexts. Same fallback rule. */
export function dimensionName(dimension: string): string {
  return DIMENSION_NAME[dimension as Dimension] ?? dimension
}
