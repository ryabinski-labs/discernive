package redact_test

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"testing"

	"github.com/ryabinski-labs/discernive/backend/internal/redact"
)

// mustJSON marshals v the same way the evidence writer and an API response
// handler would (encoding/json), failing the test on error rather than
// returning one, since a marshal failure here is a test setup bug.
func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("mustJSON: %v", err)
	}
	return string(b)
}

// captureLogLine writes one log line through redact.Handler — the log
// writer wired into cmd/api's structured logger — and returns the
// persisted (JSON) line, standing in for what actually reaches stdout/the
// log sink in production.
func captureLogLine(t *testing.T, message string, knownSecrets []string) string {
	t.Helper()
	var buf bytes.Buffer
	base := slog.NewJSONHandler(&buf, nil)
	logger := slog.New(redact.NewHandler(base, knownSecrets...))
	logger.InfoContext(context.Background(), message)
	return buf.String()
}
