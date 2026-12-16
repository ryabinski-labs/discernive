package routes_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/auth"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/dbtest"
	"github.com/ryabinski-labs/discernive/backend/internal/routes"
)

// defaultAuthTestEndpoint mirrors backend/internal/db's own test default —
// `make up` brings up exactly this endpoint.
const defaultAuthTestEndpoint = "http://localhost:21584"

// newAuthTestServiceWithOptions skips the calling test (not fails) when DynamoDB Local
// isn't reachable, per docs/CONVENTIONS.md's testing section, and otherwise
// returns a real auth.Service with custom options — configured into the routes package.
func newAuthTestServiceWithOptions(t *testing.T, opts ...auth.Option) (*auth.Service, *capturingMailer) {
	t.Helper()

	endpoint := os.Getenv("DYNAMODB_ENDPOINT")
	if endpoint == "" {
		endpoint = defaultAuthTestEndpoint
	}
	if u, err := url.Parse(endpoint); err == nil && u.Host != "" {
		conn, dialErr := net.DialTimeout("tcp", u.Host, 750*time.Millisecond)
		if dialErr != nil {
			t.Skipf("SKIP: DynamoDB Local not available at %s (start it with `make up`, or set DYNAMODB_ENDPOINT): %v", endpoint, dialErr)
		}
		_ = conn.Close()
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	dbClient, err := db.NewClient(ctx, db.Config{
		TableName:       dbtest.TableName(),
		Region:          "us-east-1",
		Endpoint:        endpoint,
		AccessKeyID:     "local",
		SecretAccessKey: "local",
	})
	require.NoError(t, err)
	if err := dbClient.EnsureTable(ctx); err != nil {
		t.Skipf("SKIP: DynamoDB Local not available at %s (start it with `make up`, or set DYNAMODB_ENDPOINT): %v", endpoint, err)
	}

	mailer := &capturingMailer{}
	b := make([]byte, 4)
	_, randErr := rand.Read(b)
	require.NoError(t, randErr)
	tenantID := "route-test-tenant-" + hex.EncodeToString(b)

	// "http://localhost:21588" mirrors production's APP_BASE_URL default
	// (config.defaultAppBaseURL) — the FRONTEND's origin, never the
	// backend's — so TestGetAuthVerifyWithHTMLAcceptRedirectsToFrontend
	// below asserts against the same value a real deployment would use.
	svc := auth.NewService(dbClient, mailer, tenantID, "http://localhost:21588", opts...)
	routes.Configure(svc)
	t.Cleanup(func() { routes.Configure(nil) })
	return svc, mailer
}

func newAuthTestService(t *testing.T) (*auth.Service, *capturingMailer) {
	t.Helper()
	return newAuthTestServiceWithOptions(t)
}

// capturingMailer records every SendMagicLink call instead of sending
// anything, so a test can extract the raw token a real client would
// receive by email.
type capturingMailer struct {
	mu   sync.Mutex
	sent []string // links
}

func (m *capturingMailer) SendMagicLink(_ context.Context, _, link string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.sent = append(m.sent, link)
	return nil
}

func (m *capturingMailer) lastToken(t *testing.T) string {
	t.Helper()
	m.mu.Lock()
	defer m.mu.Unlock()
	require.NotEmpty(t, m.sent)
	link := m.sent[len(m.sent)-1]
	u, err := url.Parse(link)
	require.NoError(t, err)
	token := u.Query().Get("token")
	require.NotEmpty(t, token)
	return token
}

func uniqueTestEmail(t *testing.T) string {
	t.Helper()
	b := make([]byte, 6)
	_, err := rand.Read(b)
	require.NoError(t, err)
	return "route-" + hex.EncodeToString(b) + "@example.com"
}

func decodeErrorEnvelope(t *testing.T, body []byte) (code, message string) {
	t.Helper()
	var v struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	require.NoError(t, json.Unmarshal(body, &v))
	return v.Error.Code, v.Error.Message
}

// TestGetAuthMeWithoutBearerTokenReturns401Envelope covers AC3: a request
// with no Authorization header is rejected with 401 in the standard error
// envelope, never a panic or a bare status code.
func TestGetAuthMeWithoutBearerTokenReturns401Envelope(t *testing.T) {
	newAuthTestService(t)

	req := httptest.NewRequest(http.MethodGet, "/auth/me", nil)
	rec := httptest.NewRecorder()

	routes.NewRouter().ServeHTTP(rec, req)

	require.Equal(t, http.StatusUnauthorized, rec.Code)
	code, message := decodeErrorEnvelope(t, rec.Body.Bytes())
	require.Equal(t, "unauthorized", code)
	require.NotEmpty(t, message)
}

// TestGetAuthMeWithInvalidBearerTokenReturns401Envelope covers AC3's other
// half: a syntactically well-formed but unknown/garbage bearer token is
// also rejected with 401 in the standard envelope.
func TestGetAuthMeWithInvalidBearerTokenReturns401Envelope(t *testing.T) {
	newAuthTestService(t)

	req := httptest.NewRequest(http.MethodGet, "/auth/me", nil)
	req.Header.Set("Authorization", "Bearer this-token-was-never-issued")
	rec := httptest.NewRecorder()

	routes.NewRouter().ServeHTTP(rec, req)

	require.Equal(t, http.StatusUnauthorized, rec.Code)
	code, _ := decodeErrorEnvelope(t, rec.Body.Bytes())
	require.Equal(t, "unauthorized", code)
}

// TestFullAuthFlowRequestVerifyMe drives POST /auth/magic-link -> POST
// /auth/verify -> GET /auth/me through the real router and a real
// auth.Service (DynamoDB Local), end to end at the HTTP layer — the same
// path AC1, AC2 and AC3 all ultimately depend on being reachable.
func TestFullAuthFlowRequestVerifyMe(t *testing.T) {
	_, mailer := newAuthTestService(t)
	router := routes.NewRouter()
	email := uniqueTestEmail(t)

	// 1. Request a magic link.
	reqBody, err := json.Marshal(map[string]string{"email": email})
	require.NoError(t, err)
	req := httptest.NewRequest(http.MethodPost, "/auth/magic-link", bytes.NewReader(reqBody))
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)

	token := mailer.lastToken(t)

	// 2. Verify the token.
	verifyBody, err := json.Marshal(map[string]string{"token": token})
	require.NoError(t, err)
	verifyReq := httptest.NewRequest(http.MethodPost, "/auth/verify", bytes.NewReader(verifyBody))
	verifyRec := httptest.NewRecorder()
	router.ServeHTTP(verifyRec, verifyReq)
	require.Equal(t, http.StatusOK, verifyRec.Code)

	var verifyResp struct {
		SessionToken string `json:"session_token"`
		User         struct {
			Email string `json:"email"`
		} `json:"user"`
	}
	require.NoError(t, json.Unmarshal(verifyRec.Body.Bytes(), &verifyResp))
	require.NotEmpty(t, verifyResp.SessionToken)
	require.Equal(t, email, verifyResp.User.Email)

	// 2b. The same token cannot be verified again (AC2).
	replayRec := httptest.NewRecorder()
	router.ServeHTTP(replayRec, httptest.NewRequest(http.MethodPost, "/auth/verify", bytes.NewReader(verifyBody)))
	require.Equal(t, http.StatusUnauthorized, replayRec.Code)

	// 3. GET /auth/me with the session token.
	meReq := httptest.NewRequest(http.MethodGet, "/auth/me", nil)
	meReq.Header.Set("Authorization", "Bearer "+verifyResp.SessionToken)
	meRec := httptest.NewRecorder()
	router.ServeHTTP(meRec, meReq)

	require.Equal(t, http.StatusOK, meRec.Code)
	var me struct {
		Email string `json:"email"`
	}
	require.NoError(t, json.Unmarshal(meRec.Body.Bytes(), &me))
	require.Equal(t, email, me.Email)
}

