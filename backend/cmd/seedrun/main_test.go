package main

import (
	"context"
	"net"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/dbtest"
)

// defaultTestEndpoint matches docker-compose.yml's dynamodb-local port
// mapping — `make up` (or `docker compose up`) brings up exactly this
// endpoint. Overridable via DYNAMODB_ENDPOINT for a non-default local setup.
const defaultTestEndpoint = "http://localhost:21584"

// newTestClient mirrors internal/db's own test helper (unexported there,
// so duplicated rather than imported): skips fast, with a clear message,
// when DynamoDB Local isn't reachable, per docs/CONVENTIONS.md's testing
// section — this package has no other way to exercise EnsureTable/EnqueueRun
// end to end.
func newTestClient(t *testing.T) *db.Client {
	t.Helper()

	endpoint := os.Getenv("DYNAMODB_ENDPOINT")
	if endpoint == "" {
		endpoint = defaultTestEndpoint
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

	c, err := db.NewClient(ctx, db.Config{
		TableName:       dbtest.TableName(),
		Region:          "us-east-1",
		Endpoint:        endpoint,
		AccessKeyID:     "local",
		SecretAccessKey: "local",
	})
	require.NoError(t, err)

	if err := c.EnsureTable(ctx); err != nil {
		t.Skipf("SKIP: DynamoDB Local not available at %s: %v", endpoint, err)
	}
	return c
}

func testCtx(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	return ctx
}

// TestRun_HappyPathIsIdempotent exercises run() itself end to end — the
// only path that wasn't previously covered directly (ensureDemoRunRunning
// and getenvDefault were already tested, but never through run()'s own env
// var resolution and client construction). Uses dbtest.TableName() (via
// TABLE_NAME) so this never touches the production-named table a
// concurrently-running `docker compose up`'s dispatcher might be polling.
func TestRun_HappyPathIsIdempotent(t *testing.T) {
	endpoint := os.Getenv("DYNAMODB_ENDPOINT")
	if endpoint == "" {
		endpoint = defaultTestEndpoint
	}
	if u, err := url.Parse(endpoint); err == nil && u.Host != "" {
		conn, dialErr := net.DialTimeout("tcp", u.Host, 750*time.Millisecond)
		if dialErr != nil {
			t.Skipf("SKIP: DynamoDB Local not available at %s: %v", endpoint, dialErr)
		}
		_ = conn.Close()
	}

	suffix := dbtest.TableName()
	t.Setenv("DYNAMODB_ENDPOINT", endpoint)
	t.Setenv("TABLE_NAME", suffix)
	t.Setenv("SEED_PROJECT_ID", "seedrun-test-project-"+suffix)
	t.Setenv("SEED_RUN_ID", "seedrun-test-run-"+suffix)
	t.Setenv("SEED_TENANT_ID", "seedrun-test-tenant")
	t.Setenv("SEED_ENQUEUED_AT", "2026-01-01T00:00:00Z")

	require.NoError(t, run())
	// A second invocation against the same (now-running) demo run must
	// still succeed — ensureDemoRunRunning's whole point is surviving a
	// repeated `docker compose up` against a live instance.
	require.NoError(t, run())
}

func TestRun_MissingEndpointIsAnError(t *testing.T) {
	t.Setenv("DYNAMODB_ENDPOINT", "")
	require.Error(t, run())
}

func TestGetenvDefault(t *testing.T) {
	t.Setenv("SEEDRUN_TEST_VAR", "")
	require.Equal(t, "fallback", getenvDefault("SEEDRUN_TEST_VAR", "fallback"))

	t.Setenv("SEEDRUN_TEST_VAR", "explicit")
	require.Equal(t, "explicit", getenvDefault("SEEDRUN_TEST_VAR", "fallback"))
}

func TestEnsureDemoRunRunningCreatesAndClaimsANewRun(t *testing.T) {
	client := newTestClient(t)
	ctx := testCtx(t)

	projectID := "seedrun-test-project-" + t.Name()
	runID := "seedrun-test-run-" + t.Name()

	require.NoError(t, ensureDemoRunRunning(ctx, client, "default", projectID, runID, defaultEnqueuedAt))

	run, err := client.GetRun(ctx, projectID, defaultEnqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusRunning, run.Status)

	// GetRunByID must also resolve it — this is the exact lookup path
	// runs.Service.IngestEvent uses (backend/internal/runs/service.go), and
	// the whole point of using db.Client.EnqueueRun instead of a hand-built
	// item (like scripts/seed-dynamo.sh's fixture) is that the RunIndex
	// side-item this depends on is written automatically.
	byID, err := client.GetRunByID(ctx, runID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusRunning, byID.Status)
}

func TestEnsureDemoRunRunningIsIdempotent(t *testing.T) {
	client := newTestClient(t)
	ctx := testCtx(t)

	projectID := "seedrun-test-project-idem-" + t.Name()
	runID := "seedrun-test-run-idem-" + t.Name()

	require.NoError(t, ensureDemoRunRunning(ctx, client, "default", projectID, runID, defaultEnqueuedAt))
	// Re-running against the same (already-running) demo run must not
	// error — this is exactly what a second `docker compose up` against an
	// already-live dynamodb-local container exercises.
	require.NoError(t, ensureDemoRunRunning(ctx, client, "default", projectID, runID, defaultEnqueuedAt))

	run, err := client.GetRun(ctx, projectID, defaultEnqueuedAt, runID)
	require.NoError(t, err)
	require.Equal(t, db.RunStatusRunning, run.Status)
}
