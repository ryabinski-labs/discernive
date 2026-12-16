# Discernive

[![CI](https://github.com/ryabinski-labs/discernive/actions/workflows/ci.yml/badge.svg)](https://github.com/ryabinski-labs/discernive/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/ryabinski-labs/discernive/badge)](https://scorecard.dev/viewer/?uri=github.com/ryabinski-labs/discernive)

Discernive is an open-source product-assessment application for developers, QA engineers, and platform teams. It turns a product's repository or deployed non-production surface into a repeatable capability map and an evidence-backed quality report. An AI-assisted runner derives what the product does, exercises it in a controlled workflow, and reports correctness and reliability findings with the evidence behind them, so you can see what works, what failed, and what stayed untested.

![Discernive report screen showing a product score, coverage, recall, top finding, and run mode](docs/assets/screenshots/report.png)

*The report shows the score with its interval, coverage, recall, the top finding, and the run mode beside the scoring strategy and skills bundle.*

## How it works

![Diagram of a Discernive run: map, test, report](docs/assets/how-it-works.svg)

A run has three stages:

1. Map. Intake reads the source repository, comprehension derives the capability map with entry points and criticality, and recall cross-checks that map against an independent surface scan.
2. Test. Provisioning confirms the target is reachable, then the runner exercises each capability with HTTP and browser tools and keeps the evidence attached to every finding.
3. Report. Hand-off scores tested capabilities, lists coverage gaps, and keeps the run mode, skills bundle, and scoring strategy visible next to the result.

With no model API key set, the runner replays recorded fixtures in replay mode and spends no API credit.

## At a Glance

| Question | Answer |
| --- | --- |
| What is it? | An application and CLI with a Go control plane, a TypeScript AI runner, and a Vue 3 web interface. |
| Who it's for | Developers, QA engineers, and platform teams evaluating web, API, CLI, or mobile products. |
| What problem does it solve? | Turns an ad-hoc product assessment workflow into a reproducible capability map, test run, and evidence-backed report. |
| What is the outcome? | Lets you inspect scored findings, coverage gaps, and remediation guidance instead of maintaining a manual checklist. |
| Project status | Experimental M1 vertical slice; not production-ready. Scores are experimental and the original hosted production stack is decommissioned. |
| License | MIT |

## Use this when

- You want a self-hosted workflow for exploring automated product testing and evaluation.
- You are working on the Discernive codebase or learning from its runner, schemas, scoring, and safety design.
- You need deterministic offline replay of a recorded assessment run for development and tests.

## Not a fit when

- You need a supported production SaaS or guaranteed assessment accuracy: the M0 reproducibility gates did not all pass.
- You want a drop-in general-purpose test framework; this is an experimental M1 vertical slice.
- You need a commercial support contract or an uptime commitment.

## Quickstart

The shortest offline proof requires Node.js 22+ and no API key. It replays a committed fixture through the runner CLI:

```bash
git clone https://github.com/ryabinski-labs/discernive.git
cd discernive/runner
npm ci
GEMINI_API_KEY= ANTHROPIC_API_KEY= npm run cli -- run \
  --project ../samples/target-api \
  --run-id local-smoke-1 \
  --max-budget-usd 2 \
  --scope quick
```

Expected result: the runner logs `mode=replay`, completes the run, and finishes with a hand-off summary such as:

```text
runner run: finished run "local-smoke-1" — status=completed, termination_reason=completed, findings=0, capabilities=13.
```

To run the full local stack (Go API, runner worker, Vue UI, DynamoDB Local, MailHog):

```bash
cp .env.example .env
make up          # first run pulls base images over the network; no API credit
make seed        # writes local fixtures; offline, spends no API credit
```

Expected result: the UI is available at `http://localhost:21588`, the API at `http://localhost:21587`, and MailHog at `http://localhost:21589`. See "Local docker-compose stack" below.

## Screens

These screens come from the seeded local stack (`make up && make seed`) at a 1440px viewport.

### Capability map

![Capability map showing capabilities with criticality, provenance, and test status](docs/assets/screenshots/capability-map.png)

Capabilities carry their intended behavior, criticality, provenance, status, and block reason. Blocked capabilities are labeled as excluded from the score.

### Findings

![Findings list showing severity, dimension, and capability for each finding](docs/assets/screenshots/findings-list.png)

Findings carry a severity, dimension, and capability, with filters for each and a row link to the full finding.

### Finding detail

![Finding detail showing user impact, expected and observed behavior, evidence, and recommendation](docs/assets/screenshots/finding-detail.png)

Each finding shows user impact, expected and observed behavior, the evidence attached to it, and a recommended fix.

## Requirements

- Go 1.27.5+ (`backend/go.mod`)
- Node.js 22+ and npm 10+ (see `runner/package.json` and `frontend/package.json`)
- Docker or Podman with Compose v2 for `make up` and `make test-bats`
- Optional: `bats`, `golangci-lint` v2, Playwright Chromium for `make qa-e2e`

## Usage

- Replay a recorded assessment: run the Quickstart CLI command above.
- Run the offline unit suites: `make test-runner` and `make test-web` (after `npm ci` in each directory).
- Run the reproducibility harness offline: `make gates`.
- Explore `docs/PRD.md`, `docs/CONVENTIONS.md`, and `docs/adr/` for design decisions, invariants, and limitations.

## Stack

- **Backend** — Go control plane (`backend/`): API service, auth, projects, runs,
  findings, scoring, single-table DynamoDB, the reproducibility harness CLI
  (`backend/cmd/harness`).
- **Runner** — TypeScript sidecar (`runner/`) on `@google/genai`. Owns all
  agent execution and streams events back to the control plane.
- **Frontend** — Vue 3 + Vite (`frontend/`), `<script setup lang="ts">`, Pinia,
  pre-rendered public routes, light and dark themes.
- **Data & infra** — DynamoDB (single-table), SQS + Lambda, S3 + CloudFront, Steada
  (Redis), Nightlamp (observability), SES, magic-link + passkey (WebAuthn) auth. Terraform in
  `infra/terraform/` (committed as reference, never applied by an agent).
- **Skills** — a vendored, pinned bundle (`skills/`) of the specialist skills the
  runner orchestrates (`qa-agent`, `visual-qa-agent`, `performance-engineer`,
  `security-engineer`, `persona-panel`, `critical-challenger`, `ui-ux-cx-engineer`,
  `product-manager`, `audit-marketing-claims`, `issue-maintainer`,
  `agentdraft-email`).

## Setup

### Development and tests

```bash
# install dependencies from the committed lockfiles
(cd runner && npm ci)
(cd frontend && npm ci)

# run the test suites
make test-go      # Go control plane tests (DynamoDB Local enables the full suite)
make test-runner  # runner vitest suite: replay fixtures only, no live model call
make test-web     # frontend vitest + vue-tsc type check
make lint         # Go vet/gofmt + runner/frontend eslint
make test-bats    # offline end-to-end stack test (requires Docker Compose)
make gates        # reproducibility harness (offline)
```

`make test` runs the Go, runner, frontend, and offline Bats suites together and
spends no API credit. `make record PROJECT=... FIXTURE=...` is the only target
that calls a live model provider and spends real API credit; never run it in CI
or as part of a test. See `CONTRIBUTING.md` for the full contributor workflow.

## Environment variables

This section is updated by each subsystem task as it introduces configuration, per
the working rule that `README.md` is updated whenever env vars change. See
`runner/README.md` for the full description of each.

| Variable | Used by | Purpose |
|---|---|---|
| `RUNNER_MODEL_PROVIDER` | `runner` (`record`, `run`) | Which runtime drives a live run: `gemini` (default) or `anthropic`. It selects which of the two credentials below is required, so a run configured for one provider never fails asking for the other's key. |
| `GEMINI_API_KEY` | `runner` (`record`, `run`) | The default provider's credential. Held only by the runner process, never a sandbox. Unset (or empty — `docker-compose.yml` sets it to `${GEMINI_API_KEY:-}`, which is empty by default, and `run-command.ts` treats an empty string the same as unset) puts `run` into replay mode: no live model call. |
| `ANTHROPIC_API_KEY` | `runner` (`record`, `run`) | Only read when `RUNNER_MODEL_PROVIDER=anthropic`. Same handling as above: held only by the runner process, and unset or empty means replay mode. |
| `CONTROL_PLANE_URL` | `runner` (`run`, `heartbeat`) | Base URL the runner posts signed events (`POST /internal/runs/{id}/events`) and the final hand-off (`POST /internal/runs/{id}/results`) to. Unset means both stay local-only (logged to stdout) — a bare `run` still completes fully offline. |
| `RUNNER_LOG_LEVEL` | `runner` | `debug \| info \| warn \| error`, defaults to `info`. |
| `RUNNER_MAX_BUDGET_USD` | `runner` (`run`) | Default per-run cost ceiling in USD; overridable per invocation with `--max-budget-usd`. |
| `RUNNER_FIXTURES_DIR` | `runner` (`record`, `replay`) | Directory bare fixture names resolve against. |
| `RUNNER_HMAC_SECRET` | `backend` (`cmd/api`), `backend` (`cmd/dispatcher`), `runner` | Shared secret `POST /internal/runs/{id}/events` and `POST /internal/runs/{id}/results` are HMAC-signed/verified with (`internal/transport`'s `hmac-http` Transport). Defaults to a published local-dev-only value in `APP_ENV=local`; required (and must differ from that default) in every other env — see `backend/internal/config`. Every service must be set to the identical value. |
| `AUTH_ALLOWED_EMAILS` | `backend` (`cmd/api`) | Comma-separated operator emails allowed to request magic links and use sessions. Required in production. |
| `WEBAUTHN_RP_ID` / `WEBAUTHN_RP_ORIGINS` | `backend` (`cmd/api`) | Passkey relying party. `WEBAUTHN_RP_ID` is the effective domain with no scheme or port (`discernive.com`, `localhost`); `WEBAUTHN_RP_ORIGINS` is the comma-separated list of full **frontend** origins a ceremony may start from — the same origin `APP_BASE_URL` names, never the API's. Leave both unset to disable passkeys: `/auth/webauthn/*` then answers `feature_not_configured` and the emailed magic link remains the whole sign-in surface. Explicit per environment on purpose — an RP ID that silently followed a misconfigured base URL would stop every already-registered passkey from verifying. |
| `PRODUCTION_TARGET_TESTING_ENABLED` / `PRODUCTION_TARGET_ALLOWED_HOSTS` / `PRODUCTION_TARGET_ALLOW_PUBLIC_HOSTS` | `backend` (`cmd/api`) | Server-side production-target policy. It requires an operator acknowledgement; public-host mode is production-only and refuses private, loopback, link-local, cluster, and metadata destinations. See `docs/production-target-testing.md`. |
| `TARGET_BASE_URL` | `runner` (`run`) | Mode B target base URL — when set, `run` provisions a real target (an HTTP readiness check) instead of every capability landing `blocked`. The dispatcher sets this from the claimed run's project (`base_url`). |
| `TARGET_ATTESTATION_SIGNED_BY` / `TARGET_ATTESTATION_SIGNED_AT` / `TARGET_ATTESTATION_STATEMENT` | `runner` (`run`) | The non-production attestation Mode B provisioning requires alongside `TARGET_BASE_URL`. `TARGET_ATTESTATION_STATEMENT` defaults to a fixed statement when `TARGET_BASE_URL` is set and this is omitted. |
| `RUNNER_COMMAND` / `RUNNER_ENTRYPOINT` | `backend` (`cmd/dispatcher`) | The subprocess the dispatcher execs per claimed run — defaults to `node` / `/app/runner/dist/index.js` (the runner CLI baked into the same image; see `docs/adr/0008-dispatcher-runner-combined-image.md`). |
| `DISPATCH_POLL_INTERVAL_SECONDS` | `backend` (`cmd/dispatcher`) | How often the worker polls the GSI2 run queue. Defaults to 2s. |
| `DIGITALOCEAN_TOKEN` (or `DO_API_TOKEN`) | `backend` (`cmd/api`) | Enables on-demand sandbox provisioning. Unset, the API neither creates the node pool nor scales the runner, and every enqueued run stays `queued`. See `docs/ephemeral-sandbox.md`. |
| `SANDBOX_RUNNER_DEPLOYMENT` / `SANDBOX_NAMESPACE` | `backend` (`cmd/api`) | The Deployment the API scales to 1 when a run is enqueued and back to 0 when the queue drains. Defaults `discernive-runner` / the pod's own namespace. Requires a mounted service account token and the `deployments/scale` Role in `infra/kubernetes/production/api.yml`. |

Secrets (the model API key, `AGENTDRAFT_API_KEY`, Stripe test keys, DynamoDB/SSM
credentials) are never committed — see `.env.example` at the repo root, which
lists every variable `docker-compose.yml` consumes with a safe local default,
and `docs/CONVENTIONS.md` § Hard invariants on redaction. Copy it to `.env`
(gitignored) to override any default locally.

## Production stack start/stop

> **Reference only:** the original hosted production infrastructure described in this section was decommissioned. The manifests and scripts remain in the repository as deployment reference.

`scripts/discernive-stack.sh` scales the two always-on Discernive Deployments
(`discernive-api`, `discernive-monitor`) on the shared `runner-cluster` between
their baseline replica counts and zero:

```bash
./scripts/discernive-stack.sh status   # desired/ready replicas for each deployment
./scripts/discernive-stack.sh up       # scale to baseline (api=2, monitor=1)
./scripts/discernive-stack.sh down     # scale both to 0 — takes the app offline; asks first
```

It acts on only those two Deployments — never another project's workloads, and
never a node pool. `down` prints an offline warning and prompts for confirmation;
in a non-interactive shell it refuses unless you pass `--yes`.

**This does not reduce cloud cost.** `runner-cluster`'s worker nodes bill 24/7
regardless of pod replicas, so scaling to 0 frees CPU/RAM but leaves the
DigitalOcean invoice unchanged. Real savings require shrinking or removing a
node pool, which affects every project sharing those nodes.

`discernive-runner` is not scaled by this script: it only schedules onto the
dedicated tainted `discernive-sandbox` node pool, so its lifecycle belongs to
`scripts/ephemeral-sandbox.sh` (and the API's on-enqueue provisioning plus idle
reaper). Pass `--with-runner` to chain to that script, which provisions the node
pool. Targets are overridable with `KUBE_CONTEXT`, `KUBE_NAMESPACE`, and
`DISCERNIVE_DEPLOYMENTS="name=replicas ..."`. See `docs/ephemeral-sandbox.md`.

## Local docker-compose stack

`docker compose up` on a clean checkout brings every service (dynamodb-local,
mailhog, a `db-init` table-bootstrap step, backend, frontend, and the `runner`
worker) to healthy with no manual step — see the root `docker-compose.yml`'s
header comment for the exact startup ordering and `.env.example` for every
variable it consumes. Host ports are this environment's assigned range
(21584-21599); container-to-container traffic addresses other services by
their Docker DNS name (`backend`, `dynamodb-local`, `mailhog`) instead.

| Service | Env var | Host port (default) | Container port | Reachable at |
|---|---|---|---|---|
| dynamodb-local | `DYNAMODB_LOCAL_PORT` | 21584 | 8000 | `http://localhost:21584` |
| mailhog — web UI + API | `MAILHOG_UI_PORT` | 21589 | 8025 | `http://localhost:21589` |
| mailhog — SMTP | `MAILHOG_SMTP_PORT` | 21586 | 1025 | `smtp://localhost:21586` |
| backend | `BACKEND_PORT` | 21587 | `${PORT:-8080}` | `http://localhost:21587` |
| frontend | `FRONTEND_PORT` | 21588 | `${VITE_PORT:-21588}` | `http://localhost:21588` |
| `runner` | — | not published | — | container-to-container only (`sample-targets` network, plus this stack's default network) |

`MAILHOG_UI_PORT`'s default is 21589, not 21585 — moved by
`docs/adr/0010-compose-stack-external-network-and-mailhog-port.md` after a
stale container set (this project's own leftover from an earlier `up`, or a
sibling checkout of this repo) holding host port 21585 made `make up` fail
with `cannot bind tcp port :21585: address already in use`. No other
service's published port changed.

`docker compose down -v` removes the stack cleanly (there is no named volume —
dynamodb-local runs `-inMemory`, so state never outlives a container restart)
and the next `up` recreates the table automatically.

### The `runner` service: a long-lived run-execution worker

`runner` is **not** a one-shot job — it runs `backend/cmd/dispatcher`
(`restart: unless-stopped`), which polls the GSI2 run queue every
`DISPATCH_POLL_INTERVAL_SECONDS` (default 2s), atomically claims one queued
run at a time (`RunRepository.Claim` — `queued` → `running`; a second
dispatcher racing the same run gets `ErrConflict` and moves on to the next
one, never a crash), and executes it by shelling out to the runner CLI's own
`run` command (`internal/dispatch.ExecRunExecutor` — the injected exec seam;
see `docs/adr/0008-dispatcher-runner-combined-image.md` for why the Go
dispatcher and the TypeScript runner CLI ship in one combined image). This is
what makes `POST /projects/{id}/runs` actually drain: nothing else in this
stack claims or runs a queued run.

`docker compose logs runner` shows `dispatch: claimed run ...` followed by
the runner CLI's own phase-by-phase log lines (`[intake] ...`,
`[comprehension] ...`, `[testing] ...`, `[handoff] ...`) for every run it
executes. With `ANTHROPIC_API_KEY` unset (the default — see "Running a live
vs replayed run" below), every run replays a recorded fixture instead of
calling the model, so the whole loop — `queued` → `running` → `completed`,
a non-zero `product_score`, populated findings, and a human-readable SSE
event stream — works with zero API spend. `tests/e2e_offline_run.bats`
(`E2E_RUN_QA_LIVE=1 bats tests/e2e_offline_run.bats`) drives exactly this
scenario against the real stack.

### Running the CLI directly (replay mode, no API key)

The same `runner run` command the worker execs is a normal CLI a developer
can run by hand, against any checked-out project directory, entirely
offline (`npm run cli -- run ...` locally, or `runner run ...` once
installed):

```sh
cd runner
ANTHROPIC_API_KEY= npm run cli -- run \
  --project ../samples/target-api \
  --run-id local-smoke-1 \
  --max-budget-usd 2 \
  --scope quick
```

With `ANTHROPIC_API_KEY` unset (or `--replay` passed explicitly), this is
replay mode: `runPipeline` is driven by `target-api`'s recorded `SdkClient`
fixture set — comprehension from the current convention
(`runner/fixtures/pipeline/target-api/comprehension/`), testing from the
legacy path it was recorded to before that convention landed
(`fixture-project.ts`'s read-only fallback, e.g.
`runner/fixtures/testing/target-api/meta.json`; a freshly `make record`-ed
fixture would land under `runner/fixtures/pipeline/target-api/testing/`
instead — see "Running a live vs replayed run" below for the single
convention new fixtures use) — instead of a live model call. No network
call to a model provider is made, no API credit is spent, and the run still
produces a real hand-off (capabilities, findings, a termination reason).
With no `CONTROL_PLANE_URL` configured the
hand-off is logged to stdout instead of posted anywhere, so this works with
nothing else running at all. Set `CONTROL_PLANE_URL`/`RUNNER_HMAC_SECRET` (as
`docker-compose.yml` does for the `runner` service) to post the signed
hand-off to a real control plane, and `TARGET_BASE_URL` (+
`TARGET_ATTESTATION_SIGNED_BY`/`TARGET_ATTESTATION_SIGNED_AT`) to provision a
real Mode B target instead of every capability landing `blocked`.

## Sample targets compose stack

There are **two** compose files, and they are deliberately never brought up
by the same bare command:

| File | What it starts | Command |
|---|---|---|
| `docker-compose.yml` | the platform itself (dynamodb-local, mailhog, backend, frontend, runner) | `docker compose up -d` |
| `docker-compose.samples.yml` | the fixture apps the reproducibility harness and manual runner testing point at (`samples/target-web`, `target-api`, `target-cli`) | `docker compose -f docker-compose.samples.yml --profile samples up -d` |

The samples file's services all carry `profiles: ["samples"]`, so even
`docker compose -f docker-compose.samples.yml up` (the `--profile` flag
forgotten) starts nothing — bringing sample targets up is always an explicit
opt-in, and `docker compose up` against the plain `docker-compose.yml` never
starts a target, gates on one, or restarts because one isn't running.

Both files reference the `sample-targets` network as `external: true` —
neither creates it (`docs/adr/0010-compose-stack-external-network-and-mailhog-port.md`).
`make up` creates it first if it doesn't already exist
(`scripts/ensure-sample-targets-network.sh`, idempotent), so the normal demo
order (`make up`, then the samples command above) always works. Running the
samples command *before* `make up` has ever run fails with a clear "network
sample-targets declared as external, but could not be found" error.

Sample targets sit on their own `sample-targets` Docker network, isolated
from the network the platform services share: no platform service declares
a `depends_on` on a target, and no platform service is attached to
`sample-targets` at all. This isolation is intentional, not an oversight —
the runner is only ever supposed to reach a target the same way it reaches a
real customer's deployed app in Mode B (`docs/PRD.md` §5): as a plain,
user-supplied `base_url`, never as a compose-level dependency the platform
stack's startup ordering or health depends on. A container that does need to
resolve a target by name (a developer's shell, or later
`backend/cmd/harness`) attaches to `sample-targets` explicitly
(`docker run --network sample-targets ...`) and then resolves it at its
fixed hostname/port, e.g. `http://target-api:7102`; from the host the same
service is reachable at `http://localhost:7102`.

Today `target-web` (port 7101) and `target-api` (port 7102) are
implemented — `target-cli` (7103) is added by its own task, a service
block appended to `docker-compose.samples.yml`; see that file's header
comment. All three hostnames are pre-authorized in the production-hostname heuristic
`internal/safety` runs on every `base_url` a project is created or updated
with (`backend/internal/safety/rulesdata/default_rules.yaml`'s `dev_hosts`
allowlist) — creating a project pointed at `http://target-api:7102` is
always accepted, the same way `https://app.acme.com` (a known-SaaS
production-looking host) is always refused.

## Endpoints

Implemented today:

```
GET    /healthz                             # liveness probe → 200 {"status":"ok"}
POST   /auth/magic-link                     # aliases: /auth/request, /auth/request-link
POST   /auth/verify · GET /auth/verify      # single-use, 15min TTL token → bearer session
GET    /auth/me                             # requires Authorization: Bearer <session>
POST   /auth/logout                         # revoke the current bearer session (204)
GET    /auth/webauthn/status                # whether this deployment has passkeys at all
POST   /auth/webauthn/login/options         # passkey sign-in, discoverable (no email taken)
POST   /auth/webauthn/login/verify          # verified assertion → bearer session
POST   /auth/webauthn/register/options      # session required: a passkey signs in on its own
POST   /auth/webauthn/register/verify       # ?name=<label>; body is the raw attestation
GET    /auth/webauthn/credentials           # this user's registered passkeys (no key material)
DELETE /auth/webauthn/credentials/{id}      # remove one passkey
GET    /integrations/agentdraft             # tenant's AgentDraft test mailbox (never the key)
PUT    /integrations/agentdraft             # save/rotate it; the key is verified before storing
DELETE /integrations/agentdraft             # disconnect it
GET    /integrations/github-pat             # account-wide GitHub token (never the token)
PUT    /integrations/github-pat             # save/rotate it; verified against GitHub before storing
DELETE /integrations/github-pat             # disconnect it
POST   /projects                            # create a project (repo URL/local path, or a
                                             #   Mode B base_url + non-production attestation)
GET    /projects                            # list projects for the session's tenant
GET    /projects/{id}                       # one project
PATCH  /projects/{id}                       # update a project
GET    /github/installations                # tenant-scoped synchronized GitHub App installations
POST   /github/installations/{id}/sync      # synchronize one installed App's repository selection
GET    /projects/{id}/capabilities          # current capability map
POST   /projects/{id}/capabilities          # add a user-authored capability
PATCH  /capabilities/{capId}                # edit a capability (provenance-tracked)
DELETE /capabilities/{capId}                # soft-remove a capability (excluded from the
                                             #   score, kept visible with the stated reason)
POST   /capabilities/{capId}/restore        # undo a soft removal
GET    /capabilities/{capId}/history        # edit/provenance history for one capability
POST   /projects/{id}/runs                  # enqueue a run (queued, GSI2 run queue)
GET    /projects/{id}/runs                  # list runs for a project
GET    /runs/{id}                           # run status, score, coverage
GET    /runs/{id}/events                    # live timeline, SSE (event:/data:/id:, 15s heartbeat,
                                             #   Last-Event-ID replay)
POST   /runs/{id}/cancel                    # queued|running -> cancelled; 409 if already terminal
POST   /internal/runs/{id}/events           # runner → control plane, HMAC-signed (not
                                             #   session-guarded — see internal/transport)
POST   /internal/runs/{id}/results          # runner's final hand-off → control plane, same
                                             #   HMAC envelope as /events; persists capabilities/
                                             #   findings/dimension results and drives the run to
                                              #   completed with an internal/scoring-computed score
GET    /internal/runs/{id}/source            # runner-only, run-token-authorized commit-pinned archive
GET    /runs/{id}/report                    # internal/scoring.Report — always carries
                                             #   coverage_percent/recall_estimate_percent/
                                             #   score_integrity alongside product_score
GET    /runs/{id}/report.json               # export: /report's body + exported_at
GET    /runs/{id}/findings                  # ?dimension=&severity=&capability_id=,
                                             #   severity-ordered (prioritized fix list, UX-7);
                                             #   unconfirmed findings under a separate key
GET    /findings/{id}                       # one finding with its evidence
```

## Sign-in

Sign-in is passwordless, and always offers two ways in:

- **Emailed magic link** — single-use, 15-minute token. This is the way in on a
  new device and the recovery path if every passkey is lost, so it is never
  the *only* thing a user has.
- **Passkey (WebAuthn)** — the fast returning-user path, offered on the sign-in
  page whenever the browser can run the ceremony *and* the deployment has a
  relying party configured. The page asks `GET /auth/webauthn/status` first,
  so a deployment with passkeys off shows no button that can only answer
  `not_configured`. Manage them at `/settings/passkeys`; that page says the
  same thing rather than offering a registration form that cannot work.

There is no password anywhere, and no API-key sign-in: `POST /auth/agentdraft`
existed briefly and was removed, because a key that authenticates a human is a
long-lived bearer secret with neither a passkey's phishing resistance nor a
magic link's expiry. A regression test (`TestNoAPIKeySignInRouteIsRegistered`)
keeps it gone.

Notes on the passkey implementation:

- Login is **discoverable** (usernameless): no email is collected, so the
  endpoint cannot be used to ask whether an account exists — the same
  enumeration property `POST /auth/magic-link` has by always answering 200.
- The WebAuthn user handle is the **user id**, not the email. An email is
  mutable; binding credentials to it would break every passkey on an address
  change and let a reassigned address inherit one.
- A ceremony is stored server-side keyed by the **SHA-256 of its challenge**
  and consumed by a conditional delete, so it is single-use even under two
  concurrent completions. The challenge itself is never written down.
- A registration challenge cannot complete a login: the ceremony type is
  recorded with it and checked on redemption.
- A sign-counter regression (the standard clone signal) is refused rather than
  accepted; the user still has the magic link.
- Passkeys are **opt-in per deployment**. With `WEBAUTHN_RP_ID` /
  `WEBAUTHN_RP_ORIGINS` unset, the endpoints answer `feature_not_configured`
  and magic link is the whole surface — and `GET /auth/webauthn/status`
  answers `{"enabled":false}` so the sign-in page leaves the passkey button
  off instead of offering one that cannot succeed. The compose stack defaults
  them to `localhost` and the frontend origin, so `make up` has passkeys on;
  blanking them in `.env` disables passkeys for a bare `go run` backend but
  not for compose, which needs the service environment overridden instead.
  Production sets both in `infra/kubernetes/production/api.yml`.

## AgentDraft test mailbox (per tenant)

Some products under test have no password — their whole auth contract is "we
email you a link". To reach anything behind such a login, a run needs an inbox
it can read. That inbox is an [AgentDraft](https://agentdraft.io/docs#mailbox)
mailbox, and it is configured **once per tenant** at `/settings/integrations`,
not per project.

This is only about signing in to the *product being tested*. It has nothing to
do with signing in to Discernive itself.

What lives where, and why the seam is there:

| Scope | Values | Reason |
| --- | --- | --- |
| **Tenant** (`/settings/integrations`) | `mailbox_api_key`, `mailbox_base_url`, `login_email` | These describe the AgentDraft **account**, and a tenant has exactly one — AgentDraft routes one inbox address per agent. Rotating the key here reaches every project on its next run. |
| **Project** (New/Edit project) | `login_request_path`, `login_verify_path`, `login_refresh_path`, `login_token_param` | These describe **that product's** login route. Two products under one tenant share an inbox but not a login endpoint. |

Mechanics:

- `PUT /integrations/agentdraft` proves the key against `GET /v1/mailbox/me`
  **before** storing anything, so a mistyped or revoked key fails in the
  settings screen rather than minutes into a run as an unreachable capability.
- The key is sealed with the same envelope encryption as project credentials
  (`internal/secrets`) and is never returned by any endpoint — responses carry
  `has_api_key`, not the value.
- The dispatcher merges the tenant's values into every run's credential map
  (`internal/dispatch.mergeAgentDraftCredentials`). The tenant always wins:
  projects sealed before this existed may still carry their own copies, and
  those stale values are dropped so a rotated key cannot be bypassed.
- A project may no longer set the three tenant-owned names at all; the API
  refuses them with a message pointing at Settings → Integrations.
- If the connected agent has inbound mail disabled, the settings screen says
  so — that configuration stores fine and then fails every magic-link run.

### One GitHub token for the account, overridable per project

A `github_pat` project reads its repository with a fine-grained GitHub token.
That token is configured **once for the account** at `/settings/integrations`,
and every project that does not carry one of its own inherits it.

Unlike the mailbox above, a project *may* override it, and the difference is
not a preference. AgentDraft routes exactly one inbox address per agent, so a
project naming its own address would be naming a mailbox that receives no
mail. A GitHub token has no such property: a tenant testing an open-source
product and a private one legitimately needs two, and a fine-grained token
scoped to three repositories cannot reach a fourth however it is configured.

Resolution order, applied once at enqueue:

1. the project's own token, if it has one;
2. otherwise the account-wide token;
3. otherwise the run is refused, naming both ways out.

Mechanics:

- `PUT /integrations/github-pat` proves the token against `GET /user` **before**
  storing anything, so a mistyped or revoked token fails in the settings screen
  rather than at the next run of every project in the account.
- Only fine-grained tokens (`github_pat_...`) are accepted. A classic token
  carries every permission its owner holds on every repository they can see,
  and this control plane clones repositories with it.
- The token is sealed with the same envelope encryption as project credentials
  and is never returned by any endpoint — responses carry `has_token`, not the
  value. A project response carries `repo.has_github_pat` so the edit form can
  tell "this project has its own" from "this project inherits".
- GitHub's reported expiry is stored and shown. A fine-grained token expires by
  default, and its expiry takes every project relying on it with it.
- The resolved token is sealed onto the *run*, so rotating the account token
  cannot strand a run already in flight.

See `backend/README.md`'s "Verifying the magic-link flow end to end" and
"Runs, SSE events, and internal event ingest" sections for `curl` walkthroughs.
Everything else is not implemented yet — delta compare, PDF export,
GitHub callbacks/webhooks, and GitHub issue filing remain later work:

```
GET    /runs/{id}/report.pdf
GET    /projects/{id}/compare?from=&to=     # delta report
PATCH  /findings/{fp}                       # dismiss / wontfix
POST   /runs/{id}/issues                    # opt-in GitHub filing
POST   /integrations/github/callback · POST /webhooks/github
```

This section is updated with real routes as `backend/internal/routes` lands.

## Repo ingestion

A project's repo source is a **repo URL**, a **local path**, or a
tenant-authorized **GitHub App repository** (`repo.kind`: `"url"`,
`"local_path"`, or `"github_app"`, `POST`/`PATCH /projects`). All sources
are resolved through the same `RepoSource` seam
(`runner/src/repo/` — `docs/CONVENTIONS.md`'s seam list) and all end up as a
temporary, read-only working copy the runner phases read from:

Production rejects arbitrary URL-backed sources. A platform operator may allow
an exact trusted HTTPS repository URL through
`PRODUCTION_REPOSITORY_ALLOWED_URLS`; every other URL remains rejected.

- **`local_path`** (`LocalPathRepoSource`) copies an already-checked-out
  directory on the runner's own host into a temp dir.
- **`url`** (`ShallowCloneRepoSource`) runs `git clone --depth 1` from the
  URL into a temp dir. The clone never reads or writes any credential store
  (`-c credential.helper=`, `GIT_CONFIG_NOSYSTEM`, no ambient askpass) and
  never pushes, opens a PR, or files an issue against the source repo — it
  is a one-way, read-only checkout, nothing else.
- **`github_app`** is selected only from a GitHub App installation synchronized
  under the caller's tenant. At enqueue time the API exchanges its API-only
  App key for a short-lived installation token, resolves the selected ref to
  an immutable commit SHA, and records that identity on the run. The runner
  receives only a per-run source token and a streamed commit archive from
  `GET /internal/runs/{id}/source`; it never receives the App key,
  installation token, repository URL credentials, or AWS credentials.

Either way the checkout is chmodded read-only on disk, `.claude/**` and
`CLAUDE.md` are excluded from every listing and read (never sent to the
model, never appear in a prompt or transcript — a prompt-injection vector,
not a config source), and the temp directory is removed once the run
finishes (`RepoSource.dispose()`, called by `runner/src/cli/commands/run-command.ts`
in a `finally`, so a failed or degraded run still cleans up).

The dispatcher forwards URL sources as `--repo-kind url`, local paths without
a source flag, and GitHub App runs as `--repo-kind snapshot`. The snapshot
extractor accepts only regular files/directories, rejects archive traversal,
links, devices, `.git`, and unsafe paths, and makes the working tree read-only.

### Private GitHub sources

Create a GitHub App with repository **Contents: Read-only** and install it
only for the repositories Discernive should test. Configure these API-only
values in the `discernive-api-runtime` secret (or local `.env`); never add
them to the runner deployment:

```text
GITHUB_APP_ENABLED=true
GITHUB_APP_ID=<GitHub App ID>
GITHUB_APP_PRIVATE_KEY_BASE64=<base64-encoded RSA PEM>
GITHUB_API_BASE_URL=https://api.github.com
```

In the authenticated project form, choose **GitHub App**, paste the GitHub
installation ID, click **Sync installation**, select a repository, and choose
a branch, tag, or commit. The API resolves that value to a commit before the
run is queued, so later branch movement cannot alter the run's source.

As an alternative for a single repository, choose **GitHub token
(fine-grained)** and provide a fine-grained personal access token restricted
to that repository with **Contents: Read-only**. The API envelope-encrypts the
token before persistence and uses it only to resolve and stream a commit-pinned
archive; the runner receives neither the token nor GitHub credentials. The
token is never returned by the project API and must be replaced or revoked in
GitHub when access is no longer required.

## Frontend session persistence

`frontend/src/stores/session.ts` persists the bearer access token to
`localStorage` (written on sign-in, removed on logout or any `401`) and
`frontend/src/stores/sessionBootstrap.ts` re-validates a persisted token
against `GET /auth/me` once at app boot, before the router's `requiresAuth`
guard evaluates — see `frontend/README.md`'s "Session persistence" section
for the full mechanism. This is a **deliberate M1, single-tenant demo
choice**, not an oversight: it's what lets a reload or a direct URL (e.g.
`/projects/new`) keep the user signed in without any backend change.
Migrating to an **httpOnly refresh cookie** — which needs backend
`Set-Cookie` support and CORS credential wiring that don't exist yet — is
**deferred**; see `docs/adr/0012-frontend-token-persistence-localstorage.md`
for the recorded decision and what the eventual migration requires.

## M0 gates: measured status

The four M0 reproducibility gates (NFR-9 score spread, NFR-14 finding-set
Jaccard, NFR-15 comprehension recall, NFR-16 cost — `docs/PRD.md` §11, §13)
have been measured on live data, not synthetic fixtures. **NFR-9 fails on
two of three archetypes**: Product Score spread is 5.74–11.89 points on
target-web and 10.71–11.17 on target-cli against a ≤5 target; target-api is
inside the target at 2.20–4.07. **NFR-14 fails on one of three archetypes**:
normalized Jaccard is 0.92 (target-api), 0.87 (target-cli), 0.57 (target-web)
against ≥0.8; target-web's five runs found 4/7/5/6/7 of seven planted
defects, a detection spread rather than a naming one (ADR 0021). NFR-15
(recall) and NFR-16 (cost) pass. Full verdict, root cause and caveats:
`docs/m0-verdict.md`. Generated Gates table (source of truth on any
disagreement with this section): `docs/m0-gates.md`.

The fixture corpus under `runner/fixtures/pipeline/` is live-captured: 30
`capture:"live"` fixtures across the three reference archetypes
(`target-web`, `target-api`, `target-cli` — 5 comprehension + 5 testing
repeat runs each), recorded on `gemini-3.1-pro-preview`. Capture used a
Gemini API key held only by the runner process and never by the sandbox, not
a Claude credential — an earlier corpus captured on `claude-sonnet-5` via
`CLAUDE_CODE_OAUTH_TOKEN` (a Claude Max OAuth login forwarded from the macOS
keychain), not a funded API key, and the before/after gate comparison is in
`docs/m0-verdict.md`. Full spend accounting ($22.67 kept for the current
corpus): `docs/m0-capture-log.md`.

## Running a live vs replayed run

Two distinct things are called "a run" in this repo and they must not be confused:

- **A live run** — the runner drives a real Claude Agent SDK session against a real
  (sandboxed) product-under-test and spends real API credit.
- **A replayed run** — `runPipeline` is driven by a recorded `SdkClient` fixture from
  `runner/fixtures/` instead of a live model call. No network call, no API credit,
  fully deterministic. This is what `make test`, CI, and the `runner` compose
  service run by default.

The decision rule `runner run` (`cli/commands/run-command.ts`) actually
applies — identically in `docker compose` and on a bare developer host, no
special-casing either way:

> The active provider's key unset (or empty, or `--replay` passed) ⇒ replay.
> A non-empty key for the active provider ⇒ live.

That is the whole rule: `replayMode` is computed as `forceReplay ||
activeModelApiKey(env) === undefined` — a plain environment-variable check,
nothing else. `activeModelApiKey` reads `RUNNER_MODEL_PROVIDER` (default
`gemini`, the only accepted value) and returns that provider's key only,
treating empty the same as unset. Inside `docker compose` the key is unset by
default, so every run there replays a fixture. Leaving it unset on a developer
host behaves identically — replay, not live — because there is no keychain or
OAuth lookup anywhere in that expression, or anywhere else under `runner/src`.
`make record` (`record/record-command.ts`) is stricter still: it calls
`requireActiveModelApiKey`, which throws a `ConfigError` naming
`GEMINI_API_KEY` outright when that key is missing — there is no replay
fallback for recording, and no live fallback without the key either.

An earlier corpus was captured through `@anthropic-ai/claude-agent-sdk`, which
this machine's Claude Max OAuth login could authenticate with
`ANTHROPIC_API_KEY` unset (`docs/m0-auth-spike.md` records that spike). That
dependency and its spike script are gone: the runner has one runtime,
`@google/genai`, and it authenticates with `GEMINI_API_KEY` or does not run
live at all. There is no OAuth path to any provider from this CLI.

Whichever path a run actually took is never left to be inferred, though:
every hand-off carries a `run_mode` field
(`'live' | 'replay'`, computed from which concrete `SdkClient` the run was
built with, never a separate config flag) that is persisted with the run and
stamped on its report — `GET /runs/{id}/report`'s Score Integrity block, and
the `Live`/`Replay` badge `frontend`'s `ReportPage.vue` renders from it. A
report is never shown, exported, or logged without disclosing which mode
produced it.

To regenerate a fixture, `make record` now takes the project and fixture id
it actually needs — the old zero-argument invocation always failed on a
usage error before reaching the SDK call:

```bash
make record PROJECT=samples/target-api FIXTURE=target-api [RUN_ID=<id>]
```

This drives the real comprehension → testing pipeline (the same phase
functions a live run dispatches, each bound to its real
`structuredOutputSchema`, not a free-text prompt) and writes to the one
fixture-path convention described above. Commit the regenerated fixture and
say so explicitly in the PR body — fixtures are never silently updated as a
side effect of another change — and expect it to spend real API credit:
don't run it just to "see if it works."

### A failed run reaches a terminal state, not an infinite `running`

A run that hits an unrecoverable error before or during dispatch — a bad
`--project` path, a pipeline-abort error — no longer sits in `running`
forever. `runner run` reports a single `run_failed` event carrying a
human-readable reason (`cli/commands/run-command.ts`'s `reportRunFailed`),
which drives `backend/internal/runs.Service.IngestEvent`'s `running` →
`failed` transition (`internal/db.FailRun`) — the only path a run takes to
`failed` in this system. `GET /runs/{id}` then reflects the terminal status
and the reason instead of a run that ticks in `running` past the error that
actually killed it.

## Support

Use [GitHub Issues](https://github.com/ryabinski-labs/discernive/issues) for bug
reports, questions, and feature requests. This is a volunteer-maintained
experimental project with no response-time or support SLA; see
[SUPPORT.md](SUPPORT.md).

## Security

Please do not open public issues for security problems. Report vulnerabilities
privately through [GitHub private vulnerability reporting](https://github.com/ryabinski-labs/discernive/security/advisories/new)
or the process in [SECURITY.md](SECURITY.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
Contributions are accepted under the MIT license (inbound = outbound).

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 ryabinski-labs.
