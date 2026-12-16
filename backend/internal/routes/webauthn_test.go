package routes_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/go-webauthn/webauthn/webauthn"
	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/auth"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/dbtest"
	"github.com/ryabinski-labs/discernive/backend/internal/routes"
	"github.com/ryabinski-labs/discernive/backend/internal/webauthntest"
)

// Wire-level passkey tests: the four ceremony endpoints plus credential
// management, driven through the real router with a real signing
// authenticator. internal/auth's tests cover the ceremony rules; these cover
// what the HTTP layer adds — which routes demand a session, what status code
// each failure becomes, and what the response body is allowed to contain.

const (
	passkeyTestRPID   = "localhost"
	passkeyTestOrigin = "http://localhost:21588"
)

type passkeyStack struct {
	tenantID     string
	user         db.User
	sessionToken string
	authSvc      *auth.Service
	mailer       *capturingMailer
	srv          *httptest.Server
}

// newPasskeyStack builds a router with passkeys configured and one signed-in
// user, skipping when DynamoDB Local is unreachable per docs/CONVENTIONS.md.
func newPasskeyStack(t *testing.T) *passkeyStack {
	t.Helper()
	return newPasskeyStackConfigured(t, true)
}

// newPasskeyStackWithoutWebAuthn is the same stack on a deployment that never
// set WEBAUTHN_RP_ID / WEBAUTHN_RP_ORIGINS.
func newPasskeyStackWithoutWebAuthn(t *testing.T) *passkeyStack {
	t.Helper()
	return newPasskeyStackConfigured(t, false)
}

func newPasskeyStackConfigured(t *testing.T, withWebAuthn bool) *passkeyStack {
	t.Helper()

	endpoint := os.Getenv("DYNAMODB_ENDPOINT")
	if endpoint == "" {
		endpoint = defaultAuthTestEndpoint
	}
	if u, err := url.Parse(endpoint); err == nil && u.Host != "" {
		conn, dialErr := net.DialTimeout("tcp", u.Host, 750*time.Millisecond)
		if dialErr != nil {
			t.Skipf("SKIP: DynamoDB Local not available at %s (start it with `make up`): %v", endpoint, dialErr)
		}
		_ = conn.Close()
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	dbClient, err := db.NewClient(ctx, db.Config{
		TableName: dbtest.TableName(), Region: "us-east-1", Endpoint: endpoint,
		AccessKeyID: "local", SecretAccessKey: "local",
	})
	require.NoError(t, err)
	if err := dbClient.EnsureTable(ctx); err != nil {
		t.Skipf("SKIP: DynamoDB Local not available at %s: %v", endpoint, err)
	}

	var opts []auth.Option
	if withWebAuthn {
		rp, rpErr := webauthn.New(&webauthn.Config{
			RPID:          passkeyTestRPID,
			RPDisplayName: "Discernive (test)",
			RPOrigins:     []string{passkeyTestOrigin},
		})
		require.NoError(t, rpErr)
		opts = append(opts, auth.WithWebAuthn(rp))
	}

	tenantID := "passkey-routes-tenant-" + randHex(t)
	mailer := &capturingMailer{}
	authSvc := auth.NewService(dbClient, mailer, tenantID, "http://localhost:21587", opts...)
	routes.Configure(authSvc)
	t.Cleanup(func() { routes.Configure(nil) })

	email := uniqueTestEmail(t)
	require.NoError(t, authSvc.RequestMagicLink(context.Background(), email))
	user, sessionToken, err := authSvc.VerifyMagicLink(context.Background(), mailer.lastToken(t))
	require.NoError(t, err)

	srv := httptest.NewServer(routes.NewRouter())
	t.Cleanup(srv.Close)

	return &passkeyStack{
		tenantID: tenantID, user: user, sessionToken: sessionToken,
		authSvc: authSvc, mailer: mailer, srv: srv,
	}
}

// postRaw sends a body the endpoints must receive byte-for-byte — an
// attestation or assertion is signed over its own bytes, so it cannot be
// re-marshalled on the way in.
func (s *passkeyStack) postRaw(t *testing.T, path, sessionToken string, body []byte) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, s.srv.URL+path, bytesReader(body))
	require.NoError(t, err)
	if sessionToken != "" {
		req.Header.Set("Authorization", "Bearer "+sessionToken)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.srv.Client().Do(req)
	require.NoError(t, err)
	return resp
}

