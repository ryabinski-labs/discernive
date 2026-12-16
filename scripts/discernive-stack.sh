#!/usr/bin/env bash
set -euo pipefail

# scripts/discernive-stack.sh
#
# Start/stop switch for the always-on Discernive application Deployments
# (discernive-api, discernive-monitor). Scales them to their baseline replica
# counts ("up") or to zero ("down") without touching the rest of the shared
# runner-cluster.
#
# IMPORTANT — this does NOT reduce cloud cost by itself. runner-cluster is a
# shared cluster whose worker nodes bill regardless of what runs on them, so
# scaling pods to 0 leaves the DigitalOcean bill unchanged. To actually stop
# paying you must shrink/remove a node pool (see scripts/ephemeral-sandbox.sh),
# which affects every project co-located on those nodes. This script is for
# idling the app, not for saving money.
#
# dcernive-runner is deliberately NOT scaled directly: it only schedules onto
# the dedicated tainted "discernive-sandbox" node pool, so it must be managed
# through scripts/ephemeral-sandbox.sh. Pass --with-runner to chain to it.
#
# Usage:
#   ./scripts/discernive-stack.sh status
#   ./scripts/discernive-stack.sh up   [--with-runner] [--yes]
#   ./scripts/discernive-stack.sh down [--with-runner] [--yes]
#
# Environment Variables:
#   KUBE_CONTEXT           Kubectl context (default: do-nyc3-runner-cluster)
#   KUBE_NAMESPACE         Kubernetes namespace (default: default)
#   DISCERNIVE_DEPLOYMENTS Space-separated name=baseline_replicas pairs
#                          (default: "discernive-api=2 discernive-monitor=1")

KUBE_CONTEXT="${KUBE_CONTEXT:-do-nyc3-runner-cluster}"
NAMESPACE="${KUBE_NAMESPACE:-default}"
DISCERNIVE_DEPLOYMENTS="${DISCERNIVE_DEPLOYMENTS:-discernive-api=2 discernive-monitor=1}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SANDBOX_SCRIPT="$SCRIPT_DIR/ephemeral-sandbox.sh"

WITH_RUNNER=false
ASSUME_YES=false

# Colors for terminal output (enabled only when running in an interactive tty)
if [ -t 1 ]; then
  RED=$'\033[0;31m'
  GREEN=$'\033[0;32m'
  YELLOW=$'\033[1;33m'
  BLUE=$'\033[0;34m'
  BOLD=$'\033[1m'
  NC=$'\033[0m'
else
  RED=''
  GREEN=''
  YELLOW=''
  BLUE=''
  BOLD=''
  NC=''
fi

log_info() { printf "${BLUE}[INFO]${NC} %s\n" "$*"; }
log_success() { printf "${GREEN}[SUCCESS]${NC} %s\n" "$*"; }
log_warn() { printf "${YELLOW}[WARN]${NC} %s\n" "$*"; }
log_error() { printf "${RED}[ERROR]${NC} %s\n" "$*" >&2; }

check_dependencies() {
  for tool in kubectl; do
    if ! command -v "$tool" >/dev/null 2>&1; then
      log_error "Missing required tool: '$tool'. Please install it to use this script."
      exit 1
    fi
  done
}

deployment_exists() {
  kubectl --context "$KUBE_CONTEXT" -n "$NAMESPACE" get deployment "$1" >/dev/null 2>&1
}

validate_spec() {
  local pair name replicas
  for pair in $DISCERNIVE_DEPLOYMENTS; do
    name="${pair%%=*}"
    replicas="${pair#*=}"
    if [ "$name" = "$pair" ] || [ -z "$replicas" ]; then
      log_error "Malformed DISCERNIVE_DEPLOYMENTS entry '$pair' (expected name=replicas)."
      exit 1
    fi
    if ! printf '%s' "$replicas" | grep -Eq '^[0-9]+$'; then
      log_error "Invalid replica count '$replicas' for '$name' (expected a non-negative integer)."
      exit 1
    fi
  done
}

confirm() {
  local prompt="$1"
  if [ "$ASSUME_YES" = true ]; then
    return 0
  fi
  if [ -t 0 ]; then
    local reply
    read -r -p "$prompt [y/N] " reply
    case "$reply" in
      [yY] | [yY][eE][sS]) return 0 ;;
      *) return 1 ;;
    esac
  fi
  log_error "Refusing to act without confirmation in a non-interactive shell. Re-run with --yes."
  return 1
}

