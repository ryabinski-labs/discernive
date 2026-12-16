import { describe, expect, it } from 'vitest'

import type { Capability, CapabilityMap } from '../index'

/**
 * Compile-time + smoke check that the generated interfaces (see
 * docs/CONVENTIONS.md — "TypeScript interfaces are generated from the same
 * JSON Schemas, never hand-typed") are usable from the frontend. If
 * types.gen.ts drifts from the JSON Schemas, this stops compiling.
 */
describe('generated types (api/types.gen.ts)', () => {
  it('builds a CapabilityMap literal that satisfies the generated interface', () => {
    const capability: Capability = {
      capability_key: 'web:home:sign-in',
      name: 'Sign in',
      surface: 'web',
      entry_points: ['GET /login'],
      criticality: 'critical',
      intended_behavior: 'A user can request a magic link and sign in.',
      acceptance_criteria: ['Submitting a valid email sends a magic link.'],
      provenance: 'auto',
      provenance_actor: 'system',
      provenance_at: '2026-08-05T00:00:00.000Z',
    }

    const capabilityMap: CapabilityMap = {
      product_summary: 'A testing platform.',
      detected_stack: { languages: ['typescript'] },
      capabilities: [capability],
    }

    expect(capabilityMap.capabilities).toHaveLength(1)
    expect(capabilityMap.capabilities[0]?.capability_key).toBe('web:home:sign-in')
  })
})
