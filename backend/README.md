# backend

Go control plane: API service, auth, projects, runs, findings, scoring, DynamoDB access,
and the reproducibility harness CLI (`cmd/harness`).

See `docs/CONVENTIONS.md` for package layout, naming and error-handling rules.
Owned by the backend subsystem tasks — most of this directory is scaffolding only
until they land.

## What's implemented

- `cmd/api` — HTTP entrypoint: env-driven config, structured `log/slog` JSON
  logging (redacted via `internal/redact` before it reaches stdout), graceful
  shutdown.
- `internal/config` — `Load()` reads env vars; a missing required var fails
  startup immediately, naming it.
- `internal/apperr` — the shared business-error sentinels
  (`ErrNotFound`/`ErrInvalidInput`/`ErrForbidden`/`ErrConflict`).
- `internal/routes` — the mux. `router.go` builds it from a package-level
  registry that each feature file appends to from its own `init()` — adding a
  route is a new file, never an edit to `router.go`. `errors.go` is the single
  place a Go error becomes an HTTP status + `{"error":{"code","message","details"}}`
  body. `healthz.go` registers `GET /healthz`.
- `internal/redact` — the logging redaction hook seam (`Redactor` interface +
  an `slog.Handler` wrapper). The transcript/evidence-artifact scanner in
  PRD §10.2 is a separate, later task built on the same interface.
- `internal/db` — the single-table DynamoDB storage seam (Tenant, Project,
  Run, Capability, Finding, Evidence, Event on one table, GSI1/GSI2 per
  `docs/PRD.md` §8.5). The only package that calls DynamoDB.
- `internal/repository` — one repository per entity over `internal/db`,
  speaking in `internal/models` types where the wire schema applies
  (Capability, Finding). Capability mutations append a GSI1 version
  (provenance/actor/timestamp); removal is soft (`removed`,
  `excluded_from_scoring`, a required reason) and the item stays listed.
  Run `Enqueue`/`Claim`/`Complete` operate on GSI2 with an atomic
  conditional claim. Every method returns `internal/apperr` sentinels, never
  a raw AWS error. Repository tests run against DynamoDB Local
  (`make up`, then `make test-go`; they skip, not fail, if it's
  unreachable).
- `internal/safety` — input-time production-safety heuristics (PRD §10.4,
  UX-6). `Checker.CheckHostname` refuses a project target that looks
  production (apex domain, `www.`/`api.` subdomain, a prod/production/live
  label, or a known SaaS domain) unless it's on the dev allowlist
  (localhost, RFC1918/loopback, `*.local`, `target-web`/`target-api`/
  `target-cli`); `CheckProjectConfig` refuses any postgres/mysql/mongodb
  connection string anywhere in a project's config, no exceptions. Both
  return `internal/apperr` sentinels (`ErrProductionHostname` →
  `production_hostname`, `ErrProductionDatabaseCredentials` →
  `production_database_credentials`), mapped by `internal/routes/errors.go`
  like every other business error. The dev allowlist and SaaS-domain
  blocklist are pure data in `internal/safety/rulesdata/default_rules.yaml`
  (embedded as the default; `LoadRulesFile` overrides it wholesale) —
  extending either list is a YAML edit, never a Go change.
- `internal/transport` — the signed job/event envelope shared with the
  runner (PRD §8.2). `Transport` has exactly two implementations:
  `hmac-http` (HMAC-SHA256 over `X-Tp-Signature` / `X-Tp-Timestamp`, ±300s
  clock skew, nonce-replay protection via a pluggable `NonceStore`) and
  `mtls`, a documented seam for the production channel that returns
  `ErrNotImplemented` until it's built. Golden signature vectors for the
  runner's client to verify against live in `internal/transport/testdata`;
  regenerate with `go run ./cmd/gentransportvectors`.
- `internal/auth` + `internal/routes/auth.go` — magic-link authentication
  and opaque bearer-token sessions (single tenant this milestone; see
  `docs/adr/0004-auth-token-session-keys.md`). `POST /auth/magic-link`
  (aliases: `/auth/request`, `/auth/request-link`) issues a single-use,
  15-minute-TTL token and sends exactly one email, with an identical
  response whether or not the address is already registered. `POST`/`GET
  /auth/verify` redeems the token once and returns a 30-day bearer session.
  `GET /auth/me`, behind `auth.RequireSession` middleware, returns the
  authenticated user or a `401` in the standard error envelope. `Mailer` has
  a `ConsoleMailer` (writes to stdout, bypassing the redacting logger by
  design — see `docs/adr/0005-console-mailer-bypasses-redaction.md`) and an
  `SMTPMailer` (MailHog locally via `MAIL_MODE=smtp`). Raw tokens are never
  persisted (only their SHA-256 hash) and never appear in the process's
  structured logs — asserted by `internal/auth/redaction_test.go`.
