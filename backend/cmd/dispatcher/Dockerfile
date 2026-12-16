# syntax=docker/dockerfile:1.7
#
# docker-compose.yml's `runner` service: the long-lived run-execution
# worker. It is a Go binary (backend/cmd/dispatcher — RunRepository.Claim
# against the GSI2 queue) that, per claimed run, execs the runner CLI
# (runner/ — a Node/TypeScript package) as a subprocess
# (internal/dispatch.ExecRunExecutor). Both halves are needed in the same
# container: the dispatcher supplies the atomic claim, the runner CLI
# supplies the actual phase pipeline (comprehension/testing/hand-off) —
# see docs/adr/0008-dispatcher-runner-combined-image.md.
#
# Build context is the REPO ROOT (not ./backend or ./runner alone) so a
# single Dockerfile can COPY both subtrees — see docker-compose.yml's
# `runner` service `build:` block.

# --- build: the dispatcher, a static Go binary ------------------------------
FROM golang:1.27.5-alpine@sha256:e721a25341dede69b3663852da9a94e5e0fba7441ec4408b562b50aff5a41523 AS build-dispatcher
WORKDIR /src/backend
COPY backend/go.mod backend/go.sum ./
RUN go mod download
COPY backend/. .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/dispatcher ./cmd/dispatcher

# --- build: the runner CLI, compiled TypeScript -> dist/ --------------------
FROM node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS deps-runner
WORKDIR /runner
COPY runner/package.json runner/package-lock.json ./
RUN npm ci

FROM deps-runner AS build-runner
WORKDIR /runner
COPY runner/tsconfig.json runner/tsconfig.build.json ./
COPY runner/src ./src
# Replay-mode fixtures (see the runtime stage's COPY --from=build-runner
# .../fixtures below) — copied here, into this stage, so that later COPY
# --from=build-runner has something to reference; nothing in this stage
# reads them, npm run build does not touch them.
COPY runner/fixtures ./fixtures
# See runner/package.json's `build` script: tsc only emits .ts sources, so
# the schema JSON and system-prompt markdown assets capability-map-validator.ts
# and prompts/system.ts read at runtime via fs are copied alongside it.
RUN npm run build && npm prune --omit=dev

# --- runtime: node base (the runner CLI needs `node`), non-root ------------
FROM node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS runtime
ENV NODE_ENV=production
WORKDIR /app/runner

# URL-backed projects use the runner's shallow-clone repository source.
#
# Chromium is for the browser tool (runner/src/tools/browser.ts) — the only
# thing in this codebase that can produce a screenshot, and the only way the
# `visual` and `usability` dimensions get measured rather than inferred from
# source. The distro build rather than Playwright's bundled one, which is
# glibc-linked and will not start on musl; PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
# below keeps the ~400MB download from being fetched and then ignored.
#
# The font packages are not optional: without them Chromium renders every
# glyph as a box, and a screenshot of boxes is worse than no screenshot — it
# looks like a rendering defect in the product under test.
RUN apk add --no-cache \
      git \
      chromium \
      freetype \
      harfbuzz \
      nss \
      ttf-freefont \
      font-noto \
      font-noto-emoji

# Fail the build if the browser is not where the runtime will look for it —
# the three paths runner/src/tools/browser.ts's resolveChromiumPath() probes.
#
# This assertion, and the chromium install above, previously lived only in
# runner/Dockerfile. ADR-0008 replaced that image with this one for the
# dispatch path (docker-compose.yml's `runner` service and
# publish-production-images.yml's discernive/runner tag both build this file,
# and nothing builds runner/Dockerfile at all), and the browser install did
# not come across. Every layer downstream then behaved exactly as designed and
# still produced no evidence: the dispatcher forwarded PLAYWRIGHT_CHROMIUM_PATH
# faithfully, it named a file this image does not contain, resolveChromiumPath
# correctly declined a path to nothing and probed its candidates, found none,
# and returned undefined — at which point Playwright reports *its own* registry
# path as missing, which reads as "chromium was never installed" and sends the
# reader to the wrong image entirely. Run dd0d91df on 2026-08-13 lost every
# screenshot and both JS-rendered dimensions to this. Keeping the assertion in
# the same file as the install is what makes the drift impossible to repeat.
RUN set -eu; \
    for candidate in /usr/bin/chromium /usr/bin/chromium-browser /usr/lib/chromium/chromium; do \
      if [ -x "$candidate" ]; then \
        echo "chromium found at $candidate"; \
        "$candidate" --version; \
        exit 0; \
      fi; \
    done; \
    echo "no chromium executable found — the browser tool would silently produce no evidence" >&2; \
    exit 1

