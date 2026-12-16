package integrations

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// MailboxAccount is what GET /v1/mailbox/me tells us about a key.
//
// It is deliberately not internal/auth's "identity string". That verifier
// exists to answer "who is logging in", so it treats a response with no
// address as a failure. This one exists to answer "can a run read mail with
// this key", and the live API answers 200 with `"address": null` for a
// perfectly valid key — AgentDraft names the agent, not a mailbox, at this
// endpoint. Reusing the auth verifier here rejected working keys.
type MailboxAccount struct {
	AgentID string
	// Address is whatever the API reports, which is frequently null. The
	// operator supplies the inbox address themselves; this is only used to
	// record what the key proved.
	Address string
	// InboundEnabled reports whether the agent can receive mail at all. A
	// magic-link run reads inbound mail, so a false here means the
	// integration will save but not work — surfaced as a warning rather than
	// a refusal, because an operator may connect the key before switching
	// inbound on in the AgentDraft dashboard.
	InboundEnabled bool
	// DailySendRemaining is the send quota left today. Zero is not an error;
	// provisioning a magic-link login only reads.
	DailySendRemaining int
}

// HTTPMailboxVerifier verifies a key against the AgentDraft Mailbox API.
//
// Unlike auth.HTTPAgentDraftVerifier, the base URL is per-call rather than
// fixed at construction: a tenant may point its integration at a custom
// gateway, and the key must be proven against the host it will actually be
// used with.
type HTTPMailboxVerifier struct {
	client *http.Client
}

// NewHTTPMailboxVerifier builds a verifier. A nil client gets a 10s timeout.
func NewHTTPMailboxVerifier(client *http.Client) *HTTPMailboxVerifier {
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	} else {
		copied := *client
		client = &copied
	}
	if client.CheckRedirect == nil {
		// Do not follow redirects: the verified key must only ever be sent to
		// the validated base URL's origin.
		client.CheckRedirect = func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}
	}
	return &HTTPMailboxVerifier{client: client}
}

// mailboxMeResponse mirrors the live payload. Every field is optional: the
// only thing a 200 is required to mean is "this key authenticates".
type mailboxMeResponse struct {
	AgentID        string  `json:"agent_id"`
	Address        *string `json:"address"`
	InboxAddress   *string `json:"inbox_address"`
	Email          *string `json:"email"`
	InboundEnabled *bool   `json:"inbound_enabled"`
	Quota          *struct {
		Remaining int `json:"remaining"`
	} `json:"quota"`
}

func derefString(values ...*string) string {
	for _, v := range values {
		if v != nil && strings.TrimSpace(*v) != "" {
			return strings.TrimSpace(*v)
		}
	}
	return ""
}

// VerifyKey calls GET <baseURL>/v1/mailbox/me with apiKey.
func (v *HTTPMailboxVerifier) VerifyKey(ctx context.Context, apiKey, baseURL string) (MailboxAccount, error) {
	trimmedKey := strings.TrimSpace(apiKey)
	if trimmedKey == "" {
		return MailboxAccount{}, invalidInput("Enter an AgentDraft API key.")
	}
	normalized, err := normalizeBaseURL(baseURL)
	if err != nil {
		return MailboxAccount{}, err
	}
	root := normalized
	if root == "" {
		root = DefaultAgentDraftBaseURL
	}

	// Re-validate and rebuild the URL from its parsed components so this
	// method cannot be pointed at a private, loopback, internal, or
	// credential-bearing destination even when called directly.
	parsedRoot, err := url.Parse(root)
	if err != nil || parsedRoot.Host == "" {
		return MailboxAccount{}, invalidInput("Enter the AgentDraft API base URL as a full URL, for example %s.", DefaultAgentDraftBaseURL)
	}
	parsedRoot.Path = "/v1/mailbox/me"
	parsedRoot.RawQuery = ""
	parsedRoot.Fragment = ""

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, parsedRoot.String(), nil)
	if err != nil {
		return MailboxAccount{}, fmt.Errorf("integrations: building mailbox/me request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+trimmedKey)
	req.Header.Set("Accept", "application/json")

	// The base URL is normalized/validated above (HTTPS or loopback HTTP only,
	// public host only, no userinfo) and redirects are disabled by the
	// verifier's client.
	resp, err := v.client.Do(req) // lgtm[go/request-forgery]
	if err != nil {
		return MailboxAccount{}, fmt.Errorf("integrations: verifying agentdraft key: %w",
			apperr.WithMessage(apperr.ErrUnauthorized, "Could not reach AgentDraft. Check the API base URL and your connection, then try again."))
	}
	defer func() { _ = resp.Body.Close() }()

	switch {
	case resp.StatusCode == http.StatusUnauthorized:
		return MailboxAccount{}, fmt.Errorf("integrations: agentdraft rejected the key (HTTP %d): %w", resp.StatusCode,
			apperr.WithMessage(apperr.ErrUnauthorized, "AgentDraft rejected this API key. Check it was copied in full and has not been rotated or revoked."))
	case resp.StatusCode == http.StatusForbidden:
		// 403 is a scope problem, not a bad key — and the remedy is
		// different, so the message must be too.
		return MailboxAccount{}, fmt.Errorf("integrations: agentdraft refused the scope (HTTP %d): %w", resp.StatusCode,
			apperr.WithMessage(apperr.ErrUnauthorized, "This AgentDraft key is missing the mailbox:read scope. Add it in the AgentDraft dashboard, or create a key that has it."))
	case resp.StatusCode != http.StatusOK:
		return MailboxAccount{}, fmt.Errorf("integrations: agentdraft returned HTTP %d: %w", resp.StatusCode,
			apperr.WithMessage(apperr.ErrUnauthorized, "AgentDraft could not confirm this API key. Try again in a moment."))
	}

	var payload mailboxMeResponse
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		return MailboxAccount{}, fmt.Errorf("integrations: decoding mailbox/me: %w",
			apperr.WithMessage(apperr.ErrUnauthorized, "AgentDraft returned an account response this version does not understand."))
	}

	// A 200 is the proof. An account with no address is normal — the live API
	// returns "address": null for a valid key — so this deliberately does NOT
	// fail on a missing address the way the login verifier does.
	account := MailboxAccount{
		AgentID: strings.TrimSpace(payload.AgentID),
		Address: derefString(payload.Address, payload.InboxAddress, payload.Email),
		// Absent means "the API did not say", which must not be reported to
		// the operator as "inbound is off".
		InboundEnabled: payload.InboundEnabled == nil || *payload.InboundEnabled,
	}
	if payload.Quota != nil {
		account.DailySendRemaining = payload.Quota.Remaining
	}
	return account, nil
}
