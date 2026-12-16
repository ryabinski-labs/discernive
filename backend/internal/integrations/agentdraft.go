package integrations

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/safety"
	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
)

// DefaultAgentDraftBaseURL is the public AgentDraft API root. It matches
// DEFAULT_AGENTDRAFT_BASE_URL in runner/src/env/mailbox.ts and the fallback
// in auth.NewHTTPAgentDraftVerifier; all three must agree, because a run
// resolves the base URL through whichever of them supplied it.
const DefaultAgentDraftBaseURL = "https://api.agentdraft.io"

// Credential names the tenant's AgentDraft integration owns. A project may
// not set these — see TenantOwnedCredentialNames.
// These are the *names* of credential entries, not credentials, which is why
// gosec's hardcoded-credential rule is suppressed on the block.
const (
	CredentialMailboxAPIKey  = "mailbox_api_key"  //nolint:gosec // credential name, not a credential
	CredentialMailboxBaseURL = "mailbox_base_url" //nolint:gosec // credential name, not a credential
	CredentialLoginEmail     = "login_email"
)

// TenantOwnedCredentialNames is the closed set of credential names that come
// from the tenant's AgentDraft integration rather than from a project.
// internal/projects rejects them on create and update; the dispatcher
// supplies them instead.
//
// It is deliberately just these three. The login *paths* describe the target
// product, not AgentDraft, and stay per-project — see this package's doc.go.
func TenantOwnedCredentialNames() []string {
	return []string{CredentialMailboxAPIKey, CredentialMailboxBaseURL, CredentialLoginEmail}
}

// IsTenantOwnedCredential reports whether name is supplied by the tenant's
// AgentDraft integration.
func IsTenantOwnedCredential(name string) bool {
	switch name {
	case CredentialMailboxAPIKey, CredentialMailboxBaseURL, CredentialLoginEmail:
		return true
	default:
		return false
	}
}

// Clock abstracts time.Now so tests can exercise timestamps deterministically.
type Clock func() time.Time

// AgentDraftRepository is the storage this service needs.
// *repository.AgentDraftIntegrationRepository satisfies it; declaring it here
// rather than taking the concrete type keeps the service testable without a
// DynamoDB, which is what lets the Put/Get/Delete semantics below be covered
// by tests that always run rather than ones that skip when DynamoDB Local is
// not up.
type AgentDraftRepository interface {
	Put(ctx context.Context, integration db.AgentDraftIntegration) error
	Get(ctx context.Context, tenantID string) (db.AgentDraftIntegration, error)
	Delete(ctx context.Context, tenantID string) error
}

// MailboxVerifier proves an API key is live against a specific AgentDraft
// host and reports what that key can do. *HTTPMailboxVerifier implements it.
//
// The base URL is a parameter rather than verifier state because a tenant may
// point its integration at a custom gateway: the key has to be proven against
// the host the runs will actually use, not against whichever host the process
// was started with.
type MailboxVerifier interface {
	VerifyKey(ctx context.Context, apiKey, baseURL string) (MailboxAccount, error)
}

// AgentDraftService owns a tenant's AgentDraft account.
type AgentDraftService struct {
	repo     AgentDraftRepository
	secrets  *secrets.Manager
	verifier MailboxVerifier
	now      Clock
}

// NewAgentDraftService builds the service. verifier may be nil, in which
// case a saved key is stored without being proven live — useful only in
// tests, and never how cmd/api wires it.
func NewAgentDraftService(repo AgentDraftRepository, mgr *secrets.Manager, verifier MailboxVerifier, opts ...Option) *AgentDraftService {
	s := &AgentDraftService{repo: repo, secrets: mgr, verifier: verifier, now: time.Now}
	for _, opt := range opts {
		opt(s)
	}
	return s
}

// Option configures an AgentDraftService.
type Option func(*AgentDraftService)

// WithClock overrides the service's clock.
func WithClock(c Clock) Option {
	return func(s *AgentDraftService) {
		if c != nil {
			s.now = c
		}
	}
}

// PutInput is a full replacement of the tenant's AgentDraft account.
//
// APIKey is optional on a re-save: an empty value means "keep the key
// already stored", which is what lets the settings screen change the inbox
// address or base URL without asking the operator to paste a secret it
// deliberately never showed them. It is required the first time.
type PutInput struct {
	InboxAddress string
	BaseURL      string
	APIKey       string
}

func invalidInput(format string, args ...any) error {
	return fmt.Errorf("integrations: %w", apperr.WithMessage(apperr.ErrInvalidInput, fmt.Sprintf(format, args...)))
}

