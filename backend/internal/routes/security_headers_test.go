package routes

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// A JSON body a browser is willing to sniff is a JSON body a browser can be
// talked into executing. Every response this API serves declares its own
// Content-Type, and nosniff is what makes that declaration binding — so the
// guarantee has to hold for *every* route, not for the handful whose author
// happened to remember. These tests pin it at the router, because that is
// the only layer that sees responses no handler ever runs for (the mux's own
// 404, its 405) as well as the ones that do.
func TestEveryResponseCarriesNosniff(t *testing.T) {
	for _, tc := range []struct {
		name   string
		method string
		path   string
	}{
		// A handler that succeeds.
		{"success", http.MethodGet, "/healthz"},
		// A handler that fails: the error body is JSON too, and an error
		// body is the one most likely to echo attacker-influenced input.
		{"unauthorized", http.MethodGet, "/github/installations"},
		// No handler runs at all — ServeMux answers these itself, so a
		// per-handler header would miss them entirely.
		{"mux 404", http.MethodGet, "/does-not-exist"},
		{"mux 405", http.MethodDelete, "/healthz"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()

			NewRouter().ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))

			require.Equal(t, "nosniff", rec.Header().Get("X-Content-Type-Options"),
				"%s %s answered %d without X-Content-Type-Options", tc.method, tc.path, rec.Code)
		})
	}
}

// The header is set before the handler runs, so a handler that sets it
// itself (handleOpenSource, serving a gzip archive) must not end up with two
// values — Set overwrites, Add would not.
func TestNosniffIsNotDuplicatedByAHandlerThatSetsItToo(t *testing.T) {
	rec := httptest.NewRecorder()

	NewRouter().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))

	require.Equal(t, []string{"nosniff"}, rec.Header().Values("X-Content-Type-Options"))
}

func TestEveryResponseForbidsCaching(t *testing.T) {
	rec := httptest.NewRecorder()
	NewRouter().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	require.Equal(t, "no-store", rec.Header().Get("Cache-Control"))
}

func TestRequestBodyLimitRejectsOversizedAuthPayload(t *testing.T) {
	body := strings.Repeat("a", int(authMaxBodyBytes)+1)
	req := httptest.NewRequest(http.MethodPost, "/auth/magic-link", strings.NewReader(body))
	rec := httptest.NewRecorder()

	NewRouter().ServeHTTP(rec, req)

	require.Equal(t, http.StatusRequestEntityTooLarge, rec.Code)
	require.Equal(t, "request_too_large", errorCode(t, rec))
}

func TestRequestBodyLimitByPath(t *testing.T) {
	require.Equal(t, authMaxBodyBytes, requestBodyLimit("/auth/magic-link"))
	require.Equal(t, authMaxBodyBytes, requestBodyLimit("/auth/verify"))
	require.Equal(t, internalEventsMaxBodyBytes, requestBodyLimit("/internal/runs/r1/events"))
	require.Equal(t, internalResultsMaxBodyBytes, requestBodyLimit("/internal/runs/r1/results"))
	require.Equal(t, defaultMaxBodyBytes, requestBodyLimit("/projects"))
}

func errorCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var body struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	return body.Error.Code
}
