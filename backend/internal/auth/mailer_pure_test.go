package auth

// White-box (package auth, not auth_test) so these tests can swap
// SMTPMailer.sendFunc directly, the same injection point
// docs/CONVENTIONS.md's testing section describes for this exact package
// ("this package's own integration test does exercise the real thing
// against a running MailHog... the same pattern internal/db's tests use").

import (
	"bytes"
	"context"
	"errors"
	"net/smtp"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestConsoleMailer_WritesLinkToWriter(t *testing.T) {
	var buf bytes.Buffer
	m := NewConsoleMailer(&buf)

	err := m.SendMagicLink(context.Background(), "user@example.test", "https://app.example.test/verify?token=abc123")
	require.NoError(t, err)

	out := buf.String()
	require.Contains(t, out, "user@example.test")
	require.Contains(t, out, "https://app.example.test/verify?token=abc123")
}

func TestConsoleMailer_NilWriterDefaultsToStdoutWithoutPanicking(t *testing.T) {
	m := NewConsoleMailer(nil)
	// Not asserting stdout content — just that construction+call with a nil
	// writer doesn't panic (os.Stdout is a perfectly valid io.Writer here).
	require.NotPanics(t, func() {
		_ = m.SendMagicLink(context.Background(), "user@example.test", "https://app.example.test/verify")
	})
}

type failingWriter struct{}

func (failingWriter) Write([]byte) (int, error) { return 0, errors.New("disk full") }

func TestConsoleMailer_WriterErrorIsWrapped(t *testing.T) {
	m := NewConsoleMailer(failingWriter{})
	err := m.SendMagicLink(context.Background(), "user@example.test", "https://app.example.test/verify")
	require.Error(t, err)
	require.Contains(t, err.Error(), "ConsoleMailer")
}

func TestSMTPMailer_SendMagicLinkCallsSendFuncWithNoRealNetworkConnection(t *testing.T) {
	m := NewSMTPMailer(SMTPConfig{Host: "mailhog", Port: "1025", From: "Testing Platform <noreply@testing-platform.local>"})

	var gotAddr, gotFrom string
	var gotTo []string
	var gotMsg []byte
	m.sendFunc = func(addr string, _ smtp.Auth, from string, to []string, msg []byte) error {
		gotAddr, gotFrom, gotTo, gotMsg = addr, from, to, msg
		return nil
	}

	err := m.SendMagicLink(context.Background(), "user@example.test", "https://app.example.test/verify?token=abc")
	require.NoError(t, err)
	require.Equal(t, "mailhog:1025", gotAddr)
	require.Equal(t, "noreply@testing-platform.local", gotFrom)
	require.Equal(t, []string{"user@example.test"}, gotTo)
	require.Contains(t, string(gotMsg), "From: Testing Platform <noreply@testing-platform.local>")
	require.True(t, strings.Contains(string(gotMsg), "https://app.example.test/verify?token=abc"))
	require.True(t, strings.Contains(string(gotMsg), "To: user@example.test"))
}

func TestSMTPMailer_SendFuncErrorIsWrapped(t *testing.T) {
	m := NewSMTPMailer(SMTPConfig{Host: "mailhog", Port: "1025", From: "noreply@testing-platform.local"})
	m.sendFunc = func(string, smtp.Auth, string, []string, []byte) error {
		return errors.New("connection refused")
	}

	err := m.SendMagicLink(context.Background(), "user@example.test", "https://app.example.test/verify")
	require.Error(t, err)
	require.Contains(t, err.Error(), "user@example.test")
}

func TestSMTPMailer_InvalidSenderIsRejectedBeforeSending(t *testing.T) {
	m := NewSMTPMailer(SMTPConfig{Host: "mailhog", Port: "1025", From: "not a mailbox"})
	m.sendFunc = func(string, smtp.Auth, string, []string, []byte) error {
		t.Fatal("sendFunc must not be called for an invalid sender")
		return nil
	}

	err := m.SendMagicLink(context.Background(), "user@example.test", "https://app.example.test/verify")
	require.Error(t, err)
	require.Contains(t, err.Error(), "parsing sender")
}

func TestSMTPMailer_UsesPlainAuthWhenUsernameSet(t *testing.T) {
	m := NewSMTPMailer(SMTPConfig{Host: "mailhog", Port: "1025", From: "noreply@testing-platform.local", Username: "u", Password: "p"})

	var gotAuth smtp.Auth
	m.sendFunc = func(_ string, a smtp.Auth, _ string, _ []string, _ []byte) error {
		gotAuth = a
		return nil
	}

	require.NoError(t, m.SendMagicLink(context.Background(), "user@example.test", "https://app.example.test/verify"))
	require.NotNil(t, gotAuth)
}

// captureMessage sends one magic link through m with a fake sendFunc and
// returns the raw message SES would have received.
func captureMessage(t *testing.T, m *SMTPMailer) string {
	t.Helper()
	var gotMsg []byte
	m.sendFunc = func(_ string, _ smtp.Auth, _ string, _ []string, msg []byte) error {
		gotMsg = msg
		return nil
	}
	require.NoError(t, m.SendMagicLink(context.Background(), "user@example.test", "https://app.example.test/verify?token=abc"))
	return string(gotMsg)
}

func TestSMTPMailer_SetsSESConfigurationSetHeaderWhenConfigured(t *testing.T) {
	m := NewSMTPMailer(SMTPConfig{
		Host: "email-smtp.us-east-1.amazonaws.com", Port: "587",
		From: "Discernive <noreply@discernive.com>", ConfigurationSet: "discernive-production-transactional",
	})

	msg := captureMessage(t, m)
	headers, _, found := strings.Cut(msg, "\r\n\r\n")
	require.True(t, found, "message must have a header block")
	// In the header block, not the body: SES only honours (and strips) it there.
	require.Contains(t, strings.Split(headers, "\r\n"), "X-SES-CONFIGURATION-SET: discernive-production-transactional")
}

func TestSMTPMailer_OmitsSESConfigurationSetHeaderWhenEmpty(t *testing.T) {
	m := NewSMTPMailer(SMTPConfig{Host: "mailhog", Port: "1025", From: "noreply@testing-platform.local"})

	msg := captureMessage(t, m)
	require.NotContains(t, strings.ToLower(msg), "x-ses-configuration-set")
}
