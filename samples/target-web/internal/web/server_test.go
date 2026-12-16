package web_test

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/samples/target-web/internal/web"
)

func newTestServer(t *testing.T) *httptest.Server {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(web.NewServer(logger, ""))
	t.Cleanup(srv.Close)
	return srv
}

// newClient returns an http.Client with its own cookie jar, so tests can
// exercise cookie-session auth the way a browser would. Not shared across
// tests.
func newClient(t *testing.T) *http.Client {
	t.Helper()
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	return &http.Client{Jar: jar}
}

func doRequest(t *testing.T, client *http.Client, srv *httptest.Server, method, path string, headers map[string]string, body any) *http.Response {
	t.Helper()
	var reader io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		require.NoError(t, err)
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, srv.URL+path, reader)
	require.NoError(t, err)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	require.NoError(t, err)
	t.Cleanup(func() { resp.Body.Close() })
	return resp
}

func decodeJSON(t *testing.T, resp *http.Response, out any) {
	t.Helper()
	require.NoError(t, json.NewDecoder(resp.Body).Decode(out))
}

// signupAndLogin creates a fresh account (unique per call) and returns an
// authenticated client plus the account's email.
func signupAndLogin(t *testing.T, srv *httptest.Server, emailLocalPart string) (*http.Client, string) {
	t.Helper()
	client := newClient(t)
	email := emailLocalPart + "@example.com"
	resp := doRequest(t, client, srv, http.MethodPost, "/api/auth/signup", nil, map[string]any{
		"email":    email,
		"name":     "Test User",
		"password": "correct-horse-battery-staple",
	})
	require.Equal(t, http.StatusCreated, resp.StatusCode)
	return client, email
}

// -----------------------------------------------------------------------
// Baseline: health, auth gating.
// -----------------------------------------------------------------------

func TestHealthDoesNotRequireAuth(t *testing.T) {
	srv := newTestServer(t)
	client := newClient(t)
	resp := doRequest(t, client, srv, http.MethodGet, "/healthz", nil, nil)
	require.Equal(t, http.StatusOK, resp.StatusCode)
}

func TestProtectedRouteRejectsMissingSession(t *testing.T) {
	srv := newTestServer(t)
	client := newClient(t)
	resp := doRequest(t, client, srv, http.MethodGet, "/api/profile", nil, nil)
	require.Equal(t, http.StatusUnauthorized, resp.StatusCode)

	var body map[string]any
	decodeJSON(t, resp, &body)
	errObj, ok := body["error"].(map[string]any)
	require.True(t, ok, "unauthorized response must use the object error envelope")
	require.Equal(t, "unauthorized", errObj["code"])
}

func TestSignupLoginProfileLifecycle(t *testing.T) {
	srv := newTestServer(t)
	client, email := signupAndLogin(t, srv, "alice")

	profile := doRequest(t, client, srv, http.MethodGet, "/api/profile", nil, nil)
	require.Equal(t, http.StatusOK, profile.StatusCode)
	var user struct {
		Email string `json:"email"`
		Name  string `json:"name"`
	}
	decodeJSON(t, profile, &user)
	require.Equal(t, email, user.Email)
	require.Equal(t, "Test User", user.Name)

	updated := doRequest(t, client, srv, http.MethodPut, "/api/profile", nil, map[string]any{"name": "Alice A.", "bio": "hi"})
	require.Equal(t, http.StatusOK, updated.StatusCode)
	var updatedUser struct {
		Name string `json:"name"`
		Bio  string `json:"bio"`
	}
	decodeJSON(t, updated, &updatedUser)
	require.Equal(t, "Alice A.", updatedUser.Name)
	require.Equal(t, "hi", updatedUser.Bio)
}

func TestLoginRejectsWrongPassword(t *testing.T) {
	srv := newTestServer(t)
	client := newClient(t)
	resp := doRequest(t, client, srv, http.MethodPost, "/api/auth/login", nil, map[string]any{
		"email":    web.SampleUserEmail,
		"password": "totally-wrong",
	})
	require.Equal(t, http.StatusUnauthorized, resp.StatusCode)
}

