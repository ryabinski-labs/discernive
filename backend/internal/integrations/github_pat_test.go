package integrations

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/github"
	"github.com/ryabinski-labs/discernive/backend/internal/secrets"
)

// fakeGitHubPATRepo is an in-memory GitHubPATRepository. Using it rather
// than DynamoDB Local is what lets every assertion in this file run on a
// plain `go test`.
type fakeGitHubPATRepo struct {
	items       map[string]db.GitHubPATIntegration
	putCalls    int
	getErr      error
	deleteCalls int
}

func newFakeGitHubPATRepo() *fakeGitHubPATRepo {
	return &fakeGitHubPATRepo{items: map[string]db.GitHubPATIntegration{}}
}

func (f *fakeGitHubPATRepo) Put(_ context.Context, integration db.GitHubPATIntegration) error {
	f.putCalls++
	f.items[integration.TenantID] = integration
	return nil
}

func (f *fakeGitHubPATRepo) Get(_ context.Context, tenantID string) (db.GitHubPATIntegration, error) {
	if f.getErr != nil {
		return db.GitHubPATIntegration{}, f.getErr
	}
	integration, ok := f.items[tenantID]
	if !ok {
		return db.GitHubPATIntegration{}, apperr.ErrNotFound
	}
	return integration, nil
}

func (f *fakeGitHubPATRepo) Delete(_ context.Context, tenantID string) error {
	f.deleteCalls++
	delete(f.items, tenantID)
	return nil
}

type stubPATVerifier struct {
	identity github.PATIdentity
	err      error
	calls    int
	sawToken string
}

func (s *stubPATVerifier) VerifyPAT(_ context.Context, token string) (github.PATIdentity, error) {
	s.calls++
	s.sawToken = token
	return s.identity, s.err
}

const testFineGrainedPAT = "github_pat_" + "11ABCDEFG0aBcDeFgHiJkL_" + "MnOpQrStUvWxYz0123456789"

func newGitHubPATService(t *testing.T, repo GitHubPATRepository, verifier PATVerifier) *GitHubPATService {
	t.Helper()
	return NewGitHubPATService(repo, newTestManager(t), verifier,
		WithGitHubPATClock(func() time.Time { return time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC) }),
	)
}

// The whole point of this integration: one token, stored once, that every
// project in the tenant can borrow.
func TestGitHubPATPutSealsVerifiesAndStores(t *testing.T) {
	repo := newFakeGitHubPATRepo()
	verifier := &stubPATVerifier{identity: github.PATIdentity{Login: "octocat", ExpiresAt: "2026-12-01 00:00:00 UTC"}}
	svc := newGitHubPATService(t, repo, verifier)

	got, err := svc.Put(context.Background(), "tenant-1", testFineGrainedPAT)
	require.NoError(t, err)

	require.Equal(t, 1, verifier.calls)
	require.Equal(t, testFineGrainedPAT, verifier.sawToken)
	require.Equal(t, "octocat", got.VerifiedLogin)
	require.Equal(t, "2026-09-06T12:00:00Z", got.VerifiedAt)
	require.Equal(t, "2026-12-01 00:00:00 UTC", got.ExpiresAt)
	require.Equal(t, 1, repo.putCalls)

	// Sealed, not stored: the bytes that reach storage are not the token.
	require.NotEmpty(t, got.Token)
	require.NotContains(t, string(got.Token), testFineGrainedPAT)
}

// A rejected token must never reach storage: the operator is standing at the
// settings screen and can fix it now, rather than discovering it when every
// project in the tenant fails to clone.
func TestGitHubPATPutRefusesBeforeStoringWhenTheTokenIsRejected(t *testing.T) {
	repo := newFakeGitHubPATRepo()
	verifier := &stubPATVerifier{err: errors.New("github: token rejected")}
	svc := newGitHubPATService(t, repo, verifier)

	_, err := svc.Put(context.Background(), "tenant-1", testFineGrainedPAT)
	require.Error(t, err)
	require.Equal(t, 1, verifier.calls)
	require.Zero(t, repo.putCalls, "a rejected token must not reach storage")
}

