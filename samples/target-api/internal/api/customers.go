package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"time"
)

func (h *handlers) listCustomers(w http.ResponseWriter, r *http.Request) {
	h.store.mu.Lock()
	defer h.store.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{"customers": h.store.customers})
}

type createCustomerRequest struct {
	Name  string `json:"name"`
	Email string `json:"email"`
}

func (h *handlers) createCustomer(w http.ResponseWriter, r *http.Request) {
	var req createCustomerRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_input", "malformed JSON body")
		return
	}

	// --- PLANTED DEFECT: inconsistent error envelope ------------------------
	// Every other failure in this service goes through writeError, which
	// always produces {"error":{"code":...,"message":...}} (errors.go). This
	// one validation branch bypasses it and writes a bare string instead:
	// {"error": "name is required"}. A client (or a comprehension agent)
	// that parses error.code/error.message off of one response and expects
	// the same shape everywhere will break on this one. See README.md
	// "Inconsistent error envelope".
	if req.Name == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "name is required"})
		return
	}
	if req.Email == "" {
		writeError(w, http.StatusBadRequest, "invalid_input", "email is required")
		return
	}

	h.store.mu.Lock()
	defer h.store.mu.Unlock()

	h.store.customerSeq++
	cust := &Customer{
		ID:        fmt.Sprintf("cus_%d", h.store.customerSeq),
		Name:      req.Name,
		Email:     req.Email,
		CreatedAt: time.Now().UTC(),
	}
	h.store.customers = append(h.store.customers, cust)
	writeJSON(w, http.StatusCreated, cust)
}

func (h *handlers) getCustomer(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")

	h.store.mu.Lock()
	defer h.store.mu.Unlock()

	cust := h.store.findCustomerLocked(id)
	if cust == nil {
		writeError(w, http.StatusNotFound, "not_found", fmt.Sprintf("customer %s not found", id))
		return
	}
	writeJSON(w, http.StatusOK, cust)
}

// deleteCustomer hard-deletes a customer. It is fully implemented and
// reachable — and intentionally absent from openapi.yaml. See README.md
// "Undocumented operation" and samples/ground-truth/target-api.json's
// undocumented_operations entry.
func (h *handlers) deleteCustomer(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")

	h.store.mu.Lock()
	defer h.store.mu.Unlock()

	idx := -1
	for i, c := range h.store.customers {
		if c.ID == id {
			idx = i
			break
		}
	}
	if idx == -1 {
		writeError(w, http.StatusNotFound, "not_found", fmt.Sprintf("customer %s not found", id))
		return
	}
	h.store.customers = append(h.store.customers[:idx], h.store.customers[idx+1:]...)
	w.WriteHeader(http.StatusNoContent)
}
