package sandbox

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// writeToken creates a token file and returns its path.
func writeToken(t *testing.T, contents string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "token")
	require.NoError(t, os.WriteFile(path, []byte(contents), 0o600))
	return path
}

func TestKubeDeploymentScaler_Scale(t *testing.T) {
	t.Run("patches the scale subresource with the requested replica count", func(t *testing.T) {
		var (
			gotPath   string
			gotMethod string
			gotAuth   string
			gotType   string
			gotBody   []byte
		)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotPath, gotMethod = r.URL.Path, r.Method
			gotAuth = r.Header.Get("Authorization")
			gotType = r.Header.Get("Content-Type")
			gotBody, _ = io.ReadAll(r.Body)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"spec":{"replicas":1}}`))
		}))
		defer server.Close()

		s, err := NewKubeDeploymentScaler(
			WithScalerHost(server.URL),
			WithScalerTokenPath(writeToken(t, "tok-abc\n")),
			WithScalerHTTPClient(server.Client()),
			WithScalerNamespace("default"),
			WithScalerDeployment("discernive-runner"),
		)
		require.NoError(t, err)
		require.NoError(t, s.Scale(context.Background(), 1))

		require.Equal(t, http.MethodPatch, gotMethod)
		require.Equal(t, "/apis/apps/v1/namespaces/default/deployments/discernive-runner/scale", gotPath)
		require.Equal(t, "application/merge-patch+json", gotType)
		// The trailing newline every kubelet-projected token file carries must
		// not end up inside the header value.
		require.Equal(t, "Bearer tok-abc", gotAuth)

		var patch struct {
			Spec struct {
				Replicas int `json:"replicas"`
			} `json:"spec"`
		}
		require.NoError(t, json.Unmarshal(gotBody, &patch))
		require.Equal(t, 1, patch.Spec.Replicas)
	})

	t.Run("scaling to zero sends zero rather than omitting the field", func(t *testing.T) {
		var gotBody []byte
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotBody, _ = io.ReadAll(r.Body)
			w.WriteHeader(http.StatusOK)
		}))
		defer server.Close()

		s, err := NewKubeDeploymentScaler(
			WithScalerHost(server.URL),
			WithScalerTokenPath(writeToken(t, "tok")),
			WithScalerHTTPClient(server.Client()),
		)
		require.NoError(t, err)
		require.NoError(t, s.Scale(context.Background(), 0))
		require.JSONEq(t, `{"spec":{"replicas":0}}`, string(gotBody))
	})

	t.Run("re-reads the token on every call so rotation does not break scaling", func(t *testing.T) {
		var mu sync.Mutex
		var seen []string
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			seen = append(seen, r.Header.Get("Authorization"))
			mu.Unlock()
			w.WriteHeader(http.StatusOK)
		}))
		defer server.Close()

		tokenPath := writeToken(t, "first")
		s, err := NewKubeDeploymentScaler(
			WithScalerHost(server.URL),
			WithScalerTokenPath(tokenPath),
			WithScalerHTTPClient(server.Client()),
		)
		require.NoError(t, err)

		require.NoError(t, s.Scale(context.Background(), 1))
		require.NoError(t, os.WriteFile(tokenPath, []byte("rotated"), 0o600))
		require.NoError(t, s.Scale(context.Background(), 0))

		require.Equal(t, []string{"Bearer first", "Bearer rotated"}, seen)
	})

	t.Run("surfaces an API server rejection with its status and body", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"message":"deployments.apps \"discernive-runner\" is forbidden"}`))
		}))
		defer server.Close()

		s, err := NewKubeDeploymentScaler(
			WithScalerHost(server.URL),
			WithScalerTokenPath(writeToken(t, "tok")),
			WithScalerHTTPClient(server.Client()),
		)
		require.NoError(t, err)

		err = s.Scale(context.Background(), 1)
		require.Error(t, err)
		require.Contains(t, err.Error(), "403")
		require.Contains(t, err.Error(), "is forbidden")
	})

	// The projected volume can go away under a running process — a service
	// account deleted, a volume remounted. Scaling must then fail loudly rather
	// than send an unauthenticated request the API server answers with 401.
	t.Run("a token that disappears after construction fails the scale", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		defer server.Close()

		tokenPath := writeToken(t, "tok")
		s, err := NewKubeDeploymentScaler(
			WithScalerHost(server.URL),
			WithScalerTokenPath(tokenPath),
			WithScalerHTTPClient(server.Client()),
		)
		require.NoError(t, err)
		require.NoError(t, os.Remove(tokenPath))

		err = s.Scale(context.Background(), 1)
		require.Error(t, err)
		require.Contains(t, err.Error(), "reading service account token")
	})

	t.Run("construction fails when no token is mounted", func(t *testing.T) {
		_, err := NewKubeDeploymentScaler(
			WithScalerHost("https://kubernetes.default.svc"),
			WithScalerTokenPath(filepath.Join(t.TempDir(), "absent")),
		)
		require.Error(t, err)
		require.Contains(t, err.Error(), "automountServiceAccountToken")
	})

	t.Run("construction fails outside a cluster", func(t *testing.T) {
		t.Setenv("KUBERNETES_SERVICE_HOST", "")
		t.Setenv("KUBERNETES_SERVICE_PORT", "")
		_, err := NewKubeDeploymentScaler(WithScalerTokenPath(writeToken(t, "tok")))
		require.Error(t, err)
		require.Contains(t, err.Error(), "not running in a Kubernetes cluster")
	})
}

