// Command seedrun is a docker-compose-only bootstrap step. It ensures the
// single DynamoDB table (with GSI1/GSI2) exists and that one demo run is
// present and already in "running" status, so the runner container's
// `heartbeat` command (runner/src/cli/commands/heartbeat-command.ts) has a
// real run to post a signed event against the moment it starts.
//
// Why this exists instead of reusing scripts/create-tables.sh +
// scripts/seed-dynamo.sh directly in the init container: those write raw
// DynamoDB items by hand and would have to reverse-engineer the exact
// internal/db item shape (including the RunIndex side-item GetRunByID
// depends on — see internal/db/run.go) to seed a run the runs API can
// actually resolve by bare id. This command calls the real
// internal/db.Client methods the API server itself uses, so it can never
// drift from that schema.
//
// Not part of any deployed environment — infra/terraform provisions the
// real table, and there is no equivalent "demo run" bootstrap outside local
// dev. docker-compose.yml is the only caller.
package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

// startupTimeout bounds building the DynamoDB client, ensuring the table
// exists and seeding the demo run — generous headroom for DynamoDB Local on
// a cold `docker compose up`, short enough that a genuinely unreachable
// database fails the init container instead of hanging it (and, with it,
// every service depends_on: service_completed_successfully gates on it).
const startupTimeout = 30 * time.Second

// Defaults mirror the values docker-compose.yml passes explicitly — see
// .env.example. Defined here too so `go run ./cmd/seedrun` works standalone
// against a locally-forwarded DynamoDB Local without any env vars set
// beyond DYNAMODB_ENDPOINT.
const (
	defaultTableName  = db.DefaultTableName
	defaultProjectID  = "compose-smoke-project"
	defaultRunID      = "compose-smoke-run"
	defaultTenantID   = "default"
	defaultEnqueuedAt = "2026-01-01T00:00:00Z"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "seedrun: fatal:", err)
		os.Exit(1)
	}
}

func run() error {
	ctx, cancel := context.WithTimeout(context.Background(), startupTimeout)
	defer cancel()

	endpoint := os.Getenv("DYNAMODB_ENDPOINT")
	if endpoint == "" {
		return fmt.Errorf("seedrun: DYNAMODB_ENDPOINT is required")
	}

	projectID := getenvDefault("SEED_PROJECT_ID", defaultProjectID)
	runID := getenvDefault("SEED_RUN_ID", defaultRunID)
	tenantID := getenvDefault("SEED_TENANT_ID", defaultTenantID)
	enqueuedAt := getenvDefault("SEED_ENQUEUED_AT", defaultEnqueuedAt)

	client, err := db.NewClient(ctx, db.Config{
		TableName:       getenvDefault("TABLE_NAME", defaultTableName),
		Region:          getenvDefault("AWS_REGION", "us-east-1"),
		Endpoint:        endpoint,
		AccessKeyID:     getenvDefault("AWS_ACCESS_KEY_ID", "local"),
		SecretAccessKey: getenvDefault("AWS_SECRET_ACCESS_KEY", "local"),
	})
	if err != nil {
		return fmt.Errorf("seedrun: building dynamodb client: %w", err)
	}

	if err := client.EnsureTable(ctx); err != nil {
		return fmt.Errorf("seedrun: ensuring table: %w", err)
	}
	fmt.Printf("seedrun: table %q is ACTIVE with GSI1 and GSI2\n", client.TableName())

	if err := ensureDemoRunRunning(ctx, client, tenantID, projectID, runID, enqueuedAt); err != nil {
		return fmt.Errorf("seedrun: %w", err)
	}
	return nil
}

// ensureDemoRunRunning is idempotent across repeated `docker compose up`
// invocations against the same (in-memory, so normally short-lived)
// DynamoDB Local instance: enqueuing an already-enqueued run reports
// apperr.ErrConflict (see db.Client.EnqueueRun), which is treated as
// "already there" rather than a failure, and claiming an already-running
// run is skipped rather than attempted.
func ensureDemoRunRunning(ctx context.Context, client *db.Client, tenantID, projectID, runID, enqueuedAt string) error {
	err := client.EnqueueRun(ctx, db.Run{
		TenantID:   tenantID,
		ProjectID:  projectID,
		RunID:      runID,
		EnqueuedAt: enqueuedAt,
	})
	switch {
	case err == nil:
		fmt.Printf("seedrun: enqueued demo run project=%s run_id=%s\n", projectID, runID)
	case errors.Is(err, apperr.ErrConflict):
		fmt.Printf("seedrun: demo run project=%s run_id=%s already enqueued — leaving it as-is\n", projectID, runID)
	default:
		return fmt.Errorf("enqueuing demo run: %w", err)
	}

	current, err := client.GetRun(ctx, projectID, enqueuedAt, runID)
	if err != nil {
		return fmt.Errorf("reading demo run back: %w", err)
	}

	if current.Status != db.RunStatusQueued {
		fmt.Printf("seedrun: demo run project=%s run_id=%s already %s — nothing to claim\n", projectID, runID, current.Status)
		return nil
	}

	if _, err := client.ClaimRun(ctx, projectID, enqueuedAt, runID); err != nil {
		if errors.Is(err, apperr.ErrConflict) {
			// Raced with something else that claimed it between the read
			// above and this call — the run is running either way.
			fmt.Printf("seedrun: demo run project=%s run_id=%s was claimed concurrently — treating as running\n", projectID, runID)
			return nil
		}
		return fmt.Errorf("claiming demo run: %w", err)
	}
	fmt.Printf("seedrun: demo run project=%s run_id=%s is now running\n", projectID, runID)
	return nil
}

func getenvDefault(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}
