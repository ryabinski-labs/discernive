package db

import (
	"context"
	"fmt"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/attributevalue"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// Tenant is the Tenant/PROFILE item (§8.5): PK = TENANT#<id>, SK = PROFILE.
type Tenant struct {
	TenantID          string `dynamodbav:"tenant_id" json:"tenant_id"`
	Plan              string `dynamodbav:"plan" json:"plan"`
	Quota             int64  `dynamodbav:"quota" json:"quota"`
	BillingCustomerID string `dynamodbav:"billing_customer_id" json:"billing_customer_id"`
	CreatedAt         string `dynamodbav:"created_at" json:"created_at"`

	PK string `dynamodbav:"PK" json:"-"`
	SK string `dynamodbav:"SK" json:"-"`
}

// PutTenant creates or replaces a tenant's profile.
func (c *Client) PutTenant(ctx context.Context, t Tenant) error {
	if t.TenantID == "" {
		return fmt.Errorf("db: PutTenant: %w: tenant_id is required", apperr.ErrInvalidInput)
	}
	t.PK = tenantPK(t.TenantID)
	t.SK = tenantProfileSK()

	item, err := attributevalue.MarshalMap(t)
	if err != nil {
		return fmt.Errorf("db: PutTenant: marshaling %s: %w", t.TenantID, err)
	}

	if _, err := c.ddb.PutItem(ctx, &dynamodb.PutItemInput{
		TableName: aws.String(c.tableName),
		Item:      item,
	}); err != nil {
		return fmt.Errorf("db: PutTenant %s: %w", t.TenantID, err)
	}
	return nil
}

// GetTenant fetches a tenant's profile by id. Returns apperr.ErrNotFound if
// no such tenant exists.
func (c *Client) GetTenant(ctx context.Context, tenantID string) (Tenant, error) {
	out, err := c.ddb.GetItem(ctx, &dynamodb.GetItemInput{
		TableName: aws.String(c.tableName),
		Key:       keyMap(tenantPK(tenantID), tenantProfileSK()),
	})
	if err != nil {
		return Tenant{}, fmt.Errorf("db: GetTenant %s: %w", tenantID, err)
	}
	if out.Item == nil {
		return Tenant{}, fmt.Errorf("db: GetTenant %s: %w", tenantID, apperr.ErrNotFound)
	}

	var t Tenant
	if err := attributevalue.UnmarshalMap(out.Item, &t); err != nil {
		return Tenant{}, fmt.Errorf("db: GetTenant %s: unmarshaling: %w", tenantID, err)
	}
	return t, nil
}
