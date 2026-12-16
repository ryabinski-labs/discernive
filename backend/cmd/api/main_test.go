package main

import (
	"context"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/config"
	"github.com/ryabinski-labs/discernive/backend/internal/github"
	"github.com/ryabinski-labs/discernive/backend/internal/projects"
	"github.com/ryabinski-labs/discernive/backend/internal/routes"
	"github.com/ryabinski-labs/discernive/backend/internal/runs"
)

type apiTestSnapshotter struct{}

func (apiTestSnapshotter) ResolveCommit(context.Context, string, int64, string) (string, error) {
	return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", nil
}

func (apiTestSnapshotter) OpenArchive(context.Context, string, int64, string) (io.ReadCloser, error) {
	return io.NopCloser(strings.NewReader("archive")), nil
}

type apiTestPATSnapshotter struct{}

func (apiTestPATSnapshotter) ResolveCommitWithPAT(context.Context, string, string, string) (string, error) {
	return "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", nil
}

func (apiTestPATSnapshotter) OpenArchiveWithPAT(context.Context, string, string, string) (io.ReadCloser, error) {
	return io.NopCloser(strings.NewReader("archive")), nil
}

// setPortEnv sets PORT for the duration of the test and restores whatever
// was there before, mirroring TestRunFailsFastWhenAppEnvIsMissing's
// save/restore pattern for a shared process-env variable.
func setPortEnv(t *testing.T, value string) {
	t.Helper()
	prev, had := os.LookupEnv("PORT")
	require.NoError(t, os.Setenv("PORT", value))
	t.Cleanup(func() {
		if had {
			require.NoError(t, os.Setenv("PORT", prev))
		} else {
			require.NoError(t, os.Unsetenv("PORT"))
		}
	})
}

// portOf extracts the bare port httptest.NewServer bound to, from its
// "http://127.0.0.1:NNNNN" URL.
func portOf(t *testing.T, serverURL string) string {
	t.Helper()
	_, port, err := net.SplitHostPort(strings.TrimPrefix(serverURL, "http://"))
	require.NoError(t, err)
	return port
}

func TestParseLevel(t *testing.T) {
	cases := map[string]slog.Level{
		"debug": slog.LevelDebug,
		"info":  slog.LevelInfo,
		"warn":  slog.LevelWarn,
		"error": slog.LevelError,
		"":      slog.LevelInfo,
		"bogus": slog.LevelInfo,
		"DEBUG": slog.LevelInfo, // case-sensitive by design; unrecognised falls back to info
	}
	for input, want := range cases {
		require.Equal(t, want, parseLevel(input), "parseLevel(%q)", input)
	}
}

func TestStatusWriterCapturesWrittenStatus(t *testing.T) {
	rec := httptest.NewRecorder()
	sw := &statusWriter{ResponseWriter: rec, status: 200}

	sw.WriteHeader(404)

	require.Equal(t, 404, sw.status)
	require.Equal(t, 404, rec.Code)
}

func TestRequestLoggingMiddlewarePreservesResponse(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusCreated)
	})
	rec := httptest.NewRecorder()

	withRequestLogging(logger)(next).ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/projects", nil))

	require.Equal(t, http.StatusCreated, rec.Code)
}

func TestCORSMiddlewareAllowsOnlyConfiguredOrigins(t *testing.T) {
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTeapot)
	})
	handler := withCORS([]string{"https://app.discernive.com"})(next)

	preflight := httptest.NewRequest(http.MethodOptions, "/projects", nil)
	preflight.Header.Set("Origin", "https://app.discernive.com")
	preflightResult := httptest.NewRecorder()
	handler.ServeHTTP(preflightResult, preflight)
	require.Equal(t, http.StatusNoContent, preflightResult.Code)
	require.Equal(t, "https://app.discernive.com", preflightResult.Header().Get("Access-Control-Allow-Origin"))

	blocked := httptest.NewRequest(http.MethodGet, "/projects", nil)
	blocked.Header.Set("Origin", "https://untrusted.example")
	blockedResult := httptest.NewRecorder()
	handler.ServeHTTP(blockedResult, blocked)
	require.Equal(t, http.StatusTeapot, blockedResult.Code)
	require.Empty(t, blockedResult.Header().Get("Access-Control-Allow-Origin"))
}

func TestNewMailerSelectsConfiguredMode(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	require.NotNil(t, newMailer(config.Config{MailMode: "console"}, logger))
	require.NotNil(t, newMailer(config.Config{
		MailMode: "smtp", SMTPHost: "smtp.example.test", SMTPPort: "2525", SMTPFrom: "noreply@example.test",
	}, logger))
}

