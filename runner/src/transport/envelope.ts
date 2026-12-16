/**
 * The `Envelope` wire contract and its canonical signing-bytes encoding —
 * the TypeScript mirror of `backend/internal/transport/envelope.go`. Every
 * byte-layout decision here is deliberately identical to the Go source; see
 * that file's doc comments and `backend/internal/transport/testdata/README.md`
 * for the full rationale (length-prefixing to make field boundaries
 * unambiguous, why payload is never re-marshaled, etc.) — this file does not
 * repeat it, only implements it.
 */
import { Buffer } from 'node:buffer';

import { extractTopLevelJsonField } from './raw-json.js';

/** The current envelope wire format version. Must match `transport.Version` in envelope.go. */
export const TRANSPORT_VERSION = '1';

/** Header names the envelope's signature travels in — must match `HeaderSignature`/`HeaderTimestamp` in envelope.go exactly. */
export const HEADER_SIGNATURE = 'X-Tp-Signature';
export const HEADER_TIMESTAMP = 'X-Tp-Timestamp';

/**
 * The shared envelope shape signed and carried between the control plane and
 * the runner. `payload` is carried as the *exact* wire JSON bytes it will be
 * sent as (or was received as) — never a value produced by re-serializing a
 * parsed JS object, or a semantically-identical-but-differently-encoded
 * payload would sign differently than the bytes actually on the wire. Build
 * it with `encodePayload`, never with a bare `Buffer.from(JSON.stringify(x))`
 * call scattered at a call site, so there is exactly one place payload bytes
 * are produced.
 */
export interface Envelope {
  readonly version: string;
  readonly runId: string;
  /** Unix seconds, UTC — matches Go's `int64` `issued_at`. */
  readonly issuedAt: number;
  readonly nonce: string;
  readonly payload: Uint8Array;
  /**
   * Fences the envelope to one run *attempt* the way `runId` fences it to one
   * run (issue #191). A requeued-and-reclaimed run keeps its id, so `runId`
   * alone cannot separate the live attempt's traffic from a superseded
   * attempt's. Omitted (or 0) means "not fenced" — the value every sender
   * predating this field sends — and is left out of both the signing bytes
   * and the wire body so those envelopes are byte-identical to before.
   */
  readonly attempt?: number;
}

/** Encodes a JSON-serializable payload value to the exact bytes that get signed and sent — the one blessed way to produce `Envelope.payload`. */
export function encodePayload(value: unknown): Uint8Array {
  return new Uint8Array(Buffer.from(JSON.stringify(value), 'utf8'));
}

function appendLengthPrefixed(chunks: Buffer[], field: Buffer): void {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(field.length, 0);
  chunks.push(len, field);
}

/**
 * Builds the exact byte sequence that gets HMAC'd — must reproduce
 * `canonicalSigningBytes` in envelope.go byte-for-byte:
 *
 *   LP(version) || LP(run_id) || BE64(issued_at) || LP(nonce) || LP(payload)
 *
 * where `LP(field)` is a 4-byte big-endian uint32 length prefix followed by
 * `field`'s own bytes, and `BE64(issued_at)` is `issued_at` written as 8 raw
 * big-endian bytes (no digit-string conversion). See envelope.go's doc
 * comment for why this is a length-prefixed binary encoding and not a
 * delimiter-joined string.
 */
export function canonicalSigningBytes(env: Envelope): Buffer {
  const chunks: Buffer[] = [];
  appendLengthPrefixed(chunks, Buffer.from(env.version, 'utf8'));
  appendLengthPrefixed(chunks, Buffer.from(env.runId, 'utf8'));
  const issuedAt = Buffer.alloc(8);
  issuedAt.writeBigInt64BE(BigInt(Math.trunc(env.issuedAt)), 0);
  chunks.push(issuedAt);
  appendLengthPrefixed(chunks, Buffer.from(env.nonce, 'utf8'));
  appendLengthPrefixed(chunks, Buffer.from(env.payload));
  // Appended only when non-zero — a strictly backward compatible extension,
  // so an unfenced envelope signs to exactly the bytes it always did and the
  // golden vectors recorded before this field existed still verify.
  const attempt = Math.trunc(env.attempt ?? 0);
  if (attempt !== 0) {
    const attemptBytes = Buffer.alloc(8);
    attemptBytes.writeBigInt64BE(BigInt(attempt), 0);
    chunks.push(attemptBytes);
  }
  return Buffer.concat(chunks);
}

