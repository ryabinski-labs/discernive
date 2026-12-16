# Contributing to Discernive

Thanks for your interest in Discernive. This is an experimental M1 project, so
focused fixes, documentation corrections, and reproducible bug reports are the
most useful contributions.

## Development Setup

Prerequisites:

- Go 1.27.5+ (see `backend/go.mod`)
- Node.js 22+ and npm 10+
- Docker or Podman with Compose v2 for the local stack and Bats integration
  suites
- Optional: `bats`, `golangci-lint` v2, Playwright Chromium

Install dependencies from the committed lockfiles:

```bash
(cd runner && npm ci)
(cd frontend && npm ci)
```

Run the checks locally before opening a pull request:

```bash
# offline unit suites
(cd backend && go test ./...)
(cd runner && npm run typecheck && npm run lint && npm test && npm run build)
(cd frontend && npm run type-check && npm run lint && npm test && npm run build)

# repository contract checks and offline end-to-end test
bats tests/
make test-bats
```

`make up` starts the local Docker Compose stack (UI on
`http://localhost:21588`, API on `http://localhost:21587`, MailHog on
`http://localhost:21589`). `make gates` runs the reproducibility harness
offline. Never run `make record` in CI or as part of a pull request: it calls a
live model provider and spends real API credit.

## Pull Requests

- Keep changes focused and explain the behavior change.
- Add or update tests for behavior changes, and keep existing tests offline
  (no live model calls, no network access).
- Run the relevant tests, lint, and type checks and list what you ran in the
  pull request template.
- Update `README.md` and docs when endpoints, environment variables, setup
  steps, or user-visible behavior change.
- Record architectural decisions that a future contributor could reasonably
  reverse as `docs/adr/NNNN-*.md` (see `docs/CONVENTIONS.md`).
- Do not include secrets, real customer data, internal hostnames, or private
  project references in code, tests, fixtures, or screenshots. Use the
  placeholder domains and test fixtures already in the repository.
- Report security vulnerabilities privately as described in
  [`SECURITY.md`](SECURITY.md), not in a public issue or pull request.

## Commit Style

Use conventional commit prefixes (`feat:`, `fix:`, `chore:`, `docs:`) and use a
feature branch such as `feat/<short-slug>` or `fix/<short-slug>`. Do not push
directly to `main`; open a pull request and let required checks run.

## Contributor License Terms

Contributions are accepted under the project's MIT license on an inbound =
outbound basis: by submitting a pull request you agree that your contribution
may be distributed under the [MIT License](LICENSE). No separate CLA or DCO
sign-off is required.

By participating, you agree to follow the
[`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).
