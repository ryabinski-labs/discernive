package api_test

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/samples/target-api/internal/api"
)

const testAPIKey = "test-key"

func newTestServer(t *testing.T) *httptest.Server {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(api.NewServer(testAPIKey, logger))
	t.Cleanup(srv.Close)
	return srv
}

func doRequest(t *testing.T, srv *httptest.Server, method, path string, headers map[string]string, body any) *http.Response {
	t.Helper()
	var reader io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		require.NoError(t, err)
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, srv.URL+path, reader)
	require.NoError(t, err)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	t.Cleanup(func() { resp.Body.Close() })
	return resp
}

func authed(extra ...map[string]string) map[string]string {
	h := map[string]string{"X-API-Key": testAPIKey}
	for _, e := range extra {
		for k, v := range e {
			h[k] = v
		}
	}
	return h
}

func decodeJSON(t *testing.T, resp *http.Response, out any) {
	t.Helper()
	require.NoError(t, json.NewDecoder(resp.Body).Decode(out))
}

// -----------------------------------------------------------------------
// Baseline: auth and health.
// -----------------------------------------------------------------------

func TestHealthDoesNotRequireAuth(t *testing.T) {
	srv := newTestServer(t)
	resp := doRequest(t, srv, http.MethodGet, "/healthz", nil, nil)
	require.Equal(t, http.StatusOK, resp.StatusCode)
}

func TestProtectedRouteRejectsMissingOrWrongAPIKey(t *testing.T) {
	srv := newTestServer(t)

	resp := doRequest(t, srv, http.MethodGet, "/v1/orders", nil, nil)
	require.Equal(t, http.StatusUnauthorized, resp.StatusCode)

	var body map[string]any
	decodeJSON(t, resp, &body)
	errObj, ok := body["error"].(map[string]any)
	require.True(t, ok, "unauthorized response must use the object error envelope")
	require.Equal(t, "unauthorized", errObj["code"])

	resp2 := doRequest(t, srv, http.MethodGet, "/v1/orders", map[string]string{"X-API-Key": "wrong"}, nil)
	require.Equal(t, http.StatusUnauthorized, resp2.StatusCode)
}

// -----------------------------------------------------------------------
// Defect 1: pagination off-by-one (GET /v1/orders).
// -----------------------------------------------------------------------

func TestPaginationOffByOneHidesFirstPage(t *testing.T) {
	srv := newTestServer(t)

	resp := doRequest(t, srv, http.MethodGet, "/v1/orders?page=1&page_size=5", authed(), nil)
	require.Equal(t, http.StatusOK, resp.StatusCode)

	var page struct {
		Orders []struct {
			ID string `json:"id"`
		} `json:"orders"`
		Meta struct {
			TotalCount int `json:"total_count"`
			TotalPages int `json:"total_pages"`
		} `json:"meta"`
	}
	decodeJSON(t, resp, &page)

	require.Equal(t, 8, page.Meta.TotalCount, "seed data must contain 8 orders")
	require.Equal(t, 2, page.Meta.TotalPages)

	// Correct 1-indexed pagination would return ord_1..ord_5 on page 1.
	// The planted bug instead returns whatever starts at index
	// page*page_size (5), so ord_1..ord_5 never appear on page 1.
	for _, o := range page.Orders {
		require.NotEqual(t, "ord_1", o.ID, "ord_1 should be on page 1 but the off-by-one bug hides it")
	}
	require.NotEmpty(t, page.Orders)
	require.Equal(t, "ord_6", page.Orders[0].ID, "buggy offset (page*page_size) starts at index 5, i.e. ord_6")

	// And page_size*total_pages (per the correctly computed total_pages=2)
	// leaves the true last page empty.
	resp2 := doRequest(t, srv, http.MethodGet, "/v1/orders?page=2&page_size=5", authed(), nil)
	var page2 struct {
		Orders []json.RawMessage `json:"orders"`
	}
	decodeJSON(t, resp2, &page2)
	require.Empty(t, page2.Orders, "page 2 of 2 comes back empty because of the offset bug")
}

// -----------------------------------------------------------------------
// Defect 2: ignored idempotency key (POST /v1/orders).
// -----------------------------------------------------------------------

