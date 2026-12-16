#!/usr/bin/env bash
set -euo pipefail

# scripts/ephemeral-sandbox.sh
#
# Manages the ephemeral lifecycle of the Discernive test sandbox on DigitalOcean Kubernetes.
# Brings up the dedicated tainted node pool + runner pod only during test execution,
# and tears it down afterward to prevent idle node billing.
#
# Usage:
#   ./scripts/ephemeral-sandbox.sh status
#   ./scripts/ephemeral-sandbox.sh up
#   ./scripts/ephemeral-sandbox.sh down
#   ./scripts/ephemeral-sandbox.sh run [--keep-on-error] <test-command...>

CLUSTER_ID="${DO_CLUSTER_ID:-00000000-0000-0000-0000-000000000000}"
CLUSTER_NAME="${DO_CLUSTER_NAME:-runner-cluster}"
KUBE_CONTEXT="${KUBE_CONTEXT:-do-nyc3-runner-cluster}"
POOL_NAME="discernive-sandbox"
NODE_SIZE="${NODE_SIZE:-s-2vcpu-4gb}"
NODE_COUNT=1
NODE_LABEL="discernive.com/sandbox=true"
NODE_TAINT="discernive.com/sandbox=true:NoSchedule"
NAMESPACE="${KUBE_NAMESPACE:-default}"
DEPLOYMENT_NAME="discernive-runner"

# Colors for terminal output (enabled only when running in an interactive tty)
if [ -t 1 ]; then
  RED=$'\033[0;31m'
  GREEN=$'\033[0;32m'
  YELLOW=$'\033[1;33m'
  BLUE=$'\033[0;34m'
  NC=$'\033[0m' # No Color
else
  RED=''
  GREEN=''
  YELLOW=''
  BLUE=''
  NC=''
fi

log_info() {
  printf "${BLUE}[INFO]${NC} %s\n" "$*"
}

log_success() {
  printf "${GREEN}[SUCCESS]${NC} %s\n" "$*"
}

log_warn() {
  printf "${YELLOW}[WARN]${NC} %s\n" "$*"
}

log_error() {
  printf "${RED}[ERROR]${NC} %s\n" "$*" >&2
}

check_dependencies() {
  for tool in doctl kubectl jq; do
    if ! command -v "$tool" >/dev/null 2>&1; then
      log_error "Missing required tool: '$tool'. Please install it to use this script."
      exit 1
    fi
  done
}

get_pool_json() {
  doctl kubernetes cluster node-pool list "$CLUSTER_ID" -o json 2>/dev/null \
    | jq -r ".[] | select(.name == \"$POOL_NAME\")" || true
}

