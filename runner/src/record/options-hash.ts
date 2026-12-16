/**
 * A stable fingerprint of a `query()` `Options` object, stored as
 * `meta.json`'s `options_hash`. Lets a reader tell whether a fixture was
 * recorded against the same options shape the current code would build —
 * hooks and `canUseTool` are functions and can't be hashed directly, so
 * they're replaced with a stable marker before hashing (same approach
 * `runner/src/sdk/client.test.ts`'s `sanitizeForSnapshot` uses for its
 * golden-file comparison), and object keys are sorted so the hash doesn't
 * change with insertion order.
 */
import { createHash } from 'node:crypto';

/**
 * `ancestors` holds the objects on the current path, so a value that points
 * back at one of its own ancestors is replaced rather than followed.
 *
 * This is not defensive coding for its own sake: the options now carry
 * in-process MCP server instances and tool closures, and an MCP server holds
 * a reference back to the transport that holds it. Recursing into that
 * overflows the stack, and it does so inside the *recording* path — so the
 * failure lands after a live model run has already been paid for and lost.
 *
 * Entries are removed on the way out rather than kept in a single visited
 * set, so a value legitimately reachable by two different paths still hashes
 * as itself instead of being falsely reported as a cycle.
 */
function sanitizeForHash(value: unknown, ancestors: Set<object> = new Set()): unknown {
  if (typeof value === 'function') {
    return '[Function]';
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (ancestors.has(value)) {
    return '[Circular]';
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeForHash(item, ancestors));
    }
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      out[key] = sanitizeForHash(record[key], ancestors);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/** Deterministic sha256 hex digest of `options`, independent of key order and with functions normalized. */
export function computeOptionsHash(options: unknown): string {
  const canonical = JSON.stringify(sanitizeForHash(options));
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
