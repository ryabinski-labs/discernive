package api

import (
	"fmt"
	"sync"
	"time"
)

// OrderStatus is the lifecycle state of an Order.
type OrderStatus string

const (
	OrderStatusPending   OrderStatus = "pending"
	OrderStatusFulfilled OrderStatus = "fulfilled"
	OrderStatusCancelled OrderStatus = "cancelled"
)

// Order is a customer order. Cancelling one (DELETE /v1/orders/{id}) is a
// soft delete — it flips Status rather than removing the record.
type Order struct {
	ID         string      `json:"id"`
	CustomerID string      `json:"customer_id"`
	Status     OrderStatus `json:"status"`
	TotalCents int         `json:"total_cents"`
	CreatedAt  time.Time   `json:"created_at"`
}

// OrderItem is a line item on an Order.
type OrderItem struct {
	ID         string `json:"id"`
	OrderID    string `json:"order_id"`
	SKU        string `json:"sku"`
	Quantity   int    `json:"quantity"`
	PriceCents int    `json:"price_cents"`
}

// Customer places orders.
type Customer struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Email     string    `json:"email"`
	CreatedAt time.Time `json:"created_at"`
}

// store is the in-memory, mutex-protected data set backing this fixture.
// Nothing here is persisted across a process restart — that's intentional:
// the harness re-provisions the target per run, and a real database would
// only add moving parts to a fixture whose entire point is a fixed, known
// set of planted defects.
type store struct {
	mu sync.Mutex

	orders      []*Order
	orderItems  []*OrderItem
	customers   []*Customer
	orderSeq    int
	itemSeq     int
	customerSeq int
}

// newStore builds a store pre-loaded with deterministic seed data — 3
// customers and 8 orders — so every curl reproduction in README.md returns
// the same thing on a freshly started server, with no setup step required.
func newStore() *store {
	s := &store{}
	s.seed()
	return s
}

func (s *store) seed() {
	base := time.Date(2026, 1, 5, 9, 0, 0, 0, time.UTC)

	seedCustomers := []struct{ name, email string }{
		{"Ava Stone", "ava@example.com"},
		{"Ben Ortiz", "ben@example.com"},
		{"Chidi Okafor", "chidi@example.com"},
	}
	for _, c := range seedCustomers {
		s.customerSeq++
		s.customers = append(s.customers, &Customer{
			ID:        fmt.Sprintf("cus_%d", s.customerSeq),
			Name:      c.name,
			Email:     c.email,
			CreatedAt: base,
		})
	}

	// 8 orders, round-robined across the 3 seed customers, one hour apart
	// starting 2026-01-05T09:00:00Z. Chosen to be > one page (page_size=5)
	// so the pagination off-by-one defect is visible against the seed data
	// alone — see README.md.
	for i := 0; i < 8; i++ {
		s.orderSeq++
		cust := s.customers[i%len(s.customers)]
		s.orders = append(s.orders, &Order{
			ID:         fmt.Sprintf("ord_%d", s.orderSeq),
			CustomerID: cust.ID,
			Status:     OrderStatusPending,
			TotalCents: 1000 + i*500,
			CreatedAt:  base.Add(time.Duration(i) * time.Hour),
		})
	}
}

func (s *store) findOrderLocked(id string) *Order {
	for _, o := range s.orders {
		if o.ID == id {
			return o
		}
	}
	return nil
}

func (s *store) findCustomerLocked(id string) *Customer {
	for _, c := range s.customers {
		if c.ID == id {
			return c
		}
	}
	return nil
}

func (s *store) customerExistsLocked(id string) bool {
	return s.findCustomerLocked(id) != nil
}
