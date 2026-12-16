# Transport golden vectors

Each `vector-*.json` file in this directory is an independent, self-contained
test case for the signed envelope described in `docs/PRD.md` §8.2 ("signed
job / event ingest (mTLS)") and implemented in `internal/transport`. They are
consumed by:

- `internal/transport/golden_test.go` (Go, this package) — asserts
  `HMACHTTP.Sign` reproduces `signature`/`timestamp` for `envelope` under
  `secret`, and that `HMACHTTP.Verify` accepts the result.
- The runner's TypeScript client test suite (`runner/src/transport`) — the
  same fixtures, so both sides of the wire are proven to agree on the exact
  signing bytes without either language's test suite depending on the other's
  code.

Regenerate with `go run ./cmd/gentransportvectors` from `backend/`. Review the
diff like any other generated-file change — it overwrites every vector below.

## Format

```jsonc
{
  "description": "human-readable label for what this vector exercises",
  "secret": "<hex-encoded HMAC-SHA256 key>",
  "envelope": {
    "version": "1",
    "run_id": "string",
    "issued_at": 1751000000,   // int64, Unix seconds UTC
    "nonce": "string",
    "payload": { /* arbitrary JSON, opaque to the transport layer */ },
    "attempt": 3               // int64, OMITTED when 0 — see "Attempt" below
  },
  "signature": "<hex-encoded HMAC-SHA256, lowercase>",
  "timestamp": "1751000000"    // string form of envelope.issued_at, exactly
                                // as it goes in the X-Tp-Timestamp header
}
```

## Signing algorithm (must match byte-for-byte on both sides)

`signature = hex(HMAC-SHA256(secret, signing_bytes))`, where `secret` is the
raw bytes decoded from the vector's hex `secret` field, and `signing_bytes`
is a **length-prefixed (TLV-style) binary encoding**, not a delimited text
string:

```
LP(version) || LP(run_id) || BE64(issued_at) || LP(nonce) || LP(payload) [|| BE64(attempt)]
```

where:

- `LP(field)` = a 4-byte big-endian `uint32` holding `field`'s byte length,
  immediately followed by `field`'s own bytes (UTF-8 for `version`/`run_id`/
  `nonce`; the payload's exact wire JSON bytes for `payload` — **not** a
  re-marshal of it).
- `BE64(issued_at)` = `issued_at` (an int64, reinterpreted as `uint64`)
  written as 8 raw big-endian bytes — no digit-string conversion anywhere in
  the signed bytes themselves.
- `BE64(attempt)` is appended **only when `attempt` is non-zero** — see
  "Attempt" below.
- `||` denotes plain byte concatenation, in this field order, with **no**
  separator characters anywhere.

## Attempt (the fence, issue #191)

`attempt` scopes an envelope to one run *attempt*, the way `run_id` scopes it
to one run. A run keeps its id across a requeue, so `run_id` alone cannot
separate the live attempt's traffic from a superseded attempt's — both hold a
valid secret and both address the same channel. The control plane rejects any
write whose `attempt` is not the run's current one.

It is inside the signature rather than beside it because it is an input to an
authorization decision, and every other such input here (which run, when,
once) is covered by the HMAC.

**Zero means unfenced, and is omitted everywhere** — from the JSON body (Go
`omitempty`) and from `signing_bytes`. That is what makes the field a strictly
backward compatible extension: every envelope written before it existed signs
to exactly the bytes it always did, and vectors 001-003 were regenerated after
the field was added and came out byte-for-byte identical. A verifier that
appended `BE64(0)` unconditionally would reject every one of them.

This is deliberately **not** a delimiter-joined string (e.g. fields joined
with `"\n"`). A bare separator is ambiguous whenever a variable-length field
can itself contain that separator: two envelopes with different
`(run_id, nonce, payload)` splits could then serialize to identical bytes
and therefore an identical signature, letting a signature computed over one
envelope also verify a completely different envelope carrying a different
payload. Explicit length prefixes make field boundaries a function of actual
byte length only — never of field content — so that collision is
structurally impossible. `internal/transport/canonicalization_security_test.go`
codifies this as a regression test.

A verifier must sign/compare against the payload bytes it actually received
on the wire, not a canonicalized or re-encoded copy, or a
semantically-identical-but-differently-encoded payload would fail to verify.

The request/message carries `signature` (hex of the HMAC output) in the
`X-Tp-Signature` header and `timestamp` in the `X-Tp-Timestamp` header
alongside the JSON-encoded `envelope` as the body. `timestamp` is the plain
base-10 string form of `issued_at` (`String(issued_at)` — same as Go's
`strconv.FormatInt(v, 10)` and JavaScript's `String(v)` for integers in the
safe range) — a purely cosmetic, human-inspectable header value, unrelated
to `BE64(issued_at)` in `signing_bytes` above. It must equal
`String(envelope.issued_at)` exactly — a verifier rejects the envelope (as
an invalid signature, not a separate error) if it doesn't.

### Worked reference (pseudocode)

```
function signingBytes(env):
  buf = []
  for field in [env.version, env.run_id]:
    bytes = utf8(field)
    buf.append(uint32be(len(bytes)))
    buf.append(bytes)
  buf.append(uint64be(env.issued_at))          // 8 bytes, no LP prefix
  for field in [env.nonce]:
    bytes = utf8(field)
    buf.append(uint32be(len(bytes)))
    buf.append(bytes)
  payloadBytes = env.payload                    // exact wire JSON bytes
  buf.append(uint32be(len(payloadBytes)))
  buf.append(payloadBytes)
  if env.attempt != 0:                          // omitted entirely when 0
    buf.append(uint64be(env.attempt))           // 8 bytes, no LP prefix
  return concat(buf)

signature = hex(hmacSha256(secret, signingBytes(env)))
```

## Current vectors

| file | exercises |
|---|---|
| `vector-001-run-started.json` | minimal payload (`{}` data), runner → control plane event |
| `vector-002-capability-result.json` | nested object + empty array in payload |
| `vector-003-job-dispatch.json` | control plane → runner direction, numeric + nested object fields in payload |
| `vector-004-fenced-attempt.json` | non-zero `attempt` — pins the trailing `BE64(attempt)`; the other three pin its absence |
