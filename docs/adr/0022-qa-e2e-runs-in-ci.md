# 0022 — `make qa-e2e` runs in CI, against an image-built frontend

Status: accepted

## Context

`scripts/qa-e2e.mjs` drives 29 end-to-end UI scenarios through the real app in
a real browser. Until now nothing ran it except a person who remembered to.

That cost three days. Commit `0422d04` added an "API base URL" field beside
"Base URL" on the create-project form; `getByLabel` matches a substring, so
`getByLabel('Base URL')` began resolving to both inputs and every scenario that
fills that form died on a Playwright strict-mode violation. Six of the 29 went
red — the create-project gate and the project listing, the check that a hostile
project name is stored and rendered as text rather than markup, the
double-submit guard, the refusal of a production target without an allowlist
entry, and the back-after-create duplicate guard. Every CI run over those three
days was green, because none of them ran. It was fixed in #170.

`docs/adr/0018-qa-e2e-target.md` deliberately kept `qa-e2e` out of `make test`,
because it needs a stack that is already up and seeded and `test-bats` tears
the compose stack down. That reasoning is about `make test`'s lifecycle, not
about whether the scenarios are worth gating on — CI can bring up its own
stack, in its own step, after `test-bats` has finished with the daemon.

Three things stood between the target and CI:

1. **Nothing installed a browser.** `playwright` is a dependency of the runner
   workspace; the browser binary is a separate download.
2. **`qa-e2e.mjs` could not resolve `playwright` at all in a fresh checkout.**
   A bare specifier resolves upward from `scripts/`, and only the workspaces
   have a `node_modules` — the script worked on machines that happened to have
   one at the repo root, which is why this was never noticed.
3. **The `frontend` service cannot start on the CI pool.** It bind-mounts
   `./frontend/src`, `./frontend/index.html` and `./frontend/vite.config.ts` for
   HMR. CI runs each job inside a container with the *outer* host's docker
   socket mounted, and a bind mount is resolved by whichever daemon runs the
   container — so the outer daemon looks `./frontend/index.html` up on a host
   where this job's checkout does not exist, creates a directory in its place,
   and the container dies with "not a directory".
   `tests/ci_compose_network.bats` already guards the sibling case: it is why
   the bats e2e brings up `backend runner` by name rather than a bare `up`.

## Decision

Run `make qa-e2e` as the last gate in `.github/workflows/ci.yml`, with:

- `scripts/ci/start-stack-for-qa-e2e.sh` / `stop-stack-for-qa-e2e.sh`, following
  the pattern `start-dynamodb-local.sh` established: bring the stack up, join
  the compose network, probe each service by *name* first and by published port
  only as a fallback, export the base URLs, and detach before `down` so the
  network is not stranded on this persistent pool.
- `docker-compose.ci.yml`, a CI-only overlay that resets the frontend's three
  bind mounts. `frontend/Dockerfile` already `COPY . .`s the whole frontend, so
  the dev server serves the same checkout — baked in at build time instead of
  mounted at run time. Only HMR is lost, and no test needs it.
- `--build` on the `up`, because the bind mounts were the only thing making the
  image's staleness invisible and this pool's hosts are persistent.
- The scenarios' evidence (screenshots, link audit, `qa-report.json`) uploaded
  as an artifact on failure only.
- `tests/ci_qa_e2e.bats`, so the step cannot be quietly dropped again.

Placed last so it cannot disturb the cheaper gates: it brings up the *full*
stack under the same pinned project name (`testing-platform`) that the earlier
docker steps use, and a failure there still leaves every earlier verdict
recorded.

`qa-e2e` stays out of `make test`. ADR-0018 is unchanged.

## Consequences

- CI now builds images and runs a browser, so it is materially slower. That is
  the price of the gate; the alternative was three days of green on six broken
  scenarios.
- **CI now needs two things from the runner host** that it did not before: the
  AWS CLI (`make seed` writes the `demo-project` / `run_001` fixtures through
  it) and enough of a system to launch Playwright's chromium. The start script
  fails with a named error rather than a timeout if the AWS CLI is missing, and
  the install step asks for root before reaching for `--with-deps`.
- `docker-compose.ci.yml` uses the `!reset` tag, which needs Docker Compose
  v2.24 or newer. The start script checks `docker compose config` up front and
  says so if the runner is older. `volumes: []` is *not* an alternative:
  compose merges list attributes across files, so an empty list leaves all
  three mounts in place and the overlay silently does nothing.
- Running the scenarios inside the official Playwright container was considered
  and rejected: it needs the checkout inside the container, and a bind mount is
  exactly the thing that does not work on this pool.
- `scripts/qa-e2e.mjs` now falls back to resolving `playwright` from
  `runner/package.json` when the bare specifier fails, so it works from a fresh
  checkout with only the workspaces installed.
- The uploaded evidence is from a throwaway local stack that the next step
  destroys: the sign-in address is a fresh `qa-e2e+<timestamp>@example.com` and
  any token visible in a screenshot is dead the moment the job ends.
