# Ephemeral Kubernetes Sandbox

This document details the ephemeral Kubernetes infrastructure used by Discernive for sandbox test execution.

---

## 1. Purpose & Architecture

Discernive executes target test runs inside an isolated container (`discernive-runner`) on a dedicated worker node in DigitalOcean Kubernetes (`runner-cluster`, ID `00000000-0000-0000-0000-000000000000`).

- **Node Pool**: `discernive-sandbox` (1x `s-2vcpu-4gb`, droplet size)
- **Node Label**: `discernive.com/sandbox=true`
- **Node Taint**: `discernive.com/sandbox=true:NoSchedule`
- **Workload**: `discernive-runner` Deployment, guarded by Cilium default-deny egress `NetworkPolicy` and `PodDisruptionBudget` (`minAvailable: 1`).

### Why Ephemeral?

Running a dedicated sandbox node 24/7 when no tests are running wastes ~$24/month on an idle droplet.

By making this infrastructure **ephemeral**:
- The node pool is created **only** when tests or live runs are scheduled.
- The runner Deployment is scaled to 1 replica.
- Once test execution finishes, the runner is scaled down to 0 replicas and the DigitalOcean node pool is destroyed, eliminating idle infrastructure costs ($0/hr when offline).

---

## 2. CLI Tool: `scripts/ephemeral-sandbox.sh`

The `scripts/ephemeral-sandbox.sh` script automates the full lifecycle:

### Check Status
```bash
./scripts/ephemeral-sandbox.sh status
```
Outputs the current state of:
- DigitalOcean node pool (`discernive-sandbox`)
- Kubernetes nodes matching `discernive.com/sandbox=true`
- Runner Deployment replica count and pod readiness

### Bring Up Sandbox (Manual)
```bash
./scripts/ephemeral-sandbox.sh up
```
1. Provisions the `discernive-sandbox` node pool via `doctl` with proper labels and taints.
2. Waits for the Kubernetes node to register and become `Ready`.
3. Uncordons the node if previously cordoned.
4. Scales `discernive-runner` Deployment to 1 replica.
5. Waits for pod rollout verification.

### Tear Down Sandbox (Manual)
```bash
./scripts/ephemeral-sandbox.sh down
```
1. Scales `discernive-runner` to 0 replicas and waits for pods to terminate.
   *(Note: The PodDisruptionBudget `minAvailable: 1` blocks node drains/deletions if the pod is running; scaling the Deployment to 0 satisfies the eviction safety requirement).*
2. Deletes the node pool via `doctl kubernetes cluster node-pool delete ... --force`.

### Run Tests Inside Ephemeral Lifecycle (Automatic)
```bash
# Automatically brings up sandbox, runs your test command, and tears it down on exit
./scripts/ephemeral-sandbox.sh run npm run test:live

# Keep the sandbox online if the test command fails (useful for debugging):
./scripts/ephemeral-sandbox.sh run --keep-on-error npm run test:live
```

---

## 3. Production Deployment Compatibility

Production deployments (`.github/workflows/deploy-production.yml`) are fully compatible with the ephemeral runner state:

- In `infra/kubernetes/production/runner.yml`, `spec.replicas` is configured as `${RUNNER_REPLICAS:-0}`.
- During deployment, the workflow inspects the current runner replica count:
  - If the runner is currently 0 (ephemeral idle), the manifest is applied with 0 replicas, and `kubectl rollout status` completes immediately without waiting for a non-existent sandbox node.
  - If the runner is currently active (1 replica), the replica count is preserved.
  - The runner container image and environment configuration are always updated in the Deployment template.

---

## 4. Control Plane Automated Lifecycle

In addition to manual scripts, the Discernive control plane (`backend/cmd/api`) natively manages the ephemeral sandbox lifecycle:

