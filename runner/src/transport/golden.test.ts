/**
 * Conformance tests against `backend/internal/transport/testdata/vector-*.json`
 * — the same fixtures `backend/internal/transport/golden_test.go` consumes,
 * so both languages are proven to agree on the exact signing bytes without
 * either test suite depending on the other's code (see testdata/README.md).
 *
 * Acceptance criteria covered here:
 *   1. A test reproduces each golden vector and produces the identical
 *      signature.
 *   2. Mutating any envelope field changes the signature, asserted by test.
 *
 * The vector files are pretty-printed JSON; `envelope.payload` must be
 * signed using its *exact* source bytes (matching Go's `json.RawMessage`,
 * which preserves the original formatting of the value it decodes) — not a
 * `JSON.parse` + re-`JSON.stringify` round trip, which would compact
 * whitespace and produce a different signature. `extractTopLevelJsonField`
 * (the same helper `decodeEnvelope` uses in production) recovers those exact
 * bytes here too.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import type { Envelope } from './envelope.js';
import { HMACHTTP } from './hmac-http.js';
import { extractTopLevelJsonField } from './raw-json.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const TESTDATA_DIR = join(HERE, '..', '..', '..', 'backend', 'internal', 'transport', 'testdata');

interface GoldenVector {
  readonly description: string;
  readonly secret: string;
  readonly signature: string;
  readonly timestamp: string;
}

interface ParsedVector {
  readonly file: string;
  readonly description: string;
  readonly secretHex: string;
  readonly signature: string;
  readonly timestamp: string;
  readonly envelope: Envelope;
}

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error(`odd-length hex string: ${hex}`);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function loadVector(file: string): ParsedVector {
  const path = join(TESTDATA_DIR, file);
  const text = readFileSync(path, 'utf8');
  const parsed = JSON.parse(text) as GoldenVector;

  // Recover envelope.payload's exact source bytes — not a re-marshal — the
  // same rule the production `decodeEnvelope` follows and the reason this
  // repo doesn't just `JSON.parse(text).envelope.payload`.
  const envelopeText = extractTopLevelJsonField(text, 'envelope');
  const payloadText = extractTopLevelJsonField(envelopeText, 'payload');

  const parsedEnvelope = JSON.parse(envelopeText) as {
    version: string;
    run_id: string;
    issued_at: number;
    nonce: string;
    attempt?: number;
  };

  // `attempt` is absent from vectors 001-003 and present on the fenced one.
  // Reading it here is what makes this test able to catch a divergence in the
  // trailing eight canonical bytes; without it the fenced vector would be
  // signed as unfenced and the two languages could drift apart unnoticed.
  const attempt = parsedEnvelope.attempt ?? 0;

  return {
    file,
    description: parsed.description,
    secretHex: parsed.secret,
    signature: parsed.signature,
    timestamp: parsed.timestamp,
    envelope: {
      version: parsedEnvelope.version,
      runId: parsedEnvelope.run_id,
      issuedAt: parsedEnvelope.issued_at,
      nonce: parsedEnvelope.nonce,
      payload: new TextEncoder().encode(payloadText),
      ...(attempt === 0 ? {} : { attempt }),
    },
  };
}

const vectorFiles = readdirSync(TESTDATA_DIR).filter((f) => f.startsWith('vector-') && f.endsWith('.json'));

describe('golden vectors (backend/internal/transport/testdata)', () => {
  it('found at least 4 vector files', () => {
    expect(vectorFiles.length).toBeGreaterThanOrEqual(4);
  });

  it('covers both the unfenced and the fenced canonical layout', () => {
    // The fence is backward compatible precisely because attempt is appended
    // only when non-zero. That claim needs a vector on each side of it, or a
    // regression that always appends would pass every remaining vector.
    const attempts = vectorFiles.map((file) => loadVector(file).envelope.attempt ?? 0);
    expect(attempts).toContain(0);
    expect(attempts.some((a) => a > 0)).toBe(true);
  });

  for (const file of vectorFiles) {
    describe(file, () => {
      const vector = loadVector(file);

      it(`reproduces the golden signature/timestamp — ${vector.description}`, async () => {
        const transport = new HMACHTTP(hexToBytes(vector.secretHex), { now: () => new Date(vector.envelope.issuedAt * 1000) });

        const { signature, timestamp } = await transport.sign(vector.envelope);

        expect(signature).toBe(vector.signature);
        expect(timestamp).toBe(vector.timestamp);
      });

      it('verify() accepts the golden signature', async () => {
        const transport = new HMACHTTP(hexToBytes(vector.secretHex), { now: () => new Date(vector.envelope.issuedAt * 1000) });

        await expect(transport.verify(vector.envelope, vector.signature, vector.timestamp)).resolves.toBeUndefined();
      });

      it('mutating the payload changes the signature', async () => {
        const transport = new HMACHTTP(hexToBytes(vector.secretHex), { now: () => new Date(vector.envelope.issuedAt * 1000) });
        const mutatedPayload = new Uint8Array(vector.envelope.payload);
        mutatedPayload[0] = (mutatedPayload[0] ?? 0) ^ 0xff;

        const { signature } = await transport.sign({ ...vector.envelope, payload: mutatedPayload });

        expect(signature).not.toBe(vector.signature);
      });

      it('mutating run_id changes the signature', async () => {
        const transport = new HMACHTTP(hexToBytes(vector.secretHex), { now: () => new Date(vector.envelope.issuedAt * 1000) });

        const { signature } = await transport.sign({ ...vector.envelope, runId: `${vector.envelope.runId}X` });

        expect(signature).not.toBe(vector.signature);
      });

      it('mutating nonce changes the signature', async () => {
        const transport = new HMACHTTP(hexToBytes(vector.secretHex), { now: () => new Date(vector.envelope.issuedAt * 1000) });

        const { signature } = await transport.sign({ ...vector.envelope, nonce: `${vector.envelope.nonce}X` });

        expect(signature).not.toBe(vector.signature);
      });

      it('mutating issuedAt changes the signature', async () => {
        const transport = new HMACHTTP(hexToBytes(vector.secretHex), { now: () => new Date(vector.envelope.issuedAt * 1000) });

        const { signature } = await transport.sign({ ...vector.envelope, issuedAt: vector.envelope.issuedAt + 1 });

        expect(signature).not.toBe(vector.signature);
      });

      it('mutating version changes the signature', async () => {
        const transport = new HMACHTTP(hexToBytes(vector.secretHex), { now: () => new Date(vector.envelope.issuedAt * 1000) });

        const { signature } = await transport.sign({ ...vector.envelope, version: '2' });

        expect(signature).not.toBe(vector.signature);
      });

      it('a tampered payload fails verify() against the original golden signature', async () => {
        const transport = new HMACHTTP(hexToBytes(vector.secretHex), { now: () => new Date(vector.envelope.issuedAt * 1000) });
        const mutatedPayload = new Uint8Array(vector.envelope.payload);
        mutatedPayload[0] = (mutatedPayload[0] ?? 0) ^ 0xff;

        await expect(transport.verify({ ...vector.envelope, payload: mutatedPayload }, vector.signature, vector.timestamp)).rejects.toThrow();
      });
    });
  }
});