func bytesReader(b []byte) io.Reader {
	if b == nil {
		return nil
	}
	return bytes.NewReader(b)
}

// newSession mints a second real session in the same tenant, through the
// magic-link path rather than by writing a session row directly — a
// hand-built session would not prove the API accepts it.
func (s *passkeyStack) newSession(t *testing.T) string {
	t.Helper()
	email := uniqueTestEmail(t)
	require.NoError(t, s.authSvc.RequestMagicLink(context.Background(), email))
	_, token, err := s.authSvc.VerifyMagicLink(context.Background(), s.mailer.lastToken(t))
	require.NoError(t, err)
	return token
}

func decodeJSON[T any](t *testing.T, resp *http.Response) T {
	t.Helper()
	var out T
	raw, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	require.NoError(t, json.Unmarshal(raw, &out), "body: %s", raw)
	return out
}

// challengeOf pulls the server-issued challenge out of an options response.
//
// Both ceremonies return the PublicKeyCredential*Options object itself, not a
// {publicKey: {...}} envelope — the browser call needs the envelope, and
// frontend/src/composables/useWebAuthn.ts builds it. Pinning that here means
// a server-side change of shape fails a test rather than only the browser.
func challengeOf(t *testing.T, resp *http.Response) string {
	t.Helper()
	body := decodeJSON[struct {
		Challenge string `json:"challenge"`
		PublicKey *struct {
			Challenge string `json:"challenge"`
		} `json:"publicKey"`
	}](t, resp)
	require.Nil(t, body.PublicKey,
		"the options response must stay unwrapped; useWebAuthn.ts adds the publicKey envelope")
	require.NotEmpty(t, body.Challenge, "options response carried no challenge")
	return body.Challenge
}

// registerViaHTTP drives a full registration over the wire and returns the
// created credential id.
func (s *passkeyStack) registerViaHTTP(t *testing.T, a *webauthntest.Authenticator, name string) string {
	t.Helper()

	opts := s.postRaw(t, "/auth/webauthn/register/options", s.sessionToken, nil)
	defer func() { _ = opts.Body.Close() }()
	require.Equal(t, http.StatusOK, opts.StatusCode)
	challenge := challengeOf(t, opts)

	path := "/auth/webauthn/register/verify"
	if name != "" {
		path += "?name=" + url.QueryEscape(name)
	}
	verify := s.postRaw(t, path, s.sessionToken, a.AttestationResponse(challenge))
	defer func() { _ = verify.Body.Close() }()
	require.Equal(t, http.StatusCreated, verify.StatusCode)

	created := decodeJSON[map[string]any](t, verify)
	require.NotEmpty(t, created["credential_id"])
	return created["credential_id"].(string)
}

