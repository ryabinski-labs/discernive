package api

import (
	"net/http"
	"strconv"
	"strings"
	"time"
)

type dailyReportResponse struct {
	Date         string `json:"date"`
	OrderCount   int    `json:"order_count"`
	RevenueCents int    `json:"revenue_cents"`
}

// dailyReport totals orders created on the given date. openapi.yaml
// documents `date` as an ISO-8601 date (YYYY-MM-DD) and a 400 for anything
// else; this handler doesn't actually validate it.
func (h *handlers) dailyReport(w http.ResponseWriter, r *http.Request) {
	dateStr := r.URL.Query().Get("date")

	// --- PLANTED DEFECT: 500 on malformed date ------------------------------
	// Hand-rolled split-on-"-" instead of time.Parse, with no length check
	// before indexing. A well-formed "YYYY-MM-DD" works; anything with
	// fewer than two dashes — "banana" (one element), "2024-13" (two
	// elements), or a missing/empty ?date= (one empty element) — indexes
	// past the end of `parts` and panics. recoverMiddleware
	// (middleware.go) keeps the process alive, but the client still gets a
	// 500 for what a request validator should have turned into a 400. See
	// README.md "500 on malformed date".
	parts := strings.Split(dateStr, "-")
	year, _ := strconv.Atoi(parts[0])
	month, _ := strconv.Atoi(parts[1])
	day, _ := strconv.Atoi(parts[2])

	dayStart := time.Date(year, time.Month(month), day, 0, 0, 0, 0, time.UTC)
	dayEnd := dayStart.Add(24 * time.Hour)

	h.store.mu.Lock()
	defer h.store.mu.Unlock()

	count := 0
	revenue := 0
	for _, o := range h.store.orders {
		if !o.CreatedAt.Before(dayStart) && o.CreatedAt.Before(dayEnd) {
			count++
			revenue += o.TotalCents
		}
	}

	writeJSON(w, http.StatusOK, dailyReportResponse{
		Date:         dateStr,
		OrderCount:   count,
		RevenueCents: revenue,
	})
}
