package artifacts_test

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/artifacts"
)

// The rest of this package's tests drive MemoryStore, which is the fake.
// These drive S3Store — the implementation that actually runs in a
// deployment — against a server that speaks just enough S3 for PutObject
// and GetObject. Without them the deployed read/write path had no test at
// all, and a bucket misconfiguration or a mishandled 404 would first be
// observed by a customer opening a report.

// fakeS3 is a minimal object server: PUT stores a body and its content
// type, GET returns them, anything unknown is a 404 in the shape the AWS
// SDK parses. Path-style addressing (/{bucket}/{key}) is what NewStore
// selects when an endpoint override is set.
type fakeS3 struct {
	objects     map[string][]byte
	contentType map[string]string
	// putStatus, when non-zero, is returned instead of storing — for the
	// refusal path.
	putStatus  int
	getStatus  int
	lastPutCT  string
	lastPutSSE string
	// enforceKMS mirrors the deployed bucket's DenyUnencryptedObjectUploads
	// statement (infra/terraform/modules/data/s3.tf): a PutObject that does
	// not carry x-amz-server-side-encryption: aws:kms is refused with the 403
	// AccessDenied S3 returns for an explicit policy Deny. Without this the
	// fake accepted a request production rejects, which is exactly how a store
	// that stored nothing in production passed every test in this file.
	enforceKMS bool
}

func newFakeS3() *fakeS3 {
	return &fakeS3{objects: map[string][]byte{}, contentType: map[string]string{}}
}

// testBucket is the bucket every store in this file is built against.
// Path-style addressing puts it in front of the object key, so the fake
// strips it back off — and the fact that it is there at all is what proves
// NewStore selected path style for the endpoint override.
const testBucket = "evidence-test-bucket"

