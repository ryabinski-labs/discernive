package db

import (
	"context"
	"fmt"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/attributevalue"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/expression"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// MagicLinkToken is a single-use, TTL-bounded login credential: PK = SK =
// AUTHTOKEN#<sha256 of the raw token the caller emailed to the user>. See
// docs/adr/0004-auth-token-session-keys.md for why it is self-keyed rather
// than scoped under a tenant or user partition. The raw token itself is
// never stored — TokenHash is the only form that ever reaches this package
// — so a read of this item (a backup, a DynamoDB console session, a table
// export) never yields a value that can complete a login.
type MagicLinkToken struct {
	TenantID  string `dynamodbav:"tenant_id" json:"tenant_id"`
	UserID    string `dynamodbav:"user_id" json:"user_id"`
	TokenHash string `dynamodbav:"token_hash" json:"-"`
	// ExpiresAt is Unix seconds. It is also the table's TTL attribute
	// (matching RunEvent.ExpiresAt's convention), but ConsumeMagicLinkToken
	// never relies on DynamoDB's background TTL sweep for correctness —
	// see docs/adr/0004-auth-token-session-keys.md — only for eventual
	// storage cleanup.
	ExpiresAt int64  `dynamodbav:"expires_at" json:"expires_at"`
	UsedAt    int64  `dynamodbav:"used_at,omitempty" json:"used_at,omitempty"`
	CreatedAt string `dynamodbav:"created_at" json:"created_at"`

	PK string `dynamodbav:"PK" json:"-"`
	SK string `dynamodbav:"SK" json:"-"`
}

// CreateMagicLinkToken stores a freshly issued token, hashed. Returns
// apperr.ErrInvalidInput if a required field is missing, or
// apperr.ErrConflict in the (cryptographically negligible) case that a
// token with the same hash already exists.
func (c *Client) CreateMagicLinkToken(ctx context.Context, tok MagicLinkToken) error {
	if tok.TenantID == "" || tok.UserID == "" || tok.TokenHash == "" || tok.ExpiresAt == 0 {
		return fmt.Errorf("db: CreateMagicLinkToken: %w: tenant_id, user_id, token_hash and expires_at are required", apperr.ErrInvalidInput)
	}
	key := authTokenKey(tok.TokenHash)
	tok.PK, tok.SK = key, key

	item, err := attributevalue.MarshalMap(tok)
	if err != nil {
		return fmt.Errorf("db: CreateMagicLinkToken: marshaling: %w", err)
	}

	if _, err := c.ddb.PutItem(ctx, &dynamodb.PutItemInput{
		TableName:                aws.String(c.tableName),
		Item:                     item,
		ConditionExpression:      aws.String("attribute_not_exists(#pk)"),
		ExpressionAttributeNames: map[string]string{"#pk": AttrPK},
	}); err != nil {
		if isConditionalCheckFailed(err) {
			return fmt.Errorf("db: CreateMagicLinkToken: %w", apperr.ErrConflict)
		}
		return fmt.Errorf("db: CreateMagicLinkToken: %w", err)
	}
	return nil
}

// ConsumeMagicLinkToken atomically redeems a token: it succeeds only if the
// token exists, has not already been used, and has not expired as of now
// (Unix seconds) — all three checked and applied by a single conditional
// UpdateItem, so two concurrent verify requests for the same token can
// never both succeed (the same atomicity internal/db.ClaimRun relies on for
// run-status transitions).
//
// Returns apperr.ErrUnauthorized if any of those conditions does not hold.
// This method deliberately does not distinguish "never existed" from
// "already used" from "expired" in its returned error — callers (see
// internal/auth) must not either: a reused or expired token is a 401, not a
// client-distinguishable error that could be used to enumerate token
// state.
func (c *Client) ConsumeMagicLinkToken(ctx context.Context, tokenHash string, now int64) (MagicLinkToken, error) {
	key := authTokenKey(tokenHash)

	update := expression.Set(expression.Name("used_at"), expression.Value(now))
	condition := expression.And(
		expression.AttributeExists(expression.Name(AttrPK)),
		expression.AttributeNotExists(expression.Name("used_at")),
		expression.Name("expires_at").GreaterThan(expression.Value(now)),
	)
	expr, err := expression.NewBuilder().WithUpdate(update).WithCondition(condition).Build()
	if err != nil {
		return MagicLinkToken{}, fmt.Errorf("db: ConsumeMagicLinkToken: building expression: %w", err)
	}

	out, err := c.ddb.UpdateItem(ctx, &dynamodb.UpdateItemInput{
		TableName:                 aws.String(c.tableName),
		Key:                       keyMap(key, key),
		UpdateExpression:          expr.Update(),
		ConditionExpression:       expr.Condition(),
		ExpressionAttributeNames:  expr.Names(),
		ExpressionAttributeValues: expr.Values(),
		ReturnValues:              types.ReturnValueAllNew,
	})
	if err != nil {
		if isConditionalCheckFailed(err) {
			return MagicLinkToken{}, fmt.Errorf("db: ConsumeMagicLinkToken: %w", apperr.ErrUnauthorized)
		}
		return MagicLinkToken{}, fmt.Errorf("db: ConsumeMagicLinkToken: %w", err)
	}

	var tok MagicLinkToken
	if err := attributevalue.UnmarshalMap(out.Attributes, &tok); err != nil {
		return MagicLinkToken{}, fmt.Errorf("db: ConsumeMagicLinkToken: unmarshaling: %w", err)
	}
	return tok, nil
}