### Automated Bring-up on Test Schedule
When an operator or API client schedules a test via `POST /projects/{id}/runs`:
1. `runs.Service.EnqueueRun` atomically commits the run to DynamoDB in `queued` status.
2. If `DIGITALOCEAN_TOKEN` / `DO_API_TOKEN` is configured, `runs.Service` immediately and asynchronously calls `DigitalOceanProvisioner.EnsureSandboxUp`.
3. If the node pool does not already exist, the API issues a `POST /v2/kubernetes/clusters/{cluster_id}/node_pools` to DigitalOcean.
4. **The API scales the `discernive-runner` Deployment to 1 replica** (`internal/sandbox.KubeDeploymentScaler`, a `PATCH` of the Deployment's `scale` subresource through the in-cluster Kubernetes API). This step is not optional and not implicit: the Deployment rests at 0 replicas between runs, so without it a node pool is created that no pod is ever scheduled onto.
5. The pod is `Pending` until the droplet registers, then Kubernetes places it on the sandbox node and the dispatcher starts draining the queue.

Steps 3 and 4 both run on every enqueue, and step 4 runs **even when the pool already exists**. A pool that is up while the Deployment sits at 0 looks provisioned from DigitalOcean's side and still executes nothing, so "already active" re-asserts the replica count rather than returning early.

> **This is the failure that stranded runs before 2026-09-06.** `EnsureSandboxUp` created the node pool and nothing else; the only thing that had ever scaled the Deployment was `scripts/ephemeral-sandbox.sh up`, run by hand. Runs enqueued through the API sat in `queued` indefinitely — and because the idle reaper treats a queued run as activity, the sandbox never reaped either, so the node billed while the queue stood still.

### Automated Idle Reaping
The control plane runs a background `IdleReaper` loop:
- Every minute, it queries the DynamoDB queue for runs in `queued` or `running` state.
- If there are zero active or queued runs for a configurable threshold (default `SANDBOX_IDLE_MINUTES=15`), the reaper invokes `TearDownSandbox`.
- `TearDownSandbox` **scales `discernive-runner` to 0 first**, then deletes the node pool. The order is required: the runner's `PodDisruptionBudget` is `minAvailable: 1` against `replicas: 1`, so while the pod runs the eviction API refuses every drain. Scaling to 0 deletes the pod directly rather than evicting it, which is the only way past the budget.
- The node pool is deleted via the DigitalOcean API, eliminating all ongoing cloud spend.

### RBAC

Scaling requires the API pod to hold a service account token (`automountServiceAccountToken: true`) and a `Role`/`RoleBinding` — both in `infra/kubernetes/production/api.yml`. The grant is deliberately the narrowest that works: `get`/`patch`/`update` on `deployments/scale` and `get` on `deployments`, with `resourceNames: ["discernive-runner"]` pinning it to that one workload. It cannot resize anything else in a cluster it shares with other tenants, and it cannot edit the runner's pod template.

If the token or the RBAC is missing, the API logs `ephemeral sandbox runner scaling unavailable` at **error** level on startup and every bring-up thereafter fails loudly instead of quietly provisioning an idle node.

---

## 5. Cluster Pod Review: What Needs to Run 24/7?

A review of all pods running on `runner-cluster`:

| Workload | Replicas | Owner | 24/7 Required? | Reason |
| --- | --- | --- | --- | --- |
| **`discernive-api`** | 2 | Discernive | **YES** | Serves `api.discernive.com` and `app.discernive.com`. Handles user sign-ins, session auth, project configs, capability inspection, and receives requests to schedule new runs. |
| **`discernive-monitor`** | 1 | Discernive | **YES** | Probes `/readyz` and DynamoDB every 30s. Sends SES alert emails if the API or database suffers an outage. Minimal resource usage. |
| **`discernive-runner`** | 0/1 | Discernive | **NO (Ephemeral)** | Only needed when runs are queued. Runs on the dedicated `discernive-sandbox` node pool. |
| **`browserless`** | 2 | Nightlamp (`browser.nightlamp.app`) | **Project dependent** | Headless Chrome utility used by Nightlamp. **Discernive does not use browserless** (Discernive runs Chromium locally in the runner with Playwright). |
| **`dnscove-api`** | 2 | DNSCove (`api.dnscove.com`) | **YES** | Core DNS service for DNSCove. Also handles cluster-wide ACME DNS-01 webhook challenges for cert-manager certificates (including `discernive.com`). |

---

## 6. Environment Variables

| Variable | Description | Default |
| --- | --- | --- |
| `DIGITALOCEAN_TOKEN` | DigitalOcean API bearer token for node pool management | `""` (disabled if unset) |
| `DO_CLUSTER_ID` | DigitalOcean Kubernetes cluster ID | `00000000-0000-0000-0000-000000000000` |
| `SANDBOX_POOL_NAME` | Name of the dedicated sandbox node pool | `discernive-sandbox` |
| `SANDBOX_NODE_SIZE` | DigitalOcean droplet size for sandbox worker | `s-2vcpu-4gb` |
| `SANDBOX_IDLE_MINUTES` | Idle minutes with 0 active runs before auto-teardown | `15` |
| `SANDBOX_RUNNER_DEPLOYMENT` | Deployment the API scales up on enqueue and down on reap | `discernive-runner` |
| `SANDBOX_NAMESPACE` | Namespace holding that Deployment (falls back to the pod's own namespace) | `default` |
| `KUBE_CONTEXT` | Context used for `kubectl` commands in CLI scripts | `do-nyc3-runner-cluster` |
