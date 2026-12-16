// Package auth implements passwordless magic-link authentication and
// opaque bearer-token sessions for the control plane, per docs/PRD.md §8.6
// (POST /auth/magic-link, POST /auth/verify, GET /auth/me).
//
// # Flow
//
//  1. RequestMagicLink(email) looks up (or, on first sign-in, creates) the
//     user, issues a fresh single-use token, stores its hash with a TTL, and
//     sends the raw token — embedded in a URL — through a Mailer. The
//     caller-visible outcome is identical whether or not the address was
//     already registered (docs/PRD.md FR-3.6's account-existence
//     enumeration resistance).
//  2. VerifyMagicLink(token) atomically redeems the token (single-use,
//     TTL-bounded — see docs/adr/0004-auth-token-session-keys.md) and, only
//     on success, mints a fresh opaque session token.
//  3. RequireSession is HTTP middleware that resolves a request's bearer
//     session token back to the authenticated user, rejecting anything
//     else with apperr.ErrUnauthorized.
//
// # Storage
//
// Every DynamoDB access goes through internal/db — this package never
// imports an aws-sdk-go package or talks to DynamoDB directly, per
// docs/CONVENTIONS.md. Raw tokens are never persisted or logged: only their
// SHA-256 hash (hashToken) ever leaves this package's memory — see
// docs/adr/0005-console-mailer-bypasses-redaction.md for how that invariant
// extends even to the local-dev console mailer.
//
// # Scope
//
// Single tenant for this milestone (docs/PRD.md M1): Service is
// constructed with one tenantID, and every user/token/session it creates
// or resolves belongs to that tenant. See docs/adr/0004-auth-token-session-keys.md.
package auth
