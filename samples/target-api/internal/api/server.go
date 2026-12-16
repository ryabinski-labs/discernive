// Package api implements target-api: a small, deliberately imperfect
// order-management API used as a fixture target. See ../../README.md for
// the product surface and the full planted-defect catalogue.
package api

import (
	"log/slog"
	"net/http"
)

type handlers struct {
	store  *store
	logger *slog.Logger
}

// NewServer builds the target-api HTTP handler. apiKey is the single
// static key every route except GET /healthz requires via the X-API-Key
// header (see SampleAPIKey and middleware.go).
//
// Route inventory (12 documented in openapi.yaml + 1 deliberately
// undocumented — see README.md "Undocumented operation"):
//
//	GET    /healthz                    health check, no auth
//	GET    /v1/orders                  list orders (paginated — off-by-one defect)
//	POST   /v1/orders                  create order (idempotency key ignored — defect)
//	GET    /v1/orders/{id}             get order
//	PATCH  /v1/orders/{id}             update order status
//	DELETE /v1/orders/{id}             cancel order (soft delete)
//	GET    /v1/orders/{id}/items       list order line items
//	POST   /v1/orders/{id}/items       add order line item
//	GET    /v1/customers               list customers
//	POST   /v1/customers               create customer (inconsistent error envelope — defect)
//	GET    /v1/customers/{id}          get customer
//	DELETE /v1/customers/{id}          delete customer — implemented, NOT in openapi.yaml
//	GET    /v1/reports/daily           daily order report (500 on malformed date — defect)
func NewServer(apiKey string, logger *slog.Logger) http.Handler {
	h := &handlers{store: newStore(), logger: logger}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", h.health)

	mux.HandleFunc("GET /v1/orders", requireAPIKey(apiKey, h.listOrders))
	mux.HandleFunc("POST /v1/orders", requireAPIKey(apiKey, h.createOrder))
	mux.HandleFunc("GET /v1/orders/{id}", requireAPIKey(apiKey, h.getOrder))
	mux.HandleFunc("PATCH /v1/orders/{id}", requireAPIKey(apiKey, h.updateOrderStatus))
	mux.HandleFunc("DELETE /v1/orders/{id}", requireAPIKey(apiKey, h.cancelOrder))
	mux.HandleFunc("GET /v1/orders/{id}/items", requireAPIKey(apiKey, h.listOrderItems))
	mux.HandleFunc("POST /v1/orders/{id}/items", requireAPIKey(apiKey, h.addOrderItem))

	mux.HandleFunc("GET /v1/customers", requireAPIKey(apiKey, h.listCustomers))
	mux.HandleFunc("POST /v1/customers", requireAPIKey(apiKey, h.createCustomer))
	mux.HandleFunc("GET /v1/customers/{id}", requireAPIKey(apiKey, h.getCustomer))
	// Intentionally wired but absent from openapi.yaml — see
	// customers.go's deleteCustomer and README.md "Undocumented operation".
	mux.HandleFunc("DELETE /v1/customers/{id}", requireAPIKey(apiKey, h.deleteCustomer))

	mux.HandleFunc("GET /v1/reports/daily", requireAPIKey(apiKey, h.dailyReport))

	return withRequestLogging(logger, recoverMiddleware(logger, mux))
}

func (h *handlers) health(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}
