package sandbox

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

// DeploymentScaler changes the replica count of the workload that consumes the
// ephemeral sandbox node.
//
// Creating the DigitalOcean node pool is only half of a bring-up. The runner
// Deployment is held at zero replicas between runs (see
// infra/kubernetes/production/runner.yml, whose replica count the deploy
// workflow deliberately preserves rather than resets), so a new node arrives
// in a cluster that has no pod to place on it. Nothing schedules, nothing
// claims the queue, and every enqueued run sits in "queued" behind a
// dispatcher that was never asked to exist. Scaling is the step that turns a
// provisioned node into a draining queue.
type DeploymentScaler interface {
	// Scale sets the runner Deployment's replica count. It is idempotent:
	// setting the count it already has is a no-op that returns nil.
	Scale(ctx context.Context, replicas int) error
}

// In-cluster service account paths, as projected by kubelet into every pod
// with automountServiceAccountToken enabled.
const (
	serviceAccountDir       = "/var/run/secrets/kubernetes.io/serviceaccount" //nolint:gosec // G101: well-known kubelet mount path, not a credential
	DefaultRunnerDeployment = "discernive-runner"
	DefaultSandboxNamespace = "default"
)

// KubeDeploymentScaler scales a Deployment through the in-cluster Kubernetes
// API using the pod's own service account token.
//
// This talks raw HTTP rather than pulling in client-go: the whole interaction
// is one PATCH against one subresource, and matching DigitalOceanProvisioner's
// existing net/http idiom keeps a ~50MB dependency tree out of the API image
// for it.
type KubeDeploymentScaler struct {
	host       string
	namespace  string
	deployment string
	saDir      string
	tokenPath  string
	httpClient *http.Client
	logger     *slog.Logger
}

// ScalerOption configures a KubeDeploymentScaler.
type ScalerOption func(*KubeDeploymentScaler)

// WithScalerNamespace overrides the namespace holding the Deployment.
func WithScalerNamespace(ns string) ScalerOption {
	return func(s *KubeDeploymentScaler) { s.namespace = ns }
}

// WithScalerDeployment overrides the Deployment name.
func WithScalerDeployment(name string) ScalerOption {
	return func(s *KubeDeploymentScaler) { s.deployment = name }
}

// WithScalerHost overrides the API server base URL (used for testing).
func WithScalerHost(host string) ScalerOption {
	return func(s *KubeDeploymentScaler) { s.host = host }
}

// WithScalerTokenPath overrides the bearer token file (used for testing).
func WithScalerTokenPath(path string) ScalerOption {
	return func(s *KubeDeploymentScaler) { s.tokenPath = path }
}

// WithScalerServiceAccountDir overrides the directory kubelet projects the
// pod's service account into. Only tests set this: it is what lets the
// in-cluster construction path — namespace, token and cluster CA all read off
// disk — be exercised without a hardcoded absolute path that exists on no
// developer machine.
func WithScalerServiceAccountDir(dir string) ScalerOption {
	return func(s *KubeDeploymentScaler) { s.saDir = dir }
}

// WithScalerHTTPClient overrides the HTTP client (used for testing).
func WithScalerHTTPClient(c *http.Client) ScalerOption {
	return func(s *KubeDeploymentScaler) { s.httpClient = c }
}

// WithScalerLogger overrides the default logger.
func WithScalerLogger(l *slog.Logger) ScalerOption {
	return func(s *KubeDeploymentScaler) { s.logger = l }
}

