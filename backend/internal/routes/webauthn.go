package routes

import (
	"net/http"

	"github.com/ryabinski-labs/discernive/backend/internal/auth"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// Passkey (WebAuthn) sign-in and credential management.
//
// The two ceremonies are deliberately split across four endpoints rather than
// carried in a cookie: the browser gets options, the authenticator signs, and
// the server looks the ceremony back up by the challenge the client returns
// (see internal/auth/webauthn.go). That keeps the API stateless and means a
// ceremony cannot be completed twice.
func init() {
	// Whether the deployment has passkeys at all is not a secret and needs no
	// session: the sign-in page asks before it renders the button, and the
	// page that needs the answer has no session yet. It discloses nothing the
	// unauthenticated login/options response does not already say as a 501.
	Register(http.MethodGet, "/auth/webauthn/status", handleWebAuthnStatus)

	// Login is unauthenticated by definition.
	Register(http.MethodPost, "/auth/webauthn/login/options", handleWebAuthnLoginOptions)
	Register(http.MethodPost, "/auth/webauthn/login/verify", handleWebAuthnLoginVerify)

	// Registration requires an existing session: a passkey can sign in on
	// its own, so adding one without proving who you are would be an account
	// takeover primitive.
	Register(http.MethodPost, "/auth/webauthn/register/options", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleWebAuthnRegisterOptions)(w, r)
	})
	Register(http.MethodPost, "/auth/webauthn/register/verify", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleWebAuthnRegisterVerify)(w, r)
	})
	Register(http.MethodGet, "/auth/webauthn/credentials", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleListPasskeys)(w, r)
	})
	Register(http.MethodDelete, "/auth/webauthn/credentials/{id}", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleDeletePasskey)(w, r)
	})
}

// currentUser resolves the db.User requireSession authenticated.
func currentUser(w http.ResponseWriter, r *http.Request) (db.User, bool) {
	user, ok := auth.UserFromContext(r.Context())
	if !ok {
		WriteError(w, errAuthNotConfigured)
		return db.User{}, false
	}
	return user, true
}

// webAuthnStatusResponse is GET /auth/webauthn/status' body. `enabled` is
// deliberately the only field: a richer body would invite the page to depend
// on deployment configuration it has no business reading.
type webAuthnStatusResponse struct {
	Enabled bool `json:"enabled"`
}

// handleWebAuthnStatus answers whether this deployment can run passkeys at
// all, without starting a ceremony or asking for a session. The sign-in page
// uses it to leave the passkey button off a deployment that would only ever
// answer not_configured (see internal/auth's PasskeysEnabled).
func handleWebAuthnStatus(w http.ResponseWriter, r *http.Request) {
	if authService == nil {
		WriteError(w, errAuthNotConfigured)
		return
	}
	// No-store: the answer is deployment configuration, and a cached "off"
	// would keep hiding the button from every visitor after an operator has
	// turned passkeys on.
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, webAuthnStatusResponse{Enabled: authService.PasskeysEnabled()})
}

func handleWebAuthnRegisterOptions(w http.ResponseWriter, r *http.Request) {
	if authService == nil {
		WriteError(w, errAuthNotConfigured)
		return
	}
	if withheldFromAgent(w, r, "register a passkey") {
		return
	}
	user, ok := currentUser(w, r)
	if !ok {
		return
	}
	creation, err := authService.BeginPasskeyRegistration(r.Context(), user)
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, creation.Response)
}

func handleWebAuthnRegisterVerify(w http.ResponseWriter, r *http.Request) {
	if authService == nil {
		WriteError(w, errAuthNotConfigured)
		return
	}
	if withheldFromAgent(w, r, "register a passkey") {
		return
	}
	user, ok := currentUser(w, r)
	if !ok {
		return
	}
	// The label rides in the query string so r.Body stays exactly the
	// attestation the authenticator produced.
	cred, err := authService.FinishPasskeyRegistration(r.Context(), user, r.URL.Query().Get("name"), r)
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, toPasskeyResponse(cred))
}

func handleWebAuthnLoginOptions(w http.ResponseWriter, r *http.Request) {
	if authService == nil {
		WriteError(w, errAuthNotConfigured)
		return
	}
	assertion, err := authService.BeginPasskeyLogin(r.Context())
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, assertion.Response)
}

func handleWebAuthnLoginVerify(w http.ResponseWriter, r *http.Request) {
	if authService == nil {
		WriteError(w, errAuthNotConfigured)
		return
	}
	user, sessionToken, err := authService.FinishPasskeyLogin(r.Context(), r)
	if err != nil {
		WriteError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, verifyResponse{SessionToken: sessionToken, User: user})
}

// passkeyResponse is the wire shape of a registered credential. It carries no
// key material — not because the public key is secret, but because nothing in
// the UI has a use for it and a response that cannot contain it cannot leak
// the wrong field by accident.
type passkeyResponse struct {
	CredentialID string   `json:"credential_id"`
	Name         string   `json:"name"`
	Transports   []string `json:"transports,omitempty"`
	BackedUp     bool     `json:"backed_up"`
	CreatedAt    string   `json:"created_at"`
	LastUsedAt   string   `json:"last_used_at,omitempty"`
}

func toPasskeyResponse(c db.WebAuthnCredential) passkeyResponse {
	return passkeyResponse{
		CredentialID: c.CredentialID,
		Name:         c.Name,
		Transports:   c.Transports,
		BackedUp:     c.BackupState,
		CreatedAt:    c.CreatedAt,
		LastUsedAt:   c.LastUsedAt,
	}
}

func handleListPasskeys(w http.ResponseWriter, r *http.Request) {
	if authService == nil {
		WriteError(w, errAuthNotConfigured)
		return
	}
	user, ok := currentUser(w, r)
	if !ok {
		return
	}
	creds, err := authService.ListPasskeys(r.Context(), user)
	if err != nil {
		WriteError(w, err)
		return
	}
	out := make([]passkeyResponse, 0, len(creds))
	for _, c := range creds {
		out = append(out, toPasskeyResponse(c))
	}
	writeJSON(w, http.StatusOK, out)
}

func handleDeletePasskey(w http.ResponseWriter, r *http.Request) {
	if authService == nil {
		WriteError(w, errAuthNotConfigured)
		return
	}
	if withheldFromAgent(w, r, "remove a passkey") {
		return
	}
	user, ok := currentUser(w, r)
	if !ok {
		return
	}
	if err := authService.DeletePasskey(r.Context(), user, r.PathValue("id")); err != nil {
		WriteError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