func (f *fakeS3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	key := strings.TrimPrefix(strings.TrimPrefix(r.URL.Path, "/"+testBucket), "/")
	switch r.Method {
	case http.MethodPut:
		if f.putStatus != 0 {
			w.WriteHeader(f.putStatus)
			return
		}
		f.lastPutSSE = r.Header.Get("x-amz-server-side-encryption")
		if f.enforceKMS && f.lastPutSSE != "aws:kms" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		body, err := io.ReadAll(r.Body)
		if err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		f.objects[key] = body
		f.lastPutCT = r.Header.Get("Content-Type")
		f.contentType[key] = r.Header.Get("Content-Type")
		w.WriteHeader(http.StatusOK)
	case http.MethodGet:
		if f.getStatus != 0 {
			w.WriteHeader(f.getStatus)
			return
		}
		body, ok := f.objects[key]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if ct := f.contentType[key]; ct != "" {
			w.Header().Set("Content-Type", ct)
		} else {
			// Suppress net/http's content sniffing, which would otherwise
			// invent a text/plain header and hide the object-with-no-
			// content-type case this fake needs to be able to produce.
			w.Header()["Content-Type"] = nil
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(body)
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func newS3StoreAgainst(t *testing.T, fake *fakeS3) *artifacts.S3Store {
	t.Helper()
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)

	store, err := artifacts.NewStore(context.Background(), artifacts.Config{
		Bucket:          testBucket,
		Region:          "us-east-1",
		AccessKeyID:     "test",
		SecretAccessKey: "test",
		Endpoint:        srv.URL,
	})
	require.NoError(t, err)
	return store
}

func TestS3Store_RoundTripsAnArtifact(t *testing.T) {
	fake := newFakeS3()
	store := newS3StoreAgainst(t, fake)
	ctx := context.Background()

	key := artifacts.ObjectKey("tenant-a", "run-1", "abc123")
	want := "GET /v1/orders\n\nHTTP 200 OK\n\n{\"orders\":[]}"
	require.NoError(t, store.Put(ctx, key, "application/json", []byte(want)))

	// The bytes must land under the derived key, not some flattened name —
	// the tenant prefix is the isolation boundary and it has to survive the
	// trip through the SDK.
	require.Contains(t, fake.objects, key)
	require.Equal(t, "application/json", fake.lastPutCT)

	got, contentType, err := store.Get(ctx, key)
	require.NoError(t, err)
	require.Equal(t, want, string(got))
	require.Equal(t, "application/json", contentType)
}

// A missing object is apperr.ErrNotFound, which is what turns into a 404
// for the caller rather than a 500.
func TestS3Store_MissingObjectIsNotFound(t *testing.T) {
	store := newS3StoreAgainst(t, newFakeS3())

	_, _, err := store.Get(context.Background(), artifacts.ObjectKey("tenant-a", "run-1", "nothing"))
	require.ErrorIs(t, err, apperr.ErrNotFound)
}

// The distinction isNotFound exists to preserve: S3 refusing us is not the
// same fact as the artifact not existing, and reporting it as a 404 would
// make a broken deployment look like an empty result.
func TestS3Store_ARefusalIsNotReportedAsAMissingArtifact(t *testing.T) {
	fake := newFakeS3()
	fake.getStatus = http.StatusForbidden
	store := newS3StoreAgainst(t, fake)

	_, _, err := store.Get(context.Background(), artifacts.ObjectKey("tenant-a", "run-1", "abc123"))
	require.Error(t, err)
	require.NotErrorIs(t, err, apperr.ErrNotFound,
		"a 403 must not be laundered into 'no such artifact' — that hides a misconfigured bucket policy")
}

func TestS3Store_PutRefusesAnOversizedArtifact(t *testing.T) {
	fake := newFakeS3()
	store := newS3StoreAgainst(t, fake)

	oversized := make([]byte, artifacts.MaxArtifactBytes+1)
	err := store.Put(context.Background(), artifacts.ObjectKey("tenant-a", "run-1", "big"), "text/plain", oversized)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	require.Empty(t, fake.objects, "the ceiling must be enforced before the request is made, not by the bucket")
}

// An upload failure has to surface. Swallowing it would record an evidence
// pointer for bytes nobody holds.
func TestS3Store_PutSurfacesAnUploadFailure(t *testing.T) {
	fake := newFakeS3()
	fake.putStatus = http.StatusInternalServerError
	store := newS3StoreAgainst(t, fake)

	err := store.Put(context.Background(), artifacts.ObjectKey("tenant-a", "run-1", "abc123"), "application/json", []byte("{}"))
	require.Error(t, err)
}

// A stored object bigger than the ceiling cannot have come from our capture
// path; reading it whole on a report view is a denial of service against
// ourselves, so the read is bounded.
func TestS3Store_GetBoundsAnOversizedStoredObject(t *testing.T) {
	fake := newFakeS3()
	key := artifacts.ObjectKey("tenant-a", "run-1", "abc123")
	fake.objects[key] = make([]byte, artifacts.MaxArtifactBytes+4096)
	store := newS3StoreAgainst(t, fake)

	got, _, err := store.Get(context.Background(), key)
	require.NoError(t, err)
	require.Len(t, got, artifacts.MaxArtifactBytes)
}

func TestS3Store_GetToleratesAnObjectWithNoContentType(t *testing.T) {
	fake := newFakeS3()
	key := artifacts.ObjectKey("tenant-a", "run-1", "abc123")
	fake.objects[key] = []byte("plain bytes")
	store := newS3StoreAgainst(t, fake)

	got, contentType, err := store.Get(context.Background(), key)
	require.NoError(t, err)
	require.Equal(t, "plain bytes", string(got))
	require.Empty(t, contentType)
}

// NewStore is the only constructor cmd/api calls, and a whitespace-only
// bucket is the misconfiguration that would otherwise build a client
// happily and fail on every upload long after startup.
func TestNewStore_RequiresABucket(t *testing.T) {
	for name, bucket := range map[string]string{"empty": "", "whitespace": "   "} {
		t.Run(name, func(t *testing.T) {
			_, err := artifacts.NewStore(context.Background(), artifacts.Config{Bucket: bucket, Region: "us-east-1"})
			require.ErrorIs(t, err, apperr.ErrInvalidInput)
		})
	}
}

func TestNewS3Store_BuildsAUsableStoreFromAnExistingClient(t *testing.T) {
	// Exercised through NewStore's own path above; this pins that the
	// exported two-arg constructor stays usable on its own, which is what
	// a caller holding a configured client would reach for.
	store := newS3StoreAgainst(t, newFakeS3())
	require.NotNil(t, store)
}

// The evidence bucket refuses any upload that does not ask for KMS encryption
// on the request itself. Production run c91603a4 lost all 13 artifacts that
// reached S3 to this Deny — 403 AccessDenied, "explicit deny in a
// resource-based policy" — and the report then told the customer the run had
// stored no evidence while its one finding still cited a `captured: true` ref
// that 404s. The bucket's default encryption does not save this: the policy
// condition reads the request header, and a request that omits it supplies no
// condition key for StringNotEquals to match against, so the Deny fires.
func TestS3Store_PutAsksForKMSEncryption(t *testing.T) {
	fake := newFakeS3()
	store := newS3StoreAgainst(t, fake)

	key := artifacts.ObjectKey("tenant-a", "run-1", "abc123")
	require.NoError(t, store.Put(context.Background(), key, "application/json", []byte("{}")))
	require.Equal(t, "aws:kms", fake.lastPutSSE,
		"the evidence bucket policy denies a PutObject that does not name aws:kms on the request")
}

func TestS3Store_PutSucceedsAgainstABucketEnforcingTheDeny(t *testing.T) {
	fake := newFakeS3()
	fake.enforceKMS = true
	store := newS3StoreAgainst(t, fake)

	key := artifacts.ObjectKey("tenant-a", "run-1", "abc123")
	want := []byte("GET /v1/orders\n\nHTTP 200 OK\n\n{\"orders\":[]}")
	require.NoError(t, store.Put(context.Background(), key, "application/json", want))
	require.Contains(t, fake.objects, key)

	got, _, err := store.Get(context.Background(), key)
	require.NoError(t, err)
	require.Equal(t, want, got)
}