func TestPasskeyHTTP_RegisterListLoginDelete(t *testing.T) {
	stack := newPasskeyStack(t)
	a := webauthntest.New(t, passkeyTestRPID, passkeyTestOrigin)

	credID := stack.registerViaHTTP(t, a, "Work laptop")

	list := doProjectRequest(t, stack.srv.Client(), http.MethodGet,
		stack.srv.URL+"/auth/webauthn/credentials", stack.sessionToken, nil)
	defer func() { _ = list.Body.Close() }()
	require.Equal(t, http.StatusOK, list.StatusCode)
	creds := decodeJSON[[]map[string]any](t, list)
	require.Len(t, creds, 1)
	require.Equal(t, "Work laptop", creds[0]["name"])
	require.NotContains(t, creds[0], "public_key", "no key material on the wire")

	// Sign in with the passkey alone — no session header at all.
	loginOpts := stack.postRaw(t, "/auth/webauthn/login/options", "", nil)
	defer func() { _ = loginOpts.Body.Close() }()
	require.Equal(t, http.StatusOK, loginOpts.StatusCode)
	challenge := challengeOf(t, loginOpts)

	a.Advance()
	loginVerify := stack.postRaw(t, "/auth/webauthn/login/verify", "",
		a.AssertionResponse(challenge, stack.user.UserID))
	defer func() { _ = loginVerify.Body.Close() }()
	require.Equal(t, http.StatusOK, loginVerify.StatusCode)

	signedIn := decodeJSON[struct {
		SessionToken string `json:"session_token"`
		User         struct {
			UserID string `json:"user_id"`
			Email  string `json:"email"`
		} `json:"user"`
	}](t, loginVerify)
	require.NotEmpty(t, signedIn.SessionToken)
	require.Equal(t, stack.user.UserID, signedIn.User.UserID)

	// The passkey session must be usable on an ordinary authenticated route.
	authed, err := stack.authSvc.Authenticate(context.Background(), signedIn.SessionToken)
	require.NoError(t, err)
	require.Equal(t, stack.user.UserID, authed.UserID)

	del := doProjectRequest(t, stack.srv.Client(), http.MethodDelete,
		stack.srv.URL+"/auth/webauthn/credentials/"+credID, stack.sessionToken, nil)
	defer func() { _ = del.Body.Close() }()
	require.Equal(t, http.StatusNoContent, del.StatusCode)

	after := doProjectRequest(t, stack.srv.Client(), http.MethodGet,
		stack.srv.URL+"/auth/webauthn/credentials", stack.sessionToken, nil)
	defer func() { _ = after.Body.Close() }()
	require.Empty(t, decodeJSON[[]map[string]any](t, after))
}

// Registering a passkey without proving who you are would be an account
// takeover primitive, so these three must refuse an anonymous caller. Login
// is the deliberate exception.
func TestPasskeyHTTP_RegistrationAndManagementRequireASession(t *testing.T) {
	stack := newPasskeyStack(t)

	for _, tc := range []struct {
		method, path string
	}{
		{http.MethodPost, "/auth/webauthn/register/options"},
		{http.MethodPost, "/auth/webauthn/register/verify"},
		{http.MethodGet, "/auth/webauthn/credentials"},
		{http.MethodDelete, "/auth/webauthn/credentials/anything"},
	} {
		resp := doProjectRequest(t, stack.srv.Client(), tc.method, stack.srv.URL+tc.path, "", nil)
		require.Equal(t, http.StatusUnauthorized, resp.StatusCode, "%s %s", tc.method, tc.path)
		_ = resp.Body.Close()
	}
}

// Login is unauthenticated by definition — that is the whole point of a
// passkey — so its two endpoints must answer without a session.
func TestPasskeyHTTP_LoginOptionsNeedsNoSession(t *testing.T) {
	stack := newPasskeyStack(t)

	resp := stack.postRaw(t, "/auth/webauthn/login/options", "", nil)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusOK, resp.StatusCode)
	require.NotEmpty(t, challengeOf(t, resp))
}

// The sign-in page asks whether the deployment has passkeys at all before it
// renders the passkey button. That page has no session, and the answer must
// not require starting a ceremony — a probe that stored a challenge would
// litter DynamoDB with one abandoned ceremony per page view.
func TestPasskeyHTTP_StatusAnswersEnabledWithoutASession(t *testing.T) {
	stack := newPasskeyStack(t)

	resp := doProjectRequest(t, stack.srv.Client(), http.MethodGet,
		stack.srv.URL+"/auth/webauthn/status", "", nil)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusOK, resp.StatusCode)

	body := decodeJSON[struct {
		Enabled bool `json:"enabled"`
	}](t, resp)
	require.True(t, body.Enabled)

	// The answer is deployment configuration: a cached "off" would keep
	// hiding the button after an operator turned passkeys on.
	require.Equal(t, "no-store", resp.Header.Get("Cache-Control"))
}