// normalizeBaseURL validates and canonicalizes an AgentDraft API root.
//
// HTTPS is required because this URL is where the tenant's API key gets
// sent: over http the key crosses the network in the clear. The one
// exception is a loopback host, which is how the local docker-compose stack
// and CI point at a stub instead of the real service.
func normalizeBaseURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	trimmed = strings.TrimRight(trimmed, "/")

	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return "", invalidInput("Enter the AgentDraft API base URL as a full URL, for example %s.", DefaultAgentDraftBaseURL)
	}
	if parsed.User != nil {
		return "", invalidInput("Enter only the AgentDraft API root (%s), without credentials in the URL.", DefaultAgentDraftBaseURL)
	}
	host := parsed.Hostname()
	isLoopback := host == "localhost" || host == "127.0.0.1" || host == "::1"
	if !isLoopback && !safety.IsPublicTargetHost(host) {
		return "", invalidInput("Enter a public HTTPS host for the AgentDraft API base URL.")
	}
	switch parsed.Scheme {
	case "https":
	case "http":
		if !isLoopback {
			return "", invalidInput("The AgentDraft API base URL must use https:// — your API key is sent to it.")
		}
	default:
		return "", invalidInput("The AgentDraft API base URL must use https:// — your API key is sent to it.")
	}
	if parsed.Path != "" && parsed.Path != "/" {
		return "", invalidInput("Enter only the AgentDraft API root (%s). The /v1 path is added automatically.", DefaultAgentDraftBaseURL)
	}
	return parsed.Scheme + "://" + parsed.Host, nil
}

// normalizeInboxAddress validates the agent's own inbox address.
func normalizeInboxAddress(raw string) (string, error) {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	if trimmed == "" {
		return "", invalidInput("Enter your AgentDraft bot's inbox address, for example agt_example@inbox.agentdraft.io.")
	}
	at := strings.LastIndex(trimmed, "@")
	if at <= 0 || at == len(trimmed)-1 || strings.ContainsAny(trimmed, " \t<>,") {
		return "", invalidInput("Enter the inbox address as a plain email address, for example agt_example@inbox.agentdraft.io.")
	}
	return trimmed, nil
}

// Put creates or replaces the tenant's AgentDraft account.
//
// The key is proven live against AgentDraft before anything is written, so a
// typo fails here — at the moment the operator can fix it — rather than
// silently, minutes into a run, as an unreachable capability behind a login.
func (s *AgentDraftService) Put(ctx context.Context, tenantID string, in PutInput) (db.AgentDraftIntegration, error) {
	if strings.TrimSpace(tenantID) == "" {
		return db.AgentDraftIntegration{}, invalidInput("A tenant is required.")
	}

	inbox, err := normalizeInboxAddress(in.InboxAddress)
	if err != nil {
		return db.AgentDraftIntegration{}, err
	}
	baseURL, err := normalizeBaseURL(in.BaseURL)
	if err != nil {
		return db.AgentDraftIntegration{}, err
	}

	existing, existingErr := s.repo.Get(ctx, tenantID)
	hasExisting := existingErr == nil
	if existingErr != nil && !errors.Is(existingErr, apperr.ErrNotFound) {
		return db.AgentDraftIntegration{}, fmt.Errorf("integrations: AgentDraftService.Put: reading existing: %w", existingErr)
	}

	apiKey := strings.TrimSpace(in.APIKey)
	if apiKey == "" && !hasExisting {
		return db.AgentDraftIntegration{}, invalidInput("Enter your AgentDraft API key (avs_live_...). Create one in the AgentDraft dashboard with the mailbox:read and mailbox:write scopes.")
	}

	now := s.now().UTC().Format(time.RFC3339)
	integration := db.AgentDraftIntegration{
		TenantID:     tenantID,
		InboxAddress: inbox,
		BaseURL:      baseURL,
		CreatedAt:    now,
		UpdatedAt:    now,
	}
	if hasExisting {
		integration.CreatedAt = existing.CreatedAt
		integration.APIKey = existing.APIKey
		integration.VerifiedIdentity = existing.VerifiedIdentity
		integration.VerifiedAt = existing.VerifiedAt
		integration.InboundEnabled = existing.InboundEnabled
	}

	// A new key is verified before it is sealed. A re-save that keeps the
	// stored key is not re-verified: this service cannot decrypt it, which
	// is the property that keeps plaintext out of the API process.
	if apiKey != "" {
		if s.verifier != nil {
			account, verifyErr := s.verifier.VerifyKey(ctx, apiKey, baseURL)
			if verifyErr != nil {
				return db.AgentDraftIntegration{}, verifyErr
			}
			// The agent id is the stable identity across key rotation, and
			// the live API returns it even when it returns no address — so
			// it, not the address, is what proves which account answered.
			integration.VerifiedIdentity = account.AgentID
			if integration.VerifiedIdentity == "" {
				integration.VerifiedIdentity = account.Address
			}
			integration.VerifiedAt = now
			// Recorded, not refused. A run reads inbound mail to follow a
			// magic link, so an agent with inbound off cannot complete one —
			// but an operator may legitimately connect the key before
			// switching inbound on, and failing the save would leave them
			// unable to store the key at all.
			integration.InboundEnabled = account.InboundEnabled
		}
		sealed, sealErr := s.sealAPIKey(ctx, apiKey)
		if sealErr != nil {
			return db.AgentDraftIntegration{}, fmt.Errorf("integrations: AgentDraftService.Put: %w", sealErr)
		}
		integration.APIKey = sealed
	}

	if err := s.repo.Put(ctx, integration); err != nil {
		return db.AgentDraftIntegration{}, fmt.Errorf("integrations: AgentDraftService.Put: %w", err)
	}
	return integration, nil
}

