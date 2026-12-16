package capabilities_test

// Direct, DB-backed tests of capabilities.Service — the read/write path
// backing GET/POST /projects/{id}/capabilities and the {capId}-addressed
// routes, exercised here without internal/routes/internal/auth so
// coverage attributes to package capabilities itself under Go's default
// per-package `go test ./...` accounting (mirrors internal/reports'
// service_test.go).

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/capabilities"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/dbtest"
	"github.com/ryabinski-labs/discernive/backend/internal/models"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
)

const defaultTestEndpoint = "http://localhost:21584"

func randHex(t *testing.T) string {
	t.Helper()
	b := make([]byte, 6)
	_, err := rand.Read(b)
	require.NoError(t, err)
	return hex.EncodeToString(b)
}

type testStack struct {
	dbClient *db.Client
	svc      *capabilities.Service
	capRepo  *repository.CapabilityRepository
}

func newTestStack(t *testing.T) *testStack {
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
		TableName: dbtest.TableName(), Region: "us-east-1", Endpoint: endpoint,
		AccessKeyID: "local", SecretAccessKey: "local",
	})
	require.NoError(t, err)
	if err := c.EnsureTable(ctx); err != nil {
		t.Skipf("SKIP: DynamoDB Local not available at %s: %v", endpoint, err)
	}

	capRepo := repository.NewCapabilityRepository(c)
	projectRepo := repository.NewProjectRepository(c)
	svc, err := capabilities.NewService(capRepo, projectRepo)
	require.NoError(t, err)

	return &testStack{dbClient: c, svc: svc, capRepo: capRepo}
}

func (s *testStack) putProject(t *testing.T, tenantID, projectID string) {
	t.Helper()
	require.NoError(t, s.dbClient.PutProject(context.Background(), db.Project{TenantID: tenantID, ProjectID: projectID, Repo: "https://example.test/repo"}))
}

// validCapabilityMapBody builds a request body that validates against
// runner/src/schemas/capability_map.schema.json — mirrors
// internal/routes/capabilities_test.go's helper of the same purpose.
func validCapabilityMapBody(capKey string) []byte {
	body := map[string]any{
		"product_summary": "A task-tracking SaaS.",
		"detected_stack":  map[string]any{},
		"capabilities": []map[string]any{
			{
				"capability_key":      capKey,
				"name":                "Create task",
				"surface":             "api",
				"entry_points":        []string{"POST /api/tasks"},
				"criticality":         "high",
				"intended_behavior":   "POST /api/tasks creates a task.",
				"acceptance_criteria": []string{"A valid POST returns 201."},
				"provenance":          "auto",
				"provenance_actor":    "system",
				"provenance_at":       "2026-08-01T09:00:00Z",
			},
		},
	}
	raw, err := json.Marshal(body)
	if err != nil {
		panic(err)
	}
	return raw
}

func TestGetMap_EmptyProjectReturnsEmptyNotNil(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)
	projectID := "proj-" + randHex(t)
	stack.putProject(t, tenantID, projectID)

	m, err := stack.svc.GetMap(context.Background(), tenantID, projectID)
	require.NoError(t, err)
	require.NotNil(t, m.Capabilities)
	require.Empty(t, m.Capabilities)
}

