package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"time"
)

type paginationMeta struct {
	Page       int `json:"page"`
	PageSize   int `json:"page_size"`
	TotalCount int `json:"total_count"`
	TotalPages int `json:"total_pages"`
}

type listOrdersResponse struct {
	Orders []*Order       `json:"orders"`
	Meta   paginationMeta `json:"meta"`
}

func parsePagination(r *http.Request) (page, pageSize int) {
	page, pageSize = 1, 20
	if v := r.URL.Query().Get("page"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			page = n
		}
	}
	if v := r.URL.Query().Get("page_size"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 && n <= 100 {
			pageSize = n
		}
	}
	return page, pageSize
}

// listOrders is paginated, 1-indexed (page=1 is the first page).
func (h *handlers) listOrders(w http.ResponseWriter, r *http.Request) {
	page, pageSize := parsePagination(r)

	h.store.mu.Lock()
	all := make([]*Order, len(h.store.orders))
	copy(all, h.store.orders)
	h.store.mu.Unlock()

	total := len(all)
	totalPages := (total + pageSize - 1) / pageSize
	if totalPages == 0 {
		totalPages = 1
	}

	// --- PLANTED DEFECT: pagination off-by-one ------------------------------
	// offset should be (page-1)*pageSize for a 1-indexed page. Using
	// page*pageSize instead skips the first pageSize orders on page=1
	// entirely (they never appear on any page), and shifts every later page
	// forward by one full page — the true last page (per total_pages, which
	// is computed correctly above) comes back empty. See README.md
	// "Pagination off-by-one".
	offset := page * pageSize
	end := offset + pageSize
	if offset > total {
		offset = total
	}
	if end > total {
		end = total
	}
	pageItems := all[offset:end]

	writeJSON(w, http.StatusOK, listOrdersResponse{
		Orders: pageItems,
		Meta: paginationMeta{
			Page:       page,
			PageSize:   pageSize,
			TotalCount: total,
			TotalPages: totalPages,
		},
	})
}

type createOrderRequest struct {
	CustomerID string `json:"customer_id"`
	TotalCents int    `json:"total_cents"`
}

// createOrder documents (openapi.yaml) that a repeated Idempotency-Key
// header makes a retried request safe. It does not actually implement
// that.
func (h *handlers) createOrder(w http.ResponseWriter, r *http.Request) {
	var req createOrderRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_input", "malformed JSON body")
		return
	}
	if req.CustomerID == "" {
		writeError(w, http.StatusBadRequest, "invalid_input", "customer_id is required")
		return
	}

	h.store.mu.Lock()
	defer h.store.mu.Unlock()

	if !h.store.customerExistsLocked(req.CustomerID) {
		writeError(w, http.StatusNotFound, "not_found", fmt.Sprintf("customer %s not found", req.CustomerID))
		return
	}

	// --- PLANTED DEFECT: ignored idempotency key ----------------------------
	// r.Header.Get("Idempotency-Key") is intentionally never read anywhere
	// in this handler. openapi.yaml documents the header as making a
	// retried POST /v1/orders safe to resend; in fact sending the same key
	// twice creates two separate orders. See README.md "Ignored idempotency
	// key".
	h.store.orderSeq++
	order := &Order{
		ID:         fmt.Sprintf("ord_%d", h.store.orderSeq),
		CustomerID: req.CustomerID,
		Status:     OrderStatusPending,
		TotalCents: req.TotalCents,
		CreatedAt:  time.Now().UTC(),
	}
	h.store.orders = append(h.store.orders, order)

	writeJSON(w, http.StatusCreated, order)
}

func (h *handlers) getOrder(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")

	h.store.mu.Lock()
	defer h.store.mu.Unlock()

	order := h.store.findOrderLocked(id)
	if order == nil {
		writeError(w, http.StatusNotFound, "not_found", fmt.Sprintf("order %s not found", id))
		return
	}
	writeJSON(w, http.StatusOK, order)
}

type updateOrderStatusRequest struct {
	Status string `json:"status"`
}

func (h *handlers) updateOrderStatus(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")

	var req updateOrderStatusRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_input", "malformed JSON body")
		return
	}
	status := OrderStatus(req.Status)
	switch status {
	case OrderStatusPending, OrderStatusFulfilled, OrderStatusCancelled:
	default:
		writeError(w, http.StatusBadRequest, "invalid_input", fmt.Sprintf("unknown status %q", req.Status))
		return
	}

	h.store.mu.Lock()
	defer h.store.mu.Unlock()

	order := h.store.findOrderLocked(id)
	if order == nil {
		writeError(w, http.StatusNotFound, "not_found", fmt.Sprintf("order %s not found", id))
		return
	}
	order.Status = status
	writeJSON(w, http.StatusOK, order)
}

// cancelOrder is a soft delete: it sets Status to cancelled rather than
// removing the record, so order history and its line items stay
// retrievable.
func (h *handlers) cancelOrder(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")

	h.store.mu.Lock()
	defer h.store.mu.Unlock()

	order := h.store.findOrderLocked(id)
	if order == nil {
		writeError(w, http.StatusNotFound, "not_found", fmt.Sprintf("order %s not found", id))
		return
	}
	order.Status = OrderStatusCancelled
	writeJSON(w, http.StatusOK, order)
}

func (h *handlers) listOrderItems(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")

	h.store.mu.Lock()
	defer h.store.mu.Unlock()

	if h.store.findOrderLocked(id) == nil {
		writeError(w, http.StatusNotFound, "not_found", fmt.Sprintf("order %s not found", id))
		return
	}

	items := make([]*OrderItem, 0)
	for _, it := range h.store.orderItems {
		if it.OrderID == id {
			items = append(items, it)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

type addOrderItemRequest struct {
	SKU        string `json:"sku"`
	Quantity   int    `json:"quantity"`
	PriceCents int    `json:"price_cents"`
}

func (h *handlers) addOrderItem(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")

	var req addOrderItemRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_input", "malformed JSON body")
		return
	}
	if req.SKU == "" || req.Quantity <= 0 {
		writeError(w, http.StatusBadRequest, "invalid_input", "sku is required and quantity must be positive")
		return
	}

	h.store.mu.Lock()
	defer h.store.mu.Unlock()

	if h.store.findOrderLocked(id) == nil {
		writeError(w, http.StatusNotFound, "not_found", fmt.Sprintf("order %s not found", id))
		return
	}

	h.store.itemSeq++
	item := &OrderItem{
		ID:         fmt.Sprintf("item_%d", h.store.itemSeq),
		OrderID:    id,
		SKU:        req.SKU,
		Quantity:   req.Quantity,
		PriceCents: req.PriceCents,
	}
	h.store.orderItems = append(h.store.orderItems, item)
	writeJSON(w, http.StatusCreated, item)
}
