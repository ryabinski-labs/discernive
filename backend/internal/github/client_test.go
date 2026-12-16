package github

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
	"github.com/ryabinski-labs/discernive/backend/internal/dbtest"
	"github.com/ryabinski-labs/discernive/backend/internal/repository"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(request *http.Request) (*http.Response, error) {
	return f(request)
}

func testClient(t *testing.T, handler http.HandlerFunc) *Client {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	base, err := url.Parse(server.URL)
	require.NoError(t, err)
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	return &Client{appID: "123", key: key, baseURL: base, http: server.Client(), now: func() time.Time { return time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC) }}
}

func testPATClient(t *testing.T, handler http.HandlerFunc) *PATClient {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	base, err := url.Parse(server.URL)
	require.NoError(t, err)
	return &PATClient{baseURL: base, http: server.Client()}
}

func newIntegrationStore(t *testing.T) *repository.GitHubIntegrationRepository {
	t.Helper()
	endpoint := os.Getenv("DYNAMODB_ENDPOINT")
	if endpoint == "" {
		endpoint = "http://localhost:21584"
	}
	parsed, err := url.Parse(endpoint)
	require.NoError(t, err)
	connection, err := net.DialTimeout("tcp", parsed.Host, 750*time.Millisecond)
	if err != nil {
		t.Skipf("SKIP: DynamoDB Local not available at %s: %v", endpoint, err)
	}
	require.NoError(t, connection.Close())
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	t.Cleanup(cancel)
	client, err := db.NewClient(ctx, db.Config{TableName: dbtest.TableName(), Region: "us-east-1", Endpoint: endpoint, AccessKeyID: "local", SecretAccessKey: "local"})
	require.NoError(t, err)
	if err := client.EnsureTable(ctx); err != nil {
		t.Skipf("SKIP: DynamoDB Local not available at %s: %v", endpoint, err)
	}
	return repository.NewGitHubIntegrationRepository(client)
}

func TestNewClientAcceptsBase64PKCS8Key(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	der, err := x509.MarshalPKCS8PrivateKey(key)
	require.NoError(t, err)
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
	client, err := NewClient(Config{AppID: "123", PrivateKeyBase64: base64.StdEncoding.EncodeToString(pemBytes), APIBaseURL: "https://api.github.com"})
	require.NoError(t, err)
	require.NotNil(t, client)
}

func TestNewClientRejectsInvalidConfiguration(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	der := x509.MarshalPKCS1PrivateKey(key)
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: der})
	ecdsaKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	ecdsaDER, err := x509.MarshalPKCS8PrivateKey(ecdsaKey)
	require.NoError(t, err)
	ecdsaPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: ecdsaDER})

	cases := []Config{
		{},
		{AppID: "123", PrivateKeyBase64: "not-base64"},
		{AppID: "123", PrivateKeyBase64: base64.StdEncoding.EncodeToString([]byte("not a PEM"))},
		{AppID: "123", PrivateKeyBase64: base64.StdEncoding.EncodeToString(ecdsaPEM)},
		{AppID: "123", PrivateKeyBase64: base64.StdEncoding.EncodeToString(pemBytes), APIBaseURL: "http://api.github.test"},
		{AppID: "123", PrivateKeyBase64: base64.StdEncoding.EncodeToString(pemBytes), APIBaseURL: "https://api.github.test?query=not-allowed"},
	}
	for _, cfg := range cases {
		client, err := NewClient(cfg)
		require.Nil(t, client)
		require.Error(t, err)
	}
}

func TestNewPATClientValidatesAPIOriginWithoutGitHubAppKeys(t *testing.T) {
	client, err := NewPATClient("https://api.github.example/api/v3")
	require.NoError(t, err)
	require.NotNil(t, client)
	client, err = NewPATClient("")
	require.NoError(t, err)
	require.Equal(t, "https://api.github.com", client.baseURL.String())
	for _, baseURL := range []string{"http://api.github.example", "https://user:pass@api.github.example", "https://api.github.example?x=1"} {
		client, err := NewPATClient(baseURL)
		require.Nil(t, client)
		require.Error(t, err)
	}
}

