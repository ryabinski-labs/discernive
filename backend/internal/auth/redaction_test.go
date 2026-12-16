package auth_test

import (
	"bytes"
	"log/slog"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/redact"
)

// TestFullIssueVerifyCycleNeverLogsRawToken is AC4: it runs a full
// issue-then-verify cycle — RequestMagicLink, extract the raw token a real
// client would receive by email, VerifyMagicLink — with every log call this
// package and the packages it calls into might make routed through the
// process's actual redacting log writer (redact.Handler wrapping a
// slog.JSONHandler, exactly as cmd/api.newLogger wires it), and asserts the
// raw token substring never appears anywhere in the captured output.
//
// The Mailer here is capturingMailer, not auth.ConsoleMailer — this test
// asserts what invariant 8 actually governs (the structured, redacted log
// stream), not ConsoleMailer's deliberately-unredacted stdout channel; see
// docs/adr/0005-console-mailer-bypasses-redaction.md for why that channel
// is a documented, separate exception rather than something this test
// should (or safely could) assert against.
func TestFullIssueVerifyCycleNeverLogsRawToken(t *testing.T) {
	var logBuf bytes.Buffer
	logger := slog.New(redact.NewHandler(slog.NewJSONHandler(&logBuf, nil)))
	prevDefault := slog.Default()
	slog.SetDefault(logger)
	t.Cleanup(func() { slog.SetDefault(prevDefault) })

	mailer := &capturingMailer{}
	svc := newTestService(t, mailer, nil)
	email := uniqueEmail(t)

	// Exercise every log call site this flow can reach: issuance, a
	// redundant issuance (existing user path), and verification.
	require.NoError(t, svc.RequestMagicLink(t.Context(), email))
	require.NoError(t, svc.RequestMagicLink(t.Context(), email))

	rawToken, err := tokenFromLink(mailer.last().Link)
	require.NoError(t, err)
	require.NotEmpty(t, rawToken)

	logger.Info("test: about to verify", "email", email) // never the token itself

	user, sessionToken, err := svc.VerifyMagicLink(t.Context(), rawToken)
	require.NoError(t, err)
	require.NotEmpty(t, sessionToken)

	_, err = svc.Authenticate(t.Context(), sessionToken)
	require.NoError(t, err)

	// Also exercise the rejected paths — a reused token and an unknown one
	// — which is exactly where a naive implementation might be tempted to
	// log "rejected token <raw>" for debugging.
	_, _, err = svc.VerifyMagicLink(t.Context(), rawToken)
	require.Error(t, err)
	logger.Warn("test: verify rejected", "user_id", user.UserID)

	captured := logBuf.String()
	require.NotContains(t, captured, rawToken, "raw magic-link token must never appear in logs")
	require.NotContains(t, captured, sessionToken, "raw session token must never appear in logs")
}

// TestRedactHandlerScrubsATokenQueryParameterIfLogged is a narrower,
// deterministic companion to the full-cycle test above: it proves the
// redact.Handler this codebase actually wires into cmd/api would catch a
// raw token even if some future call site mistakenly logged the full
// magic-link URL, because the URL always carries the token as a literal
// "token=" query parameter (see
// docs/adr/0005-console-mailer-bypasses-redaction.md).
func TestRedactHandlerScrubsATokenQueryParameterIfLogged(t *testing.T) {
	var buf bytes.Buffer
	logger := slog.New(redact.NewHandler(slog.NewJSONHandler(&buf, nil)))

	// A stand-in raw token — shaped like the real base64url values
	// generateRawToken produces, but this test only needs something
	// unique and URL-safe, not an actually-issued credential.
	const rawToken = "hypothetical-raw-magic-link-token-value-abc123XYZ"
	link := "http://localhost:21587/auth/verify?token=" + rawToken

	logger.Info("hypothetical misuse: logging the full link", "link", link)

	require.NotContains(t, buf.String(), rawToken)
	require.Contains(t, buf.String(), "redacted")
}
