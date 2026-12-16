package db

import (
	"testing"

	"github.com/stretchr/testify/require"
)

// Ping backs GET /readyz. It must succeed against a healthy table using only
// permissions the service's IAM role already grants.
//
// The first version of this used DescribeTable, which needs
// `dynamodb:DescribeTable` — a permission the production role does not have
// and does not need for anything else. Every new API replica then failed
// readiness with 503 and the rollout stalled. Reading a key that cannot
// exist keeps the check on the data plane the application actually uses.
func TestPing_SucceedsAgainstAHealthyTable(t *testing.T) {
	c := newTestClient(t)

	require.NoError(t, c.Ping(testCtx(t)))
}

func TestPing_FailsWhenTheTableIsMissing(t *testing.T) {
	c := newTestClient(t)
	missing := &Client{ddb: c.ddb, tableName: c.tableName + "-does-not-exist"}

	require.Error(t, missing.Ping(testCtx(t)))
}