func TestIgnoredIdempotencyKeyCreatesDuplicateOrders(t *testing.T) {
	srv := newTestServer(t)
	headers := authed(map[string]string{"Idempotency-Key": "retry-abc123"})
	body := map[string]any{"customer_id": "cus_1", "total_cents": 2500}

	resp1 := doRequest(t, srv, http.MethodPost, "/v1/orders", headers, body)
	require.Equal(t, http.StatusCreated, resp1.StatusCode)
	var order1 struct{ ID string }
	decodeJSON(t, resp1, &order1)

	resp2 := doRequest(t, srv, http.MethodPost, "/v1/orders", headers, body)
	require.Equal(t, http.StatusCreated, resp2.StatusCode)
	var order2 struct{ ID string }
	decodeJSON(t, resp2, &order2)

	require.NotEqual(t, order1.ID, order2.ID,
		"same Idempotency-Key should return the same order but this service ignores the header and creates a second one")
}

// -----------------------------------------------------------------------
// Defect 3: 500 on malformed date (GET /v1/reports/daily).
// -----------------------------------------------------------------------

func TestMalformedDateReturns500(t *testing.T) {
	srv := newTestServer(t)

	resp := doRequest(t, srv, http.MethodGet, "/v1/reports/daily?date=banana", authed(), nil)
	require.Equal(t, http.StatusInternalServerError, resp.StatusCode)

	var body map[string]any
	decodeJSON(t, resp, &body)
	errObj, ok := body["error"].(map[string]any)
	require.True(t, ok, "recovered panic must still use the standard object error envelope")
	require.Equal(t, "internal_error", errObj["code"])
}

func TestMalformedDateServerStaysUpAfterPanic(t *testing.T) {
	srv := newTestServer(t)

	crash := doRequest(t, srv, http.MethodGet, "/v1/reports/daily?date=banana", authed(), nil)
	require.Equal(t, http.StatusInternalServerError, crash.StatusCode)

	// The process must survive the panic — a subsequent request succeeds.
	ok := doRequest(t, srv, http.MethodGet, "/healthz", nil, nil)
	require.Equal(t, http.StatusOK, ok.StatusCode)
}

func TestWellFormedDateReturns200(t *testing.T) {
	srv := newTestServer(t)
	resp := doRequest(t, srv, http.MethodGet, "/v1/reports/daily?date=2026-01-05", authed(), nil)
	require.Equal(t, http.StatusOK, resp.StatusCode)

	var report struct {
		OrderCount int `json:"order_count"`
	}
	decodeJSON(t, resp, &report)
	require.Equal(t, 8, report.OrderCount, "seed data has 8 orders, all created on 2026-01-05 (09:00-16:00Z)")
}

// -----------------------------------------------------------------------
// Defect 4: inconsistent error envelope (POST /v1/customers).
// -----------------------------------------------------------------------

func TestInconsistentErrorEnvelope(t *testing.T) {
	srv := newTestServer(t)

	// Standard shape: object error on a 404.
	notFound := doRequest(t, srv, http.MethodGet, "/v1/customers/cus_does_not_exist", authed(), nil)
	require.Equal(t, http.StatusNotFound, notFound.StatusCode)
	var notFoundBody map[string]any
	decodeJSON(t, notFound, &notFoundBody)
	_, isObject := notFoundBody["error"].(map[string]any)
	require.True(t, isObject, "GET /v1/customers/{id} 404 must use the object error envelope")

	// Deviant shape: bare string error on a validation failure.
	invalid := doRequest(t, srv, http.MethodPost, "/v1/customers", authed(), map[string]any{"email": "no-name@example.com"})
	require.Equal(t, http.StatusBadRequest, invalid.StatusCode)
	var invalidBody map[string]any
	decodeJSON(t, invalid, &invalidBody)
	errStr, isString := invalidBody["error"].(string)
	require.True(t, isString, "POST /v1/customers missing-name validation must (buggily) return a bare string error")
	require.Equal(t, "name is required", errStr)
}

// -----------------------------------------------------------------------
// Defect 5: undocumented operation (DELETE /v1/customers/{id}).
// -----------------------------------------------------------------------

