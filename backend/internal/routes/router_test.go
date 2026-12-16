package routes

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"
)

// This file stands in for a feature file owned by an unrelated task. It
// registers a route from its own init(), exactly the way a real feature file
// would, and never touches router.go. If this route is served, the registry
// pattern works: adding a route is a new-file change, not a router.go edit.
func init() {
	Register(http.MethodGet, "/__dummy_test_route__", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTeapot)
	})
}

func TestSelfRegisteringRouteIsServedWithoutEditingRouter(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/__dummy_test_route__", nil)
	rec := httptest.NewRecorder()

	NewRouter().ServeHTTP(rec, req)

	require.Equal(t, http.StatusTeapot, rec.Code)
}

func TestUnregisteredRouteIs404(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/does-not-exist", nil)
	rec := httptest.NewRecorder()

	NewRouter().ServeHTTP(rec, req)

	require.Equal(t, http.StatusNotFound, rec.Code)
}
