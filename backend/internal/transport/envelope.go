// Package transport implements the signed job/event envelope exchanged
// between the control plane and the runner sidecar (PRD §8.2, "signed job /
// event ingest (mTLS)"). An Envelope is the wire contract; a Transport is the
// seam that signs and verifies it. In production the channel is mTLS and
// signing is defense in depth; locally and in CI (no mTLS terminator
// available) hmac-http carries the same envelope over plain HTTP with an
// HMAC-SHA256 signature, so the two are interchangeable at the call site.
package transport

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"strconv"
)

// Version is the current envelope wire format version. Bump this (and add a
// migration note) if the envelope's field set or signing string changes
// shape in a way that is not backward compatible.
const Version = "1"

// Header names the envelope's signature travels in. The envelope itself is
// the request/message body (JSON, snake_case per docs/CONVENTIONS.md); these
// headers carry the proof that the body wasn't altered in transit and a
// fast-path timestamp a receiver can reject on before touching the body at
// all.
const (
	HeaderSignature = "X-Tp-Signature"
	HeaderTimestamp = "X-Tp-Timestamp"
)

// Envelope is the shared shape signed and carried between the control plane
// and the runner: every job dispatched to the runner and every event the
// runner reports back is wrapped in one of these before it crosses the
// process boundary.
//
// Fields are deliberately minimal and each pulls its own weight in the
// signature:
//   - Version pins the wire format so a future incompatible change fails
//     loudly instead of silently misparsing.
//   - RunID scopes the envelope to one run — a signature valid for one run's
//     traffic must never verify against another run's channel.
//   - IssuedAt (Unix seconds, UTC) bounds how long a captured envelope stays
//     replayable; Verify rejects anything outside ±300s of "now".
//   - Nonce, combined with a NonceStore, makes even a same-second replay of
//     an otherwise-valid envelope fail.
//   - Payload is the opaque, caller-defined body (a job spec, an event) —
//     carried as raw JSON so the transport layer never has to know its
//     schema.
type Envelope struct {
	Version  string          `json:"version"`
	RunID    string          `json:"run_id"`
	IssuedAt int64           `json:"issued_at"`
	Nonce    string          `json:"nonce"`
	Payload  json.RawMessage `json:"payload"`

	// Attempt fences the envelope to one run *attempt* the way RunID fences
	// it to one run (issue #191). A run that is requeued and re-claimed is
	// still the same run, so RunID alone cannot tell the live attempt's
	// traffic from a superseded attempt's; without this field a signature is
	// valid for a channel the sender no longer holds.
	//
	// Zero means "not fenced", and is the value every sender predating this
	// field sends. It is deliberately omitted from both the JSON body and the
	// canonical signing bytes when zero, so every envelope written before
	// this field existed still signs and verifies to exactly the same bytes
	// -- see canonicalSigningBytes.
	Attempt int64 `json:"attempt,omitempty"`
}

// Sentinel errors returned by Transport.Verify implementations. Callers
// should use errors.Is against these rather than string-matching, and each
// one is distinct so a caller (or a metric) can tell "this was forged" apart
// from "this was late" apart from "this was replayed".
var (
	// ErrInvalidSignature means the signature does not match the envelope's
	// canonical bytes under the shared secret — the envelope (or the
	// signature itself) was altered, or the secret is wrong.
	ErrInvalidSignature = errors.New("transport: invalid signature")

	// ErrTimestampOutOfWindow means the envelope's issued_at (or the
	// X-Tp-Timestamp header) falls outside the ±300s window around the
	// verifier's clock, in either direction.
	ErrTimestampOutOfWindow = errors.New("transport: timestamp outside allowed window")

	// ErrNonceReplayed means an envelope with this nonce has already been
	// verified within the replay window — this exact envelope (or a forged
	// copy of it) was already accepted once.
	ErrNonceReplayed = errors.New("transport: nonce replayed")

	// ErrNotImplemented is returned by seams that document a production
	// shape without providing it yet. See mtls.go.
	ErrNotImplemented = errors.New("transport: not implemented")
)

