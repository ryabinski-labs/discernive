package sandbox

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"sync"
	"time"
)

// Provisioner defines the contract for managing ephemeral test infrastructure.
type Provisioner interface {
	// EnsureSandboxUp ensures the ephemeral sandbox infrastructure is active.
	// Must be idempotent: if the infrastructure is already up or provisioning,
	// it should return without creating duplicates.
	EnsureSandboxUp(ctx context.Context) error

	// TearDownSandbox safely decommissions the ephemeral sandbox infrastructure.
	// Idempotent: if already deleted or absent, returns nil.
	TearDownSandbox(ctx context.Context) error

	// GetStatus returns the current status of the sandbox infrastructure.
	GetStatus(ctx context.Context) (Status, error)
}

// Status captures the operational state of the ephemeral sandbox.
type Status struct {
	Active    bool   `json:"active"`
	PoolID    string `json:"pool_id,omitempty"`
	NodeState string `json:"node_state,omitempty"`
	NodeCount int    `json:"node_count"`
}

// Default settings matching production architecture
const (
	DefaultPoolName    = "discernive-sandbox"
	DefaultNodeSize    = "s-2vcpu-4gb"
	DefaultNodeCount   = 1
	DefaultNodeLabel   = "discernive.com/sandbox=true"
	DefaultNodeTaint   = "discernive.com/sandbox=true:NoSchedule"
	DefaultDOBaseURL   = "https://api.digitalocean.com/v2"
	DefaultHTTPTimeout = 30 * time.Second
)

// DigitalOceanProvisioner provisions and deprovisions DOKS node pools via the DO REST API.
type DigitalOceanProvisioner struct {
	apiToken   string
	clusterID  string
	poolName   string
	nodeSize   string
	nodeCount  int
	nodeLabel  string
	nodeTaint  string
	baseURL    string
	httpClient *http.Client
	logger     *slog.Logger
	scaler     DeploymentScaler

	mu sync.Mutex
}

// DOOption configures DigitalOceanProvisioner.
type DOOption func(*DigitalOceanProvisioner)

// WithPoolName overrides the default node pool name.
func WithPoolName(name string) DOOption {
	return func(p *DigitalOceanProvisioner) { p.poolName = name }
}

// WithNodeSize overrides the default droplet size.
func WithNodeSize(size string) DOOption {
	return func(p *DigitalOceanProvisioner) { p.nodeSize = size }
}

// WithBaseURL overrides the API base URL (used for testing).
func WithBaseURL(url string) DOOption {
	return func(p *DigitalOceanProvisioner) { p.baseURL = url }
}

// WithHTTPClient overrides the HTTP client.
func WithHTTPClient(client *http.Client) DOOption {
	return func(p *DigitalOceanProvisioner) { p.httpClient = client }
}

// WithLogger overrides the default logger.
func WithLogger(logger *slog.Logger) DOOption {
	return func(p *DigitalOceanProvisioner) { p.logger = logger }
}

// WithDeploymentScaler supplies the scaler that brings the runner Deployment
// up with the node pool and back down with it. Without one the provisioner
// manages infrastructure nobody is scheduled onto.
func WithDeploymentScaler(s DeploymentScaler) DOOption {
	return func(p *DigitalOceanProvisioner) { p.scaler = s }
}

// NewDigitalOceanProvisioner constructs a new DigitalOceanProvisioner.
func NewDigitalOceanProvisioner(apiToken, clusterID string, opts ...DOOption) *DigitalOceanProvisioner {
	p := &DigitalOceanProvisioner{
		apiToken:   apiToken,
		clusterID:  clusterID,
		poolName:   DefaultPoolName,
		nodeSize:   DefaultNodeSize,
		nodeCount:  DefaultNodeCount,
		nodeLabel:  DefaultNodeLabel,
		nodeTaint:  DefaultNodeTaint,
		baseURL:    DefaultDOBaseURL,
		httpClient: &http.Client{Timeout: DefaultHTTPTimeout},
		logger:     slog.Default(),
		scaler:     NoopScaler{},
	}
	for _, opt := range opts {
		opt(p)
	}
	return p
}

type doNodePoolNode struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	DropletID string `json:"droplet_id"`
	Status    struct {
		State string `json:"state"`
	} `json:"status"`
}

