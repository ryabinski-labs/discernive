// Package integrations holds the credentials a tenant configures once and
// every project borrows: the AgentDraft mailbox account
// (routes/integrations.go, /integrations/agentdraft) and the account-wide
// GitHub personal access token (routes/github_pat_integration.go,
// /integrations/github-pat).
//
// # Why the AgentDraft account is tenant-scoped
//
// AgentDraft's mailbox is how a run gets past a passwordless login: the
// runner reads the target's outbound mail and follows the emailed link
// (runner/src/env/mailbox.ts). Until this package existed, the credentials
// that reach it — the API key, the API base URL, and the inbox address —
// lived in every project's own sealed credential bundle, so onboarding a
// second product under one tenant meant pasting the same AgentDraft key a
// second time, and rotating that key meant editing every project.
//
// A tenant has exactly one AgentDraft account, so this stores it exactly
// once. There is no per-project override: a project cannot set these three
// names at all (Service.TenantOwnedCredentialNames, enforced by
// internal/projects), and the dispatcher merges the tenant's values into
// every run's credential map.
//
// # The seam: account config vs. product config
//
// Only what describes the *AgentDraft account* is tenant-owned:
//
//   - mailbox_api_key  — the avs_live_... key
//   - mailbox_base_url — the AgentDraft API root
//   - login_email      — the agent's own inbox address
//
// What describes the *target product's* login shape stays on the project,
// because two products under one tenant share an inbox but not a login
// route:
//
//   - login_request_path, login_verify_path, login_refresh_path
//   - login_token_param
//
// Getting this seam wrong in either direction is a real failure. Moving the
// paths up would make a tenant's second product unable to describe its own
// login; leaving the key down is the duplication this package removes.
//
// # Why the GitHub token has a per-project override and the mailbox does not
//
// Both are tenant-scoped for the same reason — pasting one credential into
// every project is duplication, and rotating it should be one edit. They
// differ on whether a project may override the tenant's value, and the
// difference is not a preference:
//
// AgentDraft routes exactly one inbox address per agent and silently drops
// tagged variants (runner/src/env/mailbox.ts). A project that set its own
// address would be naming a mailbox that does not receive mail, so the
// override is refused rather than offered — see
// Service.TenantOwnedCredentialNames, enforced by internal/projects.
//
// A GitHub token has no such property. A tenant testing an open-source
// product and a private one legitimately needs two different tokens, and a
// fine-grained token restricted to three repositories cannot reach a fourth
// however the tenant configured it. So the tenant's token is a *fallback*:
//
//   - a project that carries its own token uses it, always;
//   - a project that carries none inherits the tenant's;
//   - a project with neither is refused at enqueue, naming both ways out.
//
// The order is resolved once, at enqueue, by internal/runs, and the chosen
// token is sealed onto the run. Rotating the tenant's token cannot strand a
// run already in flight.
//
// internal/projects consults only HasGitHubPAT — a boolean — so that
// creating a project stops demanding a token the tenant already supplied,
// without that package learning anything about the token itself.
//
// # Plaintext
//
// This package seals both credentials (secrets.Manager.Seal) and never
// unseals either. Recovering them is OpenAPIKeyForRunDispatch and
// OpenGitHubPATForRunDispatch, package-level functions that demand a
// *secrets.Manager the caller must already hold — the same shape, and for
// the same reason, as projects.OpenCredentialsForRunDispatch: the API
// process never builds a Manager, so no route handler can reach plaintext
// even by calling the function directly. See internal/secrets/doc.go's
// "run-dispatch-only decryption" invariant.
package integrations