// canonicalSigningBytes builds the exact byte sequence that gets HMAC'd.
//
// It is deliberately not a JSON re-marshal of the envelope: re-marshaling
// would let a semantically-identical-but-differently-encoded payload
// (reordered object keys, different whitespace) verify against a signature
// computed over the original bytes, which would either break verification
// non-deterministically or (worse) accept a byte-for-byte different payload
// that happens to marshal the same.
//
// It is also deliberately not a delimiter-joined string (e.g. fields joined
// with "\n"): a bare separator is ambiguous whenever a variable-length field
// can itself contain that separator. Two envelopes with different (run_id,
// nonce, payload) splits — e.g. a newline-containing Nonce that "swallows" a
// following field boundary — can then serialize to the identical byte
// string and therefore the identical signature, letting a signature
// computed over one envelope also verify a different one with a different
// Payload. That defeats the entire point of a signed, tamper-evident
// envelope.
//
// Instead every variable-length field (version, run_id, nonce, payload) is
// prefixed with its own byte length as a fixed-width 4-byte big-endian
// uint32, so field boundaries are determined purely by explicit lengths and
// can never be shifted by attacker-controlled content — this is a standard
// length-prefixed (TLV-style) encoding, not a text format. issued_at is
// fixed-width to begin with (an 8-byte big-endian int64) and needs no
// length prefix. The runner's TypeScript client must reproduce this exact
// byte layout — see testdata/README.md.
func canonicalSigningBytes(env Envelope) []byte {
	buf := make([]byte, 0, 4+len(env.Version)+4+len(env.RunID)+8+4+len(env.Nonce)+4+len(env.Payload))
	buf = appendLengthPrefixed(buf, []byte(env.Version))
	buf = appendLengthPrefixed(buf, []byte(env.RunID))
	buf = appendUint64BigEndian(buf, uint64(env.IssuedAt)) //nolint:gosec // deliberate bit-reinterpretation for a fixed-width encoding, not a range conversion
	buf = appendLengthPrefixed(buf, []byte(env.Nonce))
	buf = appendLengthPrefixed(buf, env.Payload)
	// Appended, and only when non-zero, so this is a strictly backward
	// compatible extension of the layout: an envelope with no attempt signs
	// to the byte sequence it always did, and the golden vectors recorded
	// before this field existed still verify unchanged. A fenced envelope
	// gets 8 more bytes at the end.
	//
	// The fence has to be inside the signature rather than beside it. It is
	// an input to an authorization decision -- the control plane accepts or
	// rejects the write on this number -- and every other such input in this
	// envelope (which run, when, once) is covered by the HMAC. A trailing
	// unsigned integer that decides whether a write lands is exactly the kind
	// of field a length-prefixed canonical encoding exists to protect.
	if env.Attempt != 0 {
		buf = appendUint64BigEndian(buf, uint64(env.Attempt)) //nolint:gosec // deliberate bit-reinterpretation for a fixed-width encoding, not a range conversion
	}
	return buf
}

// appendLengthPrefixed appends a 4-byte big-endian length followed by
// field's own bytes. field's length must fit in a uint32 — every field this
// is used for (version, run_id, nonce, a JSON payload) is far smaller than
// 4GiB in any real envelope, so this is a correctness assumption, not a
// runtime-checked one.
func appendLengthPrefixed(buf []byte, field []byte) []byte {
	var lenBuf [4]byte
	binary.BigEndian.PutUint32(lenBuf[:], uint32(len(field))) //nolint:gosec // fields are well under 4GiB
	buf = append(buf, lenBuf[:]...)
	return append(buf, field...)
}

func appendUint64BigEndian(buf []byte, v uint64) []byte {
	var b [8]byte
	binary.BigEndian.PutUint64(b[:], v)
	return append(buf, b[:]...)
}

// formatInt64 renders issued_at for the X-Tp-Timestamp header — decimal, no
// leading zeros, matching JavaScript's default String(v) for integers in
// this range so the runner's client can reproduce it trivially. This is
// unrelated to canonicalSigningBytes (issued_at is bit-packed there, not
// stringified) and is purely a header-value formatter.
func formatInt64(v int64) string {
	return strconv.FormatInt(v, 10)
}