func TestPATClientWrapsTransportFailuresAndRejectsInvalidEndpointPath(t *testing.T) {
	baseURL, err := url.Parse("https://api.github.example")
	require.NoError(t, err)
	client := &PATClient{
		baseURL: baseURL,
		http:    &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) { return nil, fmt.Errorf("network unavailable") })},
	}

	_, err = client.ResolveCommitWithPAT(context.Background(), "acme/private-repo", "main", "github_pat_test")
	require.ErrorContains(t, err, "resolving PAT commit")
	_, err = client.OpenArchiveWithPAT(context.Background(), "acme/private-repo", strings.Repeat("a", 40), "github_pat_test")
	require.ErrorContains(t, err, "downloading PAT archive")
	require.Panics(t, func() { githubEndpoint(baseURL, "%") })
}

func TestPATClientResolvesAndStreamsEscapedRepositoryPathsWithoutLeakingToken(t *testing.T) {
	const token = "github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789"
	client := testPATClient(t, func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, "Bearer "+token, r.Header.Get("Authorization"))
		switch r.URL.EscapedPath() {
		case "/repos/acme/private-repo/commits/feature%2Ftest":
			_, _ = io.WriteString(w, `{"sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`)
		case "/repos/acme/private-repo/tarball/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa":
			_, _ = io.WriteString(w, "archive")
		default:
			t.Fatalf("unexpected endpoint %s", r.URL.RequestURI())
		}
	})
	sha, err := client.ResolveCommitWithPAT(context.Background(), "acme/private-repo", "feature/test", token)
	require.NoError(t, err)
	require.Equal(t, strings.Repeat("a", 40), sha)
	archive, err := client.OpenArchiveWithPAT(context.Background(), "acme/private-repo", sha, token)
	require.NoError(t, err)
	body, err := io.ReadAll(archive)
	require.NoError(t, err)
	require.NoError(t, archive.Close())
	require.Equal(t, "archive", string(body))
}

func TestPATClientNeverReturnsUpstreamBodyOrToken(t *testing.T) {
	const token = "github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789"
	client := testPATClient(t, func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "token="+token+" private upstream detail", http.StatusForbidden)
	})
	_, err := client.ResolveCommitWithPAT(context.Background(), "acme/private-repo", "main", token)
	require.Error(t, err)
	require.NotContains(t, err.Error(), token)
	require.NotContains(t, err.Error(), "private upstream detail")
}

func TestPATClientRejectsInvalidRepositoryAndMalformedResponses(t *testing.T) {
	client := testPATClient(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/acme/private-repo/commits/main":
			_, _ = io.WriteString(w, `{"sha":"not-a-commit"}`)
		case "/repos/acme/private-repo/tarball/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa":
			http.Error(w, "private upstream detail", http.StatusForbidden)
		default:
			t.Fatalf("unexpected endpoint %s", r.URL.RequestURI())
		}
	})

	for _, fullName := range []string{"acme", "/private-repo", "acme/", "acme/private/repo"} {
		_, err := client.ResolveCommitWithPAT(context.Background(), fullName, "main", "github_pat_test")
		require.ErrorContains(t, err, "invalid repository name")
		_, err = client.OpenArchiveWithPAT(context.Background(), fullName, strings.Repeat("a", 40), "github_pat_test")
		require.ErrorContains(t, err, "invalid repository name")
	}

	_, err := client.ResolveCommitWithPAT(context.Background(), "acme/private-repo", "main", "github_pat_test")
	require.ErrorContains(t, err, "decoding PAT resolved commit")

	_, err = client.OpenArchiveWithPAT(context.Background(), "acme/private-repo", strings.Repeat("a", 40), "github_pat_test")
	require.ErrorContains(t, err, "upstream returned HTTP 403")
}

