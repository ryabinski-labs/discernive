# syntax=docker/dockerfile:1.7
#
# docker-compose.yml's db-init service: a one-shot container that ensures
# the single DynamoDB table (GSI1/GSI2) exists and seeds+claims one demo
# run, then exits 0. Backend and runner both depends_on:
# service_completed_successfully against this. Build context is ./backend
# (same as backend/Dockerfile) so both share go.mod/go.sum/source.

# --- build: static binary, no cgo, no shell in the final image -------------
FROM golang:1.27.5-alpine AS build
WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/seedrun ./cmd/seedrun

# --- run: distroless, non-root ----------------------------------------------
FROM gcr.io/distroless/static-debian12:nonroot AS run
WORKDIR /app
COPY --from=build /out/seedrun /app/seedrun
USER nonroot:nonroot

ENTRYPOINT ["/app/seedrun"]
