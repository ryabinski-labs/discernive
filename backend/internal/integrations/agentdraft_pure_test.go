package integrations

import (
	"context"
	"errors"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
)

func TestNormalizeBaseURL(t *testing.T) {
	t.Run("empty stays empty so ResolveBaseURL can supply the default", func(t *testing.T) {
		got, err := normalizeBaseURL("   ")
		require.NoError(t, err)
		require.Equal(t, "", got)
	})

	t.Run("trailing slashes are trimmed", func(t *testing.T) {
		got, err := normalizeBaseURL("https://api.agentdraft.io///")
		require.NoError(t, err)
		require.Equal(t, "https://api.agentdraft.io", got)
	})

	// The key is sent to this host. http:// would put an avs_live_ key on the
	// wire in the clear, which is why this is a refusal and not a warning.
	t.Run("plaintext http is refused for a remote host", func(t *testing.T) {
		_, err := normalizeBaseURL("http://api.agentdraft.io")
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
		msg, ok := apperr.Message(err)
		require.True(t, ok)
		require.Contains(t, msg, "https://")
	})

	// The local docker-compose stack and CI point this at a stub over http.
	t.Run("plaintext http is allowed on loopback", func(t *testing.T) {
		for _, raw := range []string{"http://localhost:4010", "http://127.0.0.1:4010"} {
			got, err := normalizeBaseURL(raw)
			require.NoError(t, err, raw)
			require.Equal(t, raw, got)
		}
	})

	// Both the runner and the backend verifier append /v1 themselves, so a
	// base URL that already carries it produces /v1/v1/mailbox/me.
	t.Run("a path is refused because /v1 is appended by the caller", func(t *testing.T) {
		_, err := normalizeBaseURL("https://api.agentdraft.io/v1")
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	})

	t.Run("a non-http scheme is refused", func(t *testing.T) {
		_, err := normalizeBaseURL("ftp://api.agentdraft.io")
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	})

	t.Run("private, loopback-name, and internal destinations are refused", func(t *testing.T) {
		for _, raw := range []string{
			"https://169.254.169.254",
			"https://10.0.0.5",
			"https://192.168.1.10",
			"https://service.internal",
			"https://metadata.google.internal",
		} {
			_, err := normalizeBaseURL(raw)
			require.ErrorIs(t, err, apperr.ErrInvalidInput, raw)
		}
	})

	t.Run("credentials in the URL are refused", func(t *testing.T) {
		_, err := normalizeBaseURL("https://user:pass@api.agentdraft.io")
		require.ErrorIs(t, err, apperr.ErrInvalidInput)
	})
}

func TestNormalizeInboxAddress(t *testing.T) {
	t.Run("lowercased and trimmed", func(t *testing.T) {
		got, err := normalizeInboxAddress("  AGT_Example@Inbox.AgentDraft.io ")
		require.NoError(t, err)
		require.Equal(t, "agt_example@inbox.agentdraft.io", got)
	})

	for _, bad := range []string{"", "   ", "not-an-address", "@inbox.agentdraft.io", "agt@", "Name <agt@inbox.agentdraft.io>", "a b@c.io"} {
		t.Run("refuses "+bad, func(t *testing.T) {
			_, err := normalizeInboxAddress(bad)
			require.ErrorIs(t, err, apperr.ErrInvalidInput)
		})
	}
}

// The seam this whole package exists to draw. Widening it silently would
// move a target product's login route to the tenant, where a second product
// under the same tenant could not describe its own.
func TestTenantOwnedCredentialNamesIsExactlyTheAccountFields(t *testing.T) {
	require.ElementsMatch(t,
		[]string{"mailbox_api_key", "mailbox_base_url", "login_email"},
		TenantOwnedCredentialNames(),
	)
	for _, name := range TenantOwnedCredentialNames() {
		require.True(t, IsTenantOwnedCredential(name), name)
	}
	// The login paths describe the product, not the AgentDraft account.
	for _, name := range []string{"login_request_path", "login_verify_path", "login_refresh_path", "login_token_param", "username", "password"} {
		require.False(t, IsTenantOwnedCredential(name), name)
	}
}

func TestResolveBaseURLFallsBackToTheDefault(t *testing.T) {
	require.Equal(t, DefaultAgentDraftBaseURL, ResolveBaseURL(db.AgentDraftIntegration{}))
	require.Equal(t, DefaultAgentDraftBaseURL, ResolveBaseURL(db.AgentDraftIntegration{BaseURL: "  "}))
	require.Equal(t, "https://stub.example", ResolveBaseURL(db.AgentDraftIntegration{BaseURL: "https://stub.example"}))
}

func TestHasAPIKeyReadsOnlyLength(t *testing.T) {
	require.False(t, HasAPIKey(db.AgentDraftIntegration{}))
	require.True(t, HasAPIKey(db.AgentDraftIntegration{APIKey: []byte{0x01}}))
}

func newTestManager(t *testing.T) *secrets.Manager {
	t.Helper()
	provider, err := secrets.NewLocalKeyProvider([]byte("integrations-test-master-key-32b"))
	require.NoError(t, err)
	mgr, err := secrets.NewManager(provider)
	require.NoError(t, err)
	return mgr
}

