package db

import (
	"context"
	"errors"
	"fmt"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/attributevalue"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// WebAuthnCredential is one registered passkey: PK = TENANT#<id>,
// SK = WACRED#<user id>#<credential id>.
//
// It holds only public material. A passkey's private key never leaves the
// authenticator, which is the property that makes this table safe to hold at
// all — a full dump of it cannot be used to sign in as anyone.
type WebAuthnCredential struct {
	TenantID string `dynamodbav:"tenant_id" json:"tenant_id"`
	UserID   string `dynamodbav:"user_id" json:"user_id"`

	// CredentialID is the raw credential id, base64url-encoded. It is the
	// authenticator's own handle for this key.
	CredentialID string `dynamodbav:"credential_id" json:"credential_id"`

	// PublicKey is the COSE-encoded public key. Public by construction.
	PublicKey []byte `dynamodbav:"public_key" json:"-"`

	AttestationType string   `dynamodbav:"attestation_type,omitempty" json:"-"`
	AAGUID          []byte   `dynamodbav:"aaguid,omitempty" json:"-"`
	Transports      []string `dynamodbav:"transports,omitempty" json:"transports,omitempty"`

	// SignCount is the authenticator's counter at last use. A value that
	// goes backwards is the standard clone signal — see auth/webauthn.go.
	SignCount uint32 `dynamodbav:"sign_count" json:"-"`

	BackupEligible bool `dynamodbav:"backup_eligible" json:"backup_eligible"`
	BackupState    bool `dynamodbav:"backup_state" json:"backup_state"`

	// Name is what the credential-management screen shows. Operator-supplied
	// and free text, because only the person holding the key knows whether
	// it is "work laptop" or "yubikey in the drawer".
	Name string `dynamodbav:"name,omitempty" json:"name,omitempty"`

	CreatedAt  string `dynamodbav:"created_at" json:"created_at"`
	LastUsedAt string `dynamodbav:"last_used_at,omitempty" json:"last_used_at,omitempty"`

	PK string `dynamodbav:"PK" json:"-"`
	SK string `dynamodbav:"SK" json:"-"`
}

// WebAuthnChallenge is one in-flight ceremony, keyed by the hash of its
// challenge: PK = SK = WACHAL#<hash>.
//
// The challenge itself is never stored, only its digest — the same reasoning
// as AuthToken. ExpiresAt is a DynamoDB TTL attribute, so an abandoned
// ceremony disappears without a sweeper.
type WebAuthnChallenge struct {
	// SessionData is the serialized ceremony state the WebAuthn library
	// needs to finish. It contains the challenge, so it is only ever read
	// back by the same server that wrote it and is deleted on first use.
	SessionData []byte `dynamodbav:"session_data" json:"-"`

	// UserID is empty for a discoverable-credential (usernameless) login,
	// where the authenticator tells us who it is at the end of the ceremony.
	UserID   string `dynamodbav:"user_id,omitempty" json:"-"`
	TenantID string `dynamodbav:"tenant_id,omitempty" json:"-"`

	// Ceremony is "registration" or "login". A registration challenge must
	// never complete a login, so the two are distinguished here rather than
	// trusted from the request.
	Ceremony string `dynamodbav:"ceremony" json:"-"`

	ExpiresAt int64  `dynamodbav:"expires_at" json:"-"`
	CreatedAt string `dynamodbav:"created_at" json:"-"`

	PK string `dynamodbav:"PK" json:"-"`
	SK string `dynamodbav:"SK" json:"-"`
}

// PutWebAuthnCredential creates or replaces a registered passkey.
func (c *Client) PutWebAuthnCredential(ctx context.Context, cred WebAuthnCredential) error {
	if cred.TenantID == "" || cred.UserID == "" || cred.CredentialID == "" {
		return fmt.Errorf("db: PutWebAuthnCredential: %w: tenant_id, user_id and credential_id are required", apperr.ErrInvalidInput)
	}
	cred.PK = tenantPK(cred.TenantID)
	cred.SK = webAuthnCredentialSK(cred.UserID, cred.CredentialID)

	item, err := attributevalue.MarshalMap(cred)
	if err != nil {
		return fmt.Errorf("db: PutWebAuthnCredential: marshaling %s: %w", cred.CredentialID, err)
	}
	if _, err := c.ddb.PutItem(ctx, &dynamodb.PutItemInput{
		TableName: aws.String(c.tableName),
		Item:      item,
	}); err != nil {
		return fmt.Errorf("db: PutWebAuthnCredential %s: %w", cred.CredentialID, err)
	}
	return nil
}

// GetWebAuthnCredential fetches one passkey. Returns apperr.ErrNotFound when
// the credential does not exist for this tenant and user.
func (c *Client) GetWebAuthnCredential(ctx context.Context, tenantID, userID, credentialID string) (WebAuthnCredential, error) {
	out, err := c.ddb.GetItem(ctx, &dynamodb.GetItemInput{
		TableName: aws.String(c.tableName),
		Key:       keyMap(tenantPK(tenantID), webAuthnCredentialSK(userID, credentialID)),
	})
	if err != nil {
		return WebAuthnCredential{}, fmt.Errorf("db: GetWebAuthnCredential %s: %w", credentialID, err)
	}
	if out.Item == nil {
		return WebAuthnCredential{}, fmt.Errorf("db: GetWebAuthnCredential %s: %w", credentialID, apperr.ErrNotFound)
	}
	var cred WebAuthnCredential
	if err := attributevalue.UnmarshalMap(out.Item, &cred); err != nil {
		return WebAuthnCredential{}, fmt.Errorf("db: GetWebAuthnCredential %s: unmarshaling: %w", credentialID, err)
	}
	return cred, nil
}

// ListWebAuthnCredentials returns every passkey registered by one user.
func (c *Client) ListWebAuthnCredentials(ctx context.Context, tenantID, userID string) ([]WebAuthnCredential, error) {
	if tenantID == "" || userID == "" {
		return nil, fmt.Errorf("db: ListWebAuthnCredentials: %w: tenant_id and user_id are required", apperr.ErrInvalidInput)
	}
	out, err := c.ddb.Query(ctx, &dynamodb.QueryInput{
		TableName:              aws.String(c.tableName),
		KeyConditionExpression: aws.String("PK = :pk AND begins_with(SK, :sk)"),
		ExpressionAttributeValues: map[string]types.AttributeValue{
			":pk": &types.AttributeValueMemberS{Value: tenantPK(tenantID)},
			":sk": &types.AttributeValueMemberS{Value: webAuthnCredentialPrefix(userID)},
		},
	})
	if err != nil {
		return nil, fmt.Errorf("db: ListWebAuthnCredentials %s: %w", userID, err)
	}
	creds := make([]WebAuthnCredential, 0, len(out.Items))
	if err := attributevalue.UnmarshalListOfMaps(out.Items, &creds); err != nil {
		return nil, fmt.Errorf("db: ListWebAuthnCredentials %s: unmarshaling: %w", userID, err)
	}
	return creds, nil
}

// DeleteWebAuthnCredential removes one passkey. Removing one that is already
// gone is not an error.
func (c *Client) DeleteWebAuthnCredential(ctx context.Context, tenantID, userID, credentialID string) error {
	if tenantID == "" || userID == "" || credentialID == "" {
		return fmt.Errorf("db: DeleteWebAuthnCredential: %w: tenant_id, user_id and credential_id are required", apperr.ErrInvalidInput)
	}
	if _, err := c.ddb.DeleteItem(ctx, &dynamodb.DeleteItemInput{
		TableName: aws.String(c.tableName),
		Key:       keyMap(tenantPK(tenantID), webAuthnCredentialSK(userID, credentialID)),
	}); err != nil {
		return fmt.Errorf("db: DeleteWebAuthnCredential %s: %w", credentialID, err)
	}
	return nil
}

// PutWebAuthnChallenge stores an in-flight ceremony under the hash of its
// challenge.
func (c *Client) PutWebAuthnChallenge(ctx context.Context, challengeHash string, ch WebAuthnChallenge) error {
	if challengeHash == "" {
		return fmt.Errorf("db: PutWebAuthnChallenge: %w: challenge hash is required", apperr.ErrInvalidInput)
	}
	key := webAuthnChallengeKey(challengeHash)
	ch.PK = key
	ch.SK = key

	item, err := attributevalue.MarshalMap(ch)
	if err != nil {
		return fmt.Errorf("db: PutWebAuthnChallenge: marshaling: %w", err)
	}
	if _, err := c.ddb.PutItem(ctx, &dynamodb.PutItemInput{
		TableName: aws.String(c.tableName),
		Item:      item,
	}); err != nil {
		return fmt.Errorf("db: PutWebAuthnChallenge: %w", err)
	}
	return nil
}

// ConsumeWebAuthnChallenge fetches a ceremony and deletes it in the same call,
// so a challenge can be used exactly once.
//
// The delete is conditional on the item existing, and the returned attributes
// come from that delete rather than a preceding read: two concurrent
// completions of the same ceremony therefore cannot both succeed, because
// only one of them gets the attributes back. A read-then-delete would let
// both through.
func (c *Client) ConsumeWebAuthnChallenge(ctx context.Context, challengeHash string) (WebAuthnChallenge, error) {
	key := webAuthnChallengeKey(challengeHash)
	out, err := c.ddb.DeleteItem(ctx, &dynamodb.DeleteItemInput{
		TableName:           aws.String(c.tableName),
		Key:                 keyMap(key, key),
		ConditionExpression: aws.String("attribute_exists(PK)"),
		ReturnValues:        types.ReturnValueAllOld,
	})
	if err != nil {
		var conditional *types.ConditionalCheckFailedException
		if errors.As(err, &conditional) {
			return WebAuthnChallenge{}, fmt.Errorf("db: ConsumeWebAuthnChallenge: %w", apperr.ErrNotFound)
		}
		return WebAuthnChallenge{}, fmt.Errorf("db: ConsumeWebAuthnChallenge: %w", err)
	}
	if out.Attributes == nil {
		return WebAuthnChallenge{}, fmt.Errorf("db: ConsumeWebAuthnChallenge: %w", apperr.ErrNotFound)
	}
	var ch WebAuthnChallenge
	if err := attributevalue.UnmarshalMap(out.Attributes, &ch); err != nil {
		return WebAuthnChallenge{}, fmt.Errorf("db: ConsumeWebAuthnChallenge: unmarshaling: %w", err)
	}
	return ch, nil
}