func TestClientRejectsUpstreamFailuresAtEveryGitHubAPIStage(t *testing.T) {
	cases := []struct {
		name string
		call func(*Client) error
	}{
		{
			name: "installation lookup status",
			call: func(client *Client) error {
				_, err := client.SyncInstallation(context.Background(), "tenant", "12")
				return err
			},
		},
		{
			name: "installation lookup JSON",
			call: func(client *Client) error {
				_, err := client.SyncInstallation(context.Background(), "tenant", "12")
				return err
			},
		},
		{
			name: "installation token status",
			call: func(client *Client) error {
				_, err := client.SyncInstallation(context.Background(), "tenant", "12")
				return err
			},
		},
		{
			name: "repository list status",
			call: func(client *Client) error {
				_, err := client.SyncInstallation(context.Background(), "tenant", "12")
				return err
			},
		},
		{
			name: "repository list JSON",
			call: func(client *Client) error {
				_, err := client.SyncInstallation(context.Background(), "tenant", "12")
				return err
			},
		},
		{
			name: "commit status",
			call: func(client *Client) error {
				_, err := client.ResolveCommit(context.Background(), "12", 99, "main")
				return err
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/app/installations/12":
					if tc.name == "installation lookup status" {
						http.Error(w, "private detail", http.StatusForbidden)
						return
					}
					if tc.name == "installation lookup JSON" {
						_, _ = io.WriteString(w, "{")
						return
					}
					_, _ = io.WriteString(w, `{"account":{"login":"acme","type":"Organization"}}`)
				case "/app/installations/12/access_tokens":
					if tc.name == "installation token status" {
						http.Error(w, "private detail", http.StatusForbidden)
						return
					}
					_, _ = io.WriteString(w, `{"token":"installation-token"}`)
				case "/installation/repositories":
					if tc.name == "repository list status" {
						http.Error(w, "private detail", http.StatusForbidden)
						return
					}
					_, _ = io.WriteString(w, "{")
				case "/repositories/99/commits/main":
					http.Error(w, "private detail", http.StatusForbidden)
				default:
					t.Fatalf("unexpected endpoint %s", r.URL.RequestURI())
				}
			})
			err := tc.call(client)
			require.Error(t, err)
			require.NotContains(t, err.Error(), "private detail")
		})
	}
}

// responseWith builds the status line and headers requireSuccessFor reads,
// and nothing else. http.NoBody rather than nil so the value is a legal
// *http.Response; requireSuccessFor never touches the body, which is the
// property the callers of this assert.
func responseWith(status int, header map[string]string) *http.Response {
	resp := &http.Response{StatusCode: status, Header: http.Header{}, Body: http.NoBody}
	for name, value := range header {
		resp.Header.Set(name, value)
	}
	return resp
}

// Every non-2xx used to return a bare error wrapping no sentinel, and
// routes.classify's default for an error it does not recognise is 500. This
// pins the other half of that path: the sentinel each status class carries.
// routes/errors_test.go pins what each sentinel then answers with, so between
// the two an upstream 404 is a 404 and an upstream outage is a 502.
func TestRequireSuccessKeepsTheUpstreamStatusClass(t *testing.T) {
	cases := []struct {
		name   string
		status int
		header map[string]string
		owner  credentialOwner
		wantIs error
		// wantNotIs guards the branches that share a status code with another
		// class, where matching the right sentinel is not enough on its own.
		wantNotIs error
	}{
		{name: "404 is not found", status: http.StatusNotFound, owner: platformCredential, wantIs: apperr.ErrNotFound},
		{name: "403 is forbidden", status: http.StatusForbidden, owner: platformCredential, wantIs: apperr.ErrForbidden},
		{
			name:      "403 with an exhausted primary rate limit is throttling, not permission",
			status:    http.StatusForbidden,
			header:    map[string]string{"X-RateLimit-Remaining": "0"},
			owner:     platformCredential,
			wantIs:    apperr.ErrUpstreamRateLimited,
			wantNotIs: apperr.ErrForbidden,
		},
		{
			name:      "403 with retry-after is a secondary rate limit",
			status:    http.StatusForbidden,
			header:    map[string]string{"Retry-After": "60"},
			owner:     platformCredential,
			wantIs:    apperr.ErrUpstreamRateLimited,
			wantNotIs: apperr.ErrForbidden,
		},
		{name: "429 is throttling even bare", status: http.StatusTooManyRequests, owner: platformCredential, wantIs: apperr.ErrUpstreamRateLimited},
		{name: "500 is an upstream outage", status: http.StatusInternalServerError, owner: platformCredential, wantIs: apperr.ErrUpstreamUnavailable},
		{name: "503 is an upstream outage", status: http.StatusServiceUnavailable, owner: platformCredential, wantIs: apperr.ErrUpstreamUnavailable},
		{
			// The tenant's own PAT was rejected: something they can see and
			// replace. Not ErrUnauthorized, which would tell them to sign in
			// to a session that is working fine.
			name:      "401 on a caller-supplied PAT is the caller's to fix",
			status:    http.StatusUnauthorized,
			owner:     callerCredential,
			wantIs:    apperr.ErrInvalidInput,
			wantNotIs: apperr.ErrUnauthorized,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			//nolint:bodyclose // http.NoBody; nothing was opened to close
			err := requireSuccessFor(responseWith(tc.status, tc.header), tc.owner)

			require.Error(t, err)
			require.ErrorIs(t, err, tc.wantIs)
			if tc.wantNotIs != nil {
				require.NotErrorIs(t, err, tc.wantNotIs)
			}
			// The status stays in the log text it was always in.
			require.ErrorContains(t, err, fmt.Sprintf("upstream returned HTTP %d", tc.status))
		})
	}
}