// TestGetAuthVerifyWithHTMLAcceptRedirectsToFrontend covers AC2: a browser
// navigating straight to the emailed magic-link URL (GET, Accept:
// text/html) is 302-redirected to APP_BASE_URL's own /auth/verify?token=...
// — the frontend origin, never this API's raw JSON — and, critically, this
// GET must not itself consume the single-use token: that only happens once
// the frontend's own POST /auth/verify (JSON) runs after following the
// redirect. If the GET consumed it, the very next step in the real flow
// would fail as "already used" for a link nobody misused.
func TestGetAuthVerifyWithHTMLAcceptRedirectsToFrontend(t *testing.T) {
	_, mailer := newAuthTestService(t)
	router := routes.NewRouter()
	email := uniqueTestEmail(t)

	reqBody, err := json.Marshal(map[string]string{"email": email})
	require.NoError(t, err)
	req := httptest.NewRequest(http.MethodPost, "/auth/magic-link", bytes.NewReader(reqBody))
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)

	token := mailer.lastToken(t)

	verifyReq := httptest.NewRequest(http.MethodGet, "/auth/verify?token="+url.QueryEscape(token), nil)
	verifyReq.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
	verifyRec := httptest.NewRecorder()
	router.ServeHTTP(verifyRec, verifyReq)

	require.Equal(t, http.StatusFound, verifyRec.Code)

	location := verifyRec.Header().Get("Location")
	require.NotEmpty(t, location)
	loc, err := url.Parse(location)
	require.NoError(t, err)
	require.Equal(t, "localhost:21588", loc.Host, "Location must point at the frontend origin (APP_BASE_URL), never the backend")
	require.Equal(t, "/auth/verify", loc.Path)
	require.Equal(t, token, loc.Query().Get("token"))

	require.NotContains(t, verifyRec.Body.String(), "session_token", "no session token may leak into the redirect body")

	// The GET above must not have consumed the token — POSTing it (what
	// VerifyPage.vue actually does once it loads at the redirect target)
	// still succeeds exactly once.
	verifyBody, err := json.Marshal(map[string]string{"token": token})
	require.NoError(t, err)
	postRec := httptest.NewRecorder()
	router.ServeHTTP(postRec, httptest.NewRequest(http.MethodPost, "/auth/verify", bytes.NewReader(verifyBody)))
	require.Equal(t, http.StatusOK, postRec.Code)

	var verifyResp struct {
		SessionToken string `json:"session_token"`
	}
	require.NoError(t, json.Unmarshal(postRec.Body.Bytes(), &verifyResp))
	require.NotEmpty(t, verifyResp.SessionToken)
}

