package integrations

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

func verifierAgainst(t *testing.T, handler http.HandlerFunc) (*HTTPMailboxVerifier, string) {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	return NewHTTPMailboxVerifier(srv.Client()), srv.URL
}

// The regression this whole verifier exists for.
//
// This is the byte-for-byte body https://api.agentdraft.io/v1/mailbox/me
// returns for a live key: no `email`, no `inbox_address`, and `address` null.
// internal/auth's login verifier — which this service originally reused —
// treats exactly that as "AgentDraft account did not return an email or inbox
// address" and fails, so a valid key could not be saved. A 200 is the proof.
func TestVerifyKey_AcceptsTheLiveResponseShapeWithANullAddress(t *testing.T) {
	verifier, baseURL := verifierAgainst(t, func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, "/v1/mailbox/me", r.URL.Path)
		require.Equal(t, "Bearer avs_live_key", r.Header.Get("Authorization"))
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"agent_id":"agt_01M1VB76ND7BKT4P39DFD3ZZGZ","address":null,` +
			`"inbound_enabled":false,"freeform_send_allowed":true,` +
			`"quota":{"daily_max":500,"used_today":0,"remaining":500,"period_utc_date":"2026-09-06"}}`))
	})

	account, err := verifier.VerifyKey(context.Background(), "avs_live_key", baseURL)
	require.NoError(t, err)
	require.Equal(t, "agt_01M1VB76ND7BKT4P39DFD3ZZGZ", account.AgentID)
	require.Equal(t, "", account.Address)
	require.False(t, account.InboundEnabled)
	require.Equal(t, 500, account.DailySendRemaining)
}

// An address, when the API does supply one, is preferred over nothing.
func TestVerifyKey_ReadsWhicheverAddressFieldIsPresent(t *testing.T) {
	for _, tc := range []struct{ name, body, want string }{
		{"address", `{"agent_id":"a","address":"a@inbox.agentdraft.io"}`, "a@inbox.agentdraft.io"},
		{"inbox_address", `{"agent_id":"a","inbox_address":"b@inbox.agentdraft.io"}`, "b@inbox.agentdraft.io"},
		{"email", `{"agent_id":"a","email":"c@inbox.agentdraft.io"}`, "c@inbox.agentdraft.io"},
		{"blank is skipped", `{"agent_id":"a","address":"  ","email":"d@inbox.agentdraft.io"}`, "d@inbox.agentdraft.io"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			verifier, baseURL := verifierAgainst(t, func(w http.ResponseWriter, _ *http.Request) {
				_, _ = w.Write([]byte(tc.body))
			})
			account, err := verifier.VerifyKey(context.Background(), "k", baseURL)
			require.NoError(t, err)
			require.Equal(t, tc.want, account.Address)
		})
	}
}

// Absent must not be reported to the operator as "inbound is off" — that
// would be a warning about their AgentDraft account based on nothing.
func TestVerifyKey_TreatsAnAbsentInboundFlagAsEnabled(t *testing.T) {
	verifier, baseURL := verifierAgainst(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"agent_id":"a"}`))
	})
	account, err := verifier.VerifyKey(context.Background(), "k", baseURL)
	require.NoError(t, err)
	require.True(t, account.InboundEnabled)
}

// 401 and 403 have different remedies, so they must not share a message:
// one means "this key is wrong", the other "this key lacks a scope".
func TestVerifyKey_DistinguishesARejectedKeyFromAMissingScope(t *testing.T) {
	t.Run("401 names the key", func(t *testing.T) {
		verifier, baseURL := verifierAgainst(t, func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusUnauthorized)
		})
		_, err := verifier.VerifyKey(context.Background(), "k", baseURL)
		require.ErrorIs(t, err, apperr.ErrUnauthorized)
		msg, ok := apperr.Message(err)
		require.True(t, ok)
		require.Contains(t, msg, "rejected this API key")
	})

	t.Run("403 names the scope", func(t *testing.T) {
		verifier, baseURL := verifierAgainst(t, func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusForbidden)
		})
		_, err := verifier.VerifyKey(context.Background(), "k", baseURL)
		require.ErrorIs(t, err, apperr.ErrUnauthorized)
		msg, ok := apperr.Message(err)
		require.True(t, ok)
		require.Contains(t, msg, "mailbox:read")
	})
}

func TestVerifyKey_RejectsAnEmptyKeyWithoutACall(t *testing.T) {
	called := false
	verifier, baseURL := verifierAgainst(t, func(http.ResponseWriter, *http.Request) { called = true })
	_, err := verifier.VerifyKey(context.Background(), "   ", baseURL)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	require.False(t, called)
}

// The key must be proven against the host the runs will use, not whichever
// host the process was started with — which is why baseURL is a parameter.
func TestVerifyKey_UsesTheSuppliedBaseURL(t *testing.T) {
	hit := false
	verifier, baseURL := verifierAgainst(t, func(w http.ResponseWriter, _ *http.Request) {
		hit = true
		_, _ = w.Write([]byte(`{"agent_id":"a"}`))
	})
	_, err := verifier.VerifyKey(context.Background(), "k", baseURL+"/")
	require.NoError(t, err)
	require.True(t, hit)
}

func TestVerifyKey_SurfacesAnUnreadableBodyAsAnAuthFailure(t *testing.T) {
	verifier, baseURL := verifierAgainst(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`not json`))
	})
	_, err := verifier.VerifyKey(context.Background(), "k", baseURL)
	require.ErrorIs(t, err, apperr.ErrUnauthorized)
}

// A live key whose agent cannot receive mail still saves — an operator may
// connect the key before switching inbound on — but the fact is recorded so
// the settings screen can say so.
func TestPutRecordsInboundDisabledRatherThanRefusing(t *testing.T) {
	repo := newFakeRepo()
	svc := NewAgentDraftService(repo, newTestManager(t), &stubVerifier{
		account: MailboxAccount{AgentID: "agt_01M1VB76ND7BKT4P39DFD3ZZGZ", InboundEnabled: false},
	})

	saved, err := svc.Put(context.Background(), "tenant-1", PutInput{
		InboxAddress: "agt_example@inbox.agentdraft.io",
		APIKey:       "avs_live_key",
	})
	require.NoError(t, err)
	require.False(t, saved.InboundEnabled)
	require.Equal(t, "agt_01M1VB76ND7BKT4P39DFD3ZZGZ", saved.VerifiedIdentity)
}

// The custom-gateway case end to end: the base URL the operator saved is the
// one the key is proven against.
func TestPutVerifiesAgainstTheConfiguredBaseURL(t *testing.T) {
	verifier := &stubVerifier{account: MailboxAccount{AgentID: "agt_01TEST", InboundEnabled: true}}
	svc := NewAgentDraftService(newFakeRepo(), newTestManager(t), verifier)

	_, err := svc.Put(context.Background(), "tenant-1", PutInput{
		InboxAddress: "agt_example@inbox.agentdraft.io",
		BaseURL:      "https://mock.agentdraft.example/",
		APIKey:       "avs_live_key",
	})
	require.NoError(t, err)
	require.Equal(t, "https://mock.agentdraft.example", verifier.sawBaseURL)
}