// The one status that must keep collapsing to a 500. A rejected App JWT or
// installation token is an operator misconfiguration the caller did not cause
// and cannot fix, and 401 "You need to be signed in to do that" would be a
// false statement about a session that is working.
func TestPlatformCredentialRejectionStaysUnmapped(t *testing.T) {
	//nolint:bodyclose // http.NoBody; nothing was opened to close
	err := requireSuccessFor(responseWith(http.StatusUnauthorized, nil), platformCredential)

	require.Error(t, err)
	for _, sentinel := range []error{
		apperr.ErrNotFound, apperr.ErrInvalidInput, apperr.ErrForbidden,
		apperr.ErrUnauthorized, apperr.ErrUpstreamRateLimited, apperr.ErrUpstreamUnavailable,
	} {
		require.NotErrorIs(t, err, sentinel)
	}
}

func TestSyncInstallationReportsAnUnknownInstallationAsNotFound(t *testing.T) {
	// The reported defect, end to end through a real client call rather than
	// the helper: POST /github/installations/99999999/sync answered 500
	// "internal server error" for an installation that simply does not exist.
	client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, "/app/installations/99999999", r.URL.Path)
		http.Error(w, `{"message":"Not Found","documentation_url":"private detail"}`, http.StatusNotFound)
	})

	_, err := client.SyncInstallation(context.Background(), "tenant", "99999999")

	require.ErrorIs(t, err, apperr.ErrNotFound)
	// Unchanged, and the reason the status was being discarded in the first
	// place: the upstream body still never travels with it.
	require.NotContains(t, err.Error(), "private detail")
}

func TestOpenArchiveStreamsSuccessfulResponse(t *testing.T) {
	client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/app/installations/12/access_tokens":
			_, _ = io.WriteString(w, `{"token":"installation-token"}`)
		case "/repositories/99/tarball/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa":
			require.Equal(t, "Bearer installation-token", r.Header.Get("Authorization"))
			_, _ = io.WriteString(w, "archive")
		default:
			t.Fatalf("unexpected endpoint %s", r.URL.RequestURI())
		}
	})
	archive, err := client.OpenArchive(context.Background(), "12", 99, strings.Repeat("a", 40))
	require.NoError(t, err)
	body, err := io.ReadAll(archive)
	require.NoError(t, err)
	require.NoError(t, archive.Close())
	require.Equal(t, "archive", string(body))
}

func TestSyncInstallationListsEveryPageAndPreservesRepositoryMetadata(t *testing.T) {
	var paths []string
	client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.URL.RequestURI())
		switch r.URL.RequestURI() {
		case "/app/installations/12":
			require.Contains(t, r.Header.Get("Authorization"), "Bearer ")
			_, _ = io.WriteString(w, `{"account":{"login":"acme","type":"Organization"}}`)
		case "/app/installations/12/access_tokens":
			_, _ = io.WriteString(w, `{"token":"installation-token"}`)
		case "/installation/repositories?per_page=100&page=1":
			require.Equal(t, "Bearer installation-token", r.Header.Get("Authorization"))
			repositories := make([]string, 100)
			for i := range repositories {
				repositories[i] = fmt.Sprintf(`{"id":%d,"full_name":"acme/repo-%d","default_branch":"main","private":true}`, i+1, i+1)
			}
			_, _ = io.WriteString(w, `{"repositories":[`+strings.Join(repositories, ",")+`]}`)
		case "/installation/repositories?per_page=100&page=2":
			_, _ = io.WriteString(w, `{"repositories":[{"id":101,"full_name":"acme/public","default_branch":"trunk","private":false}]}`)
		default:
			t.Fatalf("unexpected endpoint %s", r.URL.RequestURI())
		}
	})

	integration, err := client.SyncInstallation(context.Background(), "tenant-1", "12")
	require.NoError(t, err)
	require.Equal(t, "tenant-1", integration.TenantID)
	require.Equal(t, "12", integration.InstallationID)
	require.Equal(t, "acme", integration.AccountLogin)
	require.Equal(t, "Organization", integration.AccountType)
	require.Len(t, integration.Repositories, 101)
	require.Equal(t, int64(1), integration.Repositories[0].RepositoryID)
	require.True(t, integration.Repositories[0].Private)
	require.Equal(t, "acme/public", integration.Repositories[100].FullName)
	require.Equal(t, []string{"/app/installations/12", "/app/installations/12/access_tokens", "/installation/repositories?per_page=100&page=1", "/installation/repositories?per_page=100&page=2"}, paths)
}

