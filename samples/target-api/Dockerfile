# syntax=docker/dockerfile:1.7
#
# target-api fixture — see README.md for what this service is and its
# planted defect catalogue. Mirrors backend/Dockerfile's build/run split.

# --- build: static binary, no cgo, no shell in the final image -------------
FROM golang:1.27.5-alpine AS build
WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/target-api ./cmd/api

# --- run: distroless, non-root ----------------------------------------------
FROM gcr.io/distroless/static-debian12:nonroot AS run
WORKDIR /app
COPY --from=build /out/target-api /app/target-api
USER nonroot:nonroot

ENV PORT=7102
EXPOSE 7102

ENTRYPOINT ["/app/target-api"]
