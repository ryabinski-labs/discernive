# Production Target Testing Design

## Purpose

This document defines the selected broad-authorized production-testing policy. It permits public target hosts only when the API is configured with an explicit operator email allowlist; private, loopback, link-local, cluster, and metadata destinations remain rejected.

## Default Behavior

Production-looking targets remain refused unless all of the following are true:

- The API runs with `APP_ENV=production` and `PRODUCTION_TARGET_TESTING_ENABLED=true`.
- Either the exact normalized target host appears in `PRODUCTION_TARGET_ALLOWED_HOSTS`, or `PRODUCTION_TARGET_ALLOW_PUBLIC_HOSTS=true` is enabled for the production operator.
- The caller declares `target_environment: "production"` and `production_authorization: true`.
- The target is an HTTP(S) URL and is neither a private, loopback, link-local, cluster, nor metadata destination.
- The production runner's Cilium `NetworkPolicy` independently blocks private and metadata egress, including after a redirect or DNS rebinding event.
- The API accepts the request. Client-side acknowledgement never bypasses the API policy.

The initial implementation deliberately uses the deployment allowlist as the platform-operator approval. It does not claim to provide target ownership proof, action-class enforcement, expiration, or a second approver. Those controls remain required before offering broad production testing to external tenants.

## Required Product Changes

- Add the explicit `target_environment` and `production_authorization` fields to the project model and API response without returning credentials.
- Require a server-side production-only feature flag and an explicit operator email allowlist before the API accepts a production project.
- Preserve the existing non-production workflow and its required attestation.
- Before external availability, implement DNS/HTTPS ownership verification, expiry and revocation, immutable authorization/run audits, dedicated test accounts, and an action policy that constrains payments, account/role changes, deletion, exports, password changes, and access outside the test account.

## Acceptance Criteria

- A production-looking URL cannot be created with only a checkbox or client-side override; the server must enforce the configured operator and destination policy.
- The feature cannot be enabled outside `APP_ENV=production`, and production cannot start without an operator email allowlist.
- Private, loopback, link-local, cluster, and metadata destinations remain rejected in public-host mode.
- Unit and UI tests cover production authorization acknowledgement and the fail-closed configuration and policy paths.
- Ownership verification, expiry, audit, and action-policy acceptance criteria are blockers for external multi-tenant production testing.