cmd_status() {
  check_dependencies
  printf "%b\n" "${BLUE}=== Discernive Ephemeral Sandbox Status ===${NC}"
  echo "Cluster: $CLUSTER_NAME ($CLUSTER_ID)"
  echo "Kubernetes Context: $KUBE_CONTEXT"
  echo ""

  local pool_json
  pool_json="$(get_pool_json)"

  if [ -n "$pool_json" ]; then
    local pool_id count nodes_state
    pool_id="$(echo "$pool_json" | jq -r '.id')"
    count="$(echo "$pool_json" | jq -r '.count')"
    nodes_state="$(echo "$pool_json" | jq -r '[.nodes[].status.state] | join(", ")')"
    printf "%b\n" "DigitalOcean Node Pool: ${GREEN}EXISTS${NC}"
    echo "  Pool ID:     $pool_id"
    echo "  Node Count:  $count ($NODE_SIZE)"
    echo "  Node States: ${nodes_state:-unknown}"
  else
    printf "%b\n" "DigitalOcean Node Pool: ${YELLOW}NOT FOUND (Ephemeral / Idle)${NC}"
  fi

  echo ""
  local runner_replicas="0"
  local runner_ready="0"
  if kubectl --context "$KUBE_CONTEXT" -n "$NAMESPACE" get deployment "$DEPLOYMENT_NAME" >/dev/null 2>&1; then
    runner_replicas="$(kubectl --context "$KUBE_CONTEXT" -n "$NAMESPACE" get deployment "$DEPLOYMENT_NAME" -o jsonpath='{.spec.replicas}')"
    runner_ready="$(kubectl --context "$KUBE_CONTEXT" -n "$NAMESPACE" get deployment "$DEPLOYMENT_NAME" -o jsonpath='{.status.readyReplicas}' 2>/dev/null || echo "0")"
    [ -z "$runner_ready" ] && runner_ready="0"
    echo "Runner Deployment ($DEPLOYMENT_NAME):"
    echo "  Desired Replicas: $runner_replicas"
    echo "  Ready Replicas:   $runner_ready"
  else
    echo "Runner Deployment ($DEPLOYMENT_NAME): NOT FOUND"
  fi

  echo ""
  local k8s_nodes
  k8s_nodes="$(kubectl --context "$KUBE_CONTEXT" get nodes -l "$NODE_LABEL" --no-headers 2>/dev/null || true)"
  if [ -n "$k8s_nodes" ]; then
    echo "Kubernetes Nodes with label [$NODE_LABEL]:"
    echo "$k8s_nodes"
  else
    echo "Kubernetes Nodes: None found matching [$NODE_LABEL]"
  fi

  echo ""
  if [ -n "$pool_json" ] && [ "$runner_ready" -ge 1 ]; then
    printf "%b\n" "Summary: ${GREEN}SANDBOX IS ONLINE & READY${NC}"
  elif [ -n "$pool_json" ]; then
    printf "%b\n" "Summary: ${YELLOW}SANDBOX IS PROVISIONING OR SCALE-DOWN${NC}"
  else
    printf "%b\n" "Summary: ${BLUE}SANDBOX IS OFFLINE (Ephemeral baseline - \$0/hr)${NC}"
  fi
}

cmd_up() {
  check_dependencies
  log_info "Bringing up ephemeral sandbox infra on cluster $CLUSTER_NAME..."

  local pool_json
  pool_json="$(get_pool_json)"

  if [ -z "$pool_json" ]; then
    log_info "Creating DigitalOcean node pool '$POOL_NAME' ($NODE_SIZE, count: $NODE_COUNT)..."
    doctl kubernetes cluster node-pool create "$CLUSTER_ID" \
      --name "$POOL_NAME" \
      --size "$NODE_SIZE" \
      --count "$NODE_COUNT" \
      --label "$NODE_LABEL" \
      --taint "$NODE_TAINT"
    log_success "Node pool creation initiated."
  else
    log_info "Node pool '$POOL_NAME' already exists."
  fi

  log_info "Waiting for Kubernetes node with label '$NODE_LABEL' to be Ready..."
  local timeout_sec=600
  local start_time
  start_time="$(date +%s)"
  while true; do
    local ready_nodes
    ready_nodes="$(kubectl --context "$KUBE_CONTEXT" get nodes -l "$NODE_LABEL" --no-headers 2>/dev/null | grep -E '\bReady\b' || true)"
    if [ -n "$ready_nodes" ]; then
      log_success "Node is Ready in cluster:"
      echo "$ready_nodes"
      break
    fi

    local current_time
    current_time="$(date +%s)"
    if [ $((current_time - start_time)) -ge "$timeout_sec" ]; then
      log_error "Timed out waiting for sandbox node to become Ready after $timeout_sec seconds."
      exit 1
    fi

    echo -n "."
    sleep 5
  done

  # If node was cordoned (SchedulingDisabled), uncordon it
  log_info "Ensuring sandbox node is uncordoned..."
  kubectl --context "$KUBE_CONTEXT" uncordon -l "$NODE_LABEL" >/dev/null 2>&1 || true

  # Scale up runner deployment
  log_info "Scaling deployment '$DEPLOYMENT_NAME' to 1 replica..."
  kubectl --context "$KUBE_CONTEXT" -n "$NAMESPACE" scale deployment/"$DEPLOYMENT_NAME" --replicas=1

  log_info "Waiting for runner rollout to complete..."
  kubectl --context "$KUBE_CONTEXT" -n "$NAMESPACE" rollout status deployment/"$DEPLOYMENT_NAME" --timeout=5m

  log_success "Ephemeral sandbox is fully online and ready for tests."
}