func TestGitHubPATPutValidatesBeforeReachingStorage(t *testing.T) {
	repo := newFakeGitHubPATRepo()
	verifier := &stubPATVerifier{identity: github.PATIdentity{Login: "octocat"}}
	svc := newGitHubPATService(t, repo, verifier)
	ctx := context.Background()

	_, err := svc.Put(ctx, "", testFineGrainedPAT)
	require.ErrorIs(t, err, apperr.ErrInvalidInput)

	_, err = svc.Put(ctx, "tenant-1", "   ")
	require.ErrorIs(t, err, apperr.ErrInvalidInput)

	require.Zero(t, repo.putCalls)
	require.Zero(t, verifier.calls, "a token that cannot be valid is not worth a network round trip")
}

// A classic token carries every permission its owner holds on every
// repository they can see, and this control plane clones repositories with
// it. Refusing it is the difference between "read these three repos" and
// "read the whole org".
func TestGitHubPATPutRefusesAClassicToken(t *testing.T) {
	repo := newFakeGitHubPATRepo()
	svc := newGitHubPATService(t, repo, &stubPATVerifier{})

	_, err := svc.Put(context.Background(), "tenant-1", "ghp_"+strings.Repeat("a", 36))
	require.ErrorIs(t, err, apperr.ErrInvalidInput)

	message, ok := apperr.Message(err)
	require.True(t, ok)
	require.Contains(t, message, "github_pat_")
	require.Zero(t, repo.putCalls)
}

// Rotation keeps the original CreatedAt: the integration is the same one,
// with a new token in it. Losing that would make "when did this tenant
// connect GitHub" unanswerable after the first rotation.
func TestGitHubPATPutRotatesInPlaceAndKeepsCreatedAt(t *testing.T) {
	repo := newFakeGitHubPATRepo()
	verifier := &stubPATVerifier{identity: github.PATIdentity{Login: "octocat"}}
	ctx := context.Background()

	first := NewGitHubPATService(repo, newTestManager(t), verifier,
		WithGitHubPATClock(func() time.Time { return time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC) }))
	created, err := first.Put(ctx, "tenant-1", testFineGrainedPAT)
	require.NoError(t, err)
	require.Equal(t, "2026-01-01T00:00:00Z", created.CreatedAt)

	rotated, err := newGitHubPATService(t, repo, verifier).Put(ctx, "tenant-1", testFineGrainedPAT+"2")
	require.NoError(t, err)
	require.Equal(t, "2026-01-01T00:00:00Z", rotated.CreatedAt, "rotation is not a new integration")
	require.Equal(t, "2026-09-06T12:00:00Z", rotated.UpdatedAt)
	require.Len(t, repo.items, 1, "rotation replaces rather than accumulating")
}

// An empty token on a re-save is not "keep what you had" — unlike the
// AgentDraft key, there is no neighbouring field to edit, so an empty
// submission can only be a mistake. Reporting success for it would leave the
// operator believing they had rotated a token they had not.
func TestGitHubPATPutRefusesAnEmptyTokenEvenWhenOneIsStored(t *testing.T) {
	repo := newFakeGitHubPATRepo()
	svc := newGitHubPATService(t, repo, &stubPATVerifier{identity: github.PATIdentity{Login: "octocat"}})
	ctx := context.Background()

	_, err := svc.Put(ctx, "tenant-1", testFineGrainedPAT)
	require.NoError(t, err)

	_, err = svc.Put(ctx, "tenant-1", "")
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	require.Equal(t, 1, repo.putCalls)
}

func TestGitHubPATGetAndDelete(t *testing.T) {
	repo := newFakeGitHubPATRepo()
	svc := newGitHubPATService(t, repo, &stubPATVerifier{identity: github.PATIdentity{Login: "octocat"}})
	ctx := context.Background()

	_, err := svc.Get(ctx, "tenant-1")
	require.ErrorIs(t, err, apperr.ErrNotFound)

	_, err = svc.Put(ctx, "tenant-1", testFineGrainedPAT)
	require.NoError(t, err)

	got, err := svc.Get(ctx, "tenant-1")
	require.NoError(t, err)
	require.Equal(t, "octocat", got.VerifiedLogin)

	require.NoError(t, svc.Delete(ctx, "tenant-1"))
	_, err = svc.Get(ctx, "tenant-1")
	require.ErrorIs(t, err, apperr.ErrNotFound)

	_, err = svc.Get(ctx, "")
	require.ErrorIs(t, err, apperr.ErrInvalidInput)
	require.ErrorIs(t, svc.Delete(ctx, ""), apperr.ErrInvalidInput)
}