cmd_status() {
  check_dependencies
  validate_spec
  printf "%b\n" "${BLUE}=== Discernive Stack Status ===${NC}"
  echo "Context:   $KUBE_CONTEXT"
  echo "Namespace: $NAMESPACE"
  echo ""
  printf "%-28s %-9s %-7s %s\n" "DEPLOYMENT" "DESIRED" "READY" "STATE"

  local pair name baseline desired ready state
  for pair in $DISCERNIVE_DEPLOYMENTS; do
    name="${pair%%=*}"
    baseline="${pair#*=}"
    if deployment_exists "$name"; then
      desired="$(kubectl --context "$KUBE_CONTEXT" -n "$NAMESPACE" get deployment "$name" -o jsonpath='{.spec.replicas}')"
      ready="$(kubectl --context "$KUBE_CONTEXT" -n "$NAMESPACE" get deployment "$name" -o jsonpath='{.status.readyReplicas}' 2>/dev/null || echo 0)"
      ready="${ready:-0}"
      if [ "$desired" = "0" ]; then
        state="${YELLOW}STOPPED${NC}"
      elif [ "$ready" = "$desired" ]; then
        state="${GREEN}ONLINE${NC}"
      else
        state="${YELLOW}PENDING${NC}"
      fi
      printf "%-28s %-9s %-7s %b\n" "$name" "$desired" "$ready" "$state"
    else
      printf "%-28s %-9s %-7s %b\n" "$name" "-" "-" "${RED}NOT FOUND${NC}"
    fi
  done

  echo ""
  local runner_replicas="0" runner_ready="0"
  if deployment_exists "discernive-runner"; then
    runner_replicas="$(kubectl --context "$KUBE_CONTEXT" -n "$NAMESPACE" get deployment discernive-runner -o jsonpath='{.spec.replicas}')"
    runner_ready="$(kubectl --context "$KUBE_CONTEXT" -n "$NAMESPACE" get deployment discernive-runner -o jsonpath='{.status.readyReplicas}' 2>/dev/null || echo 0)"
    runner_ready="${runner_ready:-0}"
  fi
  echo "Runner (discernive-runner): ${runner_replicas} desired / ${runner_ready} ready"
  echo "  (ephemeral — managed by scripts/ephemeral-sandbox.sh and the API; not scaled by this script)"
  echo ""
  printf "%b\n" "${BOLD}Cost note:${NC} scaling pods does not change the DigitalOcean bill."
  echo "  runner-cluster nodes bill 24/7 regardless. Real savings require shrinking or"
  echo "  removing a node pool, which affects every project sharing those nodes."
}

scale_deployment() {
  local name="$1" replicas="$2"
  if ! deployment_exists "$name"; then
    log_warn "Deployment '$name' not found in namespace '$NAMESPACE'; skipping."
    return 0
  fi
  log_info "Scaling deployment '$name' to $replicas replica(s)..."
  kubectl --context "$KUBE_CONTEXT" -n "$NAMESPACE" scale deployment/"$name" --replicas="$replicas"
}

wait_rollout() {
  local name="$1"
  if ! deployment_exists "$name"; then
    return 0
  fi
  log_info "Waiting for '$name' rollout..."
  kubectl --context "$KUBE_CONTEXT" -n "$NAMESPACE" rollout status deployment/"$name" --timeout=3m || \
    log_warn "Rollout of '$name' did not settle within the timeout; check 'kubectl get pods'."
}

cmd_up() {
  check_dependencies
  validate_spec
  log_info "Starting Discernive stack (namespace '$NAMESPACE', context '$KUBE_CONTEXT')..."

  local pair name replicas
  for pair in $DISCERNIVE_DEPLOYMENTS; do
    name="${pair%%=*}"
    replicas="${pair#*=}"
    scale_deployment "$name" "$replicas"
  done
  for pair in $DISCERNIVE_DEPLOYMENTS; do
    wait_rollout "${pair%%=*}"
  done

  if [ "$WITH_RUNNER" = true ]; then
    log_warn "Runner bring-up creates the 'discernive-sandbox' node pool (~\$24/mo while it runs)."
    "$SANDBOX_SCRIPT" up
  fi

  log_success "Discernive stack is up."
}

cmd_down() {
  check_dependencies
  validate_spec
  log_warn "This takes api.discernive.com and app.discernive.com OFFLINE."
  log_warn "It frees no cloud spend: runner-cluster nodes keep billing."
  if ! confirm "Scale the Discernive stack to 0?"; then
    log_info "Aborted."
    exit 0
  fi

  local pair name
  for pair in $DISCERNIVE_DEPLOYMENTS; do
    name="${pair%%=*}"
    scale_deployment "$name" 0
  done

  if [ "$WITH_RUNNER" = true ]; then
    "$SANDBOX_SCRIPT" down
  fi

  log_success "Discernive stack is stopped (deployments scaled to 0)."
}

print_help() {
  cat <<EOF
Discernive Stack Start/Stop
===========================

Scales the always-on Discernive application Deployments between their baseline
replica counts and zero. Does NOT touch other projects on runner-cluster and does
NOT reduce cloud cost on its own (nodes bill regardless of pod replicas).

Usage:
  $0 [command] [options]

Commands:
  status                     Show desired/ready replicas and state for each deployment.
  up                         Scale each deployment back to its baseline replica count.
  down                       Scale each deployment to 0 (takes the app offline).
  help                       Show this help message.

Options:
  --with-runner              Also bring the runner's ephemeral sandbox up/down via
                             scripts/ephemeral-sandbox.sh (provisions a node pool).
  --yes                      Skip the interactive 'down' confirmation.

Environment Variables:
  KUBE_CONTEXT               Kubectl context (default: $KUBE_CONTEXT)
  KUBE_NAMESPACE             Kubernetes namespace (default: $NAMESPACE)
  DISCERNIVE_DEPLOYMENTS     name=baseline_replicas pairs
                             (default: "$DISCERNIVE_DEPLOYMENTS")

EOF
}

ACTION="${1:-help}"
shift || true
while [ $# -gt 0 ]; do
  case "$1" in
    --with-runner) WITH_RUNNER=true ;;
    --yes) ASSUME_YES=true ;;
    *)
      log_error "Unknown option: $1"
      print_help
      exit 1
      ;;
  esac
  shift
done

case "$ACTION" in
  status) cmd_status ;;
  up) cmd_up ;;
  down) cmd_down ;;
  help | --help | -h) print_help ;;
  *)
    log_error "Unknown action: $ACTION"
    print_help
    exit 1
    ;;
esac
