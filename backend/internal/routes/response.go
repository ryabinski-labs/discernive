package routes

import (
	"encoding/json"
	"log/slog"
	"net/http"
)

// writeJSONWithExportedAt writes body as JSON with one extra top-level
// string field, "exported_at": exportedAt, spliced in as the first key.
// "Spliced" rather than encoded via a wrapper struct is deliberate: it
// guarantees the response is byte-identical to json.Marshal(body) except
// for that one added field, by construction, rather than relying on two
// independent struct definitions happening to marshal their shared fields
// in the same order forever. Used by GET /runs/{id}/report.json (AC2).
func writeJSONWithExportedAt(w http.ResponseWriter, body any, exportedAt string) {
	encoded, err := json.Marshal(body)
	if err != nil {
		slog.Error("routes: failed to encode export body", "error", err)
		WriteError(w, err)
		return
	}

	exportedAtField, err := json.Marshal(exportedAt)
	if err != nil {
		slog.Error("routes: failed to encode exported_at", "error", err)
		WriteError(w, err)
		return
	}

	// encoded is a JSON object ("{...}") — every type this is called with is
	// a struct, never a bare scalar or array — so inserting right after the
	// opening brace is always valid: "{" + `"exported_at":"...",` + rest.
	//
	// A trailing "\n" is appended to match json.Encoder.Encode's own
	// behavior (writeJSON above uses json.NewEncoder(w).Encode, which writes
	// one after every value) — GET /runs/{id}/report's body already ends in
	// "\n", so this is what keeps the two truly byte-identical apart from
	// the spliced-in field (AC2), rather than differing by one trailing
	// byte no test would think to look for.
	merged := make([]byte, 0, len(encoded)+len(exportedAtField)+len(`"exported_at":,`)+1)
	merged = append(merged, '{')
	merged = append(merged, []byte(`"exported_at":`)...)
	merged = append(merged, exportedAtField...)
	merged = append(merged, ',')
	merged = append(merged, encoded[1:]...)
	merged = append(merged, '\n')

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	if _, err := w.Write(merged); err != nil {
		slog.Error("routes: failed to write export body", "error", err)
	}
}

// writeJSON is the single place a routes handler serializes a response body.
// Handlers call this (directly for success bodies, or via WriteError for
// failures) instead of writing to w themselves.
func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(body); err != nil {
		// The status line and headers are already sent at this point, so all
		// that's left to do is record the failure — the client has already
		// received a (possibly truncated) body.
		slog.Error("routes: failed to encode response body", "error", err)
	}
}
