package db

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// These tests exercise each Put method's required-field validation, which
// runs before any network call (see each method's early return). They need
// no live DynamoDB Local, so — unlike the rest of this package's tests —
// they always run under `make test-go`, live or not.
func newValidationClient(t *testing.T) *Client {
	t.Helper()
	c, err := NewClient(context.Background(), Config{Endpoint: "http://127.0.0.1:1"})
	require.NoError(t, err)
	return c
}

func TestPutTenant_RequiresTenantID(t *testing.T) {
	c := newValidationClient(t)
	err := c.PutTenant(context.Background(), Tenant{})
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}

func TestPutProject_RequiresTenantAndProjectID(t *testing.T) {
	c := newValidationClient(t)
	require.ErrorIs(t, c.PutProject(context.Background(), Project{}), apperr.ErrInvalidInput)
	require.ErrorIs(t, c.PutProject(context.Background(), Project{TenantID: "t1"}), apperr.ErrInvalidInput)
}

func TestPutCapability_RequiresProjectAndCapabilityKey(t *testing.T) {
	c := newValidationClient(t)
	require.ErrorIs(t, c.PutCapability(context.Background(), Capability{}), apperr.ErrInvalidInput)
}

func TestPutRun_RequiresProjectRunEnqueuedAtAndStatus(t *testing.T) {
	c := newValidationClient(t)
	require.ErrorIs(t, c.PutRun(context.Background(), Run{}), apperr.ErrInvalidInput)
	require.ErrorIs(t, c.PutRun(context.Background(), Run{
		ProjectID: "p1", RunID: "r1", EnqueuedAt: "2026-08-01T00:00:00Z",
	}), apperr.ErrInvalidInput) // missing Status
}

func TestPutRunCapabilityResult_RequiresRunProjectCapabilityAndTimestamp(t *testing.T) {
	c := newValidationClient(t)
	require.ErrorIs(t, c.PutRunCapabilityResult(context.Background(), RunCapabilityResult{}), apperr.ErrInvalidInput)
}

func TestPutFinding_RequiresProjectAndFingerprint(t *testing.T) {
	c := newValidationClient(t)
	require.ErrorIs(t, c.PutFinding(context.Background(), Finding{}), apperr.ErrInvalidInput)
}

func TestPutRunEvent_RequiresRunID(t *testing.T) {
	c := newValidationClient(t)
	require.ErrorIs(t, c.PutRunEvent(context.Background(), RunEvent{}), apperr.ErrInvalidInput)
}

func TestPutEvidence_RequiresRunAndEvidenceID(t *testing.T) {
	c := newValidationClient(t)
	require.ErrorIs(t, c.PutEvidence(context.Background(), Evidence{}), apperr.ErrInvalidInput)
}

func TestUpdateRunStatus_RequiresStatus(t *testing.T) {
	c := newValidationClient(t)
	err := c.UpdateRunStatus(context.Background(), "p1", "2026-08-01T00:00:00Z", "r1", "")
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
}
