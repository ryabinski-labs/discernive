package auth

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/mail"
	"net/smtp"
	"os"
	"strings"
	"time"
)

// Mailer sends the one email a magic-link request produces. Implementations:
// ConsoleMailer (local dev with no mail catcher running) and SMTPMailer
// (MailHog locally via docker-compose, a real relay in deployed
// environments).
type Mailer interface {
	// SendMagicLink sends exactly one email to `to` containing `link` — AC1
	// depends on "exactly one," so an implementation must never retry
	// silently in a way that resends, and must return a non-nil error
	// rather than swallow a delivery failure.
	SendMagicLink(ctx context.Context, to, link string) error
}

// ConsoleMailer "sends" a magic link by writing it to an io.Writer
// (os.Stdout by default) — never through slog. See
// docs/adr/0005-console-mailer-bypasses-redaction.md for why: this is the
// one place in the system a raw token is meant to be human-visible, which
// is exactly why it must not flow through the redacting structured logger
// every other log call in this codebase does. It exists so the API can run
// — and a login can be completed — with zero mail infrastructure, e.g.
// before `make up` has started MailHog.
//
// Never use ConsoleMailer in a deployed environment: its output is not
// retained, aggregated, or access-controlled the way the process's real
// logs are, and it is not delivery — nothing actually reaches the address
// in `to`.
type ConsoleMailer struct {
	out io.Writer
	now func() time.Time
}

// NewConsoleMailer returns a ConsoleMailer writing to out. A nil out
// defaults to os.Stdout.
func NewConsoleMailer(out io.Writer) *ConsoleMailer {
	if out == nil {
		out = os.Stdout
	}
	return &ConsoleMailer{out: out, now: time.Now}
}

// SendMagicLink writes the link to m's writer. It always succeeds unless
// the underlying writer itself fails.
func (m *ConsoleMailer) SendMagicLink(_ context.Context, to, link string) error {
	_, err := fmt.Fprintf(m.out,
		"\n=== magic link (console mailer — never use in production) ===\nto:   %s\nlink: %s\nsent: %s\n===============================================================\n\n",
		to, link, m.now().UTC().Format(time.RFC3339))
	if err != nil {
		return fmt.Errorf("auth: ConsoleMailer: writing: %w", err)
	}
	return nil
}

// SMTPConfig configures SMTPMailer. Username and Password are optional —
// MailHog (docker-compose's mailhog service) accepts unauthenticated SMTP,
// which is the local-development default this task targets.
//
// ConfigurationSet is optional too. Set, every message carries it as the
// X-SES-CONFIGURATION-SET header, which is how the SES SMTP interface is
// told which configuration set a message belongs to (SES removes the
// header before delivery). Empty, no header is written and SES uses the
// identity's default configuration set, if it has one.
type SMTPConfig struct {
	Host             string
	Port             string
	From             string
	Username         string
	Password         string
	ConfigurationSet string
}

// SMTPMailer sends a magic-link email over plain SMTP.
type SMTPMailer struct {
	addr     string
	host     string
	from     string
	username string
	password string
	// configurationSet is written as X-SES-CONFIGURATION-SET when non-empty.
	configurationSet string

	// sendFunc is smtp.SendMail by default; swapped in tests so no test
	// makes a real network connection (docs/CONVENTIONS.md testing section
	// — Go tests never require a live external dependency to pass, though
	// this package's own integration test does exercise the real thing
	// against a running MailHog, skipping if it's unreachable, the same
	// pattern internal/db's tests use for DynamoDB Local).
	sendFunc func(addr string, a smtp.Auth, from string, to []string, msg []byte) error
}

// NewSMTPMailer returns an SMTPMailer for cfg.
func NewSMTPMailer(cfg SMTPConfig) *SMTPMailer {
	return &SMTPMailer{
		addr:     net.JoinHostPort(cfg.Host, cfg.Port),
		host:     cfg.Host,
		from:     cfg.From,
		username: cfg.Username,
		password: cfg.Password,
		// cmd/api passes config.SESConfigurationSet, which config's loader
		// has already held to SES's naming rule, so no CR/LF reaches the
		// header block.
		configurationSet: cfg.ConfigurationSet,
		sendFunc:         smtp.SendMail,
	}
}

// SendMagicLink sends a plain-text email containing link to to.
func (m *SMTPMailer) SendMagicLink(_ context.Context, to, link string) error {
	var a smtp.Auth
	if m.username != "" {
		a = smtp.PlainAuth("", m.username, m.password, m.host)
	}

	from, err := mail.ParseAddress(m.from)
	if err != nil {
		return fmt.Errorf("auth: SMTPMailer: parsing sender: %w", err)
	}

	if err := m.sendFunc(m.addr, a, from.Address, []string{to}, buildMessage(m.from, to, link, m.configurationSet)); err != nil {
		return fmt.Errorf("auth: SMTPMailer: sending to %s: %w", to, err)
	}
	return nil
}

// buildMessage builds a minimal, valid RFC 5322 message. The link is
// carried as a bare URL with the raw token as its "token" query
// parameter — see docs/adr/0005-console-mailer-bypasses-redaction.md for
// why that shape matters even here, in a message this package does not log.
// configurationSet, when non-empty, is added as X-SES-CONFIGURATION-SET.
func buildMessage(from, to, link, configurationSet string) []byte {
	var b strings.Builder
	b.WriteString("From: " + from + "\r\n")
	b.WriteString("To: " + to + "\r\n")
	if configurationSet != "" {
		b.WriteString("X-SES-CONFIGURATION-SET: " + configurationSet + "\r\n")
	}
	b.WriteString("Subject: Your sign-in link\r\n")
	b.WriteString("Content-Type: text/plain; charset=utf-8\r\n")
	b.WriteString("\r\n")
	b.WriteString("Sign in by opening this link. It can only be used once, and expires soon.\r\n\r\n")
	b.WriteString(link + "\r\n\r\n")
	b.WriteString("If you did not request this, you can safely ignore this email.\r\n")
	return []byte(b.String())
}
