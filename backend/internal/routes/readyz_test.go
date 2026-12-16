package routes_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/routes"
)

type stubChecker struct{ err error }

func (s stubChecker) Ping(context.Context) error { return s.err }

func getReadyz(t *testing.T) (int, map[string]any) {
	t.Helper()
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	resp, err := srv.Client().Get(srv.URL + "/readyz")
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()

	var body map[string]any
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&body))
	return resp.StatusCode, body
}

func TestReadyz_ReportsReadyWhenEveryDependencyAnswers(t *testing.T) {
	t.Cleanup(func() { routes.ConfigureReadiness(nil) })
	routes.ConfigureReadiness(map[string]routes.ReadinessChecker{"dynamodb": stubChecker{}})

	status, body := getReadyz(t)

	require.Equal(t, http.StatusOK, status)
	require.Equal(t, "ready", body["status"])
	require.Equal(t, map[string]any{"dynamodb": "ok"}, body["checks"])
}

// A replica that cannot reach its table must be pulled out of the Service.
// Pointing readiness at /healthz (which checks nothing) left such a replica
// receiving traffic and let a broken rollout report success.
func TestReadyz_ReportsUnavailableAndNamesTheFailedDependency(t *testing.T) {
	t.Cleanup(func() { routes.ConfigureReadiness(nil) })
	routes.ConfigureReadiness(map[string]routes.ReadinessChecker{
		"dynamodb": stubChecker{err: errors.New("table testing-platform is not ACTIVE")},
	})

	status, body := getReadyz(t)

	require.Equal(t, http.StatusServiceUnavailable, status)
	require.Equal(t, "not_ready", body["status"])
	checks, ok := body["checks"].(map[string]any)
	require.True(t, ok)
	require.Contains(t, checks["dynamodb"], "not ACTIVE")
}

// kubelet reads the response body and throws it away, so the body alone
// does not tell an operator anything. Debugging the pod that got stuck at
// 0/1 during this rollout meant inferring the cause from an IAM policy,
// because the only place the reason existed was a response nobody kept.
func TestReadyz_LogsWhichDependencyFailedAndWhy(t *testing.T) {
	t.Cleanup(func() { routes.ConfigureReadiness(nil) })
	routes.ConfigureReadiness(map[string]routes.ReadinessChecker{
		"dynamodb": stubChecker{err: errors.New("AccessDeniedException: dynamodb:DescribeTable")},
	})

	var logged bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logged, &slog.HandlerOptions{Level: slog.LevelWarn})))
	t.Cleanup(func() { slog.SetDefault(previous) })

	status, _ := getReadyz(t)

	require.Equal(t, http.StatusServiceUnavailable, status)
	require.Contains(t, logged.String(), "dynamodb")
	require.Contains(t, logged.String(), "AccessDeniedException")
}

// Liveness must stay dependency-free: a process that is up but cannot reach
// DynamoDB should be taken out of rotation, not restarted.
func TestHealthz_StaysGreenWhenReadinessIsFailing(t *testing.T) {
	t.Cleanup(func() { routes.ConfigureReadiness(nil) })
	routes.ConfigureReadiness(map[string]routes.ReadinessChecker{"dynamodb": stubChecker{err: errors.New("down")}})

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	resp, err := srv.Client().Get(srv.URL + "/healthz")
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()

	require.Equal(t, http.StatusOK, resp.StatusCode)
}