type doTaint struct {
	Key    string `json:"key"`
	Value  string `json:"value"`
	Effect string `json:"effect"`
}

type doNodePool struct {
	ID     string            `json:"id"`
	Name   string            `json:"name"`
	Size   string            `json:"size"`
	Count  int               `json:"count"`
	Tags   []string          `json:"tags"`
	Labels map[string]string `json:"labels"`
	Taints []doTaint         `json:"taints"`
	Nodes  []doNodePoolNode  `json:"nodes"`
}

type doListNodePoolsResponse struct {
	NodePools []doNodePool `json:"node_pools"`
}

type doCreateNodePoolRequest struct {
	Name   string            `json:"name"`
	Size   string            `json:"size"`
	Count  int               `json:"count"`
	Tags   []string          `json:"tags"`
	Labels map[string]string `json:"labels"`
	Taints []doTaint         `json:"taints"`
}

type doCreateNodePoolResponse struct {
	NodePool doNodePool `json:"node_pool"`
}

// GetStatus checks if the sandbox node pool exists in DOKS.
func (p *DigitalOceanProvisioner) GetStatus(ctx context.Context) (Status, error) {
	url := fmt.Sprintf("%s/kubernetes/clusters/%s/node_pools", p.baseURL, p.clusterID)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return Status{}, fmt.Errorf("sandbox: creating status request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+p.apiToken)
	req.Header.Set("Accept", "application/json")

	resp, err := p.httpClient.Do(req)
	if err != nil {
		return Status{}, fmt.Errorf("sandbox: querying DO node pools: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		return Status{}, fmt.Errorf("sandbox: query DO node pools returned HTTP %d: %s", resp.StatusCode, string(body))
	}

	var listResp doListNodePoolsResponse
	if err := json.NewDecoder(resp.Body).Decode(&listResp); err != nil {
		return Status{}, fmt.Errorf("sandbox: decoding DO node pools response: %w", err)
	}

	for _, pool := range listResp.NodePools {
		if pool.Name == p.poolName {
			state := "unknown"
			if len(pool.Nodes) > 0 {
				state = pool.Nodes[0].Status.State
			}
			return Status{
				Active:    state != "deleting",
				PoolID:    pool.ID,
				NodeState: state,
				NodeCount: pool.Count,
			}, nil
		}
	}

	return Status{Active: false, NodeCount: 0}, nil
}

// EnsureSandboxUp creates the sandbox node pool if it does not already exist
// and scales the runner Deployment to one replica.
//
// Both halves run on every call, and the scale-up runs even when the pool is
// already present. A pool that exists while the Deployment sits at zero is
// precisely the state that strands a queue — it looks provisioned from
// DigitalOcean's side and has no dispatcher on it — so "already active" is a
// reason to re-assert the replica count, not to skip it.
func (p *DigitalOceanProvisioner) EnsureSandboxUp(ctx context.Context) error {
	p.mu.Lock()
	defer p.mu.Unlock()

	status, err := p.GetStatus(ctx)
	if err != nil {
		p.logger.Warn("sandbox: checking status before bringup returned error; proceeding with creation check", "error", err)
	} else if status.Active {
		p.logger.Info("sandbox: node pool already active or provisioning", "pool_id", status.PoolID, "state", status.NodeState)
		return p.scaleRunner(ctx, 1)
	}

	p.logger.Info("sandbox: creating ephemeral node pool in DigitalOcean",
		"cluster_id", p.clusterID,
		"pool_name", p.poolName,
		"size", p.nodeSize,
	)

	createReq := doCreateNodePoolRequest{
		Name:  p.poolName,
		Size:  p.nodeSize,
		Count: p.nodeCount,
		Tags: []string{
			"k8s",
			"k8s:" + p.clusterID,
			"k8s:worker",
		},
		Labels: map[string]string{
			"discernive.com/sandbox": "true",
		},
		Taints: []doTaint{
			{
				Key:    "discernive.com/sandbox",
				Value:  "true",
				Effect: "NoSchedule",
			},
		},
	}

	reqBody, err := json.Marshal(createReq)
	if err != nil {
		return fmt.Errorf("sandbox: marshaling create request: %w", err)
	}

	url := fmt.Sprintf("%s/kubernetes/clusters/%s/node_pools", p.baseURL, p.clusterID)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(reqBody))
	if err != nil {
		return fmt.Errorf("sandbox: creating provision request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+p.apiToken)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")

	resp, err := p.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("sandbox: sending DO create node pool request: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusAccepted && resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		return fmt.Errorf("sandbox: DO create node pool returned HTTP %d: %s", resp.StatusCode, string(body))
	}

	var createdResp doCreateNodePoolResponse
	_ = json.NewDecoder(resp.Body).Decode(&createdResp)

	p.logger.Info("sandbox: ephemeral node pool successfully requested", "pool_id", createdResp.NodePool.ID)

	// Scale up now rather than waiting for the node to register. The pod goes
	// Pending against a nodeSelector nothing satisfies yet and is scheduled
	// the moment the droplet joins, which is both faster than polling and one
	// less failure mode than a bring-up that can be interrupted between
	// creating a pool and asking for a pod.
	return p.scaleRunner(ctx, 1)
}

// scaleRunner applies a replica count, tolerating the absence of a scaler so
// environments without cluster access (local, CI) keep working unchanged.
func (p *DigitalOceanProvisioner) scaleRunner(ctx context.Context, replicas int) error {
	if p.scaler == nil {
		return nil
	}
	if err := p.scaler.Scale(ctx, replicas); err != nil {
		return fmt.Errorf("sandbox: scaling runner deployment to %d: %w", replicas, err)
	}
	return nil
}

// TearDownSandbox scales the runner Deployment to zero and deletes the sandbox
// node pool from DigitalOcean.
//
// The order matters. The runner's PodDisruptionBudget is minAvailable: 1
// against replicas: 1, so while a pod is running the eviction API refuses
// every drain — deleting the pool underneath it is a disruption the cluster is
// configured to resist. Scaling to zero is a direct delete rather than an
// eviction, so it is the one way past the budget, and it is what
// scripts/ephemeral-sandbox.sh has always done by hand.
func (p *DigitalOceanProvisioner) TearDownSandbox(ctx context.Context) error {
	p.mu.Lock()
	defer p.mu.Unlock()

	// Unconditional, and before the status check: a Deployment left at one
	// replica after the pool is gone is a pod stuck Pending forever, which
	// also holds the next bring-up's rollout open.
	if err := p.scaleRunner(ctx, 0); err != nil {
		return err
	}

	status, err := p.GetStatus(ctx)
	if err != nil {
		return fmt.Errorf("sandbox: checking status before teardown: %w", err)
	}

	if !status.Active || status.PoolID == "" {
		p.logger.Info("sandbox: node pool is already absent or deleting")
		return nil
	}

	p.logger.Info("sandbox: deleting ephemeral node pool from DigitalOcean",
		"pool_id", status.PoolID,
		"cluster_id", p.clusterID,
	)

	url := fmt.Sprintf("%s/kubernetes/clusters/%s/node_pools/%s", p.baseURL, p.clusterID, status.PoolID)
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, url, nil)
	if err != nil {
		return fmt.Errorf("sandbox: creating delete request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+p.apiToken)

	resp, err := p.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("sandbox: sending DO delete node pool request: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusNoContent && resp.StatusCode != http.StatusAccepted && resp.StatusCode != http.StatusOK {
		if resp.StatusCode == http.StatusNotFound {
			return nil
		}
		body, _ := io.ReadAll(resp.Body)
		return fmt.Errorf("sandbox: DO delete node pool returned HTTP %d: %s", resp.StatusCode, string(body))
	}

	p.logger.Info("sandbox: ephemeral node pool deletion accepted by DigitalOcean", "pool_id", status.PoolID)
	return nil
}

// NoopProvisioner is used when ephemeral provisioning is disabled (e.g. local development or CI).
type NoopProvisioner struct{}

func (NoopProvisioner) EnsureSandboxUp(ctx context.Context) error { return nil }
func (NoopProvisioner) TearDownSandbox(ctx context.Context) error { return nil }
func (NoopProvisioner) GetStatus(ctx context.Context) (Status, error) {
	return Status{Active: true, NodeCount: 1}, nil
}

var ErrSandboxNotConfigured = errors.New("sandbox: provisioner not configured")