func TestOpenAPIKeyForRunDispatchRoundTrips(t *testing.T) {
	ctx := context.Background()
	mgr := newTestManager(t)

	svc := &AgentDraftService{secrets: mgr}
	sealed, err := svc.sealAPIKey(ctx, "avs_live_roundtrip")
	require.NoError(t, err)
	require.NotContains(t, string(sealed), "avs_live_roundtrip")

	got, err := OpenAPIKeyForRunDispatch(ctx, mgr, db.AgentDraftIntegration{APIKey: sealed})
	require.NoError(t, err)
	require.Equal(t, "avs_live_roundtrip", got)
}

// "No key configured" is a normal state, not a failure: a tenant may exist
// with an address and no key while an operator is mid-setup.
func TestOpenAPIKeyForRunDispatchReturnsEmptyWhenUnset(t *testing.T) {
	got, err := OpenAPIKeyForRunDispatch(context.Background(), newTestManager(t), db.AgentDraftIntegration{})
	require.NoError(t, err)
	require.Equal(t, "", got)
}

func TestOpenAPIKeyForRunDispatchFailsUnderAnotherKey(t *testing.T) {
	ctx := context.Background()
	svc := &AgentDraftService{secrets: newTestManager(t)}
	sealed, err := svc.sealAPIKey(ctx, "avs_live_roundtrip")
	require.NoError(t, err)

	otherProvider, err := secrets.NewLocalKeyProvider([]byte("integrations-OTHER-master-key32b"))
	require.NoError(t, err)
	other, err := secrets.NewManager(otherProvider)
	require.NoError(t, err)

	_, err = OpenAPIKeyForRunDispatch(ctx, other, db.AgentDraftIntegration{APIKey: sealed})
	require.Error(t, err)
	require.NotContains(t, err.Error(), "avs_live_roundtrip")
}

// fakeRepo is an in-memory AgentDraftRepository. Using it rather than
// DynamoDB Local is what lets every Put/Get/Delete assertion in this file run
// on a plain `go test`.
type fakeRepo struct {
	items    map[string]db.AgentDraftIntegration
	putCalls int
}

func newFakeRepo() *fakeRepo {
	return &fakeRepo{items: map[string]db.AgentDraftIntegration{}}
}

func (f *fakeRepo) Put(_ context.Context, integration db.AgentDraftIntegration) error {
	f.putCalls++
	f.items[integration.TenantID] = integration
	return nil
}

func (f *fakeRepo) Get(_ context.Context, tenantID string) (db.AgentDraftIntegration, error) {
	integration, ok := f.items[tenantID]
	if !ok {
		return db.AgentDraftIntegration{}, apperr.ErrNotFound
	}
	return integration, nil
}

func (f *fakeRepo) Delete(_ context.Context, tenantID string) error {
	delete(f.items, tenantID)
	return nil
}

type stubVerifier struct {
	account    MailboxAccount
	err        error
	calls      int
	sawKey     string
	sawBaseURL string
}

func (s *stubVerifier) VerifyKey(_ context.Context, apiKey, baseURL string) (MailboxAccount, error) {
	s.calls++
	s.sawKey = apiKey
	s.sawBaseURL = baseURL
	return s.account, s.err
}

// A rejected key must never reach storage: the operator is standing at the
// settings screen and can fix it now.
func TestPutRefusesBeforeStoringWhenTheKeyIsRejected(t *testing.T) {
	verifier := &stubVerifier{err: errors.New("agentdraft: key rejected")}
	repo := newFakeRepo()
	svc := NewAgentDraftService(repo, newTestManager(t), verifier)

	_, err := svc.Put(context.Background(), "tenant-1", PutInput{
		InboxAddress: "agt_example@inbox.agentdraft.io",
		APIKey:       "avs_live_bogus",
	})
	require.Error(t, err)
	require.Equal(t, 1, verifier.calls)
	require.Equal(t, "avs_live_bogus", verifier.sawKey)
	require.Zero(t, repo.putCalls, "a rejected key must not reach storage")
}

// Validation runs before the repository is touched, which is what lets these
// cases assert against a nil repo.
func TestPutValidatesBeforeReachingStorage(t *testing.T) {
	repo := newFakeRepo()
	svc := NewAgentDraftService(repo, newTestManager(t), &stubVerifier{account: MailboxAccount{AgentID: "agt_01TEST", InboundEnabled: true}})
	ctx := context.Background()

	_, err := svc.Put(ctx, "", PutInput{InboxAddress: "agt@inbox.agentdraft.io", APIKey: "k"})
	require.ErrorIs(t, err, apperr.ErrInvalidInput)

	_, err = svc.Put(ctx, "tenant-1", PutInput{InboxAddress: "nonsense", APIKey: "k"})
	require.ErrorIs(t, err, apperr.ErrInvalidInput)

	_, err = svc.Put(ctx, "tenant-1", PutInput{InboxAddress: "agt@inbox.agentdraft.io", BaseURL: "http://api.agentdraft.io", APIKey: "k"})
	require.ErrorIs(t, err, apperr.ErrInvalidInput)

	require.Zero(t, repo.putCalls)
}

