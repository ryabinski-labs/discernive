import { describe, expect, it } from 'vitest';
import { checkDns } from './readiness.js';
import { ModeBEnvironmentProvider } from './mode-b.js';
import type { NonProductionAttestation } from './types.js';

/**
 * QA regression coverage — a confirmed gap between the literal acceptance
 * criteria and what `runner/src/env/` actually does.
 *
 * AC1 requires `provision()` to always come back with a `TargetEnv` (ready
 * or `provisioning_failed`) — "it never throws for an unreachable target."
 * Never throwing implies it always *settles*; a promise that never resolves
 * or rejects is no better than a throw from the caller's perspective — it
 * just hangs the run instead of erroring it.
 *
 * AC3 requires provisioning that exceeds 120s to be cut off and reported as
 * `provisioning_timeout`.
 *
 * `withDeadline` (readiness.ts) only enforces its budget by racing a timer
 * against `work`'s own promise — the timer fires an `AbortController`, but
 * `work` must itself observe that signal and reject/resolve for the
 * deadline to actually take effect. `checkTcp` and `checkHttp` wire the
 * signal through correctly (a live socket / `fetch` can be aborted). But
 * `checkDns` calls `lookupFn(hostname)` without ever passing it the
 * signal — `DnsLookupFn`'s type has no signal parameter at all, and Node's
 * own `dns.lookup` (the real default) has no cancellation mechanism either.
 * So when a DNS lookup hangs — a broken/unreachable resolver, a black-holed
 * query, exactly the kind of thing "an unreachable target" (AC1) covers —
 * `checkDns`, and therefore `ModeBEnvironmentProvider.provision()`, hangs
 * forever instead of returning `provisioning_timeout` within the deadline.
 *
 * This is reproducible, not host-specific flakiness: it depends only on the
 * repo's own injectable `dnsLookup` seam and a local watchdog timer, never
 * on real DNS, a real network, or this machine's addresses/ports.
 */
describe('QA regression — DNS-stage deadline enforcement (AC1 settle guarantee / AC3 timeout)', () => {
  it('checkDns settles within its deadline even when the injected lookup never resolves or rejects', async () => {
    const deadlineMs = 200;
    const neverSettles = (): Promise<{ address: string; family: number }> => new Promise(() => undefined);

    // A generous margin over the deadline. If checkDns is still pending when
    // this fires, the deadline was not enforced — proves the gap rather than
    // asserting on wall-clock timing precision.
    const watchdogMs = deadlineMs + 3_000;
    const watchdog = new Promise<'watchdog-fired'>((resolve) => {
      setTimeout(() => resolve('watchdog-fired'), watchdogMs);
    });

    const outcome = await Promise.race([
      checkDns('example.invalid', deadlineMs, neverSettles).then(
        () => 'settled' as const,
        () => 'settled' as const,
      ),
      watchdog,
    ]);

    expect(outcome).toBe('settled');
  }, 10_000);

  it('ModeBEnvironmentProvider.provision() returns provisioning_timeout — not an unresolved hang — when DNS resolution never settles', async () => {
    const attestation: NonProductionAttestation = {
      signedBy: 'demo@example.com',
      signedAt: '2026-08-06T00:00:00.000Z',
      statement: 'This is a non-production, test-only deployment.',
    };
    const neverSettles = (): Promise<{ address: string; family: number }> => new Promise(() => undefined);

    const timeoutMs = 200;
    const provider = new ModeBEnvironmentProvider(
      { baseUrl: 'http://does-not-settle.invalid/', attestation, timeoutMs },
      { dnsLookup: neverSettles },
    );

    const watchdogMs = timeoutMs + 3_000;
    const watchdog = new Promise<'watchdog-fired'>((resolve) => {
      setTimeout(() => resolve('watchdog-fired'), watchdogMs);
    });

    const outcome = await Promise.race([provider.provision(), watchdog]);

    expect(outcome).not.toBe('watchdog-fired');
    if (outcome === 'watchdog-fired') return;
    expect(outcome.status).toBe('provisioning_failed');
    if (outcome.status !== 'provisioning_failed') return;
    expect(outcome.reason).toBe('provisioning_timeout');
  }, 10_000);
});
