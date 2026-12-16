/**
 * Tests for the fixture `options_hash` fingerprint.
 *
 * The cycle case is not hypothetical. The options a recording session hashes
 * carry in-process MCP server instances and tool closures, and an MCP server
 * holds a reference back to the transport that holds it. Following that
 * overflows the stack — inside the recording path, so the crash lands after
 * a live model run has already been paid for and its stream lost.
 */
import { describe, expect, it } from 'vitest';
import { computeOptionsHash } from './options-hash.js';

describe('computeOptionsHash', () => {
  it('is independent of key insertion order', () => {
    expect(computeOptionsHash({ a: 1, b: 2 })).toBe(computeOptionsHash({ b: 2, a: 1 }));
  });

  it('normalizes functions rather than dropping the key', () => {
    expect(computeOptionsHash({ hook: () => undefined })).toBe(computeOptionsHash({ hook: '[Function]' }));
  });

  it('hashes a self-referential object instead of overflowing the stack', () => {
    const options: Record<string, unknown> = { mcpServers: { target: {} } };
    const server = options.mcpServers as Record<string, unknown>;
    (server.target as Record<string, unknown>).transport = server;

    expect(() => computeOptionsHash(options)).not.toThrow();
    expect(computeOptionsHash(options)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('still distinguishes two values reachable by more than one path from a cycle', () => {
    // A shared sub-object is not a cycle. Marking it '[Circular]' on its
    // second appearance would make two genuinely different option sets hash
    // the same, which is the failure this fingerprint exists to catch.
    const shared = { timeoutMs: 30_000 };
    const both = { a: shared, b: shared };
    const distinct = { a: { timeoutMs: 30_000 }, b: { timeoutMs: 30_000 } };

    expect(computeOptionsHash(both)).toBe(computeOptionsHash(distinct));
    expect(computeOptionsHash(both)).not.toBe(computeOptionsHash({ a: shared, b: { timeoutMs: 1 } }));
  });
});