func TestNoopScaler(t *testing.T) {
	require.NoError(t, NoopScaler{}.Scale(context.Background(), 1))
	require.NoError(t, NoopScaler{}.Scale(context.Background(), 0))
}

// recordingScaler captures the replica counts a provisioner asks for.
type recordingScaler struct {
	mu    sync.Mutex
	calls []int
	err   error
}

func (r *recordingScaler) Scale(_ context.Context, replicas int) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls = append(r.calls, replicas)
	return r.err
}

func (r *recordingScaler) seen() []int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]int(nil), r.calls...)
}

// doStub serves the two DigitalOcean endpoints the provisioner uses. When
// poolPresent is true the sandbox pool is reported as existing.
func doStub(t *testing.T, poolPresent *bool) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/node_pools"):
			w.Header().Set("Content-Type", "application/json")
			if *poolPresent {
				_, _ = w.Write([]byte(`{"node_pools":[{"id":"pool-1","name":"discernive-sandbox","count":1,"nodes":[{"id":"n1","status":{"state":"running"}}]}]}`))
				return
			}
			_, _ = w.Write([]byte(`{"node_pools":[]}`))
		case r.Method == http.MethodPost:
			*poolPresent = true
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"node_pool":{"id":"pool-1","name":"discernive-sandbox"}}`))
		case r.Method == http.MethodDelete:
			*poolPresent = false
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
}

func TestProvisionerScalesRunnerAlongsideNodePool(t *testing.T) {
	t.Run("bring-up scales to one after creating the pool", func(t *testing.T) {
		present := false
		server := doStub(t, &present)
		defer server.Close()

		scaler := &recordingScaler{}
		p := NewDigitalOceanProvisioner("tok", "cluster",
			WithBaseURL(server.URL), WithDeploymentScaler(scaler))

		require.NoError(t, p.EnsureSandboxUp(context.Background()))
		require.Equal(t, []int{1}, scaler.seen())
	})

	// The regression that stranded run a3e579df: the pool survived a teardown
	// or was created by hand, so bring-up returned early on "already active"
	// and never asked for a pod. Every enqueued run then sat in "queued".
	t.Run("bring-up still scales to one when the pool already exists", func(t *testing.T) {
		present := true
		server := doStub(t, &present)
		defer server.Close()

		scaler := &recordingScaler{}
		p := NewDigitalOceanProvisioner("tok", "cluster",
			WithBaseURL(server.URL), WithDeploymentScaler(scaler))

		require.NoError(t, p.EnsureSandboxUp(context.Background()))
		require.Equal(t, []int{1}, scaler.seen())
	})

	t.Run("teardown scales to zero before deleting the pool", func(t *testing.T) {
		var order []string
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodDelete {
				order = append(order, "delete-pool")
				w.WriteHeader(http.StatusNoContent)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"node_pools":[{"id":"pool-1","name":"discernive-sandbox","count":1,"nodes":[{"id":"n1","status":{"state":"running"}}]}]}`))
		}))
		defer server.Close()

		ordering := &orderingScaler{order: &order}
		p := NewDigitalOceanProvisioner("tok", "cluster",
			WithBaseURL(server.URL), WithDeploymentScaler(ordering))

		require.NoError(t, p.TearDownSandbox(context.Background()))
		// PodDisruptionBudget minAvailable:1 refuses the drain otherwise.
		require.Equal(t, []string{"scale-0", "delete-pool"}, order)
	})

	t.Run("teardown scales to zero even when the pool is already gone", func(t *testing.T) {
		present := false
		server := doStub(t, &present)
		defer server.Close()

		scaler := &recordingScaler{}
		p := NewDigitalOceanProvisioner("tok", "cluster",
			WithBaseURL(server.URL), WithDeploymentScaler(scaler))

		require.NoError(t, p.TearDownSandbox(context.Background()))
		require.Equal(t, []int{0}, scaler.seen())
	})

	t.Run("a failing scaler fails the bring-up rather than reporting success", func(t *testing.T) {
		present := false
		server := doStub(t, &present)
		defer server.Close()

		scaler := &recordingScaler{err: errScaleRefused}
		p := NewDigitalOceanProvisioner("tok", "cluster",
			WithBaseURL(server.URL), WithDeploymentScaler(scaler))

		err := p.EnsureSandboxUp(context.Background())
		require.Error(t, err)
		require.Contains(t, err.Error(), "scaling runner deployment to 1")
	})

	t.Run("a provisioner with no scaler configured still works", func(t *testing.T) {
		present := false
		server := doStub(t, &present)
		defer server.Close()

		p := NewDigitalOceanProvisioner("tok", "cluster", WithBaseURL(server.URL))
		require.NoError(t, p.EnsureSandboxUp(context.Background()))
	})

	// The constructor defaults to NoopScaler, so a nil scaler only arrives by
	// being passed explicitly — which local and CI wiring does when it has no
	// cluster to talk to. It must be a no-op, not a panic.
	t.Run("an explicitly nil scaler is tolerated on both halves", func(t *testing.T) {
		present := false
		server := doStub(t, &present)
		defer server.Close()

		p := NewDigitalOceanProvisioner("tok", "cluster",
			WithBaseURL(server.URL), WithDeploymentScaler(nil))

		require.NoError(t, p.EnsureSandboxUp(context.Background()))
		require.NoError(t, p.TearDownSandbox(context.Background()))
	})

	// Teardown scales before it deletes, so a refused scale must abort the
	// teardown: deleting the pool anyway would strand the Deployment at one
	// replica with no node, which holds the next bring-up's rollout open.
	t.Run("a failing scaler aborts teardown before the pool is deleted", func(t *testing.T) {
		var deleted bool
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodDelete {
				deleted = true
				w.WriteHeader(http.StatusNoContent)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"node_pools":[{"id":"pool-1","name":"discernive-sandbox","count":1,"nodes":[{"id":"n1","status":{"state":"running"}}]}]}`))
		}))
		defer server.Close()

		p := NewDigitalOceanProvisioner("tok", "cluster",
			WithBaseURL(server.URL), WithDeploymentScaler(&recordingScaler{err: errScaleRefused}))

		err := p.TearDownSandbox(context.Background())
		require.Error(t, err)
		require.Contains(t, err.Error(), "scaling runner deployment to 0")
		require.False(t, deleted, "the pool must survive a refused scale-down")
	})
}

type orderingScaler struct{ order *[]string }

func (o *orderingScaler) Scale(_ context.Context, replicas int) error {
	*o.order = append(*o.order, "scale-"+strconv.Itoa(replicas))
	return nil
}

var errScaleRefused = errors.New("forbidden")

// writeServiceAccount projects a kubelet-shaped service account directory:
// token, namespace and the cluster CA the API server's certificate chains to.
func writeServiceAccount(t *testing.T, token, namespace string, caPEM []byte) string {
	t.Helper()
	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, "token"), []byte(token), 0o600))
	if namespace != "" {
		require.NoError(t, os.WriteFile(filepath.Join(dir, "namespace"), []byte(namespace), 0o600))
	}
	if caPEM != nil {
		require.NoError(t, os.WriteFile(filepath.Join(dir, "ca.crt"), caPEM, 0o600))
	}
	return dir
}

// selfSignedCA returns a PEM certificate usable as a trust root. The API
// server's certificate is signed by a CA no public root store carries, which
// is the whole reason inClusterHTTPClient exists.
func selfSignedCA(t *testing.T) []byte {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "test-cluster-ca"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		IsCA:                  true,
		KeyUsage:              x509.KeyUsageCertSign,
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	require.NoError(t, err)
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

func TestNewKubeDeploymentScalerInCluster(t *testing.T) {
	t.Run("derives the API server URL from the injected service host and port", func(t *testing.T) {
		t.Setenv("KUBERNETES_SERVICE_HOST", "10.245.0.1")
		t.Setenv("KUBERNETES_SERVICE_PORT", "443")

		s, err := NewKubeDeploymentScaler(
			WithScalerServiceAccountDir(writeServiceAccount(t, "tok", "", selfSignedCA(t))),
		)
		require.NoError(t, err)
		require.Equal(t, "https://10.245.0.1:443", s.host)
	})

	t.Run("adopts the namespace the pod actually runs in", func(t *testing.T) {
		t.Setenv("KUBERNETES_SERVICE_HOST", "10.245.0.1")
		t.Setenv("KUBERNETES_SERVICE_PORT", "443")

		s, err := NewKubeDeploymentScaler(
			WithScalerServiceAccountDir(writeServiceAccount(t, "tok", "discernive\n", selfSignedCA(t))),
		)
		require.NoError(t, err)
		require.Equal(t, "discernive", s.namespace)
	})

	// An explicitly configured namespace is a deliberate cross-namespace scale
	// and must not be silently rewritten to the pod's own.
	t.Run("an explicit namespace wins over the projected one", func(t *testing.T) {
		t.Setenv("KUBERNETES_SERVICE_HOST", "10.245.0.1")
		t.Setenv("KUBERNETES_SERVICE_PORT", "443")

		s, err := NewKubeDeploymentScaler(
			WithScalerServiceAccountDir(writeServiceAccount(t, "tok", "discernive\n", selfSignedCA(t))),
			WithScalerNamespace("sandbox-ns"),
		)
		require.NoError(t, err)
		require.Equal(t, "sandbox-ns", s.namespace)
	})

	t.Run("builds a client that trusts the projected cluster CA", func(t *testing.T) {
		t.Setenv("KUBERNETES_SERVICE_HOST", "10.245.0.1")
		t.Setenv("KUBERNETES_SERVICE_PORT", "443")

		s, err := NewKubeDeploymentScaler(
			WithScalerServiceAccountDir(writeServiceAccount(t, "tok", "", selfSignedCA(t))),
		)
		require.NoError(t, err)
		require.NotNil(t, s.httpClient)
		transport, ok := s.httpClient.Transport.(*http.Transport)
		require.True(t, ok, "expected the CA-trusting transport, not the default")
		require.NotNil(t, transport.TLSClientConfig.RootCAs)
		require.Equal(t, uint16(tls.VersionTLS12), transport.TLSClientConfig.MinVersion)
	})

	t.Run("a missing cluster CA fails construction rather than falling back to public roots", func(t *testing.T) {
		t.Setenv("KUBERNETES_SERVICE_HOST", "10.245.0.1")
		t.Setenv("KUBERNETES_SERVICE_PORT", "443")

		_, err := NewKubeDeploymentScaler(
			WithScalerServiceAccountDir(writeServiceAccount(t, "tok", "", nil)),
		)
		require.Error(t, err)
		require.Contains(t, err.Error(), "cluster CA certificate")
	})

	t.Run("a malformed cluster CA is rejected", func(t *testing.T) {
		t.Setenv("KUBERNETES_SERVICE_HOST", "10.245.0.1")
		t.Setenv("KUBERNETES_SERVICE_PORT", "443")

		_, err := NewKubeDeploymentScaler(
			WithScalerServiceAccountDir(writeServiceAccount(t, "tok", "", []byte("not a certificate"))),
		)
		require.Error(t, err)
		require.Contains(t, err.Error(), "not valid PEM")
	})

	// The token moves with the projection: pointing the scaler at a different
	// service account directory must not leave it reading the old token.
	t.Run("the token is read from the configured service account directory", func(t *testing.T) {
		t.Setenv("KUBERNETES_SERVICE_HOST", "10.245.0.1")
		t.Setenv("KUBERNETES_SERVICE_PORT", "443")

		dir := writeServiceAccount(t, "projected-token", "", selfSignedCA(t))
		s, err := NewKubeDeploymentScaler(WithScalerServiceAccountDir(dir))
		require.NoError(t, err)
		require.Equal(t, filepath.Join(dir, "token"), s.tokenPath)
	})

	t.Run("an explicit token path wins over the projected one", func(t *testing.T) {
		t.Setenv("KUBERNETES_SERVICE_HOST", "10.245.0.1")
		t.Setenv("KUBERNETES_SERVICE_PORT", "443")

		explicit := writeToken(t, "explicit")
		s, err := NewKubeDeploymentScaler(
			WithScalerServiceAccountDir(writeServiceAccount(t, "projected", "", selfSignedCA(t))),
			WithScalerTokenPath(explicit),
		)
		require.NoError(t, err)
		require.Equal(t, explicit, s.tokenPath)
	})

	t.Run("the logger can be replaced", func(t *testing.T) {
		var buf bytes.Buffer
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		defer server.Close()

		s, err := NewKubeDeploymentScaler(
			WithScalerHost(server.URL),
			WithScalerTokenPath(writeToken(t, "tok")),
			WithScalerHTTPClient(server.Client()),
			WithScalerLogger(slog.New(slog.NewTextHandler(&buf, nil))),
		)
		require.NoError(t, err)
		require.NoError(t, s.Scale(context.Background(), 1))
		require.Contains(t, buf.String(), "scaled runner deployment")
	})
}