func TestSeededDemoUserCanLogIn(t *testing.T) {
	srv := newTestServer(t)
	client := newClient(t)
	resp := doRequest(t, client, srv, http.MethodPost, "/api/auth/login", nil, map[string]any{
		"email":    web.SampleUserEmail,
		"password": web.SampleUserPassword,
	})
	require.Equal(t, http.StatusOK, resp.StatusCode)
}

// -----------------------------------------------------------------------
// Defect: session not invalidated on logout.
// -----------------------------------------------------------------------

func TestLogoutDoesNotInvalidateServerSideSession(t *testing.T) {
	srv := newTestServer(t)

	// A client with no cookie jar, so the session token is under this
	// test's direct control — the same position a leaked/logged cookie
	// value would put an attacker in.
	rawClient := &http.Client{}
	signup := doRequest(t, rawClient, srv, http.MethodPost, "/api/auth/signup", nil, map[string]any{
		"email": "bob@example.com", "name": "Bob", "password": "correct-horse-battery-staple",
	})
	require.Equal(t, http.StatusCreated, signup.StatusCode)
	var sessionCookie string
	for _, c := range signup.Cookies() {
		if c.Name == "twsid" {
			sessionCookie = c.Value
		}
	}
	require.NotEmpty(t, sessionCookie, "signup must set a twsid session cookie")

	logoutReq, err := http.NewRequest(http.MethodPost, srv.URL+"/api/auth/logout", nil)
	require.NoError(t, err)
	logoutReq.AddCookie(&http.Cookie{Name: "twsid", Value: sessionCookie})
	logoutResp, err := rawClient.Do(logoutReq)
	require.NoError(t, err)
	logoutResp.Body.Close()
	require.Equal(t, http.StatusOK, logoutResp.StatusCode)

	// Replay the exact pre-logout cookie value against a protected route.
	profileReq, err := http.NewRequest(http.MethodGet, srv.URL+"/api/profile", nil)
	require.NoError(t, err)
	profileReq.AddCookie(&http.Cookie{Name: "twsid", Value: sessionCookie})
	replayed, err := rawClient.Do(profileReq)
	require.NoError(t, err)
	defer replayed.Body.Close()
	require.Equal(t, http.StatusOK, replayed.StatusCode,
		"planted defect: the pre-logout session token should be rejected after logout but the server never deletes it")
}

// -----------------------------------------------------------------------
// Defect: reusable password-reset token.
// -----------------------------------------------------------------------

func TestPasswordResetTokenIsReusable(t *testing.T) {
	srv := newTestServer(t)
	client := newClient(t)

	signup := doRequest(t, client, srv, http.MethodPost, "/api/auth/signup", nil, map[string]any{
		"email": "carol@example.com", "name": "Carol", "password": "initial-password-1",
	})
	require.Equal(t, http.StatusCreated, signup.StatusCode)

	reqReset := doRequest(t, client, srv, http.MethodPost, "/api/auth/password-reset/request", nil, map[string]any{
		"email": "carol@example.com",
	})
	require.Equal(t, http.StatusOK, reqReset.StatusCode)

	outbox := doRequest(t, client, srv, http.MethodGet, "/api/dev/outbox", nil, nil)
	require.Equal(t, http.StatusOK, outbox.StatusCode)
	var outboxBody struct {
		Emails []struct {
			To   string `json:"to"`
			Body string `json:"body"`
		} `json:"emails"`
	}
	decodeJSON(t, outbox, &outboxBody)
	require.NotEmpty(t, outboxBody.Emails)
	token := extractToken(t, outboxBody.Emails[0].Body)

	first := doRequest(t, client, srv, http.MethodPost, "/api/auth/password-reset/confirm", nil, map[string]any{
		"token": token, "new_password": "second-password-1",
	})
	require.Equal(t, http.StatusOK, first.StatusCode)

	// Same token, used again with a different new password. Correct
	// (single-use) behavior: 400 invalid_token. Buggy (current) behavior:
	// 200 — the token still works.
	second := doRequest(t, client, srv, http.MethodPost, "/api/auth/password-reset/confirm", nil, map[string]any{
		"token": token, "new_password": "third-password-1",
	})
	require.Equal(t, http.StatusOK, second.StatusCode,
		"planted defect: a used reset token must still work a second time on the buggy build")

	// Prove it by logging in with the *third* password the replayed token set.
	loginClient := newClient(t)
	login := doRequest(t, loginClient, srv, http.MethodPost, "/api/auth/login", nil, map[string]any{
		"email": "carol@example.com", "password": "third-password-1",
	})
	require.Equal(t, http.StatusOK, login.StatusCode)
}

