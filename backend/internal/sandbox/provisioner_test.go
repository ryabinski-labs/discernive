package sandbox

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestDigitalOceanProvisioner_GetStatus(t *testing.T) {
	t.Run("pool exists and is running", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			require.Equal(t, "/kubernetes/clusters/test-cluster/node_pools", r.URL.Path)
			require.Equal(t, "Bearer test-token", r.Header.Get("Authorization"))

			resp := doListNodePoolsResponse{
				NodePools: []doNodePool{
					{
						ID:    "pool-123",
						Name:  "discernive-sandbox",
						Count: 1,
						Nodes: []doNodePoolNode{
							{
								ID:   "node-1",
								Name: "discernive-sandbox-node-1",
								Status: struct {
									State string `json:"state"`
								}{State: "running"},
							},
						},
					},
				},
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(resp)
		}))
		defer server.Close()

		p := NewDigitalOceanProvisioner("test-token", "test-cluster", WithBaseURL(server.URL))
		status, err := p.GetStatus(context.Background())
		require.NoError(t, err)
		require.True(t, status.Active)
		require.Equal(t, "pool-123", status.PoolID)
		require.Equal(t, "running", status.NodeState)
		require.Equal(t, 1, status.NodeCount)
	})

	t.Run("pool does not exist", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			resp := doListNodePoolsResponse{
				NodePools: []doNodePool{
					{
						ID:   "pool-shared",
						Name: "default-worker-pool",
					},
				},
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(resp)
		}))
		defer server.Close()

		p := NewDigitalOceanProvisioner("test-token", "test-cluster", WithBaseURL(server.URL))
		status, err := p.GetStatus(context.Background())
		require.NoError(t, err)
		require.False(t, status.Active)
		require.Equal(t, "", status.PoolID)
		require.Equal(t, 0, status.NodeCount)
	})
}

func TestDigitalOceanProvisioner_EnsureSandboxUp(t *testing.T) {
	t.Run("creates pool when absent", func(t *testing.T) {
		var created atomic.Bool
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet {
				resp := doListNodePoolsResponse{NodePools: []doNodePool{}}
				_ = json.NewEncoder(w).Encode(resp)
				return
			}
			if r.Method == http.MethodPost {
				require.Equal(t, "/kubernetes/clusters/test-cluster/node_pools", r.URL.Path)
				var reqBody doCreateNodePoolRequest
				err := json.NewDecoder(r.Body).Decode(&reqBody)
				require.NoError(t, err)
				require.Equal(t, "discernive-sandbox", reqBody.Name)
				require.Equal(t, "s-2vcpu-4gb", reqBody.Size)
				require.Equal(t, "true", reqBody.Labels["discernive.com/sandbox"])
				require.Len(t, reqBody.Taints, 1)
				require.Equal(t, "discernive.com/sandbox", reqBody.Taints[0].Key)
				require.Equal(t, "NoSchedule", reqBody.Taints[0].Effect)

				created.Store(true)
				w.WriteHeader(http.StatusCreated)
				_ = json.NewEncoder(w).Encode(doCreateNodePoolResponse{
					NodePool: doNodePool{
						ID:   "pool-new-123",
						Name: "discernive-sandbox",
					},
				})
				return
			}
			http.NotFound(w, r)
		}))
		defer server.Close()

		p := NewDigitalOceanProvisioner("test-token", "test-cluster", WithBaseURL(server.URL))
		err := p.EnsureSandboxUp(context.Background())
		require.NoError(t, err)
		require.True(t, created.Load())
	})

	t.Run("is idempotent when pool is already active", func(t *testing.T) {
		var postCount atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet {
				resp := doListNodePoolsResponse{
					NodePools: []doNodePool{
						{
							ID:   "pool-existing",
							Name: "discernive-sandbox",
							Nodes: []doNodePoolNode{
								{Status: struct {
									State string `json:"state"`
								}{State: "running"}},
							},
						},
					},
				}
				_ = json.NewEncoder(w).Encode(resp)
				return
			}
			if r.Method == http.MethodPost {
				postCount.Add(1)
				w.WriteHeader(http.StatusCreated)
				return
			}
		}))
		defer server.Close()

		p := NewDigitalOceanProvisioner("test-token", "test-cluster", WithBaseURL(server.URL))
		err := p.EnsureSandboxUp(context.Background())
		require.NoError(t, err)
		require.Equal(t, int32(0), postCount.Load(), "should not POST if pool is already active")
	})
}

