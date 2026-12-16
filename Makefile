# Testing Platform — tooling entrypoints.
#
# CONTRACT: every target name and the command path it invokes are fixed here. No
# later task edits this file — a target may fail until the subsystem it invokes
# lands (backend/, runner/, frontend/, scripts/), and that is expected. See
# docs/CONVENTIONS.md.
#
# EXCEPTION: task `fix-makefile-gates` is the one permitted exception to the rule
# above — it corrected the `gates` recipe's working directory (the only Go module
# lives at backend/go.mod, so invoking that package from the repo root failed with
# "go.mod file not found"). See docs/adr/0007-fix-makefile-gates-cwd.md. The
# no-later-edits rule otherwise still holds: no other task may edit this file.
#
# CI runs `make lint test` and must spend zero API credit — `test` (and everything
# it depends on) never passes a live/network flag to any subsystem.
#
# EXCEPTION 2 (task `ci-workflow`, operator-directed): added the `test-bats`
# target and wired it into `test` so the offline end-to-end proof
# (tests/e2e_offline_run.bats) actually runs instead of resting on its own
# README. It brings up the real docker-compose stack and drives one run
# through it in replay mode (GEMINI_API_KEY unset) — no API credit spent.
#
# EXCEPTION 3 (task `fix-compose-stack`): `up` now runs
# scripts/ensure-sample-targets-network.sh before `docker compose up -d`.
# docker-compose.yml's `sample-targets` network is now `external: true`
# (docs/adr/0010-compose-stack-external-network-and-mailhog-port.md) so a
# second compose project touching the same fixed network name no longer
# gets the "exists but was not created for project ..." warning — but an
# external network must already exist before compose will attach a service
# to it, and the always-started `runner` service does, so `make up` has to
# guarantee that itself now. `docker compose up -d` remains the only command
# that actually brings the stack up; the added line only ensures a
# precondition compose itself can no longer satisfy.
#
# EXCEPTION 4 (task `fix-recorder`): `record` now requires and forwards
# PROJECT/FIXTURE (and forwards the optional RUN_ID) instead of invoking
# `runner record` with zero arguments. `record-command.ts`'s `--project`,
# `--fixture` flags are `required: true` (the recorder was rewritten to
# drive the real phase pipeline against an explicit project directory
# rather than a free-text `--prompt`), so the old zero-argument recipe
# always exited on a usage error before ever reaching the SDK call path.
# See docs/adr/0011-record-drives-the-real-pipeline.md.
#
# EXCEPTION 5 (task `verify-toolchain-cleanup`): added the `clean-containers`
# target. `test-bats` (EXCEPTION 2) brings up the real docker-compose stack
# on fixed container/network names; a session that dies before its `trap
# cleanup EXIT` runs (killed rather than exited) leaves those names behind,
# and the next `make up`/`make test` on the same host then fails with
# "cannot bind tcp port ... address already in use" against its own stale
# containers. `clean-containers` is the documented recovery: it removes only
# containers/networks labeled with this repo's own compose project names
# (`testing-platform`, `testing-platform-samples`, and $COMPOSE_PROJECT_NAME
# if set) — never a bare `docker system prune`, which would also take down
# unrelated stacks on a shared host. See docs/adr/0013-clean-containers-target.md.
#
# EXCEPTION 6 (task `qa-e2e-harness`, recorded retroactively): added the
# `qa-e2e` target, which runs scripts/qa-e2e.mjs — 40 end-to-end UI scenarios
# against an already-running local stack in a real browser. It landed in
# commit 41d647b without this block; the omission went unnoticed because
# tests/repo_scaffold.bats's target-set assertion was already failing for an
# unrelated reason and so could not flag it. Deliberately not a dependency of
# `test`: it needs a stack that is already up and seeded, and `test-bats`
# tears the compose stack down. See docs/adr/0018-qa-e2e-target.md.

SHELL := /bin/bash
.DEFAULT_GOAL := help

.PHONY: help up down test test-go test-runner test-web test-bats lint generate record gates seed qa-e2e clean-containers

