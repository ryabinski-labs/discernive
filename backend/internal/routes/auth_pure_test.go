package routes

import (
	"net/http"
	"testing"
)

// Sign-in is passwordless — an emailed magic link or a passkey — and there is
// no API-key sign-in. POST /auth/agentdraft used to exist and was removed;
// this asserts it stays removed, because an API key that authenticates a
// human is a long-lived bearer secret with none of a passkey's phishing
// resistance or a magic link's expiry.
//
// AgentDraft still appears in this product, but only as the *test* mailbox a
// run reads to complete a login into the product under test — see
// internal/integrations.
func TestNoAPIKeySignInRouteIsRegistered(t *testing.T) {
	for _, route := range registry {
		if route.Pattern == "/auth/agentdraft" {
			t.Fatalf("routes: %s %s is registered: sign-in is magic link + WebAuthn only", route.Method, route.Pattern)
		}
	}
}

// The routes sign-in is actually expected to expose.
func TestPasswordlessSignInRoutesAreRegistered(t *testing.T) {
	want := map[string]string{
		"/auth/magic-link": http.MethodPost,
		"/auth/verify":     http.MethodPost,
	}
	found := map[string]bool{}
	for _, route := range registry {
		if method, ok := want[route.Pattern]; ok && route.Method == method {
			found[route.Pattern] = true
		}
	}
	for pattern := range want {
		if !found[pattern] {
			t.Errorf("routes: %s %s is not registered", want[pattern], pattern)
		}
	}
}
