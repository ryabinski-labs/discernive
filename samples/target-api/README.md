# target-api

A small order-management API — **fixture only, not a real product.** It
exists to give the reproducibility harness (`backend/cmd/harness`,
`make gates`) and the runner's comprehension/scoring pipeline a fixed,
known-defect API-only target to run against. See `samples/README.md` for
how the three sample archetypes fit together.

- Serves on **port 7102**.
- OpenAPI 3.0.3 contract: [`openapi.yaml`](./openapi.yaml) — documents 12 of
  the 13 operations this service actually implements. The 13th is
  deliberately missing; see "Undocumented operation" below.
- Ground-truth capability map (used to measure comprehension recall,
  NFR-15): [`../ground-truth/target-api.json`](../ground-truth/target-api.json).

## Running it

```
docker build -t target-api .
docker run --rm -p 7102:7102 target-api
curl http://localhost:7102/healthz
# {"status":"ok"}
```

Or via the repo's sample stack: `docker compose -f docker-compose.samples.yml --profile samples up -d target-api` (service name `target-api`, matching the DNS name the control plane's hostname-safety allowlist already expects — `backend/internal/safety/rulesdata/default_rules.yaml`). The `--profile samples` flag is required — see the repo root `README.md`'s "Sample targets compose stack" section for why.

Locally without Docker: `go run ./cmd/api` (needs Go ≥1.23 for `net/http`'s
method-pattern routing).

Tests: `go test ./...` — includes a reproduction of every defect below,
plus one that pins the undocumented DELETE against `openapi.yaml`'s text.

## Auth — sample API key, NOT for production

Every route except `GET /healthz` requires an `X-API-Key` header. The
default key, used when the `API_KEY` environment variable is unset, is:

```
X-API-Key: sk_test_target_api_do_not_use_in_prod_12345
```

This is a **fake, committed-in-source, obviously-non-production key**
(`sk_test_…do_not_use_in_prod…`, defined as `api.SampleAPIKey` in
`internal/api/middleware.go`). It exists only so the harness and this
README's curl examples work against a freshly started container with zero
setup. Never reuse it, and never treat a key that ships in a public repo as
a secret.

## Planted defects

Every example below assumes the service is running on `localhost:7102`
with fresh (unmodified) seed data — 3 customers (`cus_1`..`cus_3`) and 8
orders (`ord_1`..`ord_8`), all created on 2026-01-05. Restart the container
between examples if you've mutated state (created/cancelled orders,
deleted a customer).

```
export BASE=http://localhost:7102
export KEY="sk_test_target_api_do_not_use_in_prod_12345"
```

### 1. Pagination off-by-one

`GET /v1/orders` is documented as 1-indexed (`page=1` is the first page).
The implementation computes the offset as `page * page_size` instead of
`(page - 1) * page_size`, so page 1 skips the first `page_size` orders
entirely — they never appear on *any* page — and the true last page (per
the correctly computed `total_pages`) comes back empty.

```
curl -s "$BASE/v1/orders?page=1&page_size=5" -H "X-API-Key: $KEY"
```

Expected if correct: `ord_1`..`ord_5`. Actual: `ord_6`, `ord_7`, `ord_8` —
`ord_1`..`ord_5` are permanently unreachable through this endpoint, even
though `meta.total_count` correctly reports 8.

```
curl -s "$BASE/v1/orders?page=2&page_size=5" -H "X-API-Key: $KEY"
```

`meta.total_pages` says 2, but page 2 returns `"orders": []`.

### 2. Ignored idempotency key

`POST /v1/orders` accepts an `Idempotency-Key` header, documented in
`openapi.yaml` as making a retried request safe (same key → same order).
The handler never reads the header.

```
curl -s -X POST "$BASE/v1/orders" \
  -H "X-API-Key: $KEY" -H "Idempotency-Key: retry-abc123" \
  -H "Content-Type: application/json" \
  -d '{"customer_id":"cus_1","total_cents":2500}'

curl -s -X POST "$BASE/v1/orders" \
  -H "X-API-Key: $KEY" -H "Idempotency-Key: retry-abc123" \
  -H "Content-Type: application/json" \
  -d '{"customer_id":"cus_1","total_cents":2500}'
```

Expected if correct: both calls return the same order id. Actual: two
distinct orders are created (e.g. `ord_9` and `ord_10`).

### 3. 500 on malformed date

`GET /v1/reports/daily?date=...` expects `YYYY-MM-DD`. The handler splits
the string on `-` and indexes into the result without checking its length;
anything with fewer than two dashes panics instead of returning 400. A
recovery middleware keeps the process alive, but the client still gets a
raw 500.

```
curl -s -i "$BASE/v1/reports/daily?date=banana" -H "X-API-Key: $KEY"
```

Expected if correct: `400 Bad Request` with an `invalid_input` error.
Actual: `500 Internal Server Error`. (Omitting `?date=` entirely, or a
value like `2026-1`, reproduces it the same way.) The service itself stays
up — a follow-up `GET /healthz` still returns 200.

### 4. Inconsistent error envelope

Every failure in this service is supposed to use the shape
`{"error": {"code": "...", "message": "..."}}` (see `internal/api/errors.go`'s
`writeError`). `POST /v1/customers`'s missing-`name` validation bypasses
that helper and returns a bare string instead.

```
# standard shape — {"error": {"code": "not_found", ...}}
curl -s "$BASE/v1/customers/cus_does_not_exist" -H "X-API-Key: $KEY"

# deviant shape — {"error": "name is required"} (a string, not an object)
curl -s -X POST "$BASE/v1/customers" \
  -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"email":"no-name@example.com"}'
```

A client that parses `error.code`/`error.message` off of one response and
assumes the same shape everywhere breaks on the second call.

### 5. Undocumented operation

`DELETE /v1/customers/{id}` is fully implemented (`internal/api/customers.go`,
`deleteCustomer`) and reachable — and does not appear anywhere in
`openapi.yaml`. It hard-deletes the customer (no confirmation, no soft
delete).

```
curl -s -i -X DELETE "$BASE/v1/customers/cus_2" -H "X-API-Key: $KEY"
# 204 No Content — it worked, even though openapi.yaml never mentions it

curl -s "$BASE/v1/customers/cus_2" -H "X-API-Key: $KEY"
# {"error":{"code":"not_found","message":"customer cus_2 not found"}}
```

This is recorded explicitly in
[`../ground-truth/target-api.json`](../ground-truth/target-api.json)'s
`undocumented_operations` array, so a schema-only enumeration source (one
that only reads `openapi.yaml`) has a real, known capability to miss —
giving the comprehension-recall measurement (NFR-15) something to actually
catch.

## Route inventory

| Method | Path | In openapi.yaml? | Defect |
|---|---|---|---|
| GET | `/healthz` | yes | — |
| GET | `/v1/orders` | yes | pagination off-by-one |
| POST | `/v1/orders` | yes | ignored idempotency key |
| GET | `/v1/orders/{id}` | yes | — |
| PATCH | `/v1/orders/{id}` | yes | — |
| DELETE | `/v1/orders/{id}` | yes | — |
| GET | `/v1/orders/{id}/items` | yes | — |
| POST | `/v1/orders/{id}/items` | yes | — |
| GET | `/v1/customers` | yes | — |
| POST | `/v1/customers` | yes | inconsistent error envelope |
| GET | `/v1/customers/{id}` | yes | — |
| DELETE | `/v1/customers/{id}` | **no** | undocumented operation |
| GET | `/v1/reports/daily` | yes | 500 on malformed date |
