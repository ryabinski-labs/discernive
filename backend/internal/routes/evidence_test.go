package routes_test

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/artifacts"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
	"github.com/ryabinski-labs/discernive/backend/internal/routes"
	"github.com/ryabinski-labs/discernive/backend/internal/runs"
	"github.com/ryabinski-labs/discernive/backend/internal/transport"
)

// evidenceFixture seeds one completed run with one stored artifact, through
// the same repository and store the API reads from. The artifact is written
// the way internal/runs.persistEvidence writes it — bytes first, pointer
// second, key derived from the tenant — so this exercises retrieval against
// a realistic item rather than one shaped to suit the handler.
type evidenceFixture struct {
	stack      *reportTestStack
	runID      string
	evidenceID string
	body       string
	store      *artifacts.MemoryStore
}

func newEvidenceFixture(t *testing.T) *evidenceFixture {
	t.Helper()
	stack := newReportTestStack(t)

	// Re-register the runs service with evidence wired in. reportTestStack
	// registers one without, and the package-level handler var takes
	// whichever was configured last.
	store := artifacts.NewMemoryStore()
	runSvc := runs.NewService(
		stack.runRepo,
		repository.NewEventRepository(stack.dbClient),
		stack.projectRep,
		stack.capRepo,
		stack.dimRepo,
		stack.findingRep,
		transport.NewHMACHTTP([]byte("evidence-test-hmac-secret-"+randHex(t))),
		runs.WithEvidence(store, repository.NewEvidenceRepository(stack.dbClient)),
	)
	routes.ConfigureRuns(runSvc)

	runID, _ := stack.seedCompletedRun(t, stack.tenantID, time.Now(), db.Run{}, 82.5, 91.0)

	body := "GET /v1/orders\n\nHTTP 200 OK\ncontent-type: application/json\n\n{\"orders\":[]}"
	digest := sha256.Sum256([]byte(body))
	hexDigest := hex.EncodeToString(digest[:])
	evidenceID := hexDigest[:32]

	ctx := context.Background()
	key := artifacts.ObjectKey(stack.tenantID, runID, evidenceID)
	require.NoError(t, store.Put(ctx, key, "application/json", []byte(body)))
	require.NoError(t, repository.NewEvidenceRepository(stack.dbClient).Record(ctx, db.Evidence{
		RunID:       runID,
		EvidenceID:  evidenceID,
		Kind:        "api_response",
		S3Key:       key,
		ContentType: "application/json",
		CapturedAt:  "2026-08-11T00:00:00.000Z",
		Caption:     "GET /v1/orders → 200",
		SHA256:      hexDigest,
		SizeBytes:   len(body),
	}))

	return &evidenceFixture{stack: stack, runID: runID, evidenceID: evidenceID, body: body, store: store}
}