// HasGitHubPAT is what internal/projects consults before demanding a
// per-project token. "None configured" must be a plain false, not an error —
// an error there would refuse every project creation in a tenant that simply
// has not connected GitHub.
func TestHasGitHubPATReportsAbsenceAsFalseNotError(t *testing.T) {
	repo := newFakeGitHubPATRepo()
	svc := newGitHubPATService(t, repo, &stubPATVerifier{identity: github.PATIdentity{Login: "octocat"}})
	ctx := context.Background()

	has, err := svc.HasGitHubPAT(ctx, "tenant-1")
	require.NoError(t, err)
	require.False(t, has)

	_, err = svc.Put(ctx, "tenant-1", testFineGrainedPAT)
	require.NoError(t, err)

	has, err = svc.HasGitHubPAT(ctx, "tenant-1")
	require.NoError(t, err)
	require.True(t, has)

	// A different tenant does not inherit it.
	has, err = svc.HasGitHubPAT(ctx, "tenant-2")
	require.NoError(t, err)
	require.False(t, has)
}

// A storage failure is not an absence. Reporting it as "no token" would
// quietly demand a per-project token from a tenant that has one, which reads
// to the operator as their settings having been lost.
func TestHasGitHubPATSurfacesAStorageFailure(t *testing.T) {
	repo := newFakeGitHubPATRepo()
	repo.getErr = errors.New("dynamodb: unavailable")
	svc := newGitHubPATService(t, repo, &stubPATVerifier{})

	_, err := svc.HasGitHubPAT(context.Background(), "tenant-1")
	require.Error(t, err)
	require.ErrorContains(t, err, "unavailable")
}

func TestHasGitHubTokenReadsOnlyLength(t *testing.T) {
	require.False(t, HasGitHubToken(db.GitHubPATIntegration{}))
	require.True(t, HasGitHubToken(db.GitHubPATIntegration{Token: []byte{0x01}}))
}

func TestOpenGitHubPATForRunDispatchRoundTrips(t *testing.T) {
	ctx := context.Background()
	mgr := newTestManager(t)

	svc := &GitHubPATService{secrets: mgr}
	sealed, err := svc.sealToken(ctx, testFineGrainedPAT)
	require.NoError(t, err)
	require.NotContains(t, string(sealed), testFineGrainedPAT)

	got, err := OpenGitHubPATForRunDispatch(ctx, mgr, db.GitHubPATIntegration{Token: sealed})
	require.NoError(t, err)
	require.Equal(t, testFineGrainedPAT, got)
}

func TestOpenGitHubPATForRunDispatchReturnsEmptyWhenUnset(t *testing.T) {
	got, err := OpenGitHubPATForRunDispatch(context.Background(), newTestManager(t), db.GitHubPATIntegration{})
	require.NoError(t, err)
	require.Equal(t, "", got)
}

func TestOpenGitHubPATForRunDispatchFailsUnderAnotherKeyWithoutLeakingTheToken(t *testing.T) {
	ctx := context.Background()
	svc := &GitHubPATService{secrets: newTestManager(t)}
	sealed, err := svc.sealToken(ctx, testFineGrainedPAT)
	require.NoError(t, err)

	otherProvider, err := secrets.NewLocalKeyProvider([]byte("integrations-OTHER-master-key32b"))
	require.NoError(t, err)
	other, err := secrets.NewManager(otherProvider)
	require.NoError(t, err)

	_, err = OpenGitHubPATForRunDispatch(ctx, other, db.GitHubPATIntegration{Token: sealed})
	require.Error(t, err)
	require.NotContains(t, err.Error(), testFineGrainedPAT)
}

// The rule a project's own token and the tenant's must share. If these two
// ever disagree, the symptom is a token one screen accepts and the other
// refuses, with nothing telling the operator which was wrong.
func TestValidGitHubPAT(t *testing.T) {
	require.True(t, ValidGitHubPAT(testFineGrainedPAT))

	for name, token := range map[string]string{
		"empty":                "",
		"prefix only":          "github_pat_",
		"classic token":        "ghp_" + strings.Repeat("a", 36),
		"oauth token":          "gho_" + strings.Repeat("a", 36),
		"contains a space":     "github_pat_11ABC DEF",
		"contains a newline":   "github_pat_11ABC\nDEF",
		"leading whitespace":   " github_pat_11ABCDEF",
		"absurdly long":        "github_pat_" + strings.Repeat("a", 512),
		"unrelated credential": "avs_live_1MJTP9",
	} {
		require.Falsef(t, ValidGitHubPAT(token), "expected %s to be refused", name)
	}
}