/**
 * The `NonceStore` key that scopes replay detection to a single
 * `(runId, nonce)` pair — must reproduce `nonceKey` in hmac_http.go
 * byte-for-byte, including why it length-prefixes rather than delimiter-joins
 * (see that function's doc comment: a bare separator lets two different,
 * individually valid `(runId, nonce)` pairs collide on the same key string).
 */
export function nonceKey(env: Envelope): string {
  const chunks: Buffer[] = [];
  appendLengthPrefixed(chunks, Buffer.from(env.runId, 'utf8'));
  appendLengthPrefixed(chunks, Buffer.from(env.nonce, 'utf8'));
  return Buffer.concat(chunks).toString('hex');
}

/** Renders `issuedAt` for the X-Tp-Timestamp header — plain base-10 digits, matching Go's `strconv.FormatInt(v, 10)` / JavaScript's default `String(v)` for integers in the safe range. */
export function formatTimestamp(issuedAt: number): string {
  return String(Math.trunc(issuedAt));
}

/**
 * Encodes an `Envelope` to the exact JSON bytes sent as the HTTP request
 * body — `{"version":...,"run_id":...,"issued_at":...,"nonce":...,"payload":...}`.
 * Built by hand (not `JSON.stringify(env)`) specifically so `payload`'s
 * bytes are spliced in verbatim rather than round-tripped through a JS value
 * and re-serialized — the same "never re-marshal payload" rule
 * `canonicalSigningBytes` follows, applied to the wire body instead of the
 * signing bytes. version/run_id/nonce are plain strings with no structural
 * ambiguity, so `JSON.stringify` on each is safe and matches Go's
 * `encoding/json` string escaping for the ASCII-range identifiers
 * (ULID-based run IDs, hex nonces) this system actually uses.
 */
export function encodeEnvelope(env: Envelope): Uint8Array {
  // `attempt` is emitted only when non-zero, matching Go's `omitempty`, so an
  // unfenced envelope's body is byte-identical to one written before the
  // field existed. It sits after `payload` because Go's encoding/json emits
  // struct fields in declaration order and `Attempt` is declared last.
  const attempt = Math.trunc(env.attempt ?? 0);
  const head = `{"version":${JSON.stringify(env.version)},"run_id":${JSON.stringify(env.runId)},"issued_at":${formatTimestamp(env.issuedAt)},"nonce":${JSON.stringify(env.nonce)},"payload":`;
  const tail = attempt === 0 ? '}' : `,"attempt":${String(attempt)}}`;
  return new Uint8Array(Buffer.concat([Buffer.from(head, 'utf8'), Buffer.from(env.payload), Buffer.from(tail, 'utf8')]));
}

/**
 * Decodes an inbound envelope from its exact wire JSON bytes. `payload` is
 * recovered via `extractTopLevelJsonField` — a byte-exact substring of the
 * original text, never a `JSON.parse` + re-`JSON.stringify` round trip —
 * because `verify()`'s signature check depends on signing the *received*
 * payload bytes, not a canonicalized copy of them (see envelope.go's doc
 * comment: "A verifier must sign/compare against the payload bytes it
 * actually received on the wire, not a canonicalized or re-encoded copy").
 */
export function decodeEnvelope(bytes: Uint8Array): Envelope {
  const text = Buffer.from(bytes).toString('utf8');
  const parsed = JSON.parse(text) as {
    version: string;
    run_id: string;
    issued_at: number;
    nonce: string;
    attempt?: number;
  };
  const rawPayload = extractTopLevelJsonField(text, 'payload');
  const attempt = Math.trunc(parsed.attempt ?? 0);
  return {
    version: parsed.version,
    runId: parsed.run_id,
    issuedAt: parsed.issued_at,
    nonce: parsed.nonce,
    payload: new Uint8Array(Buffer.from(rawPayload, 'utf8')),
    ...(attempt === 0 ? {} : { attempt }),
  };
}
