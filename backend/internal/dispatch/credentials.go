package dispatch

import (
	"context"
	"errors"
	"fmt"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/integrations"
	"github.com/ryabinski-labs/discernive/backend/internal/projects"
	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
)

// AgentDraftLookup reads a tenant's AgentDraft integration.
// *repository.AgentDraftIntegrationRepository.Get satisfies it. It returns
// apperr.ErrNotFound for a tenant that has configured none, which is a
// normal state and not a dispatch failure.
type AgentDraftLookup func(ctx context.Context, tenantID string) (db.AgentDraftIntegration, error)

// NewSecretsCredentialResolver builds the CredentialResolver the dispatcher
// hands to ExecRunExecutor: it constructs the key provider named by config,
// wraps it in a secrets.Manager, and returns a resolver that unseals one
// project's credentials at dispatch time and merges its tenant's AgentDraft
// account over the top.
//
// This lives in internal/dispatch rather than internal/projects on purpose.
// projects is imported by the API's route handlers, and
// projects.OpenCredentialsForRunDispatch is only safe there because it
// demands a *secrets.Manager the caller must already hold — the API process
// never builds one, so a handler cannot reach plaintext even by calling the
// function directly. A constructor that builds its own Manager from config
// would erase that, since any caller could then mint the capability out of
// thin air. internal/dispatch is imported by exactly one binary
// (cmd/dispatcher), which keeps that reachability property intact and makes
// the import graph itself the enforcement. The same reasoning applies to
// integrations.OpenAPIKeyForRunDispatch, added here for the same reason.
//
// agentDraft may be nil, in which case no tenant integration is merged and
// a project's own credentials are used verbatim.
func NewSecretsCredentialResolver(providerKind string, localMasterKey []byte, kmsKeyID string, agentDraft AgentDraftLookup) (CredentialResolver, error) {
	keyProvider, err := secrets.NewKeyProvider(providerKind, localMasterKey, kmsKeyID)
	if err != nil {
		return nil, fmt.Errorf("dispatch: building secrets key provider: %w", err)
	}
	manager, err := secrets.NewManager(keyProvider)
	if err != nil {
		return nil, fmt.Errorf("dispatch: building secrets manager: %w", err)
	}
	return func(ctx context.Context, project db.Project) (map[string]string, error) {
		creds, err := projects.OpenCredentialsForRunDispatch(ctx, manager, project)
		if err != nil {
			return nil, err
		}
		return mergeAgentDraftCredentials(ctx, manager, agentDraft, project.TenantID, creds)
	}, nil
}

// mergeAgentDraftCredentials layers the tenant's AgentDraft account over a
// project's own credentials.
//
// The tenant always wins. A project sealed before PUT /integrations/agentdraft
// existed may still carry mailbox_api_key, mailbox_base_url or login_email in
// its own bundle; internal/projects refuses new ones, but a stored bundle
// cannot be rewritten by the API process (it cannot decrypt it), so the stale
// copy is dropped here instead. Without that, rotating the tenant's key would
// leave old projects authenticating with the revoked one.
//
// A tenant with no integration configured is left alone rather than stripped.
// Those legacy values are the only thing standing between an existing project
// and a login it can no longer complete, and taking them away at the same
// moment as introducing the tenant setting would break working projects to
// enforce a rule they have not yet had the chance to satisfy. Configuring the
// tenant integration is what retires them, and it retires them everywhere at
// once.
func mergeAgentDraftCredentials(
	ctx context.Context,
	manager *secrets.Manager,
	agentDraft AgentDraftLookup,
	tenantID string,
	creds map[string]string,
) (map[string]string, error) {
	if agentDraft == nil || tenantID == "" {
		return creds, nil
	}

	integration, err := agentDraft(ctx, tenantID)
	if err != nil {
		if errors.Is(err, apperr.ErrNotFound) {
			return creds, nil
		}
		return nil, fmt.Errorf("dispatch: reading tenant agentdraft integration: %w", err)
	}

	apiKey, err := integrations.OpenAPIKeyForRunDispatch(ctx, manager, integration)
	if err != nil {
		return nil, fmt.Errorf("dispatch: opening tenant agentdraft api key: %w", err)
	}

	if creds == nil {
		creds = make(map[string]string, len(integrations.TenantOwnedCredentialNames()))
	}
	for _, name := range integrations.TenantOwnedCredentialNames() {
		delete(creds, name)
	}
	if integration.InboxAddress != "" {
		creds[integrations.CredentialLoginEmail] = integration.InboxAddress
	}
	creds[integrations.CredentialMailboxBaseURL] = integrations.ResolveBaseURL(integration)
	if apiKey != "" {
		creds[integrations.CredentialMailboxAPIKey] = apiKey
	}
	return creds, nil
}
