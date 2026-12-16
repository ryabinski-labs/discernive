package db

import (
	"context"
	"fmt"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/attributevalue"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// Session is an opaque bearer-token login session: PK = SK =
// SESSION#<sha256 of the raw session token issued to the client>. As with
// MagicLinkToken (see docs/adr/0004-auth-token-session-keys.md), only the
// hash of the credential is ever persisted.
type Session struct {
	TenantID  string `dynamodbav:"tenant_id" json:"tenant_id"`
	UserID    string `dynamodbav:"user_id" json:"user_id"`
	TokenHash string `dynamodbav:"token_hash" json:"-"`
	// ExpiresAt is Unix seconds — the table's TTL attribute, checked
	// explicitly by internal/auth.Service.Authenticate against its own
	// clock rather than relied on as DynamoDB's background TTL sweep,
	// for the same reason MagicLinkToken.ExpiresAt is.
	ExpiresAt int64  `dynamodbav:"expires_at" json:"expires_at"`
	CreatedAt string `dynamodbav:"created_at" json:"created_at"`

	PK string `dynamodbav:"PK" json:"-"`
	SK string `dynamodbav:"SK" json:"-"`
}

// CreateSession stores a freshly issued session, hashed. Returns
// apperr.ErrInvalidInput if a required field is missing, or
// apperr.ErrConflict in the (cryptographically negligible) case that a
// session with the same token hash already exists.
func (c *Client) CreateSession(ctx context.Context, s Session) error {
	if s.TenantID == "" || s.UserID == "" || s.TokenHash == "" || s.ExpiresAt == 0 {
		return fmt.Errorf("db: CreateSession: %w: tenant_id, user_id, token_hash and expires_at are required", apperr.ErrInvalidInput)
	}
	key := sessionKey(s.TokenHash)
	s.PK, s.SK = key, key

	item, err := attributevalue.MarshalMap(s)
	if err != nil {
		return fmt.Errorf("db: CreateSession: marshaling: %w", err)
	}

	if _, err := c.ddb.PutItem(ctx, &dynamodb.PutItemInput{
		TableName:                aws.String(c.tableName),
		Item:                     item,
		ConditionExpression:      aws.String("attribute_not_exists(#pk)"),
		ExpressionAttributeNames: map[string]string{"#pk": AttrPK},
	}); err != nil {
		if isConditionalCheckFailed(err) {
			return fmt.Errorf("db: CreateSession: %w", apperr.ErrConflict)
		}
		return fmt.Errorf("db: CreateSession: %w", err)
	}
	return nil
}

// GetSession resolves a bearer token's session by its hash. Returns
// apperr.ErrUnauthorized — not apperr.ErrNotFound — because the only caller
// of this method is session-authentication (internal/auth.Service.
// Authenticate), for which "no such session" and "unauthenticated" are the
// same outcome (AC3). It does not itself check expiry: a session past its
// ExpiresAt is still returned so the caller decides against its own clock,
// keeping this package's only time dependency the caller's.
func (c *Client) GetSession(ctx context.Context, tokenHash string) (Session, error) {
	key := sessionKey(tokenHash)
	out, err := c.ddb.GetItem(ctx, &dynamodb.GetItemInput{
		TableName: aws.String(c.tableName),
		Key:       keyMap(key, key),
	})
	if err != nil {
		return Session{}, fmt.Errorf("db: GetSession: %w", err)
	}
	if out.Item == nil {
		return Session{}, fmt.Errorf("db: GetSession: %w", apperr.ErrUnauthorized)
	}

	var s Session
	if err := attributevalue.UnmarshalMap(out.Item, &s); err != nil {
		return Session{}, fmt.Errorf("db: GetSession: unmarshaling: %w", err)
	}
	return s, nil
}

// DeleteSession removes a session by its token hash. It is idempotent: a
// missing session is not an error, so logout always succeeds for an
// authenticated caller and a second logout is harmless.
func (c *Client) DeleteSession(ctx context.Context, tokenHash string) error {
	if tokenHash == "" {
		return fmt.Errorf("db: DeleteSession: %w: token_hash is required", apperr.ErrInvalidInput)
	}
	key := sessionKey(tokenHash)
	if _, err := c.ddb.DeleteItem(ctx, &dynamodb.DeleteItemInput{
		TableName: aws.String(c.tableName),
		Key:       keyMap(key, key),
	}); err != nil {
		return fmt.Errorf("db: DeleteSession: %w", err)
	}
	return nil
}
