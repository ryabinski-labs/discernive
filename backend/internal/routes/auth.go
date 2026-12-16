package routes

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/auth"
)

// authService is the auth.Service every handler in this file calls into.
// Configure sets it once at process startup, before NewRouter is served —
// see cmd/api/main.go. It is a package-level var (rather than a
// constructor parameter threaded through Register) because Register's
// signature is fixed by the self-registering-route pattern documented in
// router.go: a route's handler is a plain http.HandlerFunc, not a method
// with extra dependencies. Tests call Configure directly with a Service
// built against DynamoDB Local and a fake/console mailer.
var authService *auth.Service

// Configure wires this file's handlers to a concrete auth.Service. Call it
// once, after building the service, before the process starts serving
// requests (cmd/api's run() does this before ListenAndServe; a test does it
// in TestMain or at the top of each test).
func Configure(svc *auth.Service) {
	authService = svc
}

func init() {
	Register(http.MethodPost, "/auth/magic-link", handleRequestMagicLink)
	// /auth/request is registered as an alias of the same handler: the
	// task spec names the endpoint "/auth/magic-link", docs/PRD.md §8.6
	// names it "/auth/request-link" — both resolve to the identical
	// handler and identical behavior rather than betting on one naming.
	Register(http.MethodPost, "/auth/request", handleRequestMagicLink)
	Register(http.MethodPost, "/auth/request-link", handleRequestMagicLink)

	// Verify is reachable by both methods against the same handler: GET
	// because the emailed link itself is a plain URL a browser navigates
	// to on click (token in the query string, per
	// docs/adr/0005-console-mailer-bypasses-redaction.md); POST because an
	// API/SPA caller that already extracted the token sends it in a JSON
	// body instead, off any URL a server access log might retain longer
	// than a query string.
	Register(http.MethodGet, "/auth/verify", handleVerifyMagicLink)
	Register(http.MethodPost, "/auth/verify", handleVerifyMagicLink)

	// GET /auth/me is wrapped in requireSession on every request rather
	// than once at init() time: init() runs at package load, before
	// Configure has been called, so a middleware built from authService
	// here would close over a permanently-nil Service. requireSession
	// reads the package var fresh per request instead.
	Register(http.MethodGet, "/auth/me", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleMe)(w, r)
	})
	Register(http.MethodPost, "/auth/logout", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleLogout)(w, r)
	})
}

// errAuthNotConfigured guards every handler in this file against being
// served before Configure ran — a startup-ordering bug should fail loud as
// a 500 with a clear cause, never a nil-pointer panic deep in a handler.
var errAuthNotConfigured = errors.New("routes: auth.Configure was never called")

// requireSession wraps next with auth.RequireSession, using the
// currently-configured authService and this package's WriteError as the
// 401 writer. If authService is nil (Configure was never called), it
// writes the same 500 every other handler in this file does rather than
// building middleware around a nil Service.
func requireSession(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if authService == nil {
			WriteError(w, errAuthNotConfigured)
			return
		}
		auth.RequireSession(authService, WriteError)(next).ServeHTTP(w, r)
	}
}

// invalidInput reports a request whose body could not be read or decoded.
// Used across the handlers in this package; never reveals anything about
// account existence (AC1 concerns *valid* input only).
//
// `reason` is for the log line, not the requester — every caller passes
// something like "decoding request body", which describes what this process
// was doing rather than what the sender got wrong. The requester gets the
// fixed sentence instead, and a caller with something genuinely specific to
// say should attach its own apperr.WithMessage rather than widening this.
func invalidInput(reason string) error {
	return fmt.Errorf("routes: %s: %w", reason,
		apperr.WithMessage(apperr.ErrInvalidInput, "That request body could not be read."))
}

type magicLinkRequest struct {
	Email string `json:"email"`
}

type magicLinkResponse struct {
	Message string `json:"message"`
}

// handleRequestMagicLink implements POST /auth/magic-link (AC1): it always
// returns the identical 200 response, whether or not the address is
// already registered, so account existence can never be enumerated by
// watching this endpoint.
func handleRequestMagicLink(w http.ResponseWriter, r *http.Request) {
	if authService == nil {
		WriteError(w, errAuthNotConfigured)
		return
	}

	var body magicLinkRequest
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		WriteError(w, invalidInput("decoding request body"))
		return
	}

	if err := authService.RequestMagicLink(r.Context(), body.Email); err != nil {
		WriteError(w, err)
		return
	}

	writeJSON(w, http.StatusOK, magicLinkResponse{
		Message: "If an account exists for this address, a sign-in link has been sent.",
	})
}