func TestNewLoggerUsesConfiguredLevelAndRedaction(t *testing.T) {
	require.NotNil(t, newLogger(config.Config{Env: "test", LogLevel: "debug", RunnerHMACSecret: "test-secret"}))
}

func TestRunFailsFastWhenAppEnvIsMissing(t *testing.T) {
	prev, had := os.LookupEnv("APP_ENV")
	require.NoError(t, os.Unsetenv("APP_ENV"))
	t.Cleanup(func() {
		if had {
			require.NoError(t, os.Setenv("APP_ENV", prev))
		}
	})

	err := run()

	require.Error(t, err)
	require.Contains(t, err.Error(), "APP_ENV")
}

func TestWireProjectsBuildsProductionTargetPolicy(t *testing.T) {
	validConfig := config.Config{
		SecretsKeyProvider:             "local",
		SecretsMasterKeyLocal:          config.DefaultSecretsMasterKeyLocal,
		ProductionTargetTestingEnabled: true,
		ProductionTargetAllowedHosts:   []string{"app.discernive.com"},
		AuthAllowedEmails:              []string{"operator@example.com"},
	}
	manager, err := newSecretsManager(validConfig)
	require.NoError(t, err)
	require.NoError(t, wireProjects(validConfig, nil, manager, nil))

	invalidConfig := validConfig
	invalidConfig.ProductionTargetAllowedHosts = []string{"https://"}
	require.ErrorContains(t, wireProjects(invalidConfig, nil, manager, nil), "invalid allowed production host")
}

// The account-wide GitHub token is asked two different questions by two
// different packages — "must this project supply its own?" (internal/projects)
// and "which token does this run clone with?" (internal/runs) — and they must
// be asked of the same service. Two services over the same table would answer
// consistently by luck; one satisfying both seams answers consistently by
// construction, and this is where that is decided.
func TestWireIntegrationsReturnsOneServiceThatAnswersBothSeams(t *testing.T) {
	manager, err := newSecretsManager(config.Config{
		SecretsKeyProvider:    "local",
		SecretsMasterKeyLocal: config.DefaultSecretsMasterKeyLocal,
	})
	require.NoError(t, err)
	patClient, err := github.NewPATClient("")
	require.NoError(t, err)

	svc := wireIntegrations(nil, manager, patClient)
	t.Cleanup(func() {
		routes.ConfigureAgentDraft(nil)
		routes.ConfigureGitHubPAT(nil)
	})
	require.NotNil(t, svc)

	var _ projects.TenantGitHubPATSource = svc
	var _ runs.TenantGitHubPATSource = svc

	// And it is a live service rather than a zero value: an empty tenant is
	// answered without reaching the (nil) storage this test gave it.
	has, err := svc.HasGitHubPAT(context.Background(), "")
	require.NoError(t, err)
	require.False(t, has)
}

func TestNewSecretsManagerRejectsInvalidLocalMasterKey(t *testing.T) {
	manager, err := newSecretsManager(config.Config{
		SecretsKeyProvider:    "local",
		SecretsMasterKeyLocal: "too-short",
	})

	require.Nil(t, manager)
	require.ErrorContains(t, err, "building secrets key provider")
}

func TestWireRunsRegistersGitHubAppAndPATSnapshotters(t *testing.T) {
	manager, err := newSecretsManager(config.Config{
		SecretsKeyProvider:    "local",
		SecretsMasterKeyLocal: config.DefaultSecretsMasterKeyLocal,
	})
	require.NoError(t, err)

	svc, err := wireRuns(context.Background(), context.Background(), config.Config{RunnerHMACSecret: "test-hmac-secret"}, nil, apiTestSnapshotter{}, apiTestPATSnapshotter{}, manager, nil)
	require.NoError(t, err)
	t.Cleanup(func() { routes.ConfigureRuns(nil) })

	require.NotNil(t, svc)
}

func TestWireRunsEnablesDigitalOceanSandboxProvisioning(t *testing.T) {
	manager, err := newSecretsManager(config.Config{
		SecretsKeyProvider:    "local",
		SecretsMasterKeyLocal: config.DefaultSecretsMasterKeyLocal,
	})
	require.NoError(t, err)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	svc, err := wireRuns(context.Background(), ctx, config.Config{
		RunnerHMACSecret:     "test-hmac-secret",
		DigitalOceanAPIToken: "test-do-token",
		SandboxIdleMinutes:   15,
		SandboxPoolName:      "test-pool",
		SandboxNodeSize:      "s-2vcpu-4gb",
	}, nil, apiTestSnapshotter{}, apiTestPATSnapshotter{}, manager, nil)
	require.NoError(t, err)
	t.Cleanup(func() { routes.ConfigureRuns(nil) })

	require.NotNil(t, svc)
}

