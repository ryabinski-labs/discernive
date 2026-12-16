package db

import (
	"context"
	"fmt"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"
)

// DefaultTableName is the single table this package reads and writes when
// Config.TableName is left empty. scripts/create-tables.sh defaults to the
// same name — the two must be kept in sync.
const DefaultTableName = "testing-platform"

// Config configures Client's connection to DynamoDB. Zero-value fields fall
// back to AWS SDK default credential/region resolution, which is correct in
// deployed environments; local development sets Endpoint (and, since
// DynamoDB Local ignores credentials but the SDK still requires the shape of
// some, AccessKeyID/SecretAccessKey to any non-empty string).
type Config struct {
	// TableName is the single table to read and write. Defaults to
	// DefaultTableName.
	TableName string

	// Region is the AWS region. Defaults to the SDK's standard resolution
	// (environment, shared config, IMDS). Local development should still
	// set one — DynamoDB Local requires a region to be present even though
	// it ignores its value.
	Region string

	// Endpoint overrides the DynamoDB endpoint, e.g.
	// "http://localhost:21584" for DynamoDB Local. Empty uses AWS's normal
	// endpoint resolution.
	Endpoint string

	// AccessKeyID and SecretAccessKey set static credentials, used for
	// DynamoDB Local where any non-empty values are accepted. Leave both
	// empty in deployed environments to use the SDK's default credential
	// chain (IAM role).
	AccessKeyID     string
	SecretAccessKey string
}

// Client is the single-table DynamoDB data layer. It is the only type in
// this codebase that wraps *dynamodb.Client — see package doc.
type Client struct {
	ddb       *dynamodb.Client
	tableName string
}

// NewClient builds a Client from cfg. It performs no network I/O; the
// DynamoDB Local table itself is created out of band by
// scripts/create-tables.sh (or, in tests, ensureTable).
func NewClient(ctx context.Context, cfg Config) (*Client, error) {
	optFns := []func(*awsconfig.LoadOptions) error{}
	if cfg.Region != "" {
		optFns = append(optFns, awsconfig.WithRegion(cfg.Region))
	}
	if cfg.AccessKeyID != "" || cfg.SecretAccessKey != "" {
		optFns = append(optFns, awsconfig.WithCredentialsProvider(
			credentials.NewStaticCredentialsProvider(cfg.AccessKeyID, cfg.SecretAccessKey, ""),
		))
	}

	awsCfg, err := awsconfig.LoadDefaultConfig(ctx, optFns...)
	if err != nil {
		return nil, fmt.Errorf("db: loading AWS config: %w", err)
	}

	ddb := dynamodb.NewFromConfig(awsCfg, func(o *dynamodb.Options) {
		if cfg.Endpoint != "" {
			o.BaseEndpoint = aws.String(cfg.Endpoint)
		}
	})

	tableName := cfg.TableName
	if tableName == "" {
		tableName = DefaultTableName
	}

	return &Client{ddb: ddb, tableName: tableName}, nil
}

// TableName returns the table this Client reads and writes.
func (c *Client) TableName() string {
	return c.tableName
}

// pingKey is a key no real item uses. GetItem on it is a well-formed read
// that always returns an empty result on a healthy table, so Ping needs no
// fixture and can never be confused by application data.
const pingKey = "HEALTH#readiness-probe"

// Ping confirms the configured table is reachable and usable by this
// client's credentials — the dependency check behind GET /readyz.
//
// It reads a key that cannot exist rather than calling DescribeTable. That
// is deliberate: DescribeTable is a control-plane call needing
// `dynamodb:DescribeTable`, which this service's IAM role does not grant
// and should not — a readiness probe must not be the reason a role gets a
// permission the application never uses. GetItem is already on the role's
// policy and is the same data-plane path real requests take, so a probe
// that passes proves the credentials, endpoint, and table that actual
// traffic depends on. A missing or renamed table still fails, as
// ResourceNotFoundException.
func (c *Client) Ping(ctx context.Context) error {
	_, err := c.ddb.GetItem(ctx, &dynamodb.GetItemInput{
		TableName:      aws.String(c.tableName),
		Key:            map[string]types.AttributeValue{"PK": &types.AttributeValueMemberS{Value: pingKey}, "SK": &types.AttributeValueMemberS{Value: pingKey}},
		ConsistentRead: aws.Bool(false),
	})
	if err != nil {
		return fmt.Errorf("db: Ping: reading from table %q: %w", c.tableName, err)
	}
	return nil
}
