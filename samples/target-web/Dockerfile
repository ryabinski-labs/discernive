# syntax=docker/dockerfile:1.7
#
# target-web fixture — see README.md for what this app is and its planted
# defect catalogue. Two build stages (frontend, backend) feed a distroless
# run stage, mirroring backend/Dockerfile and target-api/Dockerfile's
# build/run split.

# --- build: Vue frontend -----------------------------------------------
FROM node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS frontend-build
WORKDIR /src/frontend

COPY frontend/package.json frontend/package-lock.json* ./
RUN npm install

COPY frontend/ .
RUN npm run build

# --- build: Go backend, static binary, no cgo, no shell -----------------
FROM golang:1.27.5-alpine@sha256:e721a25341dede69b3663852da9a94e5e0fba7441ec4408b562b50aff5a41523 AS backend-build
WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/target-web ./cmd/web

# --- run: distroless, non-root -------------------------------------------
FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab AS run
WORKDIR /app
COPY --from=backend-build /out/target-web /app/target-web
COPY --from=frontend-build /src/frontend/dist /app/dist
USER nonroot:nonroot

ENV PORT=7101
ENV STATIC_DIR=/app/dist
EXPOSE 7101

ENTRYPOINT ["/app/target-web"]
