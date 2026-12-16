import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import type { Capability } from '../schemas/index.js';

import { classifyProtocol, resolveCapabilityOrigin, resolveOrigin } from './capability-origin.js';

/**
 * ADR 0051's resolvers exist twice: here, and in Go at
 * backend/internal/capabilities/{origin,protocol}.go. This copy is the one
 * that decides where a probe is actually sent, so a divergence between them
 * is not cosmetic — it is the runner dialing a host the control plane would
 * have refused. Neither copy owns the answer. The shared case file does, and
 * backend/internal/capabilities/origin_conformance_test.go asserts the same
 * cases against the Go copy, expected reason text included.
 */
interface OriginCase {
  readonly name: string;
  readonly claimed: string;
  readonly allowed: string[];
  readonly default: string;
  readonly origin: string;
  readonly demoted: boolean;
  readonly reason: string;
}

interface ProtocolCase {
  readonly name: string;
  readonly protocol: string;
  readonly probe_over_http: boolean;
  readonly demoted: boolean;
  readonly reason: string;
}

const cases = JSON.parse(
  readFileSync(fileURLToPath(new URL('./capability-origin.cases.json', import.meta.url)), 'utf8'),
) as { resolve_origin: OriginCase[]; classify_protocol: ProtocolCase[] };

describe('resolveOrigin — shared cases with the Go implementation', () => {
  // An empty case list would make this file vacuously green, which is worse
  // than a failure: it would report agreement between two implementations
  // nothing compared.
  it('has cases to run', () => {
    expect(cases.resolve_origin.length).toBeGreaterThan(0);
    expect(cases.classify_protocol.length).toBeGreaterThan(0);
  });

  it.each(cases.resolve_origin.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    expect(resolveOrigin(c.claimed, c.allowed, c.default)).toEqual({
      origin: c.origin,
      demoted: c.demoted,
      reason: c.reason,
    });
  });
});

describe('classifyProtocol — shared cases with the Go implementation', () => {
  it.each(cases.classify_protocol.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    expect(classifyProtocol(c.protocol)).toEqual({
      probeOverHttp: c.probe_over_http,
      blockedReason: c.probe_over_http ? '' : c.reason,
      demotionReason: c.demoted ? c.reason : '',
      demoted: c.demoted,
    });
  });
});

function capability(overrides: Partial<Capability> = {}): Capability {
  return {
    capability_key: 'api:discovery:read-params',
    name: 'Read discovery parameters',
    surface: 'api',
    entry_points: ['GET /v1/params'],
    criticality: 'high',
    intended_behavior: 'Returns the public parameter document.',
    acceptance_criteria: ['200 with a JSON body'],
    provenance: 'auto',
    provenance_actor: 'system',
    provenance_at: '2026-08-29T00:00:00Z',
    ...overrides,
  };
}

describe('resolveCapabilityOrigin', () => {
  const allowed = ['https://app.example.dev', 'https://mbx.example.dev', 'https://bootstrap.example.dev'];

  it('falls back to the API origin for an api capability that names none, which is the behaviour before this field existed', () => {
    const resolved = resolveCapabilityOrigin(capability(), allowed, 'https://app.example.dev/', 'https://mbx.example.dev');
    expect(resolved.origin).toBe('https://mbx.example.dev');
    expect(resolved.demoted).toBe(false);
  });

  it('falls back to the base URL for a web capability', () => {
    const resolved = resolveCapabilityOrigin(
      capability({ capability_key: 'web:notes:create-note', surface: 'web', entry_points: ['/notes/new'] }),
      allowed,
      'https://app.example.dev/',
      'https://mbx.example.dev',
    );
    expect(resolved.origin).toBe('https://app.example.dev');
  });

  it('falls back to the base URL for an api capability on a product with no separate API origin', () => {
    const resolved = resolveCapabilityOrigin(capability(), ['https://app.example.dev'], 'https://app.example.dev', undefined);
    expect(resolved.origin).toBe('https://app.example.dev');
    expect(resolved.demoted).toBe(false);
  });

  // The defect this whole ADR exists to end. bootstrap.example.dev answers
  // GET /v1/params 200 and unauthenticated; run e315b7bb asked mbx for it,
  // got a refusal, and filed a High finding against a service it never
  // reached.
  it('honors an attested origin the capability names for itself', () => {
    const resolved = resolveCapabilityOrigin(
      capability({ origin: 'https://bootstrap.example.dev' }),
      allowed,
      'https://app.example.dev',
      'https://mbx.example.dev',
    );
    expect(resolved.origin).toBe('https://bootstrap.example.dev');
    expect(resolved.demoted).toBe(false);
    expect(resolved.reason).toBe('');
  });

  it('demotes an origin the project has not attested and names the capability in the reason', () => {
    const resolved = resolveCapabilityOrigin(
      capability({ origin: 'http://169.254.169.254' }),
      allowed,
      'https://app.example.dev',
      'https://mbx.example.dev',
    );
    // The default for an api capability is the API origin, not the web one —
    // demotion returns a capability to where it would have been probed
    // before this field existed, never somewhere new.
    expect(resolved.origin).toBe('https://mbx.example.dev');
    expect(resolved.demoted).toBe(true);
    expect(resolved.reason).toContain('api:discovery:read-params');
    expect(resolved.reason).toContain('169.254.169.254');
  });

  // A run whose target has no usable origin at all — an unparseable base URL
  // reaching this far. Returning the capability's own claim here would be the
  // one thing this function exists to prevent: an origin nobody attested,
  // handed out because there was nothing to compare it against.
  it('returns no origin rather than the claim when there is no usable default', () => {
    const resolved = resolveCapabilityOrigin(capability({ origin: 'https://bootstrap.example.dev' }), allowed, 'not a url', undefined);
    expect(resolved.origin).toBeNull();
    expect(resolved.demoted).toBe(false);
  });

  it('leaves a non-origin-bound surface with no origin at all', () => {
    const resolved = resolveCapabilityOrigin(
      capability({ capability_key: 'cli:admin:seed-db', surface: 'cli', entry_points: ['bin/admin seed'] }),
      allowed,
      'https://app.example.dev',
      'https://mbx.example.dev',
    );
    expect(resolved.origin).toBeNull();
    expect(resolved.demoted).toBe(false);
  });
});
