package db

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/ryabinski-labs/discernive/backend/internal/dbtest"
)

// defaultTestEndpoint matches docker-compose.yml's dynamodb-local port
// mapping and scripts/create-tables.sh's own default — `make up` brings up
// exactly this endpoint.
const defaultTestEndpoint = "http://localhost:21584"

// newTestClient returns a Client wired to DynamoDB Local and ensures the
// §8.5 table (with GSI1 and GSI2) exists there. If DynamoDB Local is not
// reachable — the common case for a plain `go test ./...` without `make up`
// first — it skips the calling test with a clear, actionable message rather
// than failing, per docs/CONVENTIONS.md's testing section.
//
// The endpoint is read from DYNAMODB_ENDPOINT, defaulting to
// defaultTestEndpoint. The table is dbtest.TableName() — deliberately
// different from DefaultTableName/docker-compose.yml's TABLE_NAME default,
// so this stays hermetic against a live `docker compose up` (whose
// long-lived `runner` service continuously polls and claims the
// production-named table) even when both point at the same DynamoDB Local
// endpoint. See internal/dbtest's doc comment.
func newTestClient(t *testing.T) *Client {
	t.Helper()

	endpoint := os.Getenv("DYNAMODB_ENDPOINT")
	if endpoint == "" {
		endpoint = defaultTestEndpoint
	}

	// A plain TCP dial fails in milliseconds when nothing is listening; the
	// AWS SDK's own retry policy would instead spend several seconds
	// retrying a connection-refused DescribeTable across every single test.
	// Skip fast here so the whole suite degrades gracefully in under a
	// second when DynamoDB Local isn't up, per docs/CONVENTIONS.md.
	if host := hostPort(t, endpoint); host != "" {
		conn, err := net.DialTimeout("tcp", host, 750*time.Millisecond)
		if err != nil {
			t.Skipf("SKIP: DynamoDB Local not available at %s (start it with `make up`, or set DYNAMODB_ENDPOINT): %v", endpoint, err)
		}
		_ = conn.Close()
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	c, err := NewClient(ctx, Config{
		TableName:       dbtest.TableName(),
		Region:          "us-east-1",
		Endpoint:        endpoint,
		AccessKeyID:     "local",
		SecretAccessKey: "local",
	})
	if err != nil {
		t.Fatalf("newTestClient: building client: %v", err)
	}

	if err := c.EnsureTable(ctx); err != nil {
		t.Skipf("SKIP: DynamoDB Local not available at %s (start it with `make up`, or set DYNAMODB_ENDPOINT): %v", endpoint, err)
	}

	return c
}

// uniqueSuffix returns a short random hex string so concurrent test runs
// against a long-lived DynamoDB Local instance (it isn't reset between
// `go test` invocations unless the container itself is restarted) never
// collide on entity ids — every test builds its own tenant/project/run ids
// from this rather than a fixed literal.
func uniqueSuffix(t *testing.T) string {
	t.Helper()
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		t.Fatalf("uniqueSuffix: %v", err)
	}
	return hex.EncodeToString(b)
}

// testCtx returns a context bounded generously for a single DynamoDB Local
// call — long enough that it never flakes locally, short enough that a
// genuinely hung call still fails the test instead of the suite.
func testCtx(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	return ctx
}

func fmtID(prefix string, t *testing.T) string {
	return fmt.Sprintf("%s-%s", prefix, uniqueSuffix(t))
}

// hostPort extracts the host:port a net.Dial can use from an http(s)
// endpoint URL. Returns "" (skipping the fast pre-check) if endpoint isn't
// a parseable URL with a host — EnsureTable's own error handling still
// covers that case correctly, just without the speedup.
func hostPort(t *testing.T, endpoint string) string {
	t.Helper()
	u, err := url.Parse(endpoint)
	if err != nil || u.Host == "" {
		return ""
	}
	return u.Host
}