cmd_down() {
  check_dependencies
  log_info "Tearing down ephemeral sandbox infra..."

  # 1. Scale down runner deployment to 0 replicas first.
  # This is critical: runner has a PodDisruptionBudget with minAvailable: 1
  # which blocks node evictions/drains unless the deployment is scaled to 0.
  if kubectl --context "$KUBE_CONTEXT" -n "$NAMESPACE" get deployment "$DEPLOYMENT_NAME" >/dev/null 2>&1; then
    log_info "Scaling deployment '$DEPLOYMENT_NAME' to 0 replicas..."
    kubectl --context "$KUBE_CONTEXT" -n "$NAMESPACE" scale deployment/"$DEPLOYMENT_NAME" --replicas=0

    log_info "Waiting for runner pods to terminate..."
    kubectl --context "$KUBE_CONTEXT" -n "$NAMESPACE" wait --for=delete pod -l app.kubernetes.io/name="$DEPLOYMENT_NAME" --timeout=2m >/dev/null 2>&1 || true
  fi

  # 2. Delete the node pool via doctl
  local pool_json
  pool_json="$(get_pool_json)"

  if [ -n "$pool_json" ]; then
    log_info "Deleting DigitalOcean node pool '$POOL_NAME'..."
    doctl kubernetes cluster node-pool delete "$CLUSTER_ID" "$POOL_NAME" --force
    log_success "Node pool deletion initiated."
  else
    log_info "Node pool '$POOL_NAME' is already absent."
  fi

  log_success "Ephemeral sandbox teardown complete. Dedicated node billing stopped."
}

cmd_run() {
  check_dependencies
  local keep_on_error=false

  if [ "${1:-}" = "--keep-on-error" ]; then
    keep_on_error=true
    shift
  fi

  if [ $# -eq 0 ]; then
    log_error "No command specified to run. Usage: $0 run [--keep-on-error] <command...>"
    exit 1
  fi

  log_info "Running command within ephemeral sandbox: $*"

  cmd_up

  local exit_code=0
  cleanup() {
    local rc=$?
    if [ "$rc" -ne 0 ] && [ "$keep_on_error" = true ]; then
      log_warn "Command failed with exit code $rc and --keep-on-error was specified. Leaving sandbox online for debugging."
    else
      log_info "Auto-teardown triggered..."
      cmd_down || true
    fi
    exit "$rc"
  }

  trap cleanup EXIT INT TERM

  log_info "Executing test command..."
  "$@"
}

print_help() {
  cat <<EOF
Ephemeral Kubernetes Sandbox Manager
====================================

Manages the lifecycle of the dedicated discernive-sandbox node pool on DigitalOcean
and the discernive-runner Deployment.

Usage:
  $0 [command]

Commands:
  status                     Display current node pool and runner deployment status.
  up                         Provision the sandbox node pool and scale runner to 1 replica.
  down                       Scale runner to 0 replicas and delete the sandbox node pool.
  run [--keep-on-error] CMD  Bring up sandbox, run CMD, and automatically tear down on exit.
  help                       Show this help message.

Environment Variables:
  DO_CLUSTER_ID              DigitalOcean cluster ID (default: $CLUSTER_ID)
  KUBE_CONTEXT               Kubectl context (default: $KUBE_CONTEXT)
  NODE_SIZE                  Droplet size for sandbox node (default: $NODE_SIZE)
  KUBE_NAMESPACE             Kubernetes namespace (default: $NAMESPACE)

EOF
}

ACTION="${1:-help}"
shift || true

case "$ACTION" in
  status)
    cmd_status
    ;;
  up)
    cmd_up
    ;;
  down)
    cmd_down
    ;;
  run)
    cmd_run "$@"
    ;;
  help|--help|-h)
    print_help
    ;;
  *)
    log_error "Unknown action: $ACTION"
    print_help
    exit 1
    ;;
esac