// The label rides in the query string so the body stays exactly the
// attestation the authenticator produced. An omitted one gets a default
// rather than an empty row the settings screen cannot name.
func TestPasskeyHTTP_UnnamedCredentialGetsADefaultLabel(t *testing.T) {
	stack := newPasskeyStack(t)
	a := webauthntest.New(t, passkeyTestRPID, passkeyTestOrigin)

	stack.registerViaHTTP(t, a, "")

	list := doProjectRequest(t, stack.srv.Client(), http.MethodGet,
		stack.srv.URL+"/auth/webauthn/credentials", stack.sessionToken, nil)
	defer func() { _ = list.Body.Close() }()
	creds := decodeJSON[[]map[string]any](t, list)
	require.Len(t, creds, 1)
	require.Equal(t, "Passkey", creds[0]["name"])
}

// A failed ceremony must be 401, not 500: the UI tells the user to try again
// rather than showing them a server error for their own cancelled tap.
func TestPasskeyHTTP_FailedCeremoniesAre4xxNot5xx(t *testing.T) {
	stack := newPasskeyStack(t)
	a := webauthntest.New(t, passkeyTestRPID, passkeyTestOrigin)

	garbage := stack.postRaw(t, "/auth/webauthn/register/verify", stack.sessionToken, []byte("{not json"))
	defer func() { _ = garbage.Body.Close() }()
	require.Equal(t, http.StatusBadRequest, garbage.StatusCode)

	// A well-formed attestation against a challenge the server never issued.
	unknown := stack.postRaw(t, "/auth/webauthn/register/verify", stack.sessionToken,
		a.AttestationResponse("Y2hhbGxlbmdlLXRoZS1zZXJ2ZXItbmV2ZXItaXNzdWVk"))
	defer func() { _ = unknown.Body.Close() }()
	require.Equal(t, http.StatusUnauthorized, unknown.StatusCode)

	badLogin := stack.postRaw(t, "/auth/webauthn/login/verify", "",
		a.AssertionResponse("Y2hhbGxlbmdlLXRoZS1zZXJ2ZXItbmV2ZXItaXNzdWVk", stack.user.UserID))
	defer func() { _ = badLogin.Body.Close() }()
	require.Equal(t, http.StatusUnauthorized, badLogin.StatusCode)
}

// One signed-in user must not be able to delete another's credential through
// the API, even holding a valid session of their own.
func TestPasskeyHTTP_CannotDeleteAnotherUsersCredential(t *testing.T) {
	stack := newPasskeyStack(t)
	a := webauthntest.New(t, passkeyTestRPID, passkeyTestOrigin)
	credID := stack.registerViaHTTP(t, a, "Owner key")

	// A second signed-in user in the same tenant, holding a valid session.
	other := stack.newSession(t)

	del := doProjectRequest(t, stack.srv.Client(), http.MethodDelete,
		stack.srv.URL+"/auth/webauthn/credentials/"+credID, other, nil)
	defer func() { _ = del.Body.Close() }()
	require.Equal(t, http.StatusNotFound, del.StatusCode)

	still := doProjectRequest(t, stack.srv.Client(), http.MethodGet,
		stack.srv.URL+"/auth/webauthn/credentials", stack.sessionToken, nil)
	defer func() { _ = still.Body.Close() }()
	require.Len(t, decodeJSON[[]map[string]any](t, still), 1, "the owner's credential must survive")
}