// The first save must carry a key; there is nothing stored to fall back on.
func TestPutRequiresAKeyOnFirstSave(t *testing.T) {
	svc := NewAgentDraftService(newFakeRepo(), newTestManager(t), &stubVerifier{account: MailboxAccount{AgentID: "agt_01TEST", InboundEnabled: true}})

	_, err := svc.Put(context.Background(), "tenant-1", PutInput{InboxAddress: "agt@inbox.agentdraft.io"})
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	msg, ok := apperr.Message(err)
	require.True(t, ok)
	require.Contains(t, msg, "avs_live_")
}

// Editing the address must not force the operator to re-paste a secret the
// UI deliberately never showed them.
func TestPutWithoutAKeyKeepsTheStoredOneAndDoesNotReverify(t *testing.T) {
	ctx := context.Background()
	repo := newFakeRepo()
	verifier := &stubVerifier{account: MailboxAccount{AgentID: "agt_01TEST", InboundEnabled: true}}
	svc := NewAgentDraftService(repo, newTestManager(t), verifier)

	first, err := svc.Put(ctx, "tenant-1", PutInput{
		InboxAddress: "agt_example@inbox.agentdraft.io",
		APIKey:       "avs_live_original",
	})
	require.NoError(t, err)
	require.Equal(t, 1, verifier.calls)
	require.NotEmpty(t, first.APIKey)

	second, err := svc.Put(ctx, "tenant-1", PutInput{
		InboxAddress: "agt_other@inbox.agentdraft.io",
		BaseURL:      "https://stub.example",
	})
	require.NoError(t, err)
	require.Equal(t, 1, verifier.calls, "the stored key cannot be re-verified: this process cannot decrypt it")
	require.Equal(t, first.APIKey, second.APIKey, "the stored key is carried forward")
	require.Equal(t, "agt_other@inbox.agentdraft.io", second.InboxAddress)
	require.Equal(t, "https://stub.example", second.BaseURL)
	require.Equal(t, first.CreatedAt, second.CreatedAt, "created_at is not reset by an edit")
	require.Equal(t, first.VerifiedIdentity, second.VerifiedIdentity)
}

// Rotation: a new key replaces the old ciphertext and re-records the proof.
func TestPutWithANewKeyReplacesAndReverifies(t *testing.T) {
	ctx := context.Background()
	repo := newFakeRepo()
	verifier := &stubVerifier{account: MailboxAccount{AgentID: "agt_01TEST", InboundEnabled: true}}
	mgr := newTestManager(t)
	svc := NewAgentDraftService(repo, mgr, verifier)

	first, err := svc.Put(ctx, "tenant-1", PutInput{InboxAddress: "agt_example@inbox.agentdraft.io", APIKey: "avs_live_original"})
	require.NoError(t, err)

	second, err := svc.Put(ctx, "tenant-1", PutInput{InboxAddress: "agt_example@inbox.agentdraft.io", APIKey: "avs_live_rotated"})
	require.NoError(t, err)
	require.Equal(t, 2, verifier.calls)
	require.NotEqual(t, first.APIKey, second.APIKey)

	plaintext, err := OpenAPIKeyForRunDispatch(ctx, mgr, second)
	require.NoError(t, err)
	require.Equal(t, "avs_live_rotated", plaintext)
}

func TestGetAndDelete(t *testing.T) {
	ctx := context.Background()
	svc := NewAgentDraftService(newFakeRepo(), newTestManager(t), &stubVerifier{account: MailboxAccount{AgentID: "agt_01TEST", InboundEnabled: true}})

	_, err := svc.Get(ctx, "tenant-1")
	require.ErrorIs(t, err, apperr.ErrNotFound)

	_, err = svc.Put(ctx, "tenant-1", PutInput{InboxAddress: "agt@inbox.agentdraft.io", APIKey: "avs_live_k"})
	require.NoError(t, err)

	got, err := svc.Get(ctx, "tenant-1")
	require.NoError(t, err)
	require.Equal(t, "agt@inbox.agentdraft.io", got.InboxAddress)

	require.NoError(t, svc.Delete(ctx, "tenant-1"))
	_, err = svc.Get(ctx, "tenant-1")
	require.ErrorIs(t, err, apperr.ErrNotFound)

	// Deleting what is already gone leaves the tenant in the state asked for.
	require.NoError(t, svc.Delete(ctx, "tenant-1"))
}

// One tenant's key must never be reachable from another's partition.
func TestIntegrationsAreTenantScoped(t *testing.T) {
	ctx := context.Background()
	svc := NewAgentDraftService(newFakeRepo(), newTestManager(t), &stubVerifier{account: MailboxAccount{AgentID: "agt_01TEST", InboundEnabled: true}})

	_, err := svc.Put(ctx, "tenant-a", PutInput{InboxAddress: "a@inbox.agentdraft.io", APIKey: "avs_live_a"})
	require.NoError(t, err)

	_, err = svc.Get(ctx, "tenant-b")
	require.ErrorIs(t, err, apperr.ErrNotFound)
}
