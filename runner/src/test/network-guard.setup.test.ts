/**
 * Proves the global network guard (network-guard.setup.ts, wired into every
 * test file via vitest.config.ts's `test.setupFiles`) actually blocks a
 * live call and actually allows a loopback one — the two claims CI relies
 * on for "runner tests run with an outbound-blocking stub such that any
 * live model call fails the job".
 */
import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';

describe('global network guard', () => {
  it('throws synchronously on a fetch() to a real, non-loopback host', () => {
    expect(() => fetch('https://api.anthropic.com/v1/messages')).toThrow(
      /blocked outbound fetch\(\) to non-loopback host/,
    );
  });

  it('does not block a fetch() to a loopback stub server', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('expected an AddressInfo from server.listen(0, ...)');
    }

    try {
      const response = await fetch(`http://127.0.0.1:${String(address.port)}/`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('ok');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
