import { describe, expect, it } from 'vitest';

import { encodePayload } from './envelope.js';
import type { Envelope } from './envelope.js';
import { InvalidSignatureError, NonceReplayedError, TimestampOutOfWindowError } from './errors.js';
import { DEFAULT_CLOCK_SKEW_SECONDS, HMACHTTP } from './hmac-http.js';

const SECRET = new TextEncoder().encode('unit-test-secret');

function makeEnvelope(overrides: Partial<Envelope> = {}): Envelope {
  return {
    version: '1',
    runId: 'RUN#01J9Z6K4P0G3W8N2X5T7Q1R4V6',
    issuedAt: 1_751_000_000,
    nonce: 'n-test-nonce',
    payload: encodePayload({ event_type: 'run_started', message: 'hi' }),
    ...overrides,
  };
}

describe('HMACHTTP.sign / verify round trip', () => {
  it('round-trips: verify() accepts what sign() produced', async () => {
    const env = makeEnvelope();
    const transport = new HMACHTTP(SECRET, { now: () => new Date(env.issuedAt * 1000) });

    const { signature, timestamp } = await transport.sign(env);

    await expect(transport.verify(env, signature, timestamp)).resolves.toBeUndefined();
  });

  it('kind is "hmac-http"', () => {
    expect(new HMACHTTP(SECRET).kind).toBe('hmac-http');
  });

  it('is deterministic: signing the same envelope twice produces the same signature', async () => {
    const env = makeEnvelope();
    const transport = new HMACHTTP(SECRET);

    const first = await transport.sign(env);
    const second = await transport.sign(env);

    expect(first.signature).toBe(second.signature);
  });

  it('a different secret produces a different signature for the same envelope', async () => {
    const env = makeEnvelope();
    const a = await new HMACHTTP(SECRET).sign(env);
    const b = await new HMACHTTP(new TextEncoder().encode('a-different-secret')).sign(env);

    expect(a.signature).not.toBe(b.signature);
  });
});

describe('HMACHTTP.verify — mutation detection', () => {
  const fields: Array<[string, Partial<Envelope>]> = [
    ['version', { version: '2' }],
    ['runId', { runId: 'RUN#some-other-run' }],
    ['issuedAt', { issuedAt: 1_751_000_001 }],
    ['nonce', { nonce: 'n-different-nonce' }],
    ['payload', { payload: encodePayload({ event_type: 'run_started', message: 'tampered' }) }],
  ];

  for (const [name, override] of fields) {
    it(`mutating ${name} after signing is rejected by verify()`, async () => {
      const env = makeEnvelope();
      const transport = new HMACHTTP(SECRET, { now: () => new Date(env.issuedAt * 1000) });
      const { signature, timestamp } = await transport.sign(env);

      const mutated = { ...env, ...override };

      await expect(transport.verify(mutated, signature, timestamp)).rejects.toBeInstanceOf(InvalidSignatureError);
    });
  }

  it('mutating the signature itself is rejected', async () => {
    const env = makeEnvelope();
    const transport = new HMACHTTP(SECRET, { now: () => new Date(env.issuedAt * 1000) });
    const { signature, timestamp } = await transport.sign(env);
    const flipped = signature.startsWith('0') ? `1${signature.slice(1)}` : `0${signature.slice(1)}`;

    await expect(transport.verify(env, flipped, timestamp)).rejects.toBeInstanceOf(InvalidSignatureError);
  });

  it('a timestamp header that disagrees with issuedAt is rejected as an invalid signature', async () => {
    const env = makeEnvelope();
    const transport = new HMACHTTP(SECRET, { now: () => new Date(env.issuedAt * 1000) });
    const { signature } = await transport.sign(env);

    await expect(transport.verify(env, signature, String(env.issuedAt + 1))).rejects.toBeInstanceOf(InvalidSignatureError);
  });
});

describe('HMACHTTP.verify — clock skew window', () => {
  it(`accepts a timestamp exactly at the +${String(DEFAULT_CLOCK_SKEW_SECONDS)}s boundary`, async () => {
    const env = makeEnvelope();
    const transport = new HMACHTTP(SECRET, { now: () => new Date((env.issuedAt + DEFAULT_CLOCK_SKEW_SECONDS) * 1000) });
    const { signature, timestamp } = await new HMACHTTP(SECRET).sign(env);

    await expect(transport.verify(env, signature, timestamp)).resolves.toBeUndefined();
  });

  it(`rejects a timestamp one second past the +${String(DEFAULT_CLOCK_SKEW_SECONDS)}s boundary`, async () => {
    const env = makeEnvelope();
    const transport = new HMACHTTP(SECRET, { now: () => new Date((env.issuedAt + DEFAULT_CLOCK_SKEW_SECONDS + 1) * 1000) });
    const { signature, timestamp } = await new HMACHTTP(SECRET).sign(env);

    await expect(transport.verify(env, signature, timestamp)).rejects.toBeInstanceOf(TimestampOutOfWindowError);
  });

  it(`rejects a timestamp before the -${String(DEFAULT_CLOCK_SKEW_SECONDS)}s boundary`, async () => {
    const env = makeEnvelope();
    const transport = new HMACHTTP(SECRET, { now: () => new Date((env.issuedAt - DEFAULT_CLOCK_SKEW_SECONDS - 1) * 1000) });
    const { signature, timestamp } = await new HMACHTTP(SECRET).sign(env);

    await expect(transport.verify(env, signature, timestamp)).rejects.toBeInstanceOf(TimestampOutOfWindowError);
  });

  it('a caller can widen or narrow the window via clockSkewSeconds', async () => {
    const env = makeEnvelope();
    const { signature, timestamp } = await new HMACHTTP(SECRET).sign(env);
    const transport = new HMACHTTP(SECRET, { clockSkewSeconds: 10, now: () => new Date((env.issuedAt + 11) * 1000) });

    await expect(transport.verify(env, signature, timestamp)).rejects.toBeInstanceOf(TimestampOutOfWindowError);
  });
});

describe('HMACHTTP.verify — nonce replay', () => {
  it('accepts the first verification and rejects a replay of the same envelope', async () => {
    const env = makeEnvelope();
    const transport = new HMACHTTP(SECRET, { now: () => new Date(env.issuedAt * 1000) });
    const { signature, timestamp } = await transport.sign(env);

    await expect(transport.verify(env, signature, timestamp)).resolves.toBeUndefined();
    await expect(transport.verify(env, signature, timestamp)).rejects.toBeInstanceOf(NonceReplayedError);
  });

  it('two different runIds with the same nonce do not collide', async () => {
    const envA = makeEnvelope({ runId: 'RUN#aaaa' });
    const envB = makeEnvelope({ runId: 'RUN#bbbb', nonce: envA.nonce });
    const transport = new HMACHTTP(SECRET, { now: () => new Date(envA.issuedAt * 1000) });

    const signedA = await transport.sign(envA);
    const signedB = await transport.sign(envB);

    await expect(transport.verify(envA, signedA.signature, signedA.timestamp)).resolves.toBeUndefined();
    await expect(transport.verify(envB, signedB.signature, signedB.timestamp)).resolves.toBeUndefined();
  });
});
