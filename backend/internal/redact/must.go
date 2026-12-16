package redact

import (
	"context"
	"fmt"
	"strings"
)

// MustRedactBeforeWrite is the function every persistence path must call
// immediately before bytes leave the process — the structured log handler
// (handler.go), internal/db's evidence writer, and, transitively, any
// report or API response built from data those two already redacted (see
// docs/CONVENTIONS.md invariant 8 and docs/adr/0003-redact-fail-closed.md).
//
// It redacts blob exactly as Redact does, then defensively re-scans the
// result for every value in knownSecrets. Finding one there would mean a
// customer credential is about to be persisted verbatim because the
// pattern set has a gap Redact's shape-matching didn't cover for this
// blob. MustRedactBeforeWrite panics in that case rather than returning an
// error a caller could accidentally ignore: this is a deliberate,
// narrowly-scoped exception to docs/CONVENTIONS.md's "handlers never
// panic" rule, because invariant 8 is absolute and refusing to write is
// safer than silently leaking a secret. See the ADR for the reasoning and
// the blast-radius argument (net/http recovers a per-request panic; it
// does not take down the process).
func MustRedactBeforeWrite(ctx context.Context, blob string, knownSecrets []string) string {
	redacted := Redact(ctx, blob, knownSecrets)
	assertNoSurvivingSecret(redacted, knownSecrets)
	return redacted
}

// assertNoSurvivingSecret panics if any non-trivial entry of knownSecrets
// is still present, verbatim, in redacted. Split out from
// MustRedactBeforeWrite so the safety net itself is unit-testable in
// isolation from Redact (redact_test.go proves Redact always removes every
// knownSecrets entry, so in normal operation this never fires — it exists
// for the pattern-set regression Redact's own tests didn't catch).
func assertNoSurvivingSecret(redacted string, knownSecrets []string) {
	for _, secret := range knownSecrets {
		secret = strings.TrimSpace(secret)
		if len(secret) < minKnownSecretLen {
			continue
		}
		if strings.Contains(redacted, secret) {
			// Deliberately omits the secret value itself from the panic
			// message — a panic that leaks the very secret it's refusing to
			// persist would defeat the point.
			panic(fmt.Sprintf(
				"redact: MustRedactBeforeWrite: a known secret survived redaction (blob len=%d) — refusing to persist",
				len(redacted),
			))
		}
	}
}
