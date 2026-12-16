package db

import (
	"context"
	"fmt"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/attributevalue"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
)

// GitHubPATIntegration is one tenant's account-wide GitHub personal access
// token: PK = TENANT#<id>, SK = INTEGRATION#GITHUBPAT.
//
// It is the token a project inherits when it does not carry one of its own.
// Unlike the AgentDraft account (agentdraft_integration.go), a project *may*
// override this — see backend/internal/integrations for why the two
// tenant-owned credentials differ on that point.
type GitHubPATIntegration struct {
	TenantID string `dynamodbav:"tenant_id" json:"tenant_id"`

	// Token holds the storage bytes of a secrets.Sealed value — never
	// plaintext, never a live secrets.Sealed. json:"-" mirrors
	// db.Project.GitHubPAT and db.AgentDraftIntegration.APIKey: a field that
	// cannot marshal to JSON at all is a second, independent guarantee
	// against a read path serializing it.
	Token []byte `dynamodbav:"token,omitempty" json:"-"`

	// VerifiedLogin and VerifiedAt record the last successful GET /user.
	// They are what lets the settings screen say "this token worked, as this
	// GitHub account, at this time" without holding the token.
	VerifiedLogin string `dynamodbav:"verified_login,omitempty" json:"verified_login,omitempty"`
	VerifiedAt    string `dynamodbav:"verified_at,omitempty" json:"verified_at,omitempty"`

	// ExpiresAt is the token's own expiry as GitHub reported it, or empty
	// when the token does not expire. A fine-grained PAT expires by default,
	// and the failure it causes — every run for every project in the tenant
	// suddenly unable to read its own repository — is worth showing before
	// it happens rather than diagnosing afterwards.
	ExpiresAt string `dynamodbav:"expires_at,omitempty" json:"expires_at,omitempty"`

	CreatedAt string `dynamodbav:"created_at" json:"created_at"`
	UpdatedAt string `dynamodbav:"updated_at,omitempty" json:"updated_at,omitempty"`

	PK string `dynamodbav:"PK" json:"-"`
	SK string `dynamodbav:"SK" json:"-"`
}

// PutGitHubPATIntegration creates or replaces a tenant's account-wide GitHub
// token.
func (c *Client) PutGitHubPATIntegration(ctx context.Context, integration GitHubPATIntegration) error {
	if integration.TenantID == "" {
		return fmt.Errorf("db: PutGitHubPATIntegration: %w: tenant_id is required", apperr.ErrInvalidInput)
	}
	integration.PK = tenantPK(integration.TenantID)
	integration.SK = githubPATIntegrationSK()

	item, err := attributevalue.MarshalMap(integration)
	if err != nil {
		return fmt.Errorf("db: PutGitHubPATIntegration: marshaling %s: %w", integration.TenantID, err)
	}

	if _, err := c.ddb.PutItem(ctx, &dynamodb.PutItemInput{
		TableName: aws.String(c.tableName),
		Item:      item,
	}); err != nil {
		return fmt.Errorf("db: PutGitHubPATIntegration %s: %w", integration.TenantID, err)
	}
	return nil
}

// GetGitHubPATIntegration fetches a tenant's account-wide GitHub token.
// Returns apperr.ErrNotFound when the tenant has not configured one — a
// normal state for a tenant whose projects each carry their own token, or
// whose repositories come from the GitHub App instead.
func (c *Client) GetGitHubPATIntegration(ctx context.Context, tenantID string) (GitHubPATIntegration, error) {
	if tenantID == "" {
		return GitHubPATIntegration{}, fmt.Errorf("db: GetGitHubPATIntegration: %w: tenant_id is required", apperr.ErrInvalidInput)
	}
	out, err := c.ddb.GetItem(ctx, &dynamodb.GetItemInput{
		TableName: aws.String(c.tableName),
		Key:       keyMap(tenantPK(tenantID), githubPATIntegrationSK()),
	})
	if err != nil {
		return GitHubPATIntegration{}, fmt.Errorf("db: GetGitHubPATIntegration %s: %w", tenantID, err)
	}
	if out.Item == nil {
		return GitHubPATIntegration{}, fmt.Errorf("db: GetGitHubPATIntegration %s: %w", tenantID, apperr.ErrNotFound)
	}

	var integration GitHubPATIntegration
	if err := attributevalue.UnmarshalMap(out.Item, &integration); err != nil {
		return GitHubPATIntegration{}, fmt.Errorf("db: GetGitHubPATIntegration %s: unmarshaling: %w", tenantID, err)
	}
	return integration, nil
}

// DeleteGitHubPATIntegration removes a tenant's account-wide GitHub token.
// Deleting one that does not exist is not an error: the caller asked for the
// tenant to end up with no token, and it does.
func (c *Client) DeleteGitHubPATIntegration(ctx context.Context, tenantID string) error {
	if tenantID == "" {
		return fmt.Errorf("db: DeleteGitHubPATIntegration: %w: tenant_id is required", apperr.ErrInvalidInput)
	}
	if _, err := c.ddb.DeleteItem(ctx, &dynamodb.DeleteItemInput{
		TableName: aws.String(c.tableName),
		Key:       keyMap(tenantPK(tenantID), githubPATIntegrationSK()),
	}); err != nil {
		return fmt.Errorf("db: DeleteGitHubPATIntegration %s: %w", tenantID, err)
	}
	return nil
}