// The point of the whole slice: a caller can open the artifact and get back
// the bytes that were captured, with the digest that identifies them.
func TestGetRunEvidence_ServesTheStoredArtifact(t *testing.T) {
	f := newEvidenceFixture(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	token := f.stack.sessionToken(t, f.stack.tenantID)

	status, body := getJSON(t, srv.Client(), http.MethodGet,
		srv.URL+"/runs/"+f.runID+"/evidence/"+f.evidenceID, token)
	require.Equal(t, http.StatusOK, status, "body: %s", body)

	var got struct {
		EvidenceID  string `json:"evidence_id"`
		Kind        string `json:"kind"`
		ContentType string `json:"content_type"`
		SHA256      string `json:"sha256"`
		SizeBytes   int    `json:"size_bytes"`
		Caption     string `json:"caption"`
		Body        string `json:"body"`
	}
	require.NoError(t, json.Unmarshal(body, &got))
	require.Equal(t, f.body, got.Body)
	require.Equal(t, f.evidenceID, got.EvidenceID)
	require.Equal(t, "api_response", got.Kind)
	require.Equal(t, len(f.body), got.SizeBytes)

	// The digest served must actually be the digest of the body served —
	// otherwise it is a decorative field and the reader is being told
	// something nobody checked.
	digest := sha256.Sum256([]byte(got.Body))
	require.Equal(t, hex.EncodeToString(digest[:]), got.SHA256)
}

func TestListRunEvidence_ListsWhatWasCaptured(t *testing.T) {
	f := newEvidenceFixture(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	token := f.stack.sessionToken(t, f.stack.tenantID)

	status, body := getJSON(t, srv.Client(), http.MethodGet, srv.URL+"/runs/"+f.runID+"/evidence", token)
	require.Equal(t, http.StatusOK, status, "body: %s", body)

	var got struct {
		Evidence []struct {
			EvidenceID string `json:"evidence_id"`
			Caption    string `json:"caption"`
		} `json:"evidence"`
	}
	require.NoError(t, json.Unmarshal(body, &got))
	require.Len(t, got.Evidence, 1)
	require.Equal(t, f.evidenceID, got.Evidence[0].EvidenceID)
	require.Equal(t, "GET /v1/orders → 200", got.Evidence[0].Caption)

	// The list must not carry bodies. A report page showing twenty
	// artifacts should not ship twenty response payloads to render captions.
	require.NotContains(t, string(body), "\"orders\"",
		"the list endpoint must return metadata only; bodies are fetched one at a time")
}

// An evidence id is a content hash — anyone holding the same bytes can
// derive it. Authorization therefore has to come from the owning run, and
// this is the test that says so.
func TestGetRunEvidence_AnotherTenantGets404(t *testing.T) {
	f := newEvidenceFixture(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	otherToken := f.stack.sessionToken(t, "other-tenant-"+randHex(t))

	status, _ := getJSON(t, srv.Client(), http.MethodGet,
		srv.URL+"/runs/"+f.runID+"/evidence/"+f.evidenceID, otherToken)
	require.Equal(t, http.StatusNotFound, status)

	status, _ = getJSON(t, srv.Client(), http.MethodGet, srv.URL+"/runs/"+f.runID+"/evidence", otherToken)
	require.Equal(t, http.StatusNotFound, status,
		"listing another tenant's run must 404, not return an empty list, which would confirm it exists")
}

func TestGetRunEvidence_RequiresASession(t *testing.T) {
	f := newEvidenceFixture(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()

	status, _ := getJSON(t, srv.Client(), http.MethodGet,
		srv.URL+"/runs/"+f.runID+"/evidence/"+f.evidenceID, "")
	require.Equal(t, http.StatusUnauthorized, status)
}

// An id naming nothing is a 404, not an empty artifact. A finding citing a
// ref that was never captured must fail to open rather than render as a
// blank but apparently-real exhibit.
func TestGetRunEvidence_UnknownIDIs404(t *testing.T) {
	f := newEvidenceFixture(t)
	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	token := f.stack.sessionToken(t, f.stack.tenantID)

	status, _ := getJSON(t, srv.Client(), http.MethodGet,
		srv.URL+"/runs/"+f.runID+"/evidence/evidence%2Fresponse.json", token)
	require.Equal(t, http.StatusNotFound, status)
}

// --- binary artifacts -------------------------------------------------------

// A screenshot cannot travel in `body`. Go's JSON encoder replaces invalid
// UTF-8 with U+FFFD, so a PNG placed in a string field arrives corrupt,
// silently, and no longer hashes to the digest served beside it. It goes in
// `body_base64` instead, and `body` stays absent so a client written before
// image evidence renders nothing rather than confidently rendering mojibake.
func TestGetRunEvidence_ServesABinaryArtifactAsBase64(t *testing.T) {
	f := newEvidenceFixture(t)
	png := append([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}, []byte{0xff, 0xfe, 0x00, 0x01}...)
	require.False(t, utf8.Valid(png), "the fixture must be invalid UTF-8, or this test proves nothing")

	digest := sha256.Sum256(png)
	hexDigest := hex.EncodeToString(digest[:])
	evidenceID := hexDigest[:32]
	key := artifacts.ObjectKey(f.stack.tenantID, f.runID, evidenceID)

	ctx := context.Background()
	require.NoError(t, f.store.Put(ctx, key, "image/png", png))
	require.NoError(t, repository.NewEvidenceRepository(f.stack.dbClient).Record(ctx, db.Evidence{
		RunID: f.runID, EvidenceID: evidenceID, Kind: "screenshot", S3Key: key,
		ContentType: "image/png", CapturedAt: "2026-08-11T00:00:00.000Z",
		Caption: "Checkout with promo code applied", SHA256: hexDigest, SizeBytes: len(png),
	}))

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	token := f.stack.sessionToken(t, f.stack.tenantID)

	status, body := getJSON(t, srv.Client(), http.MethodGet,
		srv.URL+"/runs/"+f.runID+"/evidence/"+evidenceID, token)
	require.Equal(t, http.StatusOK, status, "body: %s", body)

	var got struct {
		Kind        string `json:"kind"`
		ContentType string `json:"content_type"`
		SHA256      string `json:"sha256"`
		Body        string `json:"body"`
		BodyBase64  string `json:"body_base64"`
	}
	require.NoError(t, json.Unmarshal(body, &got))

	require.Empty(t, got.Body, "the text field must stay absent for a binary artifact")
	require.NotEmpty(t, got.BodyBase64)
	require.Equal(t, "image/png", got.ContentType)
	require.Equal(t, "screenshot", got.Kind)

	decoded, err := base64.StdEncoding.DecodeString(got.BodyBase64)
	require.NoError(t, err)
	require.Equal(t, png, decoded, "the image must survive the round trip byte-for-byte")

	// And it must still hash to the digest shown beside it — the whole basis
	// for calling it evidence rather than a picture we happen to be serving.
	roundTripped := sha256.Sum256(decoded)
	require.Equal(t, got.SHA256, hex.EncodeToString(roundTripped[:]))
}

// The choice is made from the bytes, not from the stored content type. That
// type came from the target under test, so a target that labels a PNG
// text/plain would otherwise corrupt its own evidence on the way out.
func TestGetRunEvidence_IgnoresAMisleadingContentTypeWhenChoosingTheField(t *testing.T) {
	f := newEvidenceFixture(t)
	png := []byte{0x89, 'P', 'N', 'G', 0xff, 0xfe}
	digest := sha256.Sum256(png)
	hexDigest := hex.EncodeToString(digest[:])
	evidenceID := hexDigest[:32]
	key := artifacts.ObjectKey(f.stack.tenantID, f.runID, evidenceID)

	ctx := context.Background()
	require.NoError(t, f.store.Put(ctx, key, "text/plain", png))
	require.NoError(t, repository.NewEvidenceRepository(f.stack.dbClient).Record(ctx, db.Evidence{
		RunID: f.runID, EvidenceID: evidenceID, Kind: "screenshot", S3Key: key,
		ContentType: "text/plain", CapturedAt: "2026-08-11T00:00:00.000Z",
		SHA256: hexDigest, SizeBytes: len(png),
	}))

	srv := httptest.NewServer(routes.NewRouter())
	defer srv.Close()
	token := f.stack.sessionToken(t, f.stack.tenantID)

	_, body := getJSON(t, srv.Client(), http.MethodGet,
		srv.URL+"/runs/"+f.runID+"/evidence/"+evidenceID, token)

	var got struct {
		Body       string `json:"body"`
		BodyBase64 string `json:"body_base64"`
	}
	require.NoError(t, json.Unmarshal(body, &got))
	require.Empty(t, got.Body)
	require.NotEmpty(t, got.BodyBase64, "undecodable bytes must never be handed over as a string")
}
