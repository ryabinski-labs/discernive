import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from './run-cli.js';

function captureIo() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: { stdout: (line: string) => stdout.push(line), stderr: (line: string) => stderr.push(line) },
    stdout,
    stderr,
  };
}

describe('runner heartbeat', () => {
  const originalControlPlaneUrl = process.env.CONTROL_PLANE_URL;
  const originalHmacSecret = process.env.RUNNER_HMAC_SECRET;

  beforeEach(() => {
    process.env.CONTROL_PLANE_URL = 'http://backend:8080';
    process.env.RUNNER_HMAC_SECRET = 'unit-test-secret';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalControlPlaneUrl === undefined) {
      delete process.env.CONTROL_PLANE_URL;
    } else {
      process.env.CONTROL_PLANE_URL = originalControlPlaneUrl;
    }
    if (originalHmacSecret === undefined) {
      delete process.env.RUNNER_HMAC_SECRET;
    } else {
      process.env.RUNNER_HMAC_SECRET = originalHmacSecret;
    }
  });

  it('exits 2 when --run-id is missing', async () => {
    const { io, stderr } = captureIo();
    const code = await runCli(['heartbeat'], io);
    expect(code).toBe(2);
    expect(stderr.join('\n')).toContain('Missing required flag "--run-id"');
  });

  it('signs and posts a "heartbeat" event to POST /internal/runs/{id}/events and exits 0 when the API accepts it', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        return Promise.resolve(new Response(JSON.stringify({ seq: 1, event_type: 'heartbeat' }), { status: 201 }));
      }),
    );
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { io } = captureIo();
    const code = await runCli(['heartbeat', '--run-id', 'compose-smoke-run'], io);

    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://backend:8080/internal/runs/compose-smoke-run/events');
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(typeof headers['X-Tp-Signature']).toBe('string');
    expect((headers['X-Tp-Signature'] ?? '').length).toBeGreaterThan(0);
    expect(typeof headers['X-Tp-Timestamp']).toBe('string');
    const body = JSON.parse(Buffer.from(calls[0]?.init.body as Uint8Array).toString('utf8')) as { run_id: string };
    expect(body.run_id).toBe('RUN#compose-smoke-run');
    expect(logSpy.mock.calls.flat().join('\n')).toContain('accepted');
  });

  it('exits 1 with a clear message when the API rejects the event (non-5xx)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: { message: 'run not found' } }), { status: 404 }))),
    );

    const { io, stderr } = captureIo();
    const code = await runCli(['heartbeat', '--run-id', 'does-not-exist'], io);

    expect(code).toBe(1);
    expect(stderr.join('\n')).toContain('did not accept the event');
  });

  it('uses the custom --message when provided', async () => {
    let sentMessage: string | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: RequestInit) => {
        const body = JSON.parse(Buffer.from(init.body as Uint8Array).toString('utf8')) as {
          payload: { message: string };
        };
        sentMessage = body.payload.message;
        return Promise.resolve(new Response('{}', { status: 201 }));
      }),
    );

    const { io } = captureIo();
    await runCli(['heartbeat', '--run-id', 'compose-smoke-run', '--message', 'custom smoke-test message'], io);

    expect(sentMessage).toBe('custom smoke-test message');
  });
});
