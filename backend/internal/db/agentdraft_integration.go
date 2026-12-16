package db

import (
	"context"
	"fmt"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/attributevalue"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// AgentDraftIntegration is one tenant's AgentDraft account, held once for
// the whole tenant rather than once per project: PK = TENANT#<id>,
// SK = INTEGRATION#AGENTDRAFT.
//
// Only the three fields that describe the *AgentDraft account* live here.
// The paths a magic link is requested and verified at describe the target
// product, not AgentDraft, and stay on db.Project.Credentials — two products
// under one tenant share an inbox but not a login route. See
// backend/internal/integrations for the seam and the reasoning.
type AgentDraftIntegration struct {
	TenantID string `dynamodbav:"tenant_id" json:"tenant_id"`

	// InboxAddress is the agent's own inbox (agt_...@inbox.agentdraft.io).
	// AgentDraft routes exactly one address per agent and silently discards
	// tagged variants (see runner/src/env/mailbox.ts), so this is a property
	// of the account and cannot be varied per project.
	InboxAddress string `dynamodbav:"inbox_address" json:"inbox_address"`

	// BaseURL is the AgentDraft API root. Empty means the public default,
	// resolved at read time rather than frozen in here, so a tenant stored
	// before the default moved is not pinned to the old host.
	BaseURL string `dynamodbav:"base_url,omitempty" json:"base_url,omitempty"`

	// APIKey holds the storage bytes of a secrets.Sealed value — never
	// plaintext, never a live secrets.Sealed. json:"-" mirrors
	// db.Project.Credentials: the read path builds its response from
	// secrets.Describe, and a field that cannot marshal to JSON at all is a
	// second, independent guarantee against leaking it.
	APIKey []byte `dynamodbav:"api_key,omitempty" json:"-"`

	// VerifiedIdentity and VerifiedAt record the last successful
	// GET /v1/mailbox/me. They are what lets the settings screen say "this
	// key worked, as this account, at this time" without holding the key.
	VerifiedIdentity string `dynamodbav:"verified_identity,omitempty" json:"verified_identity,omitempty"`
	VerifiedAt       string `dynamodbav:"verified_at,omitempty" json:"verified_at,omitempty"`

	// InboundEnabled is what the last verification reported about the agent's
	// ability to receive mail. A magic-link run reads inbound mail, so this
	// being false is the difference between an integration that saves and one
	// that works — the settings screen says so rather than letting the run
	// discover it as an unreachable capability.
	InboundEnabled bool `dynamodbav:"inbound_enabled" json:"inbound_enabled"`

	CreatedAt string `dynamodbav:"created_at" json:"created_at"`
	UpdatedAt string `dynamodbav:"updated_at,omitempty" json:"updated_at,omitempty"`

	PK string `dynamodbav:"PK" json:"-"`
	SK string `dynamodbav:"SK" json:"-"`
}

// PutAgentDraftIntegration creates or replaces a tenant's AgentDraft
// integration.
func (c *Client) PutAgentDraftIntegration(ctx context.Context, integration AgentDraftIntegration) error {
	if integration.TenantID == "" {
		return fmt.Errorf("db: PutAgentDraftIntegration: %w: tenant_id is required", apperr.ErrInvalidInput)
	}
	integration.PK = tenantPK(integration.TenantID)
	integration.SK = agentDraftIntegrationSK()

	item, err := attributevalue.MarshalMap(integration)
	if err != nil {
		return fmt.Errorf("db: PutAgentDraftIntegration: marshaling %s: %w", integration.TenantID, err)
	}

	if _, err := c.ddb.PutItem(ctx, &dynamodb.PutItemInput{
		TableName: aws.String(c.tableName),
		Item:      item,
	}); err != nil {
		return fmt.Errorf("db: PutAgentDraftIntegration %s: %w", integration.TenantID, err)
	}
	return nil
}

// GetAgentDraftIntegration fetches a tenant's AgentDraft integration.
// Returns apperr.ErrNotFound when the tenant has not configured one — which
// is a normal state for a tenant that tests no passwordless product, not a
// failure.
func (c *Client) GetAgentDraftIntegration(ctx context.Context, tenantID string) (AgentDraftIntegration, error) {
	if tenantID == "" {
		return AgentDraftIntegration{}, fmt.Errorf("db: GetAgentDraftIntegration: %w: tenant_id is required", apperr.ErrInvalidInput)
	}
	out, err := c.ddb.GetItem(ctx, &dynamodb.GetItemInput{
		TableName: aws.String(c.tableName),
		Key:       keyMap(tenantPK(tenantID), agentDraftIntegrationSK()),
	})
	if err != nil {
		return AgentDraftIntegration{}, fmt.Errorf("db: GetAgentDraftIntegration %s: %w", tenantID, err)
	}
	if out.Item == nil {
		return AgentDraftIntegration{}, fmt.Errorf("db: GetAgentDraftIntegration %s: %w", tenantID, apperr.ErrNotFound)
	}

	var integration AgentDraftIntegration
	if err := attributevalue.UnmarshalMap(out.Item, &integration); err != nil {
		return AgentDraftIntegration{}, fmt.Errorf("db: GetAgentDraftIntegration %s: unmarshaling: %w", tenantID, err)
	}
	return integration, nil
}

// DeleteAgentDraftIntegration removes a tenant's AgentDraft integration.
// Deleting one that does not exist is not an error: the caller asked for the
// tenant to end up with no integration, and it does.
func (c *Client) DeleteAgentDraftIntegration(ctx context.Context, tenantID string) error {
	if tenantID == "" {
		return fmt.Errorf("db: DeleteAgentDraftIntegration: %w: tenant_id is required", apperr.ErrInvalidInput)
	}
	if _, err := c.ddb.DeleteItem(ctx, &dynamodb.DeleteItemInput{
		TableName: aws.String(c.tableName),
		Key:       keyMap(tenantPK(tenantID), agentDraftIntegrationSK()),
	}); err != nil {
		return fmt.Errorf("db: DeleteAgentDraftIntegration %s: %w", tenantID, err)
	}
	return nil
}
