package auth

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

func TestBearerToken(t *testing.T) {
	cases := []struct {
		name      string
		header    string
		wantToken string
		wantOK    bool
	}{
		{"valid bearer token", "Bearer abc123", "abc123", true},
		{"missing header", "", "", false},
		{"wrong scheme", "Basic abc123", "", false},
		{"empty token after prefix", "Bearer ", "", false},
		{"whitespace-only token after prefix", "Bearer    ", "", false},
		{"extra whitespace around token is trimmed", "Bearer   abc123  ", "abc123", true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/", nil)
			if c.header != "" {
				req.Header.Set("Authorization", c.header)
			}
			token, ok := BearerToken(req)
			require.Equal(t, c.wantOK, ok)
			require.Equal(t, c.wantToken, token)
		})
	}
}

func TestUserFromContext_AbsentReturnsFalse(t *testing.T) {
	_, ok := UserFromContext(context.Background())
	require.False(t, ok)
}

func TestUserFromContext_PresentAfterRequireSessionRoundTrip(t *testing.T) {
	u := db.User{UserID: "user-1", Email: "user@example.test"}
	ctx := context.WithValue(context.Background(), userContextKey, u)
	got, ok := UserFromContext(ctx)
	require.True(t, ok)
	require.Equal(t, u, got)
}

func TestRequireSession_MissingHeaderNeverReachesNextOrAuthenticate(t *testing.T) {
	nextCalled := false
	next := http.HandlerFunc(func(http.ResponseWriter, *http.Request) { nextCalled = true })

	var gotErr error
	writeUnauthorized := func(_ http.ResponseWriter, err error) { gotErr = err }

	handler := RequireSession(&Service{}, writeUnauthorized)(next)
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	require.False(t, nextCalled)
	require.Error(t, gotErr)
}
