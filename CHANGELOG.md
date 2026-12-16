# Changelog

All notable changes to this project are documented in this file.

## Unreleased

- Replaced stale internal screenshots and the demo capture log with a README tour: report, capability map, findings, and finding detail screenshots plus a run-flow diagram.
- Added CI and license badges and updated the README introduction and headings.

## 0.1.0 — 2026-12-15

Initial open-source release of the Discernive M1 reference implementation.

- Added MIT license, contributor guide, code of conduct, security policy,
  support policy, maintainer roster, code owners, issue and pull request
  templates, and Dependabot configuration.
- Added PR validation, OSS compliance, CodeQL, OpenSSF Scorecard, fuzz, and
  tag-triggered release workflows with pinned GitHub Actions.
- Updated vulnerable JavaScript dependencies to patched versions, including
  Vue, Vitest, Vite, `@vue/test-utils`, `fast-uri`, `js-yaml`, `minimatch`,
  `glob`, `cross-spawn`, and `semver`.
- Updated the Go toolchain requirement to Go 1.27.5 and `golang.org/x/crypto`
  to v0.62.0; `govulncheck ./...` reports no vulnerabilities.
- Hardened API request handling with per-route body size limits, server read/
  idle timeouts, `Cache-Control: no-store`, and server-side session logout.
- Kept tenant mailbox integration secrets out of target-facing tool and child
  process environments.
- Confined the runner Read/Glob/Grep tools to the repository root and blocked
  paths, blocked off-origin browser navigations and private-network requests,
  redacted fine-grained GitHub PATs in the TypeScript redactor, and narrowed
  the ECR pull-refresh RBAC role in the reference manifests.
- Replaced internal environment identifiers, cluster/host names, and
  third-party product references in docs, tests, and fixtures with neutral
  placeholders.
- Clarified project scope, status, quickstart, requirements, support, security,
  and license documentation.
