import { describe, expect, it, vi } from 'vitest';
import { isTransientUpstreamError, withTransientRetry, type RetryNotice } from './retry.js';

/**
 * The classifier is an allowlist, and the cost of getting it wrong is
 * asymmetric: a transient error misread as permanent loses one paid run (which
 * is what happened in production), while a permanent error misread as
 * transient spends the run's budget three times to reach the same failure.
 */
describe('isTransientUpstreamError', () => {
  it('recognises the failure that actually discarded a production run', () => {
    // Run 07acafa5ae541a78205d93145d20f2ef, verbatim.
    expect(isTransientUpstreamError(new Error('API Error: Server error mid-response'))).toBe(true);
  });

  it.each([
    'API Error: 529 Overloaded',
    'API Error: 503 Service Unavailable',
    'Request failed: 429 rate limit exceeded',
    'read ECONNRESET',
    'socket hang up',
    'TypeError: fetch failed',
    'Internal Server Error',
  ])('retries an upstream condition that clears on its own: %s', (message) => {
    expect(isTransientUpstreamError(new Error(message))).toBe(true);
  });

  it.each([
    'API Error: 401 authentication_error: invalid x-api-key',
    'API Error: 400 invalid_request_error: max_tokens is too large',
    'API Error: 403 permission_error',
    'Your credit balance is too low to access the Anthropic API',
    'connect ECONNREFUSED 10.244.1.7:8080',
    'getaddrinfo ENOTFOUND api.example.invalid',
  ])('does not retry a failure that will fail identically next time: %s', (message) => {
    expect(isTransientUpstreamError(new Error(message))).toBe(false);
  });

  it('does not retry an error it has never seen', () => {
    // The default has to be "give up". An unrecognised failure that is in fact
    // permanent costs one run if we stop and three runs' budget if we retry.
    expect(isTransientUpstreamError(new Error('something nobody has written a pattern for'))).toBe(false);
  });

  it('reads a deny pattern even when a retryable word is also present', () => {
    // A 400 that happens to mention the server is still a bad request.
    expect(isTransientUpstreamError(new Error('API Error: 400 invalid_request_error: server error in your prompt'))).toBe(
      false,
    );
  });

  it('handles a thrown non-Error without crashing the classifier', () => {
    expect(isTransientUpstreamError('API Error: Server error mid-response')).toBe(true);
    expect(isTransientUpstreamError(undefined)).toBe(false);
  });
});

describe('withTransientRetry', () => {
  const sleep = () => Promise.resolve();

  it('recovers a session that failed once with a transient error', async () => {
    const session = vi
      .fn()
      .mockRejectedValueOnce(new Error('API Error: Server error mid-response'))
      .mockResolvedValue('capability map');

    await expect(withTransientRetry(session, { sleep })).resolves.toBe('capability map');
    expect(session).toHaveBeenCalledTimes(2);
  });

  it('gives up after the attempt bound and rethrows the upstream error unchanged', async () => {
    const error = new Error('API Error: 529 Overloaded');
    const session = vi.fn().mockRejectedValue(error);

    // Rethrowing unchanged is what keeps the caller's existing degrade path
    // reporting the real cause rather than "retries exhausted".
    await expect(withTransientRetry(session, { sleep, maxAttempts: 3 })).rejects.toBe(error);
    expect(session).toHaveBeenCalledTimes(3);
  });

  it('does not retry a permanent failure at all', async () => {
    const session = vi.fn().mockRejectedValue(new Error('API Error: 401 authentication_error'));

    await expect(withTransientRetry(session, { sleep })).rejects.toThrow(/authentication_error/);
    expect(session).toHaveBeenCalledTimes(1);
  });

  it('refuses a retry the run can no longer pay for', async () => {
    const error = new Error('API Error: Server error mid-response');
    const session = vi.fn().mockRejectedValue(error);
    const onRetry = vi.fn();

    // A retry is a whole extra session. A run with nothing left must fail with
    // the upstream's own error, not spend money it does not have.
    await expect(withTransientRetry(session, { sleep, onRetry, budgetRemainingUsd: () => 0 })).rejects.toBe(error);
    expect(session).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('retries while the budget still covers it', async () => {
    const session = vi
      .fn()
      .mockRejectedValueOnce(new Error('API Error: Server error mid-response'))
      .mockResolvedValue('ok');

    await expect(withTransientRetry(session, { sleep, budgetRemainingUsd: () => 4.2 })).resolves.toBe('ok');
    expect(session).toHaveBeenCalledTimes(2);
  });

  it('announces each retry with the reason and backs off further each time', async () => {
    const notices: RetryNotice[] = [];
    const waited: number[] = [];
    const session = vi.fn().mockRejectedValue(new Error('API Error: Server error mid-response'));

    await expect(
      withTransientRetry(session, {
        maxAttempts: 3,
        baseDelayMs: 1_000,
        onRetry: (notice) => notices.push(notice),
        sleep: (ms) => {
          waited.push(ms);
          return Promise.resolve();
        },
      }),
    ).rejects.toThrow();

    // A retry that happens silently is indistinguishable from a slow run.
    expect(notices.map((n) => n.attempt)).toEqual([1, 2]);
    expect(notices[0]?.maxAttempts).toBe(3);
    expect(notices[0]?.reason).toContain('Server error mid-response');
    expect(waited).toEqual([1_000, 2_000]);
  });

  it('never sleeps or announces anything on a session that works first time', async () => {
    const onRetry = vi.fn();
    const sleepSpy = vi.fn(() => Promise.resolve());

    await expect(withTransientRetry(() => Promise.resolve(7), { onRetry, sleep: sleepSpy })).resolves.toBe(7);
    expect(onRetry).not.toHaveBeenCalled();
    expect(sleepSpy).not.toHaveBeenCalled();
  });

  it('runs exactly once when retrying is disabled', async () => {
    const session = vi.fn().mockRejectedValue(new Error('API Error: Server error mid-response'));

    await expect(withTransientRetry(session, { sleep, maxAttempts: 1 })).rejects.toThrow();
    expect(session).toHaveBeenCalledTimes(1);
  });
});
