package db

import (
	"context"
	"fmt"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/attributevalue"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// User is the User item (§8.5): PK = TENANT#<id>, SK = USER#<id>. Magic-link
// credential state (tokens, sessions) is not stored on or under this item —
// see MagicLinkToken and Session — because the only lookup either ever
// needs is by the hash of an opaque value the caller already holds, not by
// user or tenant.
type User struct {
	TenantID  string `dynamodbav:"tenant_id" json:"tenant_id"`
	UserID    string `dynamodbav:"user_id" json:"user_id"`
	Email     string `dynamodbav:"email" json:"email"`
	CreatedAt string `dynamodbav:"created_at" json:"created_at"`

	PK string `dynamodbav:"PK" json:"-"`
	SK string `dynamodbav:"SK" json:"-"`
}

// userEmailIndex is the second item CreateUser writes in the same
// transaction as the User item itself: PK = TENANT#<id> (the same
// partition the User item lives in), SK = USEREMAIL#<normalized email>,
// carrying only the user_id it resolves to. It is never unmarshaled outside
// this file — GetUserByEmail resolves it and returns the User it points at.
type userEmailIndex struct {
	UserID string `dynamodbav:"user_id"`

	PK string `dynamodbav:"PK"`
	SK string `dynamodbav:"SK"`
}

// CreateUser creates a user and its email-index item in a single
// transaction, each conditioned on not already existing. Returns
// apperr.ErrConflict if a user with this exact id already exists, or —
// materially the same conflict from the caller's point of view — a
// different user has already claimed this email. Returns
// apperr.ErrInvalidInput if tenant_id, user_id or email is missing.
//
// Callers pass an already-normalized (lowercased, trimmed) email —
// normalization is a business rule, not a storage concern, so it belongs
// in internal/auth, not here.
func (c *Client) CreateUser(ctx context.Context, u User) error {
	if u.TenantID == "" || u.UserID == "" || u.Email == "" {
		return fmt.Errorf("db: CreateUser: %w: tenant_id, user_id and email are required", apperr.ErrInvalidInput)
	}
	u.PK = tenantPK(u.TenantID)
	u.SK = userSK(u.UserID)

	userItem, err := attributevalue.MarshalMap(u)
	if err != nil {
		return fmt.Errorf("db: CreateUser: marshaling %s: %w", u.UserID, err)
	}

	idx := userEmailIndex{
		UserID: u.UserID,
		PK:     tenantPK(u.TenantID),
		SK:     userEmailIndexSK(u.Email),
	}
	idxItem, err := attributevalue.MarshalMap(idx)
	if err != nil {
		return fmt.Errorf("db: CreateUser: marshaling email index for %s: %w", u.UserID, err)
	}

	condition := aws.String("attribute_not_exists(#pk)")
	names := map[string]string{"#pk": AttrPK}

	if _, err := c.ddb.TransactWriteItems(ctx, &dynamodb.TransactWriteItemsInput{
		TransactItems: []types.TransactWriteItem{
			{Put: &types.Put{
				TableName:                aws.String(c.tableName),
				Item:                     userItem,
				ConditionExpression:      condition,
				ExpressionAttributeNames: names,
			}},
			{Put: &types.Put{
				TableName:                aws.String(c.tableName),
				Item:                     idxItem,
				ConditionExpression:      condition,
				ExpressionAttributeNames: names,
			}},
		},
	}); err != nil {
		if isConditionalCheckFailed(err) {
			return fmt.Errorf("db: CreateUser %s: %w", u.UserID, apperr.ErrConflict)
		}
		return fmt.Errorf("db: CreateUser %s: %w", u.UserID, err)
	}
	return nil
}

// GetUser fetches a user by tenant and user id. Returns apperr.ErrNotFound
// if no such user exists.
func (c *Client) GetUser(ctx context.Context, tenantID, userID string) (User, error) {
	out, err := c.ddb.GetItem(ctx, &dynamodb.GetItemInput{
		TableName: aws.String(c.tableName),
		Key:       keyMap(tenantPK(tenantID), userSK(userID)),
	})
	if err != nil {
		return User{}, fmt.Errorf("db: GetUser %s: %w", userID, err)
	}
	if out.Item == nil {
		return User{}, fmt.Errorf("db: GetUser %s: %w", userID, apperr.ErrNotFound)
	}

	var u User
	if err := attributevalue.UnmarshalMap(out.Item, &u); err != nil {
		return User{}, fmt.Errorf("db: GetUser %s: unmarshaling: %w", userID, err)
	}
	return u, nil
}

// GetUserByEmail resolves the email-index item for a normalized email and
// then fetches the user it points at. Returns apperr.ErrNotFound if no
// user is registered under this email.
func (c *Client) GetUserByEmail(ctx context.Context, tenantID, email string) (User, error) {
	out, err := c.ddb.GetItem(ctx, &dynamodb.GetItemInput{
		TableName: aws.String(c.tableName),
		Key:       keyMap(tenantPK(tenantID), userEmailIndexSK(email)),
	})
	if err != nil {
		return User{}, fmt.Errorf("db: GetUserByEmail: %w", err)
	}
	if out.Item == nil {
		return User{}, fmt.Errorf("db: GetUserByEmail: %w", apperr.ErrNotFound)
	}

	var idx userEmailIndex
	if err := attributevalue.UnmarshalMap(out.Item, &idx); err != nil {
		return User{}, fmt.Errorf("db: GetUserByEmail: unmarshaling index: %w", err)
	}

	u, err := c.GetUser(ctx, tenantID, idx.UserID)
	if err != nil {
		return User{}, fmt.Errorf("db: GetUserByEmail: %w", err)
	}
	return u, nil
}
