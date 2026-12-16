# syntax=docker/dockerfile:1.7
#
# cmd/monitor: the standalone watcher (docs/adr/0035-the-watcher-is-a-third-process.md).
# A static Go binary with no other runtime dependency — no chromium, no
# node_modules, unlike the dispatcher's combined image, because this process
# only reads the table and an HTTP endpoint and sends mail. Build context is
# ./backend (same as backend/Dockerfile and cmd/seedrun's) so it shares
# go.mod/go.sum/source with them.

# --- build: static binary, no cgo, no shell in the final image -------------
FROM golang:1.27.5-alpine@sha256:e721a25341dede69b3663852da9a94e5e0fba7441ec4408b562b50aff5a41523 AS build
WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/monitor ./cmd/monitor

# --- run: distroless, non-root ----------------------------------------------
FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab AS run
WORKDIR /app
COPY --from=build /out/monitor /app/monitor
USER nonroot:nonroot

ENTRYPOINT ["/app/monitor"]
