package auth_test

import (
	"context"
	"net"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/dbtest"
)

// defaultTestEndpoint matches docker-compose.yml's dynamodb-local port
// mapping and backend/internal/db's own test default — `make up` brings up
// exactly this endpoint.
const defaultTestEndpoint = "http://localhost:21584"

// newTestDBClient mirrors internal/db's own newTestClient: it skips (not
// fails) the calling test when DynamoDB Local isn't reachable, per
// docs/CONVENTIONS.md's testing section.
func newTestDBClient(t *testing.T) *db.Client {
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
	if err != nil {
		t.Fatalf("newTestDBClient: building client: %v", err)
	}

	if err := c.EnsureTable(ctx); err != nil {
		t.Skipf("SKIP: DynamoDB Local not available at %s (start it with `make up`, or set DYNAMODB_ENDPOINT): %v", endpoint, err)
	}

	return c
}