up: ## Start local dependencies (DynamoDB Local, mail catcher) via docker compose
	./scripts/ensure-sample-targets-network.sh
	docker compose up -d

down: ## Stop and remove local dependencies started by `make up`
	docker compose down

test: test-go test-runner test-web test-bats ## Run the full test suite — Go, runner, frontend, offline e2e. No live/network calls.

test-go: ## Run Go backend tests (testify, DynamoDB Local — no live model calls)
	cd backend && go test ./...

test-runner: ## Run runner tests against recorded SDKMessage fixtures — never a live model call
	cd runner && npm test

test-web: ## Run frontend unit tests and type-check (vitest + vue-tsc --noEmit)
	cd frontend && npm test
	cd frontend && npm run type-check

test-bats: ## Run the offline end-to-end bats suite (builds+runs the real compose stack, replay mode)
	E2E_RUN_QA_LIVE=1 bats tests/e2e_offline_run.bats

lint: ## Lint Go, runner and frontend sources
	cd backend && go vet ./... && test -z "$$(gofmt -l .)" && golangci-lint run ./...
	cd runner && npm run lint
	cd frontend && npm run lint

generate: ## Regenerate TypeScript types from the JSON Schemas in runner/src/schemas
	cd runner && npm run generate

record: ## Regenerate a runner fixture from an explicit live model run against a real project (spends API credit — commit the fixture and say so in the PR body). Usage: make record PROJECT=samples/target-api FIXTURE=target-api [RUN_ID=<id>]
	@if [ -z "$(PROJECT)" ] || [ -z "$(FIXTURE)" ]; then \
		echo "Usage: make record PROJECT=<path-to-project> FIXTURE=<fixture-id> [RUN_ID=<id>]" >&2; \
		echo "e.g.:  make record PROJECT=samples/target-api FIXTURE=target-api" >&2; \
		exit 2; \
	fi
	cd runner && npm run cli -- record --project ../$(PROJECT) --fixture $(FIXTURE) $(if $(RUN_ID),--run-id $(RUN_ID),)

gates: ## Run the reproducibility harness — the M0 gates (recall, score stability, finding stability, cost)
	cd backend && go run ./cmd/harness

seed: ## Seed local DynamoDB (via `make up`) with fixture tenants/projects/runs
	./scripts/seed-dynamo.sh

qa-e2e: ## Drive 40 end-to-end UI scenarios against the running stack (needs `make up && make seed`; no API credit)
	node scripts/qa-e2e.mjs

clean-containers: ## Remove stray containers/networks left by this repo's own compose stacks (safe to re-run; never touches other repos' or another project's containers)
	@engine=docker; command -v docker >/dev/null 2>&1 || engine=podman; \
	projects="testing-platform testing-platform-samples $${COMPOSE_PROJECT_NAME:-}"; \
	seen=""; \
	for project in $$projects; do \
		[ -n "$$project" ] || continue; \
		case " $$seen " in *" $$project "*) continue ;; esac; \
		seen="$$seen $$project"; \
		cids=$$($$engine ps -aq --filter "label=com.docker.compose.project=$$project" 2>/dev/null); \
		if [ -n "$$cids" ]; then \
			echo "clean-containers: removing containers for project '$$project'"; \
			$$engine rm -f $$cids >/dev/null 2>&1 || true; \
		fi; \
		nids=$$($$engine network ls -q --filter "label=com.docker.compose.project=$$project" 2>/dev/null); \
		if [ -n "$$nids" ]; then \
			echo "clean-containers: removing networks for project '$$project'"; \
			$$engine network rm $$nids >/dev/null 2>&1 || true; \
		fi; \
	done; \
	echo "clean-containers: done"

help: ## Show this help
	@grep -E '^[a-zA-Z0-9_-]+:.*##' $(MAKEFILE_LIST) \
		| grep -v '^help:' \
		| sed -E 's/^([a-zA-Z0-9_-]+):.*## (.*)$$/\1\t\2/' \
		| sort \
		| column -t -s $$'\t'