// TestGetAuthVerifyWithHTMLAcceptRedirectsEvenForInvalidToken covers AC4:
// an expired/already-used/never-issued token is still just redirected to
// the frontend by a browser navigation — this handler never distinguishes
// a valid token from an invalid one before redirecting (see
// handleVerifyMagicLink's doc comment for why), so it can never render its
// own raw JSON error to a human's browser. The frontend's own subsequent
// POST is what discovers and reports the failure.
func TestGetAuthVerifyWithHTMLAcceptRedirectsEvenForInvalidToken(t *testing.T) {
	newAuthTestService(t)
	router := routes.NewRouter()

	verifyReq := httptest.NewRequest(http.MethodGet, "/auth/verify?token=this-token-was-never-issued", nil)
	verifyReq.Header.Set("Accept", "text/html,application/xhtml+xml")
	verifyRec := httptest.NewRecorder()
	router.ServeHTTP(verifyRec, verifyReq)

	require.Equal(t, http.StatusFound, verifyRec.Code)

	loc, err := url.Parse(verifyRec.Header().Get("Location"))
	require.NoError(t, err)
	require.Equal(t, "localhost:21588", loc.Host)
	require.Equal(t, "/auth/verify", loc.Path)
	require.Equal(t, "this-token-was-never-issued", loc.Query().Get("token"))

	require.NotContains(t, verifyRec.Body.String(), `"error"`, "a browser navigation must never see this API's raw JSON error envelope")
}

// TestGetAuthVerifyWithJSONAcceptReturnsSessionJSON covers AC3's GET half
// (POST is covered by TestFullAuthFlowRequestVerifyMe): an XHR/API caller
// that sends "Accept: application/json" — exactly what
// frontend/src/api/client.ts sends, though nothing reaches GET /auth/verify
// through that client today — still gets the existing JSON session
// payload, unchanged, never a redirect.
func TestGetAuthVerifyWithJSONAcceptReturnsSessionJSON(t *testing.T) {
	_, mailer := newAuthTestService(t)
	router := routes.NewRouter()
	email := uniqueTestEmail(t)

	reqBody, err := json.Marshal(map[string]string{"email": email})
	require.NoError(t, err)
	req := httptest.NewRequest(http.MethodPost, "/auth/magic-link", bytes.NewReader(reqBody))
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)

	token := mailer.lastToken(t)

	verifyReq := httptest.NewRequest(http.MethodGet, "/auth/verify?token="+url.QueryEscape(token), nil)
	verifyReq.Header.Set("Accept", "application/json")
	verifyRec := httptest.NewRecorder()
	router.ServeHTTP(verifyRec, verifyReq)

	require.Equal(t, http.StatusOK, verifyRec.Code)
	var verifyResp struct {
		SessionToken string `json:"session_token"`
		User         struct {
			Email string `json:"email"`
		} `json:"user"`
	}
	require.NoError(t, json.Unmarshal(verifyRec.Body.Bytes(), &verifyResp))
	require.NotEmpty(t, verifyResp.SessionToken)
	require.Equal(t, email, verifyResp.User.Email)
}