type verifyRequest struct {
	Token string `json:"token"`
}

type verifyResponse struct {
	SessionToken string `json:"session_token"`
	User         any    `json:"user"`
}

// handleVerifyMagicLink implements POST/GET /auth/verify (AC2): it redeems
// a single-use, TTL-bounded magic-link token and, on success, returns a
// fresh opaque bearer session token. A token that was already consumed, is
// expired, or never existed maps to 401 via apperr.ErrUnauthorized — this
// handler never distinguishes those cases in its response.
//
// The emailed magic-link URL is built against APP_BASE_URL, which is the
// FRONTEND's origin (see config.Config.AppBaseURL) — so in the normal flow
// a human clicking that link never reaches this handler at all; the Vue
// app's own VerifyPage.vue loads and POSTs the token here itself (Accept:
// application/json, per frontend/src/api/client.ts). This handler's GET
// path exists for whatever still lands here directly — a stale bookmark, a
// proxy that races ahead of an APP_BASE_URL fix, a mail client's link
// preview, whatever. When that happens with a browser (Accept: text/html),
// serving it the raw JSON envelope would show a signed-out human a wall of
// `{"error":...}` or, worse, a bare session token sitting in the page body.
// So a GET browser navigation is 302-redirected to the frontend's own
// /auth/verify?token=... unconditionally, token untouched and unverified —
// deliberately not calling VerifyMagicLink here, since that would consume
// this single-use token on a mere page load and strand the frontend's
// subsequent POST with an already-used error even though nothing invalid
// ever happened. This also means an expired/already-used token still just
// redirects (AC4): the frontend's own POST is what discovers and reports
// that failure, via the same ErrorBanner it already renders for any other
// verify failure — never this backend's JSON.
func handleVerifyMagicLink(w http.ResponseWriter, r *http.Request) {
	if authService == nil {
		WriteError(w, errAuthNotConfigured)
		return
	}

	token := r.URL.Query().Get("token")
	if r.Method == http.MethodPost {
		var body verifyRequest
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			WriteError(w, invalidInput("decoding request body"))
			return
		}
		if body.Token != "" {
			token = body.Token
		}
	}

	if r.Method == http.MethodGet && isBrowserNavigation(r) {
		redirectURL := authService.LinkBaseURL() + "/auth/verify?token=" + url.QueryEscape(token)
		http.Redirect(w, r, redirectURL, http.StatusFound)
		return
	}

	user, sessionToken, err := authService.VerifyMagicLink(r.Context(), token)
	if err != nil {
		WriteError(w, err)
		return
	}

	writeJSON(w, http.StatusOK, verifyResponse{SessionToken: sessionToken, User: user})
}

// isBrowserNavigation reports whether r looks like a human's browser
// navigating to a URL (clicking the emailed link, or pasting it into the
// address bar) rather than an API/XHR caller. frontend/src/api/client.ts's
// request() always sends an explicit "Accept: application/json" (see that
// file); a browser's top-level navigation sends an Accept list that leads
// with "text/html" (e.g. "text/html,application/xhtml+xml,..."). Go's
// stdlib has no content-negotiation helper for this, so it's a direct
// substring check rather than a dependency for one header.
func isBrowserNavigation(r *http.Request) bool {
	return strings.Contains(r.Header.Get("Accept"), "text/html")
}

// handleMe implements GET /auth/me (AC3): it returns the user
// requireSession authenticated for this request. requireSession guarantees
// a user is always present in context by the time this runs — anything
// else never reaches here.
func handleMe(w http.ResponseWriter, r *http.Request) {
	user, ok := auth.UserFromContext(r.Context())
	if !ok {
		WriteError(w, fmt.Errorf("routes: handleMe: %w", errAuthNotConfigured))
		return
	}
	writeJSON(w, http.StatusOK, user)
}

// handleLogout revokes the caller's bearer session server-side and answers
// 204. RequireSession has already proved the token is valid; the token is
// then hashed and its session row deleted so a copied token cannot be used
// after sign-out.
func handleLogout(w http.ResponseWriter, r *http.Request) {
	if authService == nil {
		WriteError(w, errAuthNotConfigured)
		return
	}
	token, ok := auth.BearerToken(r)
	if !ok {
		WriteError(w, fmt.Errorf("routes: handleLogout: %w", apperr.ErrUnauthorized))
		return
	}
	if err := authService.Logout(r.Context(), token); err != nil {
		WriteError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