func extractToken(t *testing.T, body string) string {
	t.Helper()
	const marker = "token="
	idx := strings.Index(body, marker)
	require.GreaterOrEqual(t, idx, 0, "reset email body must contain a token= link")
	rest := body[idx+len(marker):]
	end := strings.IndexAny(rest, " .\n")
	if end < 0 {
		end = len(rest)
	}
	return rest[:end]
}

// -----------------------------------------------------------------------
// Defect: pagination drops the last item.
// -----------------------------------------------------------------------

func TestPaginationDropsLastNoteOnFinalPage(t *testing.T) {
	srv := newTestServer(t)
	client := newClient(t)
	login := doRequest(t, client, srv, http.MethodPost, "/api/auth/login", nil, map[string]any{
		"email": web.SampleUserEmail, "password": web.SampleUserPassword,
	})
	require.Equal(t, http.StatusOK, login.StatusCode)

	page1 := doRequest(t, client, srv, http.MethodGet, "/api/notes?page=1&page_size=5", nil, nil)
	require.Equal(t, http.StatusOK, page1.StatusCode)
	var p1 notesPageT
	decodeJSON(t, page1, &p1)
	require.Equal(t, 8, p1.Meta.TotalCount, "seed data must contain 8 notes")
	require.Equal(t, 2, p1.Meta.TotalPages)
	require.Len(t, p1.Notes, 5)

	page2 := doRequest(t, client, srv, http.MethodGet, "/api/notes?page=2&page_size=5", nil, nil)
	require.Equal(t, http.StatusOK, page2.StatusCode)
	var p2 notesPageT
	decodeJSON(t, page2, &p2)

	// Correct behavior: page 2 of 8 notes at page_size=5 holds the
	// remaining 3. The planted bug drops the last one, leaving 2 — and
	// that note is unreachable on any page.
	require.Len(t, p2.Notes, 2,
		"planted defect: page 2 should hold 3 remaining notes but the off-by-one drops the last one")

	seen := map[string]bool{}
	for _, n := range append(p1.Notes, p2.Notes...) {
		seen[n.ID] = true
	}
	require.Len(t, seen, 7, "one of the 8 seeded notes must be permanently unreachable through pagination")
}

type notesPageT struct {
	Notes []struct {
		ID    string `json:"id"`
		Title string `json:"title"`
	} `json:"notes"`
	Meta struct {
		TotalCount int `json:"total_count"`
		TotalPages int `json:"total_pages"`
	} `json:"meta"`
}

// -----------------------------------------------------------------------
// Defect: 500 on empty title.
// -----------------------------------------------------------------------

func TestCreateNoteWithEmptyTitleReturns500(t *testing.T) {
	srv := newTestServer(t)
	client, _ := signupAndLogin(t, srv, "dave")

	resp := doRequest(t, client, srv, http.MethodPost, "/api/notes", nil, map[string]any{"title": "", "body": "no title here"})
	require.Equal(t, http.StatusInternalServerError, resp.StatusCode,
		"planted defect: empty title should be a 400 but panics into a 500")

	var body map[string]any
	decodeJSON(t, resp, &body)
	errObj, ok := body["error"].(map[string]any)
	require.True(t, ok, "recovered panic must still use the standard object error envelope")
	require.Equal(t, "internal_error", errObj["code"])

	// Process survives.
	health := doRequest(t, client, srv, http.MethodGet, "/healthz", nil, nil)
	require.Equal(t, http.StatusOK, health.StatusCode)
}

// -----------------------------------------------------------------------
// Defect: unhandled unicode crashes note creation.
// -----------------------------------------------------------------------

func TestCreateNoteWithLongUnicodeBodyReturns500(t *testing.T) {
	srv := newTestServer(t)
	client, _ := signupAndLogin(t, srv, "erin")

	// 25 four-byte emoji: 100 bytes, 25 runes. byte-length cap (40) exceeds
	// the actual rune count (25), so runes[:40] panics.
	body := strings.Repeat("\U0001F389", 25)
	resp := doRequest(t, client, srv, http.MethodPost, "/api/notes", nil, map[string]any{"title": "Party", "body": body})
	require.Equal(t, http.StatusInternalServerError, resp.StatusCode,
		"planted defect: a long multi-byte-unicode body panics generating the excerpt")
}

