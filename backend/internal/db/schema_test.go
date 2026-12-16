package db

import (
	"testing"

	"github.com/stretchr/testify/require"
)

// CreateTableInput's schema is what scripts/create-tables.sh must also
// produce (see that script's header comment) — this test pins its shape so
// a drift between the two is caught in Go, not discovered against a live
// table. Needs no live DynamoDB Local: CreateTableInput does no I/O.
func TestCreateTableInput_Schema(t *testing.T) {
	input := CreateTableInput("my-table")

	require.Equal(t, "my-table", *input.TableName)
	require.Equal(t, "PAY_PER_REQUEST", string(input.BillingMode))

	require.Len(t, input.KeySchema, 2)
	require.Equal(t, "PK", *input.KeySchema[0].AttributeName)
	require.Equal(t, "HASH", string(input.KeySchema[0].KeyType))
	require.Equal(t, "SK", *input.KeySchema[1].AttributeName)
	require.Equal(t, "RANGE", string(input.KeySchema[1].KeyType))

	require.Len(t, input.GlobalSecondaryIndexes, 2)

	gsi1 := input.GlobalSecondaryIndexes[0]
	require.Equal(t, "GSI1", *gsi1.IndexName)
	require.Equal(t, "GSI1PK", *gsi1.KeySchema[0].AttributeName)
	require.Equal(t, "HASH", string(gsi1.KeySchema[0].KeyType))
	require.Equal(t, "GSI1SK", *gsi1.KeySchema[1].AttributeName)
	require.Equal(t, "RANGE", string(gsi1.KeySchema[1].KeyType))
	require.Equal(t, "ALL", string(gsi1.Projection.ProjectionType))

	gsi2 := input.GlobalSecondaryIndexes[1]
	require.Equal(t, "GSI2", *gsi2.IndexName)
	require.Equal(t, "GSI2PK", *gsi2.KeySchema[0].AttributeName)
	require.Equal(t, "HASH", string(gsi2.KeySchema[0].KeyType))
	require.Equal(t, "GSI2SK", *gsi2.KeySchema[1].AttributeName)
	require.Equal(t, "RANGE", string(gsi2.KeySchema[1].KeyType))
	require.Equal(t, "ALL", string(gsi2.Projection.ProjectionType))

	names := map[string]bool{}
	for _, ad := range input.AttributeDefinitions {
		names[*ad.AttributeName] = true
		require.Equal(t, "S", string(ad.AttributeType))
	}
	require.Equal(t, map[string]bool{
		"PK": true, "SK": true, "GSI1PK": true, "GSI1SK": true, "GSI2PK": true, "GSI2SK": true,
	}, names)
}
