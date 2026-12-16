package monitor

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestAPIUnreadyCheck_DoesNotFireBelowThreshold(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer srv.Close()

	check := NewAPIUnreadyCheck(srv.URL, WithUnreadyThreshold(3))

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Empty(t, alerts, "one failed probe is below the threshold of 3")
}

func TestAPIUnreadyCheck_FiresAtThreshold(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"status":"not_ready","reason":"dynamodb unreachable"}`))
	}))
	defer srv.Close()

	check := NewAPIUnreadyCheck(srv.URL, WithUnreadyThreshold(2))

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Empty(t, alerts)

	alerts, err = check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Len(t, alerts, 1)
	require.Equal(t, AlertAPIUnready, alerts[0].ID)
	require.Contains(t, alerts[0].Detail, "dynamodb unreachable")
}

// TestAPIUnreadyCheck_RecoveryResetsTheStreak is why the count is
// consecutive and not cumulative: a flap that fails once, recovers, then
// fails once more must not silently cross a threshold of 2 on its second
// unrelated failure.
func TestAPIUnreadyCheck_RecoveryResetsTheStreak(t *testing.T) {
	var fail atomic.Bool
	fail.Store(true)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if fail.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	check := NewAPIUnreadyCheck(srv.URL, WithUnreadyThreshold(2))

	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Empty(t, alerts)

	fail.Store(false)
	alerts, err = check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Empty(t, alerts, "a successful probe must reset the streak")

	fail.Store(true)
	alerts, err = check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Empty(t, alerts, "streak restarted, so this is only failure 1 of 2")
}

func TestAPIUnreadyCheck_UnreachableCountsAsFailure(t *testing.T) {
	// A server that immediately closes the connection stands in for "the
	// API is not there at all" — a stronger failure than a 503, and one
	// the check must treat the same way, not require a valid HTTP
	// response to notice.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hj, ok := w.(http.Hijacker)
		require.True(t, ok)
		conn, _, err := hj.Hijack()
		require.NoError(t, err)
		_ = conn.Close()
	}))
	url := srv.URL
	srv.Close() // closed before use: guarantees "unreachable", not just "hijacked".
	_ = url

	check := NewAPIUnreadyCheck(url, WithUnreadyThreshold(1))
	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Len(t, alerts, 1)
}

func TestAPIUnreadyCheck_IDIsAPIUnready(t *testing.T) {
	require.Equal(t, AlertAPIUnready, NewAPIUnreadyCheck("http://example.invalid").ID())
}

func TestAPIUnreadyCheck_WithProbeClientOverridesTransport(t *testing.T) {
	client := &http.Client{Timeout: DefaultProbeTimeout}
	check := NewAPIUnreadyCheck("http://example.invalid", WithProbeClient(client), WithUnreadyThreshold(1))
	alerts, err := check.Evaluate(context.Background(), base)
	require.NoError(t, err)
	require.Len(t, alerts, 1, "example.invalid must not resolve, so the overridden client still fails the probe")
}
