package routes

import (
	"encoding/base64"
	"net/http"
	"unicode/utf8"

	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

func init() {
	Register(http.MethodGet, "/runs/{id}/evidence", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleListRunEvidence)(w, r)
	})
	Register(http.MethodGet, "/runs/{id}/evidence/{evidenceID}", func(w http.ResponseWriter, r *http.Request) {
		requireSession(handleGetRunEvidence)(w, r)
	})
}

// evidenceItemResponse is one captured artifact's metadata. sha256 and
// size_bytes are shown because they are the entire basis for calling this
// evidence rather than a quotation: the digest was computed by the control
// plane over the bytes it stored, so a reader can verify the artifact they
// are shown is the artifact that was captured.
type evidenceItemResponse struct {
	EvidenceID  string `json:"evidence_id"`
	Kind        string `json:"kind"`
	ContentType string `json:"content_type"`
	CapturedAt  string `json:"captured_at"`
	Caption     string `json:"caption,omitempty"`
	SHA256      string `json:"sha256,omitempty"`
	SizeBytes   int    `json:"size_bytes,omitempty"`
}

// evidenceListResponse is GET /runs/{id}/evidence's body. A run with no
// captured artifacts returns an empty list and 200 — that is a real and
// common outcome (no target was provisioned, or the run predates capture),
// not an error.
type evidenceListResponse struct {
	Evidence []evidenceItemResponse `json:"evidence"`
}

// evidenceBodyResponse is GET /runs/{id}/evidence/{evidenceID}'s body: the
// metadata plus the artifact itself.
//
// Served as JSON rather than as the artifact's own content type on purpose.
// These bytes came from the target under test — an untrusted third party —
// and returning them as, say, text/html from the API's own origin would let
// a tested product script our console. Handing the viewer a string to render
// as text removes the question entirely.
//
// Exactly one of Body and BodyBase64 is set. Text artifacts keep `body`, the
// shape every existing client already reads. Binary ones — a screenshot —
// cannot use it: Go's JSON encoder replaces invalid UTF-8 with U+FFFD, so a
// PNG placed in a string field would arrive corrupt, silently, and fail
// against the digest sitting next to it. A separate key means a client that
// predates image evidence finds `body` absent and renders nothing, rather
// than confidently rendering mojibake as the artifact.
type evidenceBodyResponse struct {
	evidenceItemResponse
	Body       string `json:"body,omitempty"`
	BodyBase64 string `json:"body_base64,omitempty"`
}

// isTextArtifact reports whether body can be served as a JSON string without
// being mangled. Decided by inspecting the bytes rather than by trusting the
// stored content type, which came from the target under test: a target that
// labels a PNG as text/plain would otherwise corrupt its own evidence.
func isTextArtifact(body []byte) bool {
	return utf8.Valid(body)
}

// handleListRunEvidence implements GET /runs/{id}/evidence. Tenant scoping
// is the owning run's, so another tenant's run is 404 — never an empty list,
// which would leak that the run exists.
func handleListRunEvidence(w http.ResponseWriter, r *http.Request) {
	if runsService == nil {
		WriteError(w, errRunsNotConfigured)
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	items, err := runsService.ListEvidence(r.Context(), tenantID, r.PathValue("id"))
	if err != nil {
		WriteError(w, err)
		return
	}

	out := make([]evidenceItemResponse, 0, len(items))
	for _, item := range items {
		out = append(out, toEvidenceItemResponse(item))
	}
	writeJSON(w, http.StatusOK, evidenceListResponse{Evidence: out})
}

// handleGetRunEvidence implements GET /runs/{id}/evidence/{evidenceID}: one
// artifact's stored bytes. An evidence id is a content hash, so it is
// guessable by construction and is never treated as an authorization secret
// — the run's tenant decides access (see runs.Service.GetEvidence).
func handleGetRunEvidence(w http.ResponseWriter, r *http.Request) {
	if runsService == nil {
		WriteError(w, errRunsNotConfigured)
		return
	}
	tenantID, ok := currentTenant(w, r)
	if !ok {
		return
	}

	item, body, err := runsService.GetEvidence(r.Context(), tenantID, r.PathValue("id"), r.PathValue("evidenceID"))
	if err != nil {
		WriteError(w, err)
		return
	}

	out := evidenceBodyResponse{evidenceItemResponse: toEvidenceItemResponse(item)}
	if isTextArtifact(body) {
		out.Body = string(body)
	} else {
		out.BodyBase64 = base64.StdEncoding.EncodeToString(body)
	}
	writeJSON(w, http.StatusOK, out)
}

func toEvidenceItemResponse(item db.Evidence) evidenceItemResponse {
	return evidenceItemResponse{
		EvidenceID:  item.EvidenceID,
		Kind:        item.Kind,
		ContentType: item.ContentType,
		CapturedAt:  item.CapturedAt,
		Caption:     item.Caption,
		SHA256:      item.SHA256,
		SizeBytes:   item.SizeBytes,
	}
}