func TestClientRejectsMalformedGitHubResponses(t *testing.T) {
	cases := []struct {
		name string
		call func(*Client) error
	}{
		{
			name: "missing installation token",
			call: func(client *Client) error {
				_, err := client.ResolveCommit(context.Background(), "12", 99, "main")
				return err
			},
		},
		{
			name: "invalid resolved SHA",
			call: func(client *Client) error {
				_, err := client.ResolveCommit(context.Background(), "12", 99, "main")
				return err
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/app/installations/12/access_tokens" {
					if tc.name == "missing installation token" {
						_, _ = io.WriteString(w, `{}`)
						return
					}
					_, _ = io.WriteString(w, `{"token":"installation-token"}`)
					return
				}
				_, _ = io.WriteString(w, `{"sha":"not-a-commit"}`)
			})
			require.Error(t, tc.call(client))
		})
	}
}

func TestResolveCommitUsesInstallationTokenAndEscapesRef(t *testing.T) {
	var paths []string
	client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.URL.RequestURI())
		switch r.URL.EscapedPath() {
		case "/app/installations/12/access_tokens":
			require.Equal(t, http.MethodPost, r.Method)
			_, _ = io.WriteString(w, `{"token":"installation-token"}`)
		case "/repositories/99/commits/feature%2Ftest":
			require.Equal(t, "Bearer installation-token", r.Header.Get("Authorization"))
			_, _ = io.WriteString(w, `{"sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`)
		default:
			t.Fatalf("unexpected endpoint %s", r.URL.RequestURI())
		}
	})
	sha, err := client.ResolveCommit(context.Background(), "12", 99, "feature/test")
	require.NoError(t, err)
	require.Equal(t, strings.Repeat("a", 40), sha)
	require.Equal(t, []string{"/app/installations/12/access_tokens", "/repositories/99/commits/feature%2Ftest"}, paths)
}

func TestOpenArchiveNeverReturnsUpstreamErrorBody(t *testing.T) {
	client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/app/installations/12/access_tokens" {
			_, _ = io.WriteString(w, `{"token":"installation-token"}`)
			return
		}
		http.Error(w, "token=do-not-disclose", http.StatusForbidden)
	})
	_, err := client.OpenArchive(context.Background(), "12", 99, strings.Repeat("a", 40))
	require.Error(t, err)
	require.NotContains(t, err.Error(), "do-not-disclose")
}

func TestServiceSyncPreservesCreationTimeAndAuthorizesOnlyInstalledRepositories(t *testing.T) {
	store := newIntegrationStore(t)
	ctx := context.Background()
	const tenantID = "github-service-tenant"
	const installationID = "12"
	require.NoError(t, store.Put(ctx, db.GitHubIntegration{
		TenantID: tenantID, InstallationID: installationID, AccountLogin: "old-account", CreatedAt: "2025-01-01T00:00:00Z", UpdatedAt: "2025-01-01T00:00:00Z",
	}))
	client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/app/installations/12":
			_, _ = io.WriteString(w, `{"account":{"login":"acme","type":"Organization"}}`)
		case "/app/installations/12/access_tokens":
			_, _ = io.WriteString(w, `{"token":"installation-token"}`)
		case "/installation/repositories":
			_, _ = io.WriteString(w, `{"repositories":[{"id":99,"full_name":"acme/private","default_branch":"main","private":true}]}`)
		default:
			t.Fatalf("unexpected endpoint %s", r.URL.RequestURI())
		}
	})
	service := NewService(client, store)

	integration, err := service.Sync(ctx, tenantID, installationID)
	require.NoError(t, err)
	require.Equal(t, "2025-01-01T00:00:00Z", integration.CreatedAt)
	require.Equal(t, "acme", integration.AccountLogin)
	list, err := service.List(ctx, tenantID)
	require.NoError(t, err)
	require.Len(t, list, 1)
	require.NoError(t, service.AuthorizeRepository(ctx, tenantID, installationID, 99, "acme/private"))
	require.ErrorIs(t, service.AuthorizeRepository(ctx, tenantID, installationID, 99, "acme/renamed"), apperr.ErrNotFound)
	require.ErrorIs(t, service.AuthorizeRepository(ctx, tenantID+"-other", installationID, 99, "acme/private"), apperr.ErrNotFound)
}
