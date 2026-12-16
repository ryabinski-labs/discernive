// Package redact is the seam through which secrets are scrubbed before
// anything is persisted — logs, transcripts, evidence and reports (see
// docs/CONVENTIONS.md invariant 8 and docs/PRD.md FR-2.1/§10.2).
//
// Redact is a pure function: no I/O, no network, no clock, safe for
// concurrent use. It matches known project secret values (literal and
// base64-encoded), AWS access keys, bearer tokens and JWTs, private key
// blocks, URLs carrying basic-auth credentials, and "KEY=value" pairs whose
// key name looks secret, replacing each match with "[redacted:<label>]" and
// leaving the surrounding text untouched.
//
// MustRedactBeforeWrite (must.go) wraps Redact with a defensive
// double-check and is the function every persistence path — the structured
// log handler (handler.go) and internal/db's evidence writer — actually
// calls.
package redact

import (
	"context"
	"encoding/base64"
	"strings"
)

// minKnownSecretLen guards against a caller passing a trivially short or
// common "known secret" (e.g. an empty string, or "ok") that would then
// blow away unrelated text throughout every blob. Real credentials are
// always longer than this in practice.
const minKnownSecretLen = 6

// Redact scans blob for secret-shaped substrings and replaces each with
// "[redacted:<label>]", preserving everything else in blob byte-for-byte.
//
// knownSecrets is the literal set of secret values known to belong to the
// project the blob came from (e.g. env vars/API keys injected into a
// sandbox run) — every occurrence of any of them, in both plain text and
// standard base64 encoding, is redacted before the generic shape patterns
// run, so a known value that happens not to match any shape below is still
// caught.
//
// ctx carries no behavior today; it is threaded through because Redact sits
// on every persistence path (docs/CONVENTIONS.md: "propagate
// context.Context everywhere") and a future revision may need it — for
// request-scoped tracing, or per-tenant pattern overrides.
//
// Redact is idempotent: Redact(ctx, Redact(ctx, blob, s), s) == Redact(ctx,
// blob, s). Already-redacted "[redacted:<label>]" markers never match any
// pattern here, static or knownSecrets-derived.
func Redact(_ context.Context, blob string, knownSecrets []string) string {
	out := redactKnownSecrets(blob, knownSecrets)
	for _, p := range patterns {
		out = p.redact(out)
	}
	return out
}

// redactKnownSecrets replaces every literal and base64-encoded occurrence
// of each non-trivial entry in knownSecrets. It runs before the shape
// patterns so a known value is labeled by its known identity rather than
// (or in addition to) whatever generic shape it happens to resemble.
func redactKnownSecrets(blob string, knownSecrets []string) string {
	out := blob
	for _, secret := range knownSecrets {
		secret = strings.TrimSpace(secret)
		if len(secret) < minKnownSecretLen {
			continue
		}
		out = strings.ReplaceAll(out, secret, marker(labelKnownSecret))

		encoded := base64.StdEncoding.EncodeToString([]byte(secret))
		out = strings.ReplaceAll(out, encoded, marker(labelKnownSecretBase64))
	}
	return out
}