// TestRequestMagicLinkResponseIdenticalRegardlessOfExistingAccount covers
// AC1 at the HTTP layer: the response body/status for a brand-new address
// and for an address that already has an account are identical.
func TestRequestMagicLinkResponseIdenticalRegardlessOfExistingAccount(t *testing.T) {
	newAuthTestService(t)
	router := routes.NewRouter()

	post := func(email string) (int, []byte) {
		body, err := json.Marshal(map[string]string{"email": email})
		require.NoError(t, err)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/auth/magic-link", bytes.NewReader(body)))
		return rec.Code, rec.Body.Bytes()
	}

	newEmail := uniqueTestEmail(t)
	newStatus, newBody := post(newEmail)

	existingEmail := uniqueTestEmail(t)
	post(existingEmail) // first call creates the account
	existingStatus, existingBody := post(existingEmail)

	require.Equal(t, http.StatusOK, newStatus)
	require.Equal(t, http.StatusOK, existingStatus)
	require.True(t, bytesEqualIgnoringWhitespace(newBody, existingBody), "response body must not reveal account existence")
}

// The AgentDraft API-key sign-in this file used to cover was removed: sign-in
// is passwordless (magic link + passkey) and an API key that authenticates a
// human is a long-lived bearer secret with neither a passkey's phishing
// resistance nor a magic link's expiry. The route's absence is guarded by
// TestNoAPIKeySignInRouteIsRegistered in auth_pure_test.go.

func bytesEqualIgnoringWhitespace(a, b []byte) bool {
	return strings.TrimSpace(string(a)) == strings.TrimSpace(string(b))
}

func TestLogoutRevokesTheBearerSession(t *testing.T) {
	_, mailer := newAuthTestService(t)
	email := uniqueTestEmail(t)

	// Request a magic link, verify it, and obtain a bearer session.
	reqBody, _ := json.Marshal(map[string]string{"email": email})
	req := httptest.NewRequest(http.MethodPost, "/auth/magic-link", bytes.NewReader(reqBody))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	routes.NewRouter().ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)

	verifyBody, _ := json.Marshal(map[string]string{"token": mailer.lastToken(t)})
	vreq := httptest.NewRequest(http.MethodPost, "/auth/verify", bytes.NewReader(verifyBody))
	vreq.Header.Set("Content-Type", "application/json")
	vrec := httptest.NewRecorder()
	routes.NewRouter().ServeHTTP(vrec, vreq)
	require.Equal(t, http.StatusOK, vrec.Code)
	var verified struct {
		SessionToken string `json:"session_token"`
	}
	require.NoError(t, json.Unmarshal(vrec.Body.Bytes(), &verified))
	require.NotEmpty(t, verified.SessionToken)

	// Without logout, the token authenticates /auth/me.
	meReq := httptest.NewRequest(http.MethodGet, "/auth/me", nil)
	meReq.Header.Set("Authorization", "Bearer "+verified.SessionToken)
	meRec := httptest.NewRecorder()
	routes.NewRouter().ServeHTTP(meRec, meReq)
	require.Equal(t, http.StatusOK, meRec.Code)

	// Logout returns 204 and the same token can no longer authenticate.
	logoutReq := httptest.NewRequest(http.MethodPost, "/auth/logout", nil)
	logoutReq.Header.Set("Authorization", "Bearer "+verified.SessionToken)
	logoutRec := httptest.NewRecorder()
	routes.NewRouter().ServeHTTP(logoutRec, logoutReq)
	require.Equal(t, http.StatusNoContent, logoutRec.Code)

	afterReq := httptest.NewRequest(http.MethodGet, "/auth/me", nil)
	afterReq.Header.Set("Authorization", "Bearer "+verified.SessionToken)
	afterRec := httptest.NewRecorder()
	routes.NewRouter().ServeHTTP(afterRec, afterReq)
	require.Equal(t, http.StatusUnauthorized, afterRec.Code)
}
