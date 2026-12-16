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

// GitHubRepository is the immutable repository metadata an installation has
// explicitly authorized for a tenant. It contains no GitHub token material.
type GitHubRepository struct {
	RepositoryID  int64  `dynamodbav:"repository_id" json:"repository_id"`
	FullName      string `dynamodbav:"full_name" json:"full_name"`
	DefaultBranch string `dynamodbav:"default_branch" json:"default_branch"`
	Private       bool   `dynamodbav:"private" json:"private"`
}

// GitHubIntegration binds one GitHub App installation to one tenant. The
// App's private key and short-lived installation tokens are process-only and
// deliberately have no field here.
type GitHubIntegration struct {
	TenantID       string             `dynamodbav:"tenant_id" json:"tenant_id"`
	InstallationID string             `dynamodbav:"installation_id" json:"installation_id"`
	AccountLogin   string             `dynamodbav:"account_login" json:"account_login"`
	AccountType    string             `dynamodbav:"account_type" json:"account_type"`
	Repositories   []GitHubRepository `dynamodbav:"repositories" json:"repositories"`
	CreatedAt      string             `dynamodbav:"created_at" json:"created_at"`
	UpdatedAt      string             `dynamodbav:"updated_at" json:"updated_at"`

	PK string `dynamodbav:"PK" json:"-"`
	SK string `dynamodbav:"SK" json:"-"`
}

// githubInstallationOwner prevents the same GitHub App installation from
// being attached to two tenants. It is an internal index item, not exposed by
// any route, so its self-keyed partition cannot reveal cross-tenant state.
type githubInstallationOwner struct {
	TenantID string `dynamodbav:"tenant_id"`
	PK       string `dynamodbav:"PK"`
	SK       string `dynamodbav:"SK"`
}

func (c *Client) PutGitHubIntegration(ctx context.Context, integration GitHubIntegration) error {
	if integration.TenantID == "" || integration.InstallationID == "" {
		return fmt.Errorf("db: PutGitHubIntegration: %w: tenant_id and installation_id are required", apperr.ErrInvalidInput)
	}
	integration.PK = tenantPK(integration.TenantID)
	integration.SK = githubInstallationSK(integration.InstallationID)
	item, err := attributevalue.MarshalMap(integration)
	if err != nil {
		return fmt.Errorf("db: PutGitHubIntegration: marshaling %s: %w", integration.InstallationID, err)
	}
	owner := githubInstallationOwner{TenantID: integration.TenantID, PK: githubInstallationOwnerPK(integration.InstallationID), SK: skProfile}
	ownerItem, err := attributevalue.MarshalMap(owner)
	if err != nil {
		return fmt.Errorf("db: PutGitHubIntegration: marshaling owner %s: %w", integration.InstallationID, err)
	}
	ownerCondition := aws.String("attribute_not_exists(#pk) OR #tenant = :tenant")
	ownerNames := map[string]string{"#pk": AttrPK, "#tenant": "tenant_id"}
	ownerValues := map[string]types.AttributeValue{":tenant": &types.AttributeValueMemberS{Value: integration.TenantID}}
	if _, err := c.ddb.TransactWriteItems(ctx, &dynamodb.TransactWriteItemsInput{TransactItems: []types.TransactWriteItem{
		{Put: &types.Put{TableName: aws.String(c.tableName), Item: item}},
		{Put: &types.Put{TableName: aws.String(c.tableName), Item: ownerItem, ConditionExpression: ownerCondition, ExpressionAttributeNames: ownerNames, ExpressionAttributeValues: ownerValues}},
	}}); err != nil {
		if isConditionalCheckFailed(err) {
			return fmt.Errorf("db: PutGitHubIntegration %s: %w", integration.InstallationID, apperr.ErrNotFound)
		}
		return fmt.Errorf("db: PutGitHubIntegration %s: %w", integration.InstallationID, err)
	}
	return nil
}

func (c *Client) GetGitHubIntegration(ctx context.Context, tenantID, installationID string) (GitHubIntegration, error) {
	out, err := c.ddb.GetItem(ctx, &dynamodb.GetItemInput{TableName: aws.String(c.tableName), Key: keyMap(tenantPK(tenantID), githubInstallationSK(installationID))})
	if err != nil {
		return GitHubIntegration{}, fmt.Errorf("db: GetGitHubIntegration %s: %w", installationID, err)
	}
	if out.Item == nil {
		return GitHubIntegration{}, fmt.Errorf("db: GetGitHubIntegration %s: %w", installationID, apperr.ErrNotFound)
	}
	var integration GitHubIntegration
	if err := attributevalue.UnmarshalMap(out.Item, &integration); err != nil {
		return GitHubIntegration{}, fmt.Errorf("db: GetGitHubIntegration %s: unmarshaling: %w", installationID, err)
	}
	return integration, nil
}

func (c *Client) ListGitHubIntegrationsByTenant(ctx context.Context, tenantID string) ([]GitHubIntegration, error) {
	items, err := c.queryByPrefix(ctx, tenantPK(tenantID), prefixGitHubInstallation)
	if err != nil {
		return nil, fmt.Errorf("db: ListGitHubIntegrationsByTenant %s: %w", tenantID, err)
	}
	out := make([]GitHubIntegration, 0, len(items))
	for _, item := range items {
		var integration GitHubIntegration
		if err := attributevalue.UnmarshalMap(item, &integration); err != nil {
			return nil, fmt.Errorf("db: ListGitHubIntegrationsByTenant %s: unmarshaling: %w", tenantID, err)
		}
		out = append(out, integration)
	}
	return out, nil
}