// When the deployment has not configured WEBAUTHN_RP_ID / WEBAUTHN_RP_ORIGINS
// every passkey endpoint has to say so plainly, so the UI can hide the button
// instead of showing a broken one.
func TestPasskeyHTTP_UnconfiguredDeploymentSaysSo(t *testing.T) {
	stack := newPasskeyStackWithoutWebAuthn(t)

	resp := stack.postRaw(t, "/auth/webauthn/login/options", "", nil)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusNotImplemented, resp.StatusCode)

	body := decodeJSON[struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}](t, resp)
	require.Equal(t, "not_configured", body.Error.Code)

	// This endpoint is unauthenticated, so the message is a deliberate
	// disclosure decision, not an accident: it names two setting names that
	// are already public in README.md and .env.example, and nothing about the
	// deployment beyond "passkeys are off here" — which the absent sign-in
	// button says anyway. Pinned so that if anyone ever puts a value rather
	// than a setting name in this message, a test says so.
	require.Contains(t, body.Error.Message, "WEBAUTHN_RP_ID")
	require.Contains(t, body.Error.Message, "not enabled on this deployment")

	// The status probe the sign-in page uses reaches the same conclusion
	// without provoking the error: that is what keeps the button off the
	// page instead of letting a click discover the answer.
	status := doProjectRequest(t, stack.srv.Client(), http.MethodGet,
		stack.srv.URL+"/auth/webauthn/status", "", nil)
	defer func() { _ = status.Body.Close() }()
	require.Equal(t, http.StatusOK, status.StatusCode)
	require.False(t, decodeJSON[struct {
		Enabled bool `json:"enabled"`
	}](t, status).Enabled)
}

// A run signed in against this platform holds a real tenant session. The
// withholding rule (internal/routes/agent_session.go) is that such a session
// may observe and may not mutate — and registering or removing a passkey is a
// mutation of how the account is signed into, which is about the worst thing
// on the list for a run to reach.
func TestPasskeyHTTP_AnAgentSessionMayNotChangePasskeys(t *testing.T) {
	stack := newPasskeyStack(t)
	a := webauthntest.New(t, passkeyTestRPID, passkeyTestOrigin)
	credID := stack.registerViaHTTP(t, a, "Owner key")

	// Now the same session belongs to a run.
	routes.ConfigureAgentEmails([]string{strings.ToUpper(stack.user.Email)})
	t.Cleanup(func() { routes.ConfigureAgentEmails(nil) })

	for _, tc := range []struct {
		name, method, path string
	}{
		{"register options", http.MethodPost, "/auth/webauthn/register/options"},
		{"register verify", http.MethodPost, "/auth/webauthn/register/verify"},
		{"delete", http.MethodDelete, "/auth/webauthn/credentials/" + credID},
	} {
		resp := doProjectRequest(t, stack.srv.Client(), tc.method, stack.srv.URL+tc.path, stack.sessionToken, nil)
		require.Equal(t, http.StatusForbidden, resp.StatusCode, tc.name)
		_ = resp.Body.Close()
	}

	// Reading stays open: a run that cannot see the product measures nothing.
	list := doProjectRequest(t, stack.srv.Client(), http.MethodGet,
		stack.srv.URL+"/auth/webauthn/credentials", stack.sessionToken, nil)
	defer func() { _ = list.Body.Close() }()
	require.Equal(t, http.StatusOK, list.StatusCode)
	require.Len(t, decodeJSON[[]map[string]any](t, list), 1)
}

// Reaching a passkey endpoint on a router where auth.Configure was never
// called is a wiring bug, not a user-facing state — cmd/api always wires it —
// so 500 is the honest answer. What must not happen is a nil-pointer panic
// that takes the process down, or an error body that hands an anonymous
// caller the internal reason.
func TestPasskeyHTTP_NoAuthServiceFailsClosedWithoutPanicking(t *testing.T) {
	routes.Configure(nil)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	for _, tc := range []struct{ method, path string }{
		{http.MethodGet, "/auth/webauthn/status"},
		{http.MethodPost, "/auth/webauthn/login/options"},
		{http.MethodPost, "/auth/webauthn/login/verify"},
		{http.MethodPost, "/auth/webauthn/register/options"},
		{http.MethodPost, "/auth/webauthn/register/verify"},
		{http.MethodGet, "/auth/webauthn/credentials"},
		{http.MethodDelete, "/auth/webauthn/credentials/anything"},
	} {
		resp := doProjectRequest(t, srv.Client(), tc.method, srv.URL+tc.path, "", nil)
		require.GreaterOrEqual(t, resp.StatusCode, 400, "%s %s", tc.method, tc.path)

		raw, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		_ = resp.Body.Close()
		require.NotContains(t, string(raw), "auth.Configure",
			"%s %s leaked the internal wiring reason to the caller", tc.method, tc.path)
	}
}
