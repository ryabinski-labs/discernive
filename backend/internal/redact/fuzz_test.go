package redact

import (
	"context"
	"testing"
)

// FuzzRedactShapePatterns checks that the generic redaction patterns are
// stable under arbitrary input and that redacting an already-redacted string
// is a fixed point.
func FuzzRedactShapePatterns(f *testing.F) {
	seeds := []string{
		"",
		"plain text with no secrets",
		"using key AKIAIOSFODNN7EXAMPLE for sync",
		"Authorization: Bearer abc.def.ghi",
		"-----BEGIN RSA PRIVATE KEY-----\nMIIEow==\n-----END RSA PRIVATE KEY-----",
		"postgres://user:pass@example.com/db",
		"token=supersecretvalue123",
		"url https://example.com/path?token=abc123",
	}
	for _, seed := range seeds {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, blob string) {
		first := Redact(context.Background(), blob, nil)
		second := Redact(context.Background(), first, nil)
		if first != second {
			t.Fatalf("Redact is not idempotent:\nfirst:  %q\nsecond: %q", first, second)
		}
	})
}
