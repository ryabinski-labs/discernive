package redact_test

import (
	"bytes"
	"context"
	"log/slog"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/redact"
)

func TestHandlerRedactsMessageAndAttrs(t *testing.T) {
	var buf bytes.Buffer
	base := slog.NewJSONHandler(&buf, nil)
	logger := slog.New(redact.NewHandler(base))

	logger.Info("calling upstream with Bearer sk-live-abc123",
		"aws_key", "AKIAIOSFODNN7EXAMPLE",
		"nested", slog.GroupValue(slog.String("password", "hunter2")),
	)

	out := buf.String()
	require.NotContains(t, out, "sk-live-abc123")
	require.NotContains(t, out, "AKIAIOSFODNN7EXAMPLE")
	require.NotContains(t, out, "hunter2")
	require.Contains(t, out, "[redacted:")
}

func TestHandlerRedactsAttrsAddedViaWithAttrs(t *testing.T) {
	var buf bytes.Buffer
	base := slog.NewJSONHandler(&buf, nil)
	logger := slog.New(redact.NewHandler(base)).With("token", "abc.def.ghi-token=shh")

	logger.Info("run started")

	require.NotContains(t, buf.String(), "shh")
}

func TestHandlerPassesThroughNonSecretFields(t *testing.T) {
	var buf bytes.Buffer
	base := slog.NewJSONHandler(&buf, nil)
	logger := slog.New(redact.NewHandler(base))

	logger.InfoContext(context.Background(), "run started", "project_id", "proj_123", "count", 42)

	out := buf.String()
	require.Contains(t, out, "proj_123")
	require.Contains(t, out, "42")
}

// TestHandlerRedactsKnownSecretsPassedAtConstruction covers a run-scoped
// Handler: knownSecrets given to NewHandler (a run's injected project
// credentials, say) must be scrubbed even when they don't match any of the
// generic shape patterns.
func TestHandlerRedactsKnownSecretsPassedAtConstruction(t *testing.T) {
	var buf bytes.Buffer
	base := slog.NewJSONHandler(&buf, nil)
	logger := slog.New(redact.NewHandler(base, "proj_test_cred_9f8a3d2c1e"))

	logger.Info("sandbox output included proj_test_cred_9f8a3d2c1e verbatim")

	out := buf.String()
	require.NotContains(t, out, "proj_test_cred_9f8a3d2c1e")
	require.Contains(t, out, "[redacted:known_secret]")
}

// TestHandlerNeverWritesTheKnownSecretEvenViaWithGroup exercises the
// WithGroup path specifically, since it builds a Handler by hand rather
// than through NewHandler.
func TestHandlerNeverWritesTheKnownSecretEvenViaWithGroup(t *testing.T) {
	var buf bytes.Buffer
	base := slog.NewJSONHandler(&buf, nil)
	logger := slog.New(redact.NewHandler(base, "proj_test_cred_9f8a3d2c1e")).WithGroup("request")

	logger.Info("handled", "secret", "proj_test_cred_9f8a3d2c1e")

	require.NotContains(t, buf.String(), "proj_test_cred_9f8a3d2c1e")
}
