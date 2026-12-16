package auth_test

import (
	"context"
	"fmt"
	"net/url"
	"sync"
)

// sentMail is one call captured by capturingMailer.
type sentMail struct {
	To   string
	Link string
}

// capturingMailer is a test double implementing auth.Mailer: it records
// every call instead of sending anything, so a test can assert exactly how
// many messages were sent (AC1) and extract the raw token embedded in the
// link a real caller would click (AC2/AC4).
type capturingMailer struct {
	mu   sync.Mutex
	sent []sentMail
}

func (m *capturingMailer) SendMagicLink(_ context.Context, to, link string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.sent = append(m.sent, sentMail{To: to, Link: link})
	return nil
}

func (m *capturingMailer) count() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.sent)
}

func (m *capturingMailer) last() sentMail {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.sent[len(m.sent)-1]
}

// tokenFromLink extracts the raw "token" query parameter from a magic-link
// URL — the same value a browser would send back on click.
func tokenFromLink(link string) (string, error) {
	u, err := url.Parse(link)
	if err != nil {
		return "", fmt.Errorf("tokenFromLink: parsing %q: %w", link, err)
	}
	token := u.Query().Get("token")
	if token == "" {
		return "", fmt.Errorf("tokenFromLink: no token query parameter in %q", link)
	}
	return token, nil
}