// NewKubeDeploymentScaler builds a scaler from the ambient in-cluster
// environment. It returns an error when the process is not running inside a
// cluster, or is running inside one without a mounted service account token —
// both of which mean scaling would fail later, at the point where a run is
// already enqueued and waiting. Failing here instead lets the caller decide
// loudly at startup.
func NewKubeDeploymentScaler(opts ...ScalerOption) (*KubeDeploymentScaler, error) {
	s := &KubeDeploymentScaler{
		namespace:  DefaultSandboxNamespace,
		deployment: DefaultRunnerDeployment,
		saDir:      serviceAccountDir,
		logger:     slog.Default(),
	}
	for _, opt := range opts {
		opt(s)
	}
	// Resolved after the options so WithScalerServiceAccountDir moves the token
	// with the rest of the projection, while an explicit WithScalerTokenPath
	// still wins.
	if s.tokenPath == "" {
		s.tokenPath = filepath.Join(s.saDir, "token")
	}

	if s.host == "" {
		host, port := os.Getenv("KUBERNETES_SERVICE_HOST"), os.Getenv("KUBERNETES_SERVICE_PORT")
		if host == "" || port == "" {
			return nil, fmt.Errorf("sandbox: not running in a Kubernetes cluster (KUBERNETES_SERVICE_HOST/PORT unset)")
		}
		s.host = "https://" + host + ":" + port
	}

	// Read the namespace the pod actually runs in when one was not configured
	// explicitly, so the scaler cannot be pointed at the wrong namespace by a
	// stale default.
	if nsBytes, err := os.ReadFile(filepath.Join(s.saDir, "namespace")); err == nil {
		if ns := strings.TrimSpace(string(nsBytes)); ns != "" && s.namespace == DefaultSandboxNamespace {
			s.namespace = ns
		}
	}

	if _, err := os.ReadFile(s.tokenPath); err != nil {
		return nil, fmt.Errorf("sandbox: reading service account token (is automountServiceAccountToken enabled?): %w", err)
	}

	if s.httpClient == nil {
		client, err := inClusterHTTPClient(s.saDir)
		if err != nil {
			return nil, err
		}
		s.httpClient = client
	}

	return s, nil
}

// inClusterHTTPClient builds a client that trusts the cluster CA. The API
// server's certificate is signed by a CA no public root store knows about, so
// without this every call fails verification.
func inClusterHTTPClient(saDir string) (*http.Client, error) {
	caCert, err := os.ReadFile(filepath.Join(saDir, "ca.crt")) //nolint:gosec // G304: the kubelet-projected mount path; only tests override the directory
	if err != nil {
		return nil, fmt.Errorf("sandbox: reading cluster CA certificate: %w", err)
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(caCert) {
		return nil, fmt.Errorf("sandbox: cluster CA certificate is not valid PEM")
	}
	return &http.Client{
		Timeout: DefaultHTTPTimeout,
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12},
		},
	}, nil
}

// Scale patches the Deployment's scale subresource.
func (s *KubeDeploymentScaler) Scale(ctx context.Context, replicas int) error {
	// Re-read on every call: projected service account tokens are rotated by
	// kubelet roughly hourly, and the API process outlives many rotations. A
	// token cached at construction goes stale and starts returning 401 at the
	// worst possible moment — the first run enqueued after an idle hour.
	token, err := os.ReadFile(s.tokenPath)
	if err != nil {
		return fmt.Errorf("sandbox: reading service account token: %w", err)
	}

	url := fmt.Sprintf("%s/apis/apps/v1/namespaces/%s/deployments/%s/scale", s.host, s.namespace, s.deployment)
	body := fmt.Sprintf(`{"spec":{"replicas":%d}}`, replicas)

	req, err := http.NewRequestWithContext(ctx, http.MethodPatch, url, bytes.NewReader([]byte(body)))
	if err != nil {
		return fmt.Errorf("sandbox: creating scale request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(token)))
	req.Header.Set("Content-Type", "application/merge-patch+json")
	req.Header.Set("Accept", "application/json")

	resp, err := s.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("sandbox: sending scale request: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("sandbox: scaling %s/%s to %d returned HTTP %d: %s",
			s.namespace, s.deployment, replicas, resp.StatusCode, string(respBody))
	}

	s.logger.Info("sandbox: scaled runner deployment",
		"namespace", s.namespace,
		"deployment", s.deployment,
		"replicas", replicas,
	)
	return nil
}

// NoopScaler is used when Deployment scaling is unavailable (local
// development, CI, or any process running outside the cluster).
type NoopScaler struct{}

func (NoopScaler) Scale(context.Context, int) error { return nil }

// interface guards
var (
	_ DeploymentScaler = (*KubeDeploymentScaler)(nil)
	_ DeploymentScaler = NoopScaler{}
)