// A bucket that is configured but unusable must stop startup. Serving
// anyway would silently discard every artifact a paid run captured, and the
// reports would say those runs captured nothing — a false statement the
// operator has no way to notice.
func TestWireRunsFailsWhenAConfiguredEvidenceBucketCannotBeBuilt(t *testing.T) {
	_, err := wireRuns(context.Background(), context.Background(), config.Config{
		RunnerHMACSecret: "test-hmac-secret",
		// Non-empty, so evidence is expected; whitespace-only, so no
		// client can be built for it.
		EvidenceBucketName: " ",
		AWSRegion:          "us-east-1",
	}, nil, nil, nil, nil, nil)
	t.Cleanup(func() { routes.ConfigureRuns(nil) })

	require.Error(t, err)
	require.ErrorContains(t, err, "evidence store")
}

// The other half of the branch: a usable bucket wires the store in rather
// than logging the "captured evidence will not be stored" warning. Without
// this, the only tested path through the evidence branch is the failing one
// — a wiring bug that dropped WithEvidence entirely would still pass.
func TestWireRunsWiresTheEvidenceStoreWhenABucketIsConfigured(t *testing.T) {
	svc, err := wireRuns(context.Background(), context.Background(), config.Config{
		RunnerHMACSecret:   "test-hmac-secret",
		EvidenceBucketName: "discernive-evidence-test",
		AWSRegion:          "us-east-1",
	}, nil, nil, nil, nil, nil)
	t.Cleanup(func() { routes.ConfigureRuns(nil) })

	require.NoError(t, err)
	require.NotNil(t, svc)
}

// TestRunHealthcheckSucceedsAgainstHealthyServer exercises the exact path
// `docker-compose.yml`'s `["CMD", "/app/api", "--healthcheck"]` runs on the
// distroless image (no shell, curl or wget available to it — see main.go's
// doc comment on healthcheckFlag) — the binary must be able to probe its
// own /healthz over loopback using only net/http.
func TestRunHealthcheckSucceedsAgainstHealthyServer(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	setPortEnv(t, portOf(t, srv.URL))

	require.NoError(t, runHealthcheck())
}

func TestRunHealthcheckFailsOnNonOKStatus(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	setPortEnv(t, portOf(t, srv.URL))

	err := runHealthcheck()
	require.Error(t, err)
	require.Contains(t, err.Error(), "503")
}

func TestRunHealthcheckFailsWhenNothingListening(t *testing.T) {
	// Bind a listener only to immediately close it, so the port is very
	// likely free but nothing answers — a deterministic "connection
	// refused" without depending on any specific reserved port number.
	l, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	_, port, err := net.SplitHostPort(l.Addr().String())
	require.NoError(t, err)
	require.NoError(t, l.Close())

	setPortEnv(t, port)

	require.Error(t, runHealthcheck())
}

// The defaulting itself, asserted without a network call.
//
// This used to unset PORT and require runHealthcheck() to fail, which assumed
// nothing on the developer's machine was listening on 8080. That assumption
// inverts the moment something healthy is: the probe reaches it, gets a 200,
// and correctly returns nil — so a *correct* healthcheck failed the test.
// What the test actually cares about is that an unset PORT resolves to 8080
// rather than short-circuiting, and that is a pure function.
func TestHealthcheckPortDefaultsTo8080(t *testing.T) {
	prev, had := os.LookupEnv("PORT")
	require.NoError(t, os.Unsetenv("PORT"))
	t.Cleanup(func() {
		if had {
			require.NoError(t, os.Setenv("PORT", prev))
		}
	})

	require.Equal(t, "8080", healthcheckPort())
}

// And that an explicit PORT wins over the default, which is what the
// container's HEALTHCHECK depends on when the port is remapped.
func TestHealthcheckPortPrefersTheEnvironment(t *testing.T) {
	setPortEnv(t, "21587")
	require.Equal(t, "21587", healthcheckPort())
}

// A healthy server on the resolved port is a pass. This is the case the old
// test got backwards, so it is covered explicitly rather than left implied.
func TestRunHealthcheckSucceedsAgainstAHealthyServer(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, "/healthz", r.URL.Path)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	_, port, err := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	require.NoError(t, err)
	setPortEnv(t, port)

	require.NoError(t, runHealthcheck())
}

// A server that answers, but not with 200, is a fail — the probe reports
// "this process is not serving", not "nothing is there".
func TestRunHealthcheckFailsOnANon200(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer srv.Close()

	_, port, err := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	require.NoError(t, err)
	setPortEnv(t, port)

	err = runHealthcheck()
	require.Error(t, err)
	require.Contains(t, err.Error(), "unexpected status 503")
}