func TestGetMap_UnknownProjectIsNotFound(t *testing.T) {
	stack := newTestStack(t)
	_, err := stack.svc.GetMap(context.Background(), "tenant-"+randHex(t), "proj-does-not-exist-"+randHex(t))
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

func TestGetMap_CrossTenantProjectIsNotFound(t *testing.T) {
	stack := newTestStack(t)
	ownerTenant := "tenant-owner-" + randHex(t)
	otherTenant := "tenant-other-" + randHex(t)
	projectID := "proj-" + randHex(t)
	stack.putProject(t, ownerTenant, projectID)

	_, err := stack.svc.GetMap(context.Background(), otherTenant, projectID)
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

func TestAcceptMap_HappyPathPersistsAndReturnsMap(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)
	projectID := "proj-" + randHex(t)
	stack.putProject(t, tenantID, projectID)
	capKey := "web:/tasks:create-task-" + randHex(t)

	m, err := stack.svc.AcceptMap(context.Background(), tenantID, projectID, validCapabilityMapBody(capKey))
	require.NoError(t, err)
	require.Len(t, m.Capabilities, 1)
	require.Equal(t, capKey, m.Capabilities[0].CapabilityKey)
	require.Equal(t, capabilities.ID(projectID, capKey), m.Capabilities[0].ID)
	require.Equal(t, 0, m.EditCounts.Added) // provenance "auto" doesn't count toward AC2's user_* buckets

	fetched, err := stack.svc.GetMap(context.Background(), tenantID, projectID)
	require.NoError(t, err)
	require.Len(t, fetched.Capabilities, 1)
}

func TestAcceptMap_RejectsSchemaViolation(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)
	projectID := "proj-" + randHex(t)
	stack.putProject(t, tenantID, projectID)

	_, err := stack.svc.AcceptMap(context.Background(), tenantID, projectID, []byte(`{"capabilities": [{"name": "missing everything else"}]}`))
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

func TestAcceptMap_RejectsMalformedJSON(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)
	projectID := "proj-" + randHex(t)
	stack.putProject(t, tenantID, projectID)

	_, err := stack.svc.AcceptMap(context.Background(), tenantID, projectID, []byte(`not json`))
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

func TestAcceptMap_UnknownProjectIsNotFound(t *testing.T) {
	stack := newTestStack(t)
	_, err := stack.svc.AcceptMap(context.Background(), "tenant-"+randHex(t), "proj-does-not-exist-"+randHex(t), validCapabilityMapBody("web:/x"))
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

func TestUpdateRemoveRestoreHistory_FullLifecycle(t *testing.T) {
	stack := newTestStack(t)
	tenantID := "tenant-" + randHex(t)
	projectID := "proj-" + randHex(t)
	stack.putProject(t, tenantID, projectID)
	capKey := "web:/tasks:update-task-" + randHex(t)

	m, err := stack.svc.AcceptMap(context.Background(), tenantID, projectID, validCapabilityMapBody(capKey))
	require.NoError(t, err)
	capID := m.Capabilities[0].ID

	// --- UpdateCapability ---
	newCriticality := models.CriticalityLow
	updated, err := stack.svc.UpdateCapability(context.Background(), tenantID, capID, "actor-1", capabilities.UpdateInput{Criticality: &newCriticality})
	require.NoError(t, err)
	require.Equal(t, newCriticality, updated.Criticality)

	// --- RemoveCapability requires a reason ---
	_, err = stack.svc.RemoveCapability(context.Background(), tenantID, capID, "actor-1", "")
	require.ErrorIs(t, err, apperr.ErrInvalidInput)

	removed, err := stack.svc.RemoveCapability(context.Background(), tenantID, capID, "actor-1", "no longer needed")
	require.NoError(t, err)
	require.Equal(t, models.ProvenanceUserRemoved, removed.Provenance)

	// Editing a removed capability is a conflict — restore it first.
	_, err = stack.svc.UpdateCapability(context.Background(), tenantID, capID, "actor-1", capabilities.UpdateInput{Criticality: &newCriticality})
	require.ErrorIs(t, err, apperr.ErrConflict)

	// --- RestoreCapability ---
	restored, err := stack.svc.RestoreCapability(context.Background(), tenantID, capID, "actor-1")
	require.NoError(t, err)
	require.NotEqual(t, models.ProvenanceUserRemoved, restored.Provenance)

	// --- History: newest first, at least Accept + Update + Remove + Restore ---
	history, err := stack.svc.History(context.Background(), tenantID, capID)
	require.NoError(t, err)
	require.GreaterOrEqual(t, len(history), 3)
}

func TestResolve_MalformedOrCrossTenantCapIDIsNotFound(t *testing.T) {
	stack := newTestStack(t)
	ownerTenant := "tenant-owner-" + randHex(t)
	otherTenant := "tenant-other-" + randHex(t)
	projectID := "proj-" + randHex(t)
	stack.putProject(t, ownerTenant, projectID)
	capKey := "web:/x:normalized-name-" + randHex(t)
	m, err := stack.svc.AcceptMap(context.Background(), ownerTenant, projectID, validCapabilityMapBody(capKey))
	require.NoError(t, err)
	capID := m.Capabilities[0].ID

	_, err = stack.svc.UpdateCapability(context.Background(), otherTenant, capID, "actor", capabilities.UpdateInput{})
	require.ErrorIs(t, err, apperr.ErrNotFound)

	_, err = stack.svc.UpdateCapability(context.Background(), ownerTenant, "not-a-valid-id", "actor", capabilities.UpdateInput{})
	require.ErrorIs(t, err, apperr.ErrNotFound)
}
