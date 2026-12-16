# syntax=docker/dockerfile:1.7
#
# target-cli fixture — see README.md for what this is and its planted
# defect catalogue. Mirrors samples/target-api/Dockerfile's build/run
# split. Two binaries are built:
#   - tasks-cli         the CLI under test
#   - target-cli-shim   the Mode B HTTP test harness (port 7103) that
#                        shells out to tasks-cli — it is a harness, not a
#                        capability of the CLI, see internal/shim's
#                        package doc and README.md's first paragraph.
# The image's entrypoint is the shim; `docker run ... tasks-cli <args>`
# still works directly against the CLI binary for local, non-HTTP use.

# --- build: static binaries, no cgo, no shell in the final image -----------
FROM golang:1.27.5-alpine@sha256:e721a25341dede69b3663852da9a94e5e0fba7441ec4408b562b50aff5a41523 AS build
WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/tasks-cli ./cmd/tasks-cli
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/target-cli-shim ./cmd/shim
# The shim's subprocess needs somewhere writable to keep tasks-cli's JSON
# store; distroless ships no shell to mkdir with, so the directory is
# created here and copied in pre-owned by the nonroot user below.
RUN mkdir -p /out/data

# --- run: distroless, non-root ----------------------------------------------
FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab AS run
WORKDIR /app
COPY --from=build /out/tasks-cli /app/tasks-cli
COPY --from=build /out/target-cli-shim /app/target-cli-shim
COPY --from=build --chown=nonroot:nonroot /out/data /app/data
USER nonroot:nonroot

ENV PORT=7103
ENV TASKS_CLI_BIN=/app/tasks-cli
ENV TASKS_CLI_STORE=/app/data/tasks.json
EXPOSE 7103

ENTRYPOINT ["/app/target-cli-shim"]
