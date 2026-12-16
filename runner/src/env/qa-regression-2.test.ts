import { createServer as createTcpServer } from 'node:net';
import type { Server as NetServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { checkTcp } from './readiness.js';

/**
 * QA regression coverage — round 2.
 *
 * `checkTcp` (readiness.ts) resolves `{ ok: true }` from its `onConnect`
 * handler by calling `cleanup()` — which removes the socket's `'error'`
 * listener via `socket.off('error', onError)` — and *then* `socket.end()`,
 * which only half-closes the write side. The socket object is left with no
 * error listener at all while its read side, and the underlying fd, are
 * still live.
 *
 * If the peer resets that connection afterward (which a real, or merely
 * slow-to-clean-up, target can do at any time — including the instant
 * `afterEach` closes a test server without first destroying its accepted
 * sockets), the socket emits `'error'` with zero listeners attached. Node's
 * `EventEmitter` contract for the `'error'` event is: with no listener, the
 * error is thrown — here from inside a libuv read callback, so it cannot be
 * caught by any `try`/`catch` around `checkTcp()` or `provision()`. It
 * surfaces as an uncaught exception that crashes a bare Node process, and
 * as an "Unhandled Error" that fails the vitest run outright (this file's
 * sibling `readiness.test.ts` reproduces it 100% of the time on every rerun
 * of this repo's own suite — `npx vitest run src/env` exits 1 despite every
 * individual test reporting "passed").
 *
 * This directly undermines acceptance criterion 1 ("it never throws") in
 * the strongest possible sense — this failure mode is not even catchable,
 * let alone converted to a structured `ProvisioningFailure`.
 *
 * Fix direction: don't strip the error listener down to zero on the path
 * that keeps the socket alive after resolving. Either `socket.destroy()`
 * instead of `socket.end()` (fully close, so no further `'error'` can
 * fire), or leave a permanent no-op `'error'` handler attached once
 * `checkTcp` has already resolved and no longer cares about the outcome.
 */

async function startAcceptOnlyServer(): Promise<{ server: NetServer; port: number }> {
  const server = createTcpServer(() => {
    /* accept the connection, never write, never end it server-side */
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('expected an AddressInfo from server.listen(0, ...)');
  }
  return { server, port: address.port };
}

describe('checkTcp — regression: unhandled socket error after a successful connect (acceptance criterion 1)', () => {
  it('does not raise an uncaught, uncatchable exception when the peer resets the connection after checkTcp already resolved ok:true', async () => {
    const { server, port } = await startAcceptOnlyServer();

    const uncaught: unknown[] = [];
    const onUncaughtException = (err: unknown): void => {
      uncaught.push(err);
    };
    process.on('uncaughtException', onUncaughtException);

    try {
      const result = await checkTcp('127.0.0.1', port, 5_000);
      expect(result).toMatchObject({ kind: 'tcp', ok: true });

      // Tear the server down without it ever having gracefully closed the
      // socket it accepted — exactly what afterEach() does in every sibling
      // test file in this directory, and exactly what a real target can do
      // to a connection at any time after accepting it.
      await new Promise<void>((resolve) => server.close(() => resolve()));

      // Give a late 'error' event on the now-listener-less socket a window
      // to fire. If it does, and nothing above still holds an error
      // listener on that socket, Node throws it as an uncaught exception —
      // caught here by the process-level handler instead of crashing the
      // whole test process, but still proving the underlying socket was
      // left in an unsafe state after checkTcp() resolved.
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaughtException);
    }
  });

});
