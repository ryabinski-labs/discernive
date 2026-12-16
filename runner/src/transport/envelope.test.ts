import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';

import {
  TRANSPORT_VERSION,
  canonicalSigningBytes,
  decodeEnvelope,
  encodeEnvelope,
  encodePayload,
  formatTimestamp,
  nonceKey,
} from './envelope.js';
import type { Envelope } from './envelope.js';

describe('canonicalSigningBytes', () => {
  it('matches the LP(version)||LP(run_id)||BE64(issued_at)||LP(nonce)||LP(payload) layout byte-for-byte', () => {
    const env: Envelope = {
      version: '1',
      runId: 'R',
      issuedAt: 1,
      nonce: 'N',
      payload: new TextEncoder().encode('{}'),
    };

    const got = canonicalSigningBytes(env);

    const expected = Buffer.concat([
      Buffer.from([0, 0, 0, 1]),
      Buffer.from('1', 'utf8'),
      Buffer.from([0, 0, 0, 1]),
      Buffer.from('R', 'utf8'),
      Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), // BE64(1)
      Buffer.from([0, 0, 0, 1]),
      Buffer.from('N', 'utf8'),
      Buffer.from([0, 0, 0, 2]),
      Buffer.from('{}', 'utf8'),
    ]);

    expect(Buffer.from(got).equals(expected)).toBe(true);
  });

  it('a longer field is prefixed with its actual byte length, not truncated or padded', () => {
    const env: Envelope = {
      version: '1',
      runId: 'RUN#01J9Z6K4P0G3W8N2X5T7Q1R4V6',
      issuedAt: 1_751_000_000,
      nonce: 'n-2f7a1c8e',
      payload: encodePayload({ type: 'run.started', data: {} }),
    };

    const bytes = canonicalSigningBytes(env);

    // LP(version): 4-byte length prefix (1) + 1 byte body
    expect(bytes.subarray(0, 4)).toEqual(Buffer.from([0, 0, 0, 1]));
    expect(bytes.subarray(4, 5).toString('utf8')).toBe('1');

    // LP(run_id) starts right after
    const runIdLen = bytes.readUInt32BE(5);
    expect(runIdLen).toBe(Buffer.byteLength(env.runId, 'utf8'));
    expect(bytes.subarray(9, 9 + runIdLen).toString('utf8')).toBe(env.runId);
  });

  it('changing any single field changes the resulting bytes', () => {
    const base: Envelope = {
      version: '1',
      runId: 'RUN#a',
      issuedAt: 100,
      nonce: 'n1',
      payload: encodePayload({ a: 1 }),
    };
    const baseline = canonicalSigningBytes(base).toString('hex');

    expect(canonicalSigningBytes({ ...base, version: '2' }).toString('hex')).not.toBe(baseline);
    expect(canonicalSigningBytes({ ...base, runId: 'RUN#b' }).toString('hex')).not.toBe(baseline);
    expect(canonicalSigningBytes({ ...base, issuedAt: 101 }).toString('hex')).not.toBe(baseline);
    expect(canonicalSigningBytes({ ...base, nonce: 'n2' }).toString('hex')).not.toBe(baseline);
    expect(canonicalSigningBytes({ ...base, payload: encodePayload({ a: 2 }) }).toString('hex')).not.toBe(baseline);
  });

  it('field-boundary shifting cannot produce a collision: a longer run_id eating into what would be the nonce differs from the split-differently equivalent', () => {
    // Without length-prefixing, "RUN#A" + "X" and "RUN#A" + "X" joined by a
    // bare delimiter could collide with a different (runId, nonce) split
    // that concatenates to the same string. Length-prefixing must prevent
    // this: two envelopes whose runId+nonce concatenate identically but
    // split differently must sign differently.
    const a = canonicalSigningBytes({ version: '1', runId: 'RUN#A', issuedAt: 1, nonce: 'X', payload: new Uint8Array() });
    const b = canonicalSigningBytes({ version: '1', runId: 'RUN', issuedAt: 1, nonce: 'A#X', payload: new Uint8Array() });

    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
  });
});

describe('nonceKey', () => {
  it('is deterministic for the same (runId, nonce) pair', () => {
    const env: Envelope = { version: '1', runId: 'RUN#a', issuedAt: 1, nonce: 'n1', payload: new Uint8Array() };
    expect(nonceKey(env)).toBe(nonceKey(env));
  });

  it('does not collide across a bare-delimiter-style split ambiguity', () => {
    const a = nonceKey({ version: '1', runId: 'RUN#A', issuedAt: 1, nonce: 'X', payload: new Uint8Array() });
    const b = nonceKey({ version: '1', runId: 'RUN', issuedAt: 1, nonce: 'A#X', payload: new Uint8Array() });

    expect(a).not.toBe(b);
  });

  it('differs when only the nonce differs', () => {
    const a = nonceKey({ version: '1', runId: 'RUN#a', issuedAt: 1, nonce: 'n1', payload: new Uint8Array() });
    const b = nonceKey({ version: '1', runId: 'RUN#a', issuedAt: 1, nonce: 'n2', payload: new Uint8Array() });

    expect(a).not.toBe(b);
  });
});