func TestCreateNoteWithShortUnicodeBodySucceeds(t *testing.T) {
	srv := newTestServer(t)
	client, _ := signupAndLogin(t, srv, "frank")

	resp := doRequest(t, client, srv, http.MethodPost, "/api/notes", nil, map[string]any{"title": "こんにちは", "body": "短いノート"})
	require.Equal(t, http.StatusCreated, resp.StatusCode, "a short unicode body must not trip the byte/rune cap")
}

// -----------------------------------------------------------------------
// Regression: a panic inside createNote/updateNote must not deadlock
// store.mu. This was a real bug (not host flakiness): createNote used to
// Lock(), call excerpt()/iconFor() (the empty-title and unicode-body
// planted-defect panics above), then Unlock() with no defer. A panic
// unwound past the Unlock(), leaving store.mu permanently held —
// recoverMiddleware turns the panic into a 500 for that one request, but
// every *subsequent* store-locking request (login, list/get/update/delete
// notes, password reset, profile) then hung forever. /healthz kept
// answering because it never touches store.mu, which is what made the
// symptom look like host/VM flakiness rather than an application bug.
// Fixed in notes.go/auth.go by deferring Unlock() immediately after
// Lock() everywhere a panic can occur inside the critical section.
// -----------------------------------------------------------------------

// assertCompletesQuickly runs fn in a goroutine and fails the test if it
// doesn't return within a generous timeout, so a regression here fails
// this one test deterministically instead of hanging the whole suite.
func assertCompletesQuickly(t *testing.T, fn func()) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		fn()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("request did not complete within 3s — store.mu is likely deadlocked by a prior panic")
	}
}

func TestPanicOnEmptyTitleDoesNotDeadlockStore(t *testing.T) {
	srv := newTestServer(t)
	client, _ := signupAndLogin(t, srv, "grace-empty-title")

	crash := doRequest(t, client, srv, http.MethodPost, "/api/notes", nil, map[string]any{"title": "", "body": "x"})
	require.Equal(t, http.StatusInternalServerError, crash.StatusCode)

	// A second, unrelated store-locking request — on a fresh session, to
	// prove the *global* store.mu was released, not just something
	// session-local — must complete quickly rather than hang.
	assertCompletesQuickly(t, func() {
		other, _ := signupAndLogin(t, srv, "grace-empty-title-2")
		resp := doRequest(t, other, srv, http.MethodGet, "/api/notes", nil, nil)
		require.Equal(t, http.StatusOK, resp.StatusCode)
	})
}

func TestPanicOnUnicodeBodyDoesNotDeadlockStore(t *testing.T) {
	srv := newTestServer(t)
	client, _ := signupAndLogin(t, srv, "grace-unicode")

	body := strings.Repeat("\U0001F389", 25)
	crash := doRequest(t, client, srv, http.MethodPost, "/api/notes", nil, map[string]any{"title": "Party", "body": body})
	require.Equal(t, http.StatusInternalServerError, crash.StatusCode)

	assertCompletesQuickly(t, func() {
		resp := doRequest(t, client, srv, http.MethodGet, "/api/notes", nil, nil)
		require.Equal(t, http.StatusOK, resp.StatusCode)
	})
}

func TestPanicInUpdateNoteDoesNotDeadlockStore(t *testing.T) {
	srv := newTestServer(t)
	client, _ := signupAndLogin(t, srv, "grace-update")

	created := doRequest(t, client, srv, http.MethodPost, "/api/notes", nil, map[string]any{"title": "Fine", "body": "fine"})
	require.Equal(t, http.StatusCreated, created.StatusCode)
	var note struct{ ID string }
	decodeJSON(t, created, &note)

	// Same excerpt()/iconFor() panic as create, triggered via update.
	body := strings.Repeat("\U0001F389", 25)
	crash := doRequest(t, client, srv, http.MethodPut, "/api/notes/"+note.ID, nil, map[string]any{"title": "Party", "body": body})
	require.Equal(t, http.StatusInternalServerError, crash.StatusCode)

	assertCompletesQuickly(t, func() {
		// Login (auth.go, a completely different handler) must also still
		// work — confirms the fix isn't scoped to notes.go alone.
		resp := doRequest(t, client, srv, http.MethodPost, "/api/auth/login", nil, map[string]any{
			"email": "grace-update@example.com", "password": "correct-horse-battery-staple",
		})
		require.Equal(t, http.StatusOK, resp.StatusCode)
	})
}

