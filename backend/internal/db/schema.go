package db

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"
)

// tableCreateTimeout bounds how long EnsureTable waits for a freshly created
// table to become ACTIVE. DynamoDB Local activates near-instantly; this is
// generous headroom, not a tuned production value.
const tableCreateTimeout = 30 * time.Second

// GSI1Name and GSI2Name are the index names §8.5 assigns to the capability
// history and run queue access patterns respectively. scripts/create-tables.sh
// must create exactly these two indexes with exactly these names.
const (
	GSI1Name = "GSI1"
	GSI2Name = "GSI2"
)

// Attribute names for the table's primary key and both GSIs. Exported so
// scripts and operational tooling can refer to the same names this package
// uses, without duplicating the literals.
const (
	AttrPK     = "PK"
	AttrSK     = "SK"
	AttrGSI1PK = "GSI1PK"
	AttrGSI1SK = "GSI1SK"
	AttrGSI2PK = "GSI2PK"
	AttrGSI2SK = "GSI2SK"
)

// CreateTableInput builds the §8.5 single-table schema as a
// dynamodb.CreateTableInput: one table, PK/SK primary key, GSI1 and GSI2 as
// documented in package doc, all with ALL projections (every access pattern
// this package serves needs the full item, not a sparse projection) and
// on-demand billing (correct for both DynamoDB Local and the bursty,
// unpredictable-volume run workload this table serves).
//
// scripts/create-tables.sh creates the identical schema via the AWS CLI —
// the two must be kept in sync; this function is also what
// backend/internal/db's own tests use to provision DynamoDB Local, so a
// schema drift between the script and this package fails tests immediately.
func CreateTableInput(tableName string) *dynamodb.CreateTableInput {
	return &dynamodb.CreateTableInput{
		TableName:   aws.String(tableName),
		BillingMode: types.BillingModePayPerRequest,
		AttributeDefinitions: []types.AttributeDefinition{
			{AttributeName: aws.String(AttrPK), AttributeType: types.ScalarAttributeTypeS},
			{AttributeName: aws.String(AttrSK), AttributeType: types.ScalarAttributeTypeS},
			{AttributeName: aws.String(AttrGSI1PK), AttributeType: types.ScalarAttributeTypeS},
			{AttributeName: aws.String(AttrGSI1SK), AttributeType: types.ScalarAttributeTypeS},
			{AttributeName: aws.String(AttrGSI2PK), AttributeType: types.ScalarAttributeTypeS},
			{AttributeName: aws.String(AttrGSI2SK), AttributeType: types.ScalarAttributeTypeS},
		},
		KeySchema: []types.KeySchemaElement{
			{AttributeName: aws.String(AttrPK), KeyType: types.KeyTypeHash},
			{AttributeName: aws.String(AttrSK), KeyType: types.KeyTypeRange},
		},
		GlobalSecondaryIndexes: []types.GlobalSecondaryIndex{
			{
				IndexName: aws.String(GSI1Name),
				KeySchema: []types.KeySchemaElement{
					{AttributeName: aws.String(AttrGSI1PK), KeyType: types.KeyTypeHash},
					{AttributeName: aws.String(AttrGSI1SK), KeyType: types.KeyTypeRange},
				},
				Projection: &types.Projection{ProjectionType: types.ProjectionTypeAll},
			},
			{
				IndexName: aws.String(GSI2Name),
				KeySchema: []types.KeySchemaElement{
					{AttributeName: aws.String(AttrGSI2PK), KeyType: types.KeyTypeHash},
					{AttributeName: aws.String(AttrGSI2SK), KeyType: types.KeyTypeRange},
				},
				Projection: &types.Projection{ProjectionType: types.ProjectionTypeAll},
			},
		},
	}
}

// EnsureTable creates the single table (with GSI1 and GSI2) against the
// endpoint c is configured for, unless it already exists. It is idempotent
// — safe to call at the top of a test suite or a local dev bootstrap. It is
// not used in deployed environments, where the table is provisioned by
// infra/terraform.
func (c *Client) EnsureTable(ctx context.Context) error {
	_, err := c.ddb.DescribeTable(ctx, &dynamodb.DescribeTableInput{TableName: aws.String(c.tableName)})
	if err == nil {
		return nil
	}

	var notFound *types.ResourceNotFoundException
	if !errors.As(err, &notFound) {
		return fmt.Errorf("db: describing table %s: %w", c.tableName, err)
	}

	if _, err := c.ddb.CreateTable(ctx, CreateTableInput(c.tableName)); err != nil {
		return fmt.Errorf("db: creating table %s: %w", c.tableName, err)
	}

	waiter := dynamodb.NewTableExistsWaiter(c.ddb)
	if err := waiter.Wait(ctx, &dynamodb.DescribeTableInput{TableName: aws.String(c.tableName)}, tableCreateTimeout); err != nil {
		return fmt.Errorf("db: waiting for table %s to become active: %w", c.tableName, err)
	}

	return nil
}