- `internal/scoring` — the pure scoring engine (PRD §6): `Score(Input)
  (Report, error)` with no I/O, clock, randomness or package state — time
  and the previous run's score arrive as Input fields. Recomputes each
  dimension's 0-5 score from `Finding` severities via the §6.2 anchor table
  (never trusts a model-authored score), rolls up to a criticality-weighted
  ProductScore + letter grade, Coverage % (blocked and soft-removed
  capabilities excluded), and the FR-1.8 recall estimate. Criticality,
  dimension-weight, confidence-multiplier and grade-threshold constants are
  documented in the package doc comment. Golden reports for the five
  required scenarios (no findings, all-critical, mixed severities,
  all-blocked, soft-removed) live in `internal/scoring/testdata`;
  regenerate with `go test ./internal/scoring/... -run TestScoreGoldenReports -update`.
- `internal/runs` + `internal/routes/runs.go` — the run lifecycle and live
  event stream. `POST /projects/{id}/runs` enqueues a run (`queued`,
  visible on GSI2's run queue) and requires a session, like every
  `/runs/{id}*` route except the internal one below. `GET /runs/{id}`
  returns status/score/coverage. `POST /runs/{id}/cancel` transitions
  `queued`/`running` → `cancelled`. `GET /runs/{id}/events` is a Server-Sent
  Events stream: each event is a named `event:` (e.g. `run_started`,
  `phase_update`), an `id:` (its sequence number), and a `data:` JSON
  payload carrying a non-empty human-readable `message`; the connection
  emits an `: heartbeat` comment at least every `routes.HeartbeatInterval`
  (15s default) and, on reconnect with a `Last-Event-ID` header, replays
  every stored event after that id with no duplicates and no gaps (it
  subscribes to live events *before* querying storage for the replay
  window, then dedupes by sequence number). `POST
  /internal/runs/{id}/events` is the **not** session-guarded channel the
  runner sidecar posts to (PRD §8.2): the request body is a JSON
  `internal/transport.Envelope`, signed via the `X-Tp-Signature`/
  `X-Tp-Timestamp` headers under `RUNNER_HMAC_SECRET`
  (`internal/transport.NewHMACHTTP`); a missing or invalid signature
  returns `401` and persists nothing. The envelope's payload is strictly
  decoded (`json.Decoder.DisallowUnknownFields`) against `{event_type,
  phase, message}` — a raw SDK tool-call dump (different/extra fields) is
  rejected as `400`, not silently accepted. Three event types
  (`run_started`, `run_completed`, `run_failed`) double as status
  transitions, each enforced by `internal/db`'s conditional writes; any
  transition outside `queued`→`running`→`completed`|`failed` or
  `queued`|`running`→`cancelled` returns `409`. Fan-out to open SSE
  connections is in-process (`internal/runs.Hub`) — see
  `docs/adr/0006-in-process-sse-fanout.md` for why, and for the
  `RunIndex` lookup item that resolves a bare run id to its owning project.

- `internal/reports` + `internal/routes/report.go`/`findings.go` — `GET
  /runs/{id}/report` builds `internal/scoring.Report` from a run's stored
  capabilities, dimension results and findings; `GET /runs/{id}/report.json`
  is the export — byte-identical to `/report`'s body plus one spliced-in
  `exported_at` field (never two independent encode paths). Every body that
  can carry `product_score` also carries `coverage_percent`,
  `recall_estimate_percent` and `score_integrity` — non-pointer, required
  fields on `scoring.Report`, so there is no code path that drops them
  (`docs/CONVENTIONS.md` hard invariant 7). `GET /runs/{id}/findings`
  filters by `dimension`, `severity` and `capability_id`; scored findings and
  FR-3.3 unconfirmed findings are always disjoint, returned under separate
  top-level keys (`findings` / `unconfirmed_findings`), and the unconfirmed
  ones never count toward any dimension's `finding_count`. Both lists are
  severity-ordered (critical → high → medium → low, PRD UX-7's "prioritized
  fix list is exactly one click from every score surface") with a
  deterministic tiebreak, so a score/report UI can link straight to this
  endpoint with no separate sort step. `GET /findings/{id}` returns one
  finding with its evidence. A run or finding belonging to another tenant,
  or that doesn't exist, is `404` — never `403`, never a distinguishable
  error — from every one of these routes.

Run it locally: `APP_ENV=local go run ./cmd/api` (see `internal/config` for
all recognised env vars, including the auth/mail ones above). Build the
container: `docker build -t backend-api backend/` — static binary, runs as
`nonroot`.

### Verifying the magic-link flow end to end (AC5)

```sh
make up   # dynamodb-local, mailhog, backend (host port 21587), frontend

EMAIL="you@example.com"
curl -s -X POST http://localhost:21587/auth/magic-link \
  -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\"}"
# -> {"message":"If an account exists for this address, a sign-in link has been sent."}

# The link is visible in MailHog's web UI at http://localhost:21589, or via its API:
curl -s http://localhost:21589/api/v2/messages | python3 -c \
  "import json,sys;print(json.load(sys.stdin)['items'][0]['Content']['Body'])"
# body contains: http://localhost:21587/auth/verify?token=<raw-token>

TOKEN="<raw-token from the link above>"
curl -s -X POST http://localhost:21587/auth/verify \
  -H 'Content-Type: application/json' -d "{\"token\":\"$TOKEN\"}"
# -> {"session_token":"...","user":{"email":"you@example.com",...}}
# a second POST with the same token now returns 401 (single-use)

curl -s http://localhost:21587/auth/me -H "Authorization: Bearer <session_token>"
# -> the same user, 200 OK; omit/garble the header for a 401 in the standard envelope
```

This exact sequence was run manually against `docker compose` (dynamodb-local +
mailhog + backend) during development: the message appeared in MailHog, the
token verified exactly once (replay returned `401`), `GET /auth/me` returned
the authenticated user with a valid session and `401` with none, and
`podman logs`/`docker compose logs backend` contained neither the raw
magic-link token nor the raw session token at any point.

### Runs, SSE events, and internal event ingest

`docker compose up` already exercises the internal ingest path automatically
on every clean bring-up, with no manual step: the `db-init` service
(`backend/cmd/seedrun`) seeds one demo run and claims it to `running`, and
the `runner` service then signs and posts one `heartbeat` event against it —
see `runner/src/cli/commands/heartbeat-command.ts` and the root
`docker-compose.yml`. `docker compose logs backend` shows
`POST /internal/runs/compose-smoke-run/events` → `201` from that alone.

To exercise a *session-authenticated* run manually (`POST /projects/{id}/runs`
isn't reachable from `db-init`/`runner` — it requires a bearer session):

```sh
make up
SESSION="<session_token from the magic-link flow above>"

# Enqueue a run for an existing project.
curl -s -X POST http://localhost:21587/projects/$PROJECT_ID/runs \
  -H "Authorization: Bearer $SESSION"
# -> {"run_id":"...","status":"queued",...}

# Watch it live (SSE) — leave this running in one terminal:
curl -N http://localhost:21587/runs/$RUN_ID/events \
  -H "Authorization: Bearer $SESSION"
# -> event: run_enqueued
#    id: 1
#    data: {"seq":1,"event_type":"run_enqueued","message":"Run was enqueued.",...}
#
#    : heartbeat        (at least every 15s while nothing else happens)

# From a second terminal, the runner sidecar's shape: a signed envelope.
# RUNNER_HMAC_SECRET must match the value the backend process is running
# with (docker-compose.yml sets the same local-dev default both places).
# internal/transport.NewHMACHTTP + cmd/gentransportvectors show the exact
# canonical-bytes/signature construction; there is no curl-only shortcut
# for a valid signature, by design (AC1).
```

A `curl` without `X-Tp-Signature`/`X-Tp-Timestamp` against
`POST /internal/runs/$RUN_ID/events` returns `401` and the SSE stream above
shows nothing new. `POST /runs/$RUN_ID/cancel` (session-authenticated)
transitions the run to `cancelled` and appears on the open stream as a
`run_cancelled` event; calling it again returns `409`.

## Linting

`backend/.golangci.yml` pins the linter set. `make lint` runs
`go vet && gofmt -l . && golangci-lint run ./...` for this directory — see
`docs/adr/0002-backend-lint-golangci.md` for why golangci-lint was added on
top of the original `go vet`/`gofmt`-only check.
