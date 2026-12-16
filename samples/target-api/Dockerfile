# syntax=docker/dockerfile:1.7
#
# target-api fixture — see README.md for what this service is and its
# planted defect catalogue. Mirrors backend/Dockerfile's build/run split.

# --- build: static binary, no cgo, no shell in the final image -------------
FROM golang:1.27.5-alpine@sha256:e721a25341dede69b3663852da9a94e5e0fba7441ec4408b562b50aff5a41523 AS build
WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/target-api ./cmd/api

# --- run: distroless, non-root ----------------------------------------------
FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab AS run
WORKDIR /app
COPY --from=build /out/target-api /app/target-api
USER nonroot:nonroot

ENV PORT=7102
EXPOSE 7102

ENTRYPOINT ["/app/target-api"]