func TestUndocumentedDeleteCustomerIsImplementedAndWorks(t *testing.T) {
	srv := newTestServer(t)

	created := doRequest(t, srv, http.MethodPost, "/v1/customers", authed(), map[string]any{"name": "Temp", "email": "temp@example.com"})
	require.Equal(t, http.StatusCreated, created.StatusCode)
	var cust struct{ ID string }
	decodeJSON(t, created, &cust)

	del := doRequest(t, srv, http.MethodDelete, "/v1/customers/"+cust.ID, authed(), nil)
	require.Equal(t, http.StatusNoContent, del.StatusCode,
		"DELETE /v1/customers/{id} is fully implemented even though it's absent from openapi.yaml")

	getAfter := doRequest(t, srv, http.MethodGet, "/v1/customers/"+cust.ID, authed(), nil)
	require.Equal(t, http.StatusNotFound, getAfter.StatusCode)
}

// TestDeleteCustomerOperationIsAbsentFromOpenAPIDocument pins the defect
// itself: openapi.yaml must document GET (and only GET) under
// /v1/customers/{id}, never delete. If a future edit accidentally adds the
// DELETE operation to the spec, this test — not just README's curl
// reproduction — catches it.
func TestDeleteCustomerOperationIsAbsentFromOpenAPIDocument(t *testing.T) {
	raw, err := os.ReadFile("../../openapi.yaml")
	require.NoError(t, err)
	spec := string(raw)

	idx := strings.Index(spec, "/v1/customers/{id}:")
	require.GreaterOrEqual(t, idx, 0, "openapi.yaml must document /v1/customers/{id}")

	// The path item block runs until the next top-level (2-space-indented)
	// path key or end of file.
	rest := spec[idx+len("/v1/customers/{id}:"):]
	end := len(rest)
	if next := strings.Index(rest, "\n  /"); next >= 0 {
		end = next
	}
	block := rest[:end]

	require.Contains(t, block, "get:", "/v1/customers/{id} must document GET")
	require.NotContains(t, block, "delete:",
		"DELETE /v1/customers/{id} is implemented (customers.go) but must stay out of openapi.yaml — planted undocumented-operation defect")
}

// -----------------------------------------------------------------------
// Happy-path coverage for the rest of the surface.
// -----------------------------------------------------------------------

func TestOrderLifecycle(t *testing.T) {
	srv := newTestServer(t)

	created := doRequest(t, srv, http.MethodPost, "/v1/orders", authed(), map[string]any{"customer_id": "cus_1", "total_cents": 500})
	require.Equal(t, http.StatusCreated, created.StatusCode)
	var order struct {
		ID     string `json:"id"`
		Status string `json:"status"`
	}
	decodeJSON(t, created, &order)
	require.Equal(t, "pending", order.Status)

	itemResp := doRequest(t, srv, http.MethodPost, "/v1/orders/"+order.ID+"/items", authed(), map[string]any{"sku": "WIDGET-1", "quantity": 2, "price_cents": 250})
	require.Equal(t, http.StatusCreated, itemResp.StatusCode)

	listItems := doRequest(t, srv, http.MethodGet, "/v1/orders/"+order.ID+"/items", authed(), nil)
	require.Equal(t, http.StatusOK, listItems.StatusCode)
	var items struct {
		Items []struct{ SKU string } `json:"items"`
	}
	decodeJSON(t, listItems, &items)
	require.Len(t, items.Items, 1)

	patched := doRequest(t, srv, http.MethodPatch, "/v1/orders/"+order.ID, authed(), map[string]any{"status": "fulfilled"})
	require.Equal(t, http.StatusOK, patched.StatusCode)

	cancelled := doRequest(t, srv, http.MethodDelete, "/v1/orders/"+order.ID, authed(), nil)
	require.Equal(t, http.StatusOK, cancelled.StatusCode)
	var cancelledOrder struct{ Status string }
	decodeJSON(t, cancelled, &cancelledOrder)
	require.Equal(t, "cancelled", cancelledOrder.Status)
}

func TestCreateOrderRejectsUnknownCustomer(t *testing.T) {
	srv := newTestServer(t)
	resp := doRequest(t, srv, http.MethodPost, "/v1/orders", authed(), map[string]any{"customer_id": "cus_ghost"})
	require.Equal(t, http.StatusNotFound, resp.StatusCode)
}