describe('formatTimestamp', () => {
  it('renders plain base-10 digits with no leading zeros, matching Go strconv.FormatInt', () => {
    expect(formatTimestamp(1_751_000_000)).toBe('1751000000');
    expect(formatTimestamp(0)).toBe('0');
  });
});

describe('encodeEnvelope / decodeEnvelope', () => {
  it('round-trips an envelope, preserving payload bytes exactly (no re-marshal)', () => {
    const env: Envelope = {
      version: '1',
      runId: 'RUN#a',
      issuedAt: 1_751_000_000,
      nonce: 'n1',
      // Deliberately irregular whitespace — a JSON.parse+stringify round
      // trip would compact this and produce different bytes.
      payload: new TextEncoder().encode('{\n  "a":   1\n}'),
    };

    const wire = encodeEnvelope(env);
    const decoded = decodeEnvelope(wire);

    expect(decoded.version).toBe(env.version);
    expect(decoded.runId).toBe(env.runId);
    expect(decoded.issuedAt).toBe(env.issuedAt);
    expect(decoded.nonce).toBe(env.nonce);
    expect(Buffer.from(decoded.payload).equals(Buffer.from(env.payload))).toBe(true);
  });

  it('produces the expected wire JSON shape with snake_case keys', () => {
    const env: Envelope = {
      version: '1',
      runId: 'RUN#a',
      issuedAt: 100,
      nonce: 'n1',
      payload: encodePayload({ event_type: 'run_started', message: 'hi' }),
    };

    const wire = Buffer.from(encodeEnvelope(env)).toString('utf8');

    expect(JSON.parse(wire)).toEqual({
      version: '1',
      run_id: 'RUN#a',
      issued_at: 100,
      nonce: 'n1',
      payload: { event_type: 'run_started', message: 'hi' },
    });
  });
});

describe('encodePayload', () => {
  it('produces compact JSON bytes for a value', () => {
    expect(Buffer.from(encodePayload({ a: 1 })).toString('utf8')).toBe('{"a":1}');
  });
});

// ---------------------------------------------------------------------------
// Attempt fencing (issue #191).
// ---------------------------------------------------------------------------

describe('envelope attempt fencing', () => {
  const base: Envelope = {
    version: TRANSPORT_VERSION,
    runId: 'RUN#01J9Z6K4P0G3W8N2X5T7Q1R4V6',
    issuedAt: 1751000000,
    nonce: 'n-2f7a1c8e',
    payload: encodePayload({ type: 'run.started' }),
  };

  // The entire backward-compatibility argument rests on this: every envelope
  // written before the field existed must sign to the bytes it always did.
  // If `attempt` were appended unconditionally, the three golden vectors
  // recorded before this change would all have had to be regenerated — and a
  // regenerated vector proves nothing about what the old one signed.
  it('signs an unfenced envelope to exactly the pre-fence bytes', () => {
    const withoutField = canonicalSigningBytes(base);
    const withZero = canonicalSigningBytes({ ...base, attempt: 0 });
    expect(withZero.equals(withoutField)).toBe(true);
    expect(withoutField.length).toBe(4 + base.version.length + 4 + base.runId.length + 8 + 4 + base.nonce.length + 4 + base.payload.length);
  });

  it('appends exactly eight big-endian bytes for a fenced envelope', () => {
    const unfenced = canonicalSigningBytes(base);
    const fenced = canonicalSigningBytes({ ...base, attempt: 3 });
    expect(fenced.length).toBe(unfenced.length + 8);
    expect(fenced.subarray(0, unfenced.length).equals(unfenced)).toBe(true);
    expect(fenced.subarray(unfenced.length)).toEqual(Buffer.from([0, 0, 0, 0, 0, 0, 0, 3]));
  });

  // Two attempts of the same run differ in nothing else — same run id, same
  // payload, potentially the same second. If the attempt did not reach the
  // signing bytes, their envelopes would be indistinguishable to a verifier.
  it('gives two attempts of one run different signing bytes', () => {
    expect(canonicalSigningBytes({ ...base, attempt: 1 }).equals(canonicalSigningBytes({ ...base, attempt: 2 }))).toBe(false);
  });

  it('round-trips the attempt through the wire body', () => {
    const decoded = decodeEnvelope(encodeEnvelope({ ...base, attempt: 7 }));
    expect(decoded.attempt).toBe(7);
    expect(canonicalSigningBytes(decoded).equals(canonicalSigningBytes({ ...base, attempt: 7 }))).toBe(true);
  });

  it('omits the attempt from the wire body when unfenced, byte-for-byte as before', () => {
    const body = Buffer.from(encodeEnvelope(base)).toString('utf8');
    expect(body).not.toContain('attempt');
    expect(decodeEnvelope(encodeEnvelope(base)).attempt).toBeUndefined();
  });
});
