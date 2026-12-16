package api

import (
	"encoding/json"
	"log/slog"
	"net/http"
)

// errorEnvelope is this service's documented error shape:
//
//	{"error": {"code": "...", "message": "..."}}
//
// Every handler is supposed to fail through writeError, which always
// produces this shape — except one, deliberately: see customers.go's
// createCustomer and README.md's "Inconsistent error envelope" entry.
type errorEnvelope struct {
	Error errorBody `json:"error"`
}

type errorBody struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if body == nil {
		return
	}
	if err := json.NewEncoder(w).Encode(body); err != nil {
		slog.Error("encoding response", "error", err)
	}
}

// writeError is the one place that builds this service's standard error
// body. Handlers that call it are consistent by construction; the planted
// envelope defect exists precisely because one handler doesn't call it.
func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, errorEnvelope{Error: errorBody{Code: code, Message: message}})
}