# The Go toolchain, for products whose CLI and background surfaces *are* Go.
#
# Without it those capabilities are not hard to test — they are impossible to
# reach, and the run says so: example-math's background:notifications:send-nudges
# and send-weekly-digest are blocked "Go command not available to run
# scheduler", and example-app's cli:* capabilities are blocked "CLI binary and Go
# toolchain missing from test environment". Three capabilities across two
# products, blocked by the absence of a compiler rather than by anything about
# the products.
#
# Copied from build-dispatcher rather than `apk add go`, so the toolchain that
# tests a Go repository is exactly the one that builds this image's own
# dispatcher. Alpine's `go` package drifts from golang:N-alpine independently,
# and a runner that compiles the product under test with a different toolchain
# than the project pins is reporting on a build the project does not have.
#
# This is not the JDK situation. An Android build needs an emulator and an
# emulator needs /dev/kvm, which a pod cannot open — a toolchain alone buys
# nothing there. A Go build needs a compiler and a writable cache, and both
# are available here.
COPY --from=build-dispatcher /usr/local/go /usr/local/go
# 259MB as shipped, against chromium's 291MB in the same image — worth
# trimming, but only what `go build` provably does not read: the toolchain's
# own test corpus, the API compatibility manifests and the bundled docs. The
# standard library source stays, because building anything needs it.
RUN rm -rf /usr/local/go/test /usr/local/go/api /usr/local/go/doc /usr/local/go/misc
ENV PATH="/usr/local/go/bin:${PATH}"
# readOnlyRootFilesystem is true on this pod and /tmp is the only writable
# mount (infra/kubernetes/production/runner.yml), so every path Go writes to
# has to be pointed there explicitly. Left at their defaults these resolve
# under $HOME, which is not writable, and `go build` fails with a permission
# error that reads like a repository problem rather than a container one.
ENV GOPATH=/tmp/go
ENV GOCACHE=/tmp/go-build
ENV GOMODCACHE=/tmp/go/pkg/mod
ENV GOFLAGS=-buildvcs=false

# Same discipline as the chromium assertion above: install and proof in one
# file, so the two cannot drift apart the way ADR-0008 let the browser install
# drift out of the dispatch image.
RUN set -eu; \
    go version; \
    GOCACHE=/tmp/go-build-check go env GOROOT >/dev/null; \
    rm -rf /tmp/go-build-check

# There is no bundled Playwright browser to fall back on, by design: the
# download is glibc-linked and unusable on musl. This is what makes a wrong
# executable path a total loss of browser rather than a degraded one.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

COPY --from=build-runner /runner/package.json ./package.json
COPY --from=build-runner /runner/node_modules ./node_modules
COPY --from=build-runner /runner/dist ./dist
# Replay-mode fixtures (docs/CONVENTIONS.md "No test makes a live model
# call" extended to this worker: with no credential set for the provider
# RUNNER_MODEL_PROVIDER selects, every run this container executes replays
# one of these instead of calling the model) — see
# runner/src/record/fixture-project.ts.
COPY --from=build-runner /runner/fixtures ./fixtures

# Live phases require the vendored specialist skills. The SDK resolves its
# isolated config under /app, so the bundle must be present at /app/skills.
COPY skills/ /app/skills

COPY --from=build-dispatcher /out/dispatcher /usr/local/bin/dispatcher

# samples/target-api's source tree, baked in at build time (not a runtime
# service dependency — no depends_on, no compose-network coupling to
# docker-compose.samples.yml's target-api *service*; this is content, not
# wiring). The runner CLI's comprehension phase reads real files off
# --project via RepoSource.listFiles/readFile even in replay mode (only the
# model's *response* is faked — see runner/src/record/fixture-sdk-client.ts),
# so a project pointed at a sample needs its source present on disk inside
# this container. This is what makes the offline end-to-end scenario
# (tests/e2e_offline_run.bats) able to point a project's repo.local_path at
# /app/samples/target-api without mounting or depending on the samples
# compose stack for anything but the live HTTP target itself.
COPY samples/target-api /app/samples/target-api

# node:22-alpine ships an unprivileged "node" user (uid 1000) — run as it
# rather than root, per AR-8 / the non-root container requirement. The
# dispatcher binary needs no special privilege (only outbound network to
# dynamodb-local/backend and the ability to exec `node`, both available to
# an unprivileged user).
USER node

ENTRYPOINT ["/usr/local/bin/dispatcher"]