func (s *AgentDraftService) sealAPIKey(ctx context.Context, apiKey string) ([]byte, error) {
	sealed, err := s.secrets.Seal(ctx, []byte(apiKey))
	if err != nil {
		return nil, fmt.Errorf("sealing agentdraft api key: %w", err)
	}
	stored, err := sealed.MarshalBinary()
	if err != nil {
		return nil, fmt.Errorf("serializing sealed agentdraft api key for storage: %w", err)
	}
	return stored, nil
}

// Get returns the tenant's AgentDraft account, or apperr.ErrNotFound when
// none is configured. The returned value carries the sealed key bytes; a
// caller building an API response must use HasAPIKey, never the field.
func (s *AgentDraftService) Get(ctx context.Context, tenantID string) (db.AgentDraftIntegration, error) {
	if strings.TrimSpace(tenantID) == "" {
		return db.AgentDraftIntegration{}, invalidInput("A tenant is required.")
	}
	integration, err := s.repo.Get(ctx, tenantID)
	if err != nil {
		return db.AgentDraftIntegration{}, fmt.Errorf("integrations: AgentDraftService.Get: %w", err)
	}
	return integration, nil
}

// Delete removes the tenant's AgentDraft account. Runs for projects that
// depend on a passwordless login will report the login as unconfigured from
// the next dispatch onward.
func (s *AgentDraftService) Delete(ctx context.Context, tenantID string) error {
	if strings.TrimSpace(tenantID) == "" {
		return invalidInput("A tenant is required.")
	}
	if err := s.repo.Delete(ctx, tenantID); err != nil {
		return fmt.Errorf("integrations: AgentDraftService.Delete: %w", err)
	}
	return nil
}

// HasAPIKey reports whether the integration carries a sealed key — the only
// thing a read model may derive from db.AgentDraftIntegration.APIKey. See
// secrets.Describe and projects.HasCredentials.
func HasAPIKey(integration db.AgentDraftIntegration) bool {
	return len(integration.APIKey) > 0
}

// ResolveBaseURL returns the base URL a run should use: the tenant's own if
// set, otherwise the public default. Storing "" rather than freezing the
// default means a tenant configured before the default moved follows it.
func ResolveBaseURL(integration db.AgentDraftIntegration) string {
	if strings.TrimSpace(integration.BaseURL) == "" {
		return DefaultAgentDraftBaseURL
	}
	return integration.BaseURL
}

// OpenAPIKeyForRunDispatch recovers the tenant's AgentDraft API key as
// plaintext, for injection into a runner process that is about to start.
//
// It is the read half of AgentDraftService.sealAPIKey, and — like
// projects.OpenCredentialsForRunDispatch — it is deliberately a package-level
// function taking a *secrets.Manager rather than a method on the service:
// the API process never builds a Manager, so nothing reachable from a route
// handler can reach plaintext. See internal/secrets/doc.go.
//
// An integration with no sealed key returns ("", nil), not an error.
func OpenAPIKeyForRunDispatch(ctx context.Context, mgr *secrets.Manager, integration db.AgentDraftIntegration) (string, error) {
	if len(integration.APIKey) == 0 {
		return "", nil
	}
	sealed, err := secrets.UnmarshalSealed(integration.APIKey)
	if err != nil {
		return "", fmt.Errorf("integrations: OpenAPIKeyForRunDispatch: reading sealed api key: %w", err)
	}
	plaintext, err := mgr.DecryptForRunDispatch(ctx, sealed)
	if err != nil {
		return "", fmt.Errorf("integrations: OpenAPIKeyForRunDispatch: %w", err)
	}
	return string(plaintext), nil
}