// -----------------------------------------------------------------------
// Defect: GET /api/notes/{id} returns 200/null instead of 404.
// -----------------------------------------------------------------------

func TestGetMissingNoteReturns200Null(t *testing.T) {
	srv := newTestServer(t)
	client, _ := signupAndLogin(t, srv, "grace")

	resp := doRequest(t, client, srv, http.MethodGet, "/api/notes/note_does_not_exist", nil, nil)
	require.Equal(t, http.StatusOK, resp.StatusCode,
		"planted defect: a missing note should 404 but this build answers 200 with a null body")

	raw, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	require.Equal(t, "null", strings.TrimSpace(string(raw)))
}

// -----------------------------------------------------------------------
// Defect: search fails 1 in 5.
// -----------------------------------------------------------------------

func TestSearchFailsOnEveryFifthCall(t *testing.T) {
	srv := newTestServer(t)
	client, _ := signupAndLogin(t, srv, "henry")

	var failures int
	for i := 0; i < 5; i++ {
		resp := doRequest(t, client, srv, http.MethodGet, "/api/notes/search?q=note", nil, nil)
		if resp.StatusCode == http.StatusInternalServerError {
			failures++
		} else {
			require.Equal(t, http.StatusOK, resp.StatusCode)
		}
	}
	require.Equal(t, 1, failures, "planted defect: exactly the 5th call in any run of 5 must fail with 500")
}

// -----------------------------------------------------------------------
// Happy-path coverage for the rest of the surface.
// -----------------------------------------------------------------------

func TestNoteLifecycle(t *testing.T) {
	srv := newTestServer(t)
	client, _ := signupAndLogin(t, srv, "iris")

	created := doRequest(t, client, srv, http.MethodPost, "/api/notes", nil, map[string]any{"title": "Groceries", "body": "milk, eggs"})
	require.Equal(t, http.StatusCreated, created.StatusCode)
	var note struct {
		ID      string `json:"id"`
		Icon    string `json:"icon"`
		Excerpt string `json:"excerpt"`
	}
	decodeJSON(t, created, &note)
	require.Equal(t, "G", note.Icon)
	require.Equal(t, "milk, eggs", note.Excerpt)

	got := doRequest(t, client, srv, http.MethodGet, "/api/notes/"+note.ID, nil, nil)
	require.Equal(t, http.StatusOK, got.StatusCode)

	updated := doRequest(t, client, srv, http.MethodPut, "/api/notes/"+note.ID, nil, map[string]any{"title": "Groceries v2", "body": "milk, eggs, bread"})
	require.Equal(t, http.StatusOK, updated.StatusCode)

	deleted := doRequest(t, client, srv, http.MethodDelete, "/api/notes/"+note.ID, nil, nil)
	require.Equal(t, http.StatusNoContent, deleted.StatusCode)

	afterDelete := doRequest(t, client, srv, http.MethodGet, "/api/notes/"+note.ID, nil, nil)
	require.Equal(t, http.StatusOK, afterDelete.StatusCode) // the 200/null defect again, on a genuinely-deleted note
}

func TestNotesAreScopedToOwner(t *testing.T) {
	srv := newTestServer(t)
	clientA, _ := signupAndLogin(t, srv, "jill")
	clientB, _ := signupAndLogin(t, srv, "kim")

	created := doRequest(t, clientA, srv, http.MethodPost, "/api/notes", nil, map[string]any{"title": "Private", "body": "secret"})
	require.Equal(t, http.StatusCreated, created.StatusCode)
	var note struct{ ID string }
	decodeJSON(t, created, &note)

	list := doRequest(t, clientB, srv, http.MethodGet, "/api/notes", nil, nil)
	var page notesPageT
	decodeJSON(t, list, &page)
	for _, n := range page.Notes {
		require.NotEqual(t, note.ID, n.ID, "another user's notes must not appear in the list")
	}
}
