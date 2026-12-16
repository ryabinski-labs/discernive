import { describe, expect, it } from 'vitest';
import { AuthSession, REFRESH_SKEW_MS } from './session.js';

const signal = new AbortController().signal;

describe('AuthSession', () => {
  it('sends the token it was built with', async () => {
    const session = new AuthSession({ token: 't1' });
    expect(await session.authorization(signal)).toBe('Bearer t1');
  });

  it('does not renew while the token is comfortably inside its lifetime', async () => {
    let refreshes = 0;
    const now = Date.parse('2026-08-13T10:00:00.000Z');
    const session = new AuthSession({
      token: 't1',
      expiresAt: new Date(now + 10 * 60_000),
      now: () => now,
      refresh: () => {
        refreshes += 1;
        return Promise.resolve({ token: 't2' });
      },
    });
    expect(await session.authorization(signal)).toBe('Bearer t1');
    expect(refreshes).toBe(0);
  });

  /**
   * The failure this prevents is subtle and expensive: a run that authenticates
   * at provisioning and then tests for longer than the token's lifetime starts
   * credentialed and finishes anonymous. The capabilities exercised after
   * expiry come back 401 and are indistinguishable, in the report, from a
   * product that rejects a valid session — so the run files authentication
   * defects against a working product.
   */
  it('renews once the token is inside the skew window, before it can expire in flight', async () => {
    const now = Date.parse('2026-08-13T10:00:00.000Z');
    const session = new AuthSession({
      token: 't1',
      // Still valid, but not for longer than a request's own flight time.
      expiresAt: new Date(now + REFRESH_SKEW_MS - 1_000),
      now: () => now,
      refresh: () => Promise.resolve({ token: 't2', expiresAt: new Date(now + 15 * 60_000) }),
    });
    expect(await session.authorization(signal)).toBe('Bearer t2');
  });

  it('renews once for concurrent callers rather than racing several refreshes', async () => {
    const now = Date.parse('2026-08-13T10:00:00.000Z');
    let refreshes = 0;
    const session = new AuthSession({
      token: 't1',
      expiresAt: new Date(now),
      now: () => now,
      refresh: async () => {
        refreshes += 1;
        await Promise.resolve();
        return { token: `t${String(refreshes + 1)}`, expiresAt: new Date(now + 15 * 60_000) };
      },
    });
    const results = await Promise.all([session.authorization(signal), session.authorization(signal), session.authorization(signal)]);
    expect(refreshes).toBe(1);
    expect(new Set(results).size).toBe(1);
  });

  /**
   * A transient refresh failure must not abort testing. If the token really is
   * dead the product answers 401, which is a true observation the run can
   * report; throwing here would instead lose every capability still queued.
   */
  it('falls back to the existing token when renewal fails, instead of throwing', async () => {
    const now = Date.parse('2026-08-13T10:00:00.000Z');
    const session = new AuthSession({
      token: 't1',
      expiresAt: new Date(now),
      now: () => now,
      refresh: () => Promise.reject(new Error('refresh endpoint down')),
    });
    expect(await session.authorization(signal)).toBe('Bearer t1');
  });

  it('treats an unknown lifetime as not-expiring rather than renewing on a guess', async () => {
    let refreshes = 0;
    const session = new AuthSession({
      token: 't1',
      refresh: () => {
        refreshes += 1;
        return Promise.resolve({ token: 't2' });
      },
    });
    await session.authorization(signal);
    expect(refreshes).toBe(0);
  });

  /**
   * Evidence captured earlier in the run was captured under the earlier token,
   * so dropping a rotated token from the redaction set would leave it readable
   * in an artifact that has already been written.
   */
  it('keeps every token it has held in the redaction set, not just the current one', async () => {
    const now = Date.parse('2026-08-13T10:00:00.000Z');
    const session = new AuthSession({
      token: 't1',
      expiresAt: new Date(now),
      now: () => now,
      refresh: () => Promise.resolve({ token: 't2', expiresAt: new Date(now + 15 * 60_000) }),
    });
    await session.authorization(signal);
    expect(session.secrets()).toEqual(['t1', 't2']);
  });
});
