# syntax=docker/dockerfile:1.7
#
# Build context is the REPO ROOT (see docker-compose.yml's backend service:
# `context: .`, `dockerfile: backend/Dockerfile`), not ./backend — unlike
# every other image in this repo. That's the whole point of this file:
# skills/ is vendored at the repo root (docs/CONVENTIONS.md hard invariant
# 5), not under backend/, so it can only be COPYed in here if the build
# context includes it. Go source paths below are prefixed backend/
# accordingly.

# --- build: static binary, no cgo, no shell in the final image -------------
FROM golang:1.27.5-alpine@sha256:e721a25341dede69b3663852da9a94e5e0fba7441ec4408b562b50aff5a41523 AS build
WORKDIR /src

# Cache module downloads separately from source so a source-only change
# doesn't re-fetch dependencies.
COPY backend/go.mod backend/go.sum ./
RUN go mod download

COPY backend/ .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/api ./cmd/api

# --- run: distroless, non-root ----------------------------------------------
# gcr.io/distroless/static already defines and runs as an unprivileged
# "nonroot" user (uid/gid 65532) and ships no shell, no package manager, no
# writable filesystem beyond what's mounted — there is nothing in this image
# an attacker who reaches the process can pivot to.
FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab AS run
WORKDIR /app
COPY --from=build /out/api /app/api

# The pinned, hash-verified skill bundle (skills/bundle.json + its two
# vendored skills) — copied from the build context root, not the Go build
# stage, since it isn't Go source. SKILLS_DIR tells
# backend/internal/skills.Load() exactly where to find it: a compiled
# binary can't fall back to locating it relative to its own Go source file
# (that path only exists on the machine that built the image), so this
# explicit override is what makes report exports carry a non-empty
# skills_bundle_version in the containerized API — see
# internal/skills/skills.go's resolveSkillsDir doc comment.
COPY skills/ /app/skills
ENV SKILLS_DIR=/app/skills

USER nonroot:nonroot

EXPOSE 8080

ENTRYPOINT ["/app/api"]