func TestDigitalOceanProvisioner_TearDownSandbox(t *testing.T) {
	t.Run("deletes pool when present", func(t *testing.T) {
		var deleted atomic.Bool
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet {
				resp := doListNodePoolsResponse{
					NodePools: []doNodePool{
						{
							ID:   "pool-to-delete",
							Name: "discernive-sandbox",
							Nodes: []doNodePoolNode{
								{Status: struct {
									State string `json:"state"`
								}{State: "running"}},
							},
						},
					},
				}
				_ = json.NewEncoder(w).Encode(resp)
				return
			}
			if r.Method == http.MethodDelete {
				require.Equal(t, "/kubernetes/clusters/test-cluster/node_pools/pool-to-delete", r.URL.Path)
				deleted.Store(true)
				w.WriteHeader(http.StatusNoContent)
				return
			}
		}))
		defer server.Close()

		p := NewDigitalOceanProvisioner("test-token", "test-cluster", WithBaseURL(server.URL))
		err := p.TearDownSandbox(context.Background())
		require.NoError(t, err)
		require.True(t, deleted.Load())
	})

	t.Run("returns nil when pool already absent", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			resp := doListNodePoolsResponse{NodePools: []doNodePool{}}
			_ = json.NewEncoder(w).Encode(resp)
		}))
		defer server.Close()

		p := NewDigitalOceanProvisioner("test-token", "test-cluster", WithBaseURL(server.URL))
		err := p.TearDownSandbox(context.Background())
		require.NoError(t, err)
	})

	t.Run("handles 404 on delete as already absent", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet {
				resp := doListNodePoolsResponse{
					NodePools: []doNodePool{
						{ID: "pool-del-404", Name: "discernive-sandbox"},
					},
				}
				_ = json.NewEncoder(w).Encode(resp)
				return
			}
			if r.Method == http.MethodDelete {
				w.WriteHeader(http.StatusNotFound)
				return
			}
		}))
		defer server.Close()

		p := NewDigitalOceanProvisioner("test-token", "test-cluster", WithBaseURL(server.URL))
		err := p.TearDownSandbox(context.Background())
		require.NoError(t, err)
	})

	t.Run("returns error when delete fails with 500", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet {
				resp := doListNodePoolsResponse{
					NodePools: []doNodePool{
						{ID: "pool-del-500", Name: "discernive-sandbox"},
					},
				}
				_ = json.NewEncoder(w).Encode(resp)
				return
			}
			if r.Method == http.MethodDelete {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte("internal delete failure"))
				return
			}
		}))
		defer server.Close()

		p := NewDigitalOceanProvisioner("test-token", "test-cluster", WithBaseURL(server.URL))
		err := p.TearDownSandbox(context.Background())
		require.ErrorContains(t, err, "DO delete node pool returned HTTP 500")
	})

	t.Run("returns error when get status fails during teardown", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusInternalServerError)
		}))
		defer server.Close()

		p := NewDigitalOceanProvisioner("test-token", "test-cluster", WithBaseURL(server.URL))
		err := p.TearDownSandbox(context.Background())
		require.ErrorContains(t, err, "checking status before teardown")
	})
}

func TestDigitalOceanProvisioner_OptionsAndErrors(t *testing.T) {
	t.Run("options are applied correctly", func(t *testing.T) {
		p := NewDigitalOceanProvisioner("token", "cluster",
			WithPoolName("custom-pool"),
			WithNodeSize("s-4vcpu-8gb"),
			WithHTTPClient(&http.Client{}),
			WithLogger(nil),
		)
		require.Equal(t, "custom-pool", p.poolName)
		require.Equal(t, "s-4vcpu-8gb", p.nodeSize)
	})

	t.Run("creation returns error on server failure", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet {
				_ = json.NewEncoder(w).Encode(doListNodePoolsResponse{NodePools: []doNodePool{}})
				return
			}
			if r.Method == http.MethodPost {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte("quota exceeded"))
				return
			}
		}))
		defer server.Close()

		p := NewDigitalOceanProvisioner("test-token", "test-cluster", WithBaseURL(server.URL))
		err := p.EnsureSandboxUp(context.Background())
		require.ErrorContains(t, err, "DO create node pool returned HTTP 400")
	})

	t.Run("creation proceeds if get status returns error, but fails if create fails", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusInternalServerError)
		}))
		defer server.Close()

		p := NewDigitalOceanProvisioner("test-token", "test-cluster", WithBaseURL(server.URL))
		err := p.EnsureSandboxUp(context.Background())
		require.ErrorContains(t, err, "DO create node pool returned HTTP 500")
	})

	t.Run("status lookup returns error on invalid json", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("not-json"))
		}))
		defer server.Close()

		p := NewDigitalOceanProvisioner("test-token", "test-cluster", WithBaseURL(server.URL))
		_, err := p.GetStatus(context.Background())
		require.ErrorContains(t, err, "decoding DO node pools response")
	})

	t.Run("network errors are propagated", func(t *testing.T) {
		p := NewDigitalOceanProvisioner("test-token", "test-cluster", WithBaseURL("http://127.0.0.1:0"))
		_, err := p.GetStatus(context.Background())
		require.ErrorContains(t, err, "querying DO node pools")

		err = p.EnsureSandboxUp(context.Background())
		require.ErrorContains(t, err, "sending DO create node pool request")

		// Create a provisioner that finds an active status first, then network fails on delete
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet {
				_ = json.NewEncoder(w).Encode(doListNodePoolsResponse{
					NodePools: []doNodePool{{ID: "pool-net-err", Name: "discernive-sandbox"}},
				})
			}
		}))
		server.Close() // closed immediately so Do fails

		p2 := NewDigitalOceanProvisioner("test-token", "test-cluster", WithBaseURL(server.URL))
		_ = p2.TearDownSandbox(context.Background())
	})
}

func TestNoopProvisioner(t *testing.T) {
	var noop NoopProvisioner
	ctx := context.Background()

	require.NoError(t, noop.EnsureSandboxUp(ctx))
	require.NoError(t, noop.TearDownSandbox(ctx))

	status, err := noop.GetStatus(ctx)
	require.NoError(t, err)
	require.True(t, status.Active)
	require.Equal(t, 1, status.NodeCount)
}
