#!/usr/bin/env bats

# Static regression coverage for production artifacts. These checks require no
# cloud credentials, cluster access, or Terraform state.

setup() {
  cd "$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
}

@test "production runner image includes Git for URL-backed projects" {
  # Line continuations are joined first so this asserts what the package list
  # contains, not how it happens to be wrapped. Pinning the single-line form
  # made adding a second package to the same RUN look like removing git.
  run bash -c "sed -e ':a' -e 'N;\$!ba' -e 's/\\\\\\n[[:space:]]*/ /g' backend/cmd/dispatcher/Dockerfile | grep -qE 'apk add --no-cache[^&|]*[[:space:]]git([[:space:]]|\$)'"
  [ "$status" -eq 0 ]
}

@test "production runner image includes the vendored Claude skill bundle" {
  grep -q 'COPY skills/ /app/skills' backend/cmd/dispatcher/Dockerfile
}

# This is the image that execs `runner run` in production, and the runner's
# defence against a tested repo writing back into its own working copy is a
# chmod (runner/src/repo/local-path.ts, shallow-clone.ts). Mode bits do not
# apply to uid 0, so that defence is worth exactly nothing in an image that
# runs as root — and the tests asserting a real write is refused
# (runner/src/repo/*.test.ts) skip themselves when they run as root, which is
# precisely when they would be needed. This assertion is what keeps the
# guarantee anchored: it holds regardless of the uid running CI.
# runner/Dockerfile gets the same check in tests/runner_scaffold.bats; this
# one had none.
@test "production runner image execs the runner as a non-root user" {
  f=backend/cmd/dispatcher/Dockerfile
  # if/return rather than `! grep ...`: a negated command is exempt from
  # `set -e`, so as a non-final line this asserted nothing — an explicit
  # `USER root` could be reintroduced and this test would still pass on the
  # strength of the last-USER check alone.
  if grep -qiE '^\s*USER\s+(root|0)(:.*)?\s*$' "$f"; then
    echo "$f declares an explicit USER root/0 instruction" >&2
    return 1
  fi
  last_user=$(grep -E '^\s*USER\s+' "$f" | tail -n1 | awk '{print $2}')
  [ -n "$last_user" ] || { echo "$f declares no USER, so it runs as root" >&2; return 1; }
  [ "$last_user" != "root" ] && [ "$last_user" != "0" ]
}

@test "production runner provides writable temporary storage" {
  grep -q 'mountPath: /tmp' infra/kubernetes/production/runner.yml
  grep -q 'emptyDir: {}' infra/kubernetes/production/runner.yml
}

@test "production runner reaches the control plane over the in-cluster Service" {
  # https://api.discernive.com resolves to this cluster's own ingress
  # LoadBalancer (PROXY protocol enabled), so pod-to-LB hairpin traffic is
  # dropped and every runner call fails with `fetch failed`. The runner must
  # address the API through the Service DNS name the egress NetworkPolicy
  # already allows.
  grep -q 'value: http://discernive-api.default.svc.cluster.local' infra/kubernetes/production/runner.yml
  ! grep -q 'value: https://api.discernive.com' infra/kubernetes/production/runner.yml
}

@test "production refuses to fall back to fixture replay, and the flag saying so actually reaches the runner" {
  # The runner picks replay by the *absence* of a model credential, so in
  # production a secret that was never populated does not fail — it produces a
  # full set of green runs measured against committed fixtures. That was the
  # live state of discernive-production/runner-runtime when this guard was
  # written: no GEMINI_API_KEY, and the next deploy would have replayed every
  # customer run and reported it as tested.
  #
  # Both halves are asserted because either alone is useless. The manifest sets
  # the flag; runnerEnvironment() is a strict allowlist that silently drops any
  # variable not named in it, so a flag set on the pod but missing from that
  # list never reaches the runner — and the failure mode would be the runner
  # replaying happily, which is precisely what the flag exists to prevent.
  grep -q 'name: RUNNER_REQUIRE_LIVE_MODEL' infra/kubernetes/production/runner.yml \
    || { echo "the production runner manifest no longer sets RUNNER_REQUIRE_LIVE_MODEL, so a missing model credential would silently replay" >&2; return 1; }
  grep -Fq '"RUNNER_REQUIRE_LIVE_MODEL"' backend/internal/dispatch/exec_executor.go \
    || { echo "RUNNER_REQUIRE_LIVE_MODEL is not in runnerEnvironment()'s allowlist, so the manifest sets a variable the runner never receives" >&2; return 1; }
}

# The runner executes repository-supplied code. A service account token in that
# pod is a cluster credential handed to the thing under test, so this half of
# the invariant is unconditional and stays that way regardless of what the
# control plane needs.
@test "the runner pod does not mount a Kubernetes service account token" {
  grep -q 'automountServiceAccountToken: false' infra/kubernetes/production/runner.yml
}

# The api's half of that invariant was given up on 2026-09-06, deliberately.
# Ephemeral sandboxes mean enqueueing a run has to scale discernive-runner off
# zero, and a pod with no token cannot do that: before this, EnsureSandboxUp
# created the DigitalOcean node pool and stopped, so the node arrived with no
# pod to place on it and every enqueued run sat in "queued" behind a dispatcher
# that had never been started (run a3e579df).
#
# So the check is no longer "is there a token" but "what does the token buy".
# Parsed rather than grepped: `resourceNames` appearing in the file says
# nothing about which rule carries it, and a rule that lost its pin would grep
# identically while granting resize over every workload in the namespace —
# discernive-api's own Deployment, and dnscove-api and the other tenants
# sharing this cluster.
@test "the api's mounted token grants nothing beyond scaling the runner deployment" {
  run node -e "
const fs = require('fs');
const path = require('path');
let YAML;
try {
  YAML = require(require.resolve('yaml', { paths: [path.resolve('runner')] }));
} catch (err) {
  console.error('cannot load the yaml parser: run npm ci in runner/');
  process.exit(1);
}
const fail = (msg) => { console.error(msg); process.exit(1); };
const src = fs.readFileSync('infra/kubernetes/production/api.yml', 'utf8');
const docs = YAML.parseAllDocuments(src).map((d) => d.toJS()).filter(Boolean);

const deploys = docs.filter((d) => d.kind === 'Deployment');
if (deploys.length !== 1) fail('expected exactly one Deployment in api.yml, found ' + deploys.length);
const pod = deploys[0].spec.template.spec;
if (pod.automountServiceAccountToken !== true) {
  fail('the api pod no longer mounts a token, so sandbox.KubeDeploymentScaler cannot construct and every enqueued run strands in queued');
}
if (pod.serviceAccountName !== 'discernive-api') {
  fail('the api pod runs as ' + pod.serviceAccountName + ', which is not the account the Role below is bound to');
}

if (docs.some((d) => d.kind === 'ClusterRole' || d.kind === 'ClusterRoleBinding')) {
  fail('api.yml grants cluster-scoped permissions; scaling one namespaced Deployment does not need them');
}

const roles = docs.filter((d) => d.kind === 'Role');
if (roles.length !== 1) fail('expected exactly one Role in api.yml, found ' + roles.length);
const role = roles[0];
const rules = role.rules || [];
if (rules.length === 0) fail('the Role grants nothing, so the scaler will 403 on the first run');

const allowed = new Set(['deployments', 'deployments/scale']);
for (const rule of rules) {
  const groups = rule.apiGroups || [];
  const resources = rule.resources || [];
  const names = rule.resourceNames || [];
  const verbs = rule.verbs || [];

  if (groups.length === 0 || !groups.every((g) => g === 'apps')) {
    fail('a Role rule reaches outside the apps API group: ' + JSON.stringify(groups));
  }
  for (const r of resources) {
    if (!allowed.has(r)) fail('a Role rule grants ' + r + '; the scaler needs deployments/scale and nothing else');
  }
  if (names.length !== 1 || names[0] !== 'discernive-runner') {
    fail('a Role rule is not pinned to discernive-runner (resourceNames: ' + JSON.stringify(names) + '), so it can resize every workload in the namespace');
  }
  if (verbs.some((v) => v === '*')) fail('a Role rule uses a wildcard verb');
  if (resources.includes('deployments') && verbs.some((v) => v !== 'get')) {
    fail('the Role grants ' + JSON.stringify(verbs) + ' on the deployments object itself; a scale patch needs get only, and write access there would allow rewriting the runner image or command');
  }
}

const bindings = docs.filter((d) => d.kind === 'RoleBinding');
if (bindings.length !== 1) fail('expected exactly one RoleBinding in api.yml, found ' + bindings.length);
const binding = bindings[0];
if ((binding.roleRef || {}).kind !== 'Role' || binding.roleRef.name !== role.metadata.name) {
  fail('the RoleBinding does not point at the Role api.yml defines');
}
const subjects = binding.subjects || [];
if (subjects.length !== 1 || subjects[0].kind !== 'ServiceAccount' || subjects[0].name !== 'discernive-api') {
  fail('the RoleBinding grants the Role to something other than the discernive-api service account alone');
}
"
  [ "$status" -eq 0 ] || { echo "$output" >&2; return 1; }
}

# `capabilities: drop: ["ALL"]` closes the privilege path; it does not narrow
# the syscall surface, and those are different defences. Before this was set,
# `Seccomp: 0` was read from inside the running production runner —
# SECCOMP_MODE_DISABLED, no filter at all, because Kubernetes' default is
# unconfined and nothing overrode it (#241).
#
# Asserted per file rather than as one repo-wide grep: the failure this guards
# against is a *new* workload landing on the unconfined default, and a grep
# that passes because the other two files match would not catch it. Parsed with
# a YAML reader rather than grepped, because `seccompProfile` appearing
# somewhere in the file says nothing about it applying to the pod.
#
# The reader is node's `yaml`, a locked dependency in runner/package.json, and
# not python3's PyYAML. PyYAML is not in the standard library, nothing installs
# it, and CI's own toolchain preflight only checks for binaries — so on a
# self-hosted runner without it this test died with ModuleNotFoundError while
# the same commit passed on the host next to it. A security check that depends
# on an unmanaged host package is a check that disappears when the job moves.
@test "every production pod runs under a seccomp profile, not the unconfined default" {
  for manifest in runner api monitor; do
    run node -e "
const fs = require('fs');
const path = require('path');
let YAML;
try {
  YAML = require(require.resolve('yaml', { paths: [path.resolve('runner')] }));
} catch (err) {
  console.error('cannot load the yaml parser: run npm ci in runner/');
  process.exit(1);
}
const src = fs.readFileSync('infra/kubernetes/production/${manifest}.yml', 'utf8');
const docs = YAML.parseAllDocuments(src).map((doc) => doc.toJS()).filter(Boolean);
const deploys = docs.filter((doc) => doc.kind === 'Deployment');
if (deploys.length === 0) {
  console.error('no Deployment in ${manifest}.yml');
  process.exit(1);
}
const runtimeDefault = (ctx) => (((ctx || {}).seccompProfile) || {}).type === 'RuntimeDefault';
for (const doc of deploys) {
  const spec = doc.spec.template.spec;
  if (runtimeDefault(spec.securityContext)) continue;
  const containers = spec.containers || [];
  if (containers.length > 0 && containers.every((c) => runtimeDefault(c.securityContext))) continue;
  console.error('${manifest}.yml: ' + doc.metadata.name + ' has no RuntimeDefault seccompProfile');
  process.exit(1);
}
"
    [ "$status" -eq 0 ] || { echo "$output" >&2; return 1; }
  done
}

# #240: the runner is the pod that executes repository-supplied code, and it
# was scheduled on the cluster's only pool alongside cert-manager, the DNSCove
# ACME webhook and ingress-nginx. Both halves are load-bearing and they fail
# differently: without the nodeSelector the runner wanders back onto the shared
# pool, and without the toleration it cannot start at all, because the pool it
# is being sent to is tainted NoSchedule. A manifest carrying one and not the
# other is worse than carrying neither.
@test "the runner is pinned to the tainted sandbox pool, and tolerates it" {
  run node -e "
const fs = require('fs');
const path = require('path');
const YAML = require(require.resolve('yaml', { paths: [path.resolve('runner')] }));
const src = fs.readFileSync('infra/kubernetes/production/runner.yml', 'utf8');
const docs = YAML.parseAllDocuments(src).map((doc) => doc.toJS()).filter(Boolean);
const deploy = docs.find((doc) => doc.kind === 'Deployment' && doc.metadata.name === 'discernive-runner');
if (!deploy) { console.error('no discernive-runner Deployment in runner.yml'); process.exit(1); }
const spec = deploy.spec.template.spec;
if (String((spec.nodeSelector || {})['discernive.com/sandbox']) !== 'true') {
  console.error('runner.yml: no nodeSelector for discernive.com/sandbox=true — the runner can be scheduled back onto the shared pool');
  process.exit(1);
}
const tolerated = (spec.tolerations || []).some((t) =>
  t.key === 'discernive.com/sandbox' && String(t.value) === 'true' && t.effect === 'NoSchedule');
if (!tolerated) {
  console.error('runner.yml: nodeSelector without a matching NoSchedule toleration — the runner cannot schedule anywhere at all');
  process.exit(1);
}
"
  [ "$status" -eq 0 ] || { echo "$output" >&2; return 1; }
}

# The runner is pinned to a one-node pool, so "evict it, it will reschedule" is
# false for this pod and true for every other pod in the cluster. On 2026-08-24
# the shared cluster-optimizer CronJob acted on the general rule: it found one
# relocatable pod on discernive-sandbox-3m1em2, cordoned the node, evicted the
# runner, and left it Pending with nowhere to go. The deploy for 7a8f598 had
# reported success about a minute earlier.
#
# A PodDisruptionBudget of minAvailable: 1 over a single replica makes the
# eviction API refuse, which is the only thing an automated drainer reads. This
# asserts the budget exists, selects the runner, and is actually blocking --
# minAvailable: 0, or a maxUnavailable budget, would parse fine and permit the
# same eviction.
@test "the runner cannot be evicted off its one-node pool" {
  run node -e "
const fs = require('fs');
const path = require('path');
const YAML = require(require.resolve('yaml', { paths: [path.resolve('runner')] }));
const src = fs.readFileSync('infra/kubernetes/production/runner.yml', 'utf8');
const docs = YAML.parseAllDocuments(src).map((doc) => doc.toJS()).filter(Boolean);
const deploy = docs.find((doc) => doc.kind === 'Deployment' && doc.metadata.name === 'discernive-runner');
const pdb = docs.find((doc) => doc.kind === 'PodDisruptionBudget' && doc.metadata.name === 'discernive-runner');
if (!deploy) { console.error('no discernive-runner Deployment in runner.yml'); process.exit(1); }
if (!pdb) {
  console.error('runner.yml: no PodDisruptionBudget for discernive-runner. The runner is pinned to a single-node pool, so any drain or consolidation sweep evicts it into permanent Pending.');
  process.exit(1);
}
const selects = String(((pdb.spec || {}).selector || {}).matchLabels?.['app.kubernetes.io/name']) === 'discernive-runner';
if (!selects) {
  console.error('runner.yml: the PodDisruptionBudget does not select app.kubernetes.io/name=discernive-runner, so it protects nothing.');
  process.exit(1);
}
const replicas = deploy.spec.replicas === undefined ? 1 : deploy.spec.replicas;
const minAvailable = pdb.spec.minAvailable;
if (minAvailable === undefined || Number(minAvailable) < replicas) {
  console.error('runner.yml: the PodDisruptionBudget must set minAvailable to at least the replica count (' + replicas + ') so the eviction API refuses. Got minAvailable=' + String(minAvailable) + ', maxUnavailable=' + String(pdb.spec.maxUnavailable) + '.');
  process.exit(1);
}
"
  [ "$status" -eq 0 ] || { echo "$output" >&2; return 1; }
}

@test "run-event TTL uses the stored expires_at attribute" {
  grep -q 'attribute_name = "expires_at"' infra/terraform/modules/data/dynamodb.tf
}
@test "api readiness probe checks dependencies, liveness does not" {
  grep -q 'path: /readyz' infra/kubernetes/production/api.yml
  grep -q 'path: /healthz' infra/kubernetes/production/api.yml
}

@test "ECR pull refresh uses the approved registry account" {
  grep -q 'name: AWS_ACCOUNT_ID' infra/kubernetes/production/ecr-pull-refresh.yml
  grep -q 'value: "123456789012"' infra/kubernetes/production/ecr-pull-refresh.yml
}
# GitHub issues this repository an immutable subject claim, so the token a
# deploy presents identifies the repo by numeric ID, not by name. The
# name-shaped value that every OIDC example uses is silently never matched, and
# STS reports only "Not authorized to perform sts:AssumeRoleWithWebIdentity" --
# which named no claim and cost a CloudTrail investigation to attribute. Every
# production release failed on it. Pinned here so the name-shaped form cannot
# come back through a copy-paste from the documentation.
@test "the deploy role trusts the immutable subject GitHub actually issues" {
  IAM=infra/production/iam.tf

  # The IDs are the whole point of the assertion: org 85815724, repo 1324562512.
  grep -q 'repo:ryabinski-labs@85815724/discernive@1324562512:environment:production' "$IAM"

  # And the name-shaped form is not accepted alongside it. A rename releases a
  # name for reclamation; it does not release an ID.
  if grep -q '"repo:ryabinski-labs/discernive:environment:production"' "$IAM"; then
    echo 'trust policy still accepts the name-shaped subject, which GitHub does not issue for this repo' >&2
    return 1
  fi
}
@test "production API permits only explicit repository URLs" {
  grep -q 'NewURLRepoSourcePolicy(cfg.Env != "production", cfg.ProductionRepositoryAllowedURLs)' backend/cmd/api/main.go
  grep -q 'name: PRODUCTION_REPOSITORY_ALLOWED_URLS' infra/kubernetes/production/api.yml
  grep -q 'value: https://github.com/example-org/example-math' infra/kubernetes/production/api.yml
}

# Passkeys are opt-in, and the sign-in page leaves the button off unless the
# server says they are on (GET /auth/webauthn/status). Production has users,
# so its manifest must wire the relying party — and the origin it names has to
# be the frontend origin, because that is the origin the browser measures the
# ceremony against. A passkey API origin here would fail every ceremony
# client-side with nothing in the server log to explain it.
@test "production API enables passkeys for the frontend origin" {
  grep -A1 'name: WEBAUTHN_RP_ID' infra/kubernetes/production/api.yml \
    | grep -q 'value: discernive.com'
  grep -A1 'name: WEBAUTHN_RP_ORIGINS' infra/kubernetes/production/api.yml \
    | grep -q 'value: https://app.discernive.com'
}

@test "production runner blocks private egress" {
  grep -q 'kind: NetworkPolicy' infra/kubernetes/production/runner.yml
  grep -q 'name: discernive-runner-egress' infra/kubernetes/production/runner.yml
  grep -q '169.254.0.0/16' infra/kubernetes/production/runner.yml
  grep -q 'k8s-app: kube-dns' infra/kubernetes/production/runner.yml
}

@test "production DNS verifies the SES identity before deployment completes" {
  grep -q 'dnscove_ses_domain_identity' infra/production/dns.tf
  grep -q '_amazonses.${var.domain_name}.' infra/production/dns.tf
  grep -q 'aws_ses_domain_identity_verification' infra/production/dns.tf
  grep -q 'ses_domain_verification_token' infra/terraform/modules/data/outputs.tf
}

@test "DNSCove DKIM writes are serialized and retry transient failures" {
  grep -q 'resource "null_resource" "dnscove_ses_dkim"' infra/production/dns.tf
  grep -q -- '--retry 5 --retry-all-errors' infra/production/dns.tf
  run grep -A2 'resource "null_resource" "dnscove_ses_dkim"' infra/production/dns.tf
  [ "$status" -eq 0 ]
  [[ "$output" != *'count = 3'* ]]
}

@test "production API certificates use the in-cluster DNSCove endpoint" {
  grep -q 'apiBase: http://dnscove-api.default.svc.cluster.local' infra/kubernetes/production/dnscove-issuer.yml
}

@test "frontend security headers do not consume a custom CloudFront policy" {
  grep -q 'data "aws_cloudfront_response_headers_policy" "managed_security"' infra/production/frontend.tf
  grep -q 'resource "aws_cloudfront_function" "frontend_csp"' infra/production/frontend.tf
  grep -q 'function_association' infra/production/frontend.tf
}

# #278: the runner pod runs repository-supplied code and holds a *static* AWS
# key pair, because backend/internal/db/client.go uses
# NewStaticCredentialsProvider against real AWS from a DigitalOcean cluster —
# no IRSA, no expiry, nothing bounding a leak in time. What that key can do is
# therefore the blast radius, and the only thing keeping it small is this
# policy document.
#
# The grants below are the ones the dispatcher has no code path to use:
#
#   $ go list -deps ./cmd/dispatcher | grep aws-sdk-go-v2/service/
#   dynamodb, sts, sso, ssooidc, signin — and no s3, kms or secretsmanager
#
# runner/package.json declares no AWS SDK either, and evidence objects are
# written by the *API* service (backend/internal/runs/evidence.go). A grant
# that no linked client can call is pure blast radius, so it is pinned out
# here rather than left to be re-added by a copy of the api_runtime document.
#
# This does not close AR-8. A static key pair in that pod is still the defect.
@test "the runner identity grants nothing the dispatcher can call it with" {
  doc=$(awk '/^data "aws_iam_policy_document" "runner_runtime" \{/{f=1} f{print} f && /^\}/{exit}' infra/production/iam.tf)
  [ -n "$doc" ] || { echo "could not locate the runner_runtime policy document in infra/production/iam.tf" >&2; return 1; }

  for action in 's3:' 'secretsmanager:'; do
    if echo "$doc" | grep -q "\"$action"; then
      echo "infra/production/iam.tf: the runner policy grants $action*, but no $action client is linked" >&2
      echo "into cmd/dispatcher and runner/package.json declares no AWS SDK — so this only widens" >&2
      echo "the blast radius of a static key pair sitting next to repository-supplied code (#278)." >&2
      return 1
    fi
  done

  # The secrets CMK existed here only to support secretsmanager:GetSecretValue.
  # Runtime secrets reach the pod through the discernive-runner-runtime k8s
  # Secret (envFrom in infra/kubernetes/production/runner.yml), never from AWS.
  if echo "$doc" | grep -q 'secrets_kms_key_arn'; then
    echo "infra/production/iam.tf: the runner policy still reaches the application-secrets CMK," >&2
    echo "which only ever served the secretsmanager grant it no longer has." >&2
    return 1
  fi

  # And the other direction: narrowing must not take away what dispatch needs.
  # DynamoDB evaluates the *caller's* KMS permissions on a table encrypted with
  # a customer-managed key, so removing the data key stops dispatch outright.
  echo "$doc" | grep -q '"dynamodb:TransactWriteItems"' || {
    echo "the runner policy lost the DynamoDB grant the dispatcher claims runs with" >&2
    return 1
  }
  echo "$doc" | grep -q 'data_kms_key_arn' || {
    echo "the runner policy lost the data CMK; every DynamoDB call will fail with AccessDenied" >&2
    return 1
  }
}

@test "CI deployment permissions use a dedicated group" {
  grep -q 'resource "aws_iam_group" "ci_deployment"' infra/production/iam.tf
  grep -q 'resource "aws_iam_group_policy_attachment" "ci_deployment"' infra/production/iam.tf
  grep -q 'resource "aws_iam_group_membership" "ci_deployment"' infra/production/iam.tf
}

# deploy-production.yml refuses to deploy unless `terraform plan` over the whole
# infra/production root comes back clean, so the deploying identity must be able
# to *refresh* every resource type the root declares — not merely to change the
# ones a deploy touches. Those two sets are easy to confuse, and getting it wrong
# does not fail loudly at review time: it fails at the gate, which cannot tell
# "no drift" from "could not look" and so blocks every deploy. That is not
# hypothetical — the gate landed in a3ff280 granting no iam:* reads at all, and
# 403'd on the first run that ever exercised it.
#
# Derived from the root rather than hardcoded, so declaring a new IAM resource
# type without extending the read grant fails here instead of at the next deploy.
@test "the CI deployment policy can read every IAM resource type the drift gate must plan" {
  doc=$(awk '/^data "aws_iam_policy_document" "ci_deployment" \{/{f=1} f{print} f && /^\}/{exit}' infra/production/iam.tf)
  [ -n "$doc" ] || { echo "could not locate the ci_deployment policy document in infra/production/iam.tf" >&2; return 1; }

  # resource type in the root -> the read action terraform needs to refresh it
  for pair in 'aws_iam_user:iam:GetUser' 'aws_iam_group:iam:GetGroup' 'aws_iam_policy:iam:GetPolicy'; do
    res="${pair%%:*}"
    action="${pair#*:}"
    grep -qE "^resource \"$res\" " infra/production/iam.tf || continue
    echo "$doc" | grep -q "\"$action\"" || {
      echo "infra/production declares $res but the ci_deployment policy never grants $action," >&2
      echo "so the deploy's drift gate cannot refresh it and every deploy will fail closed." >&2
      return 1
    }
  done
}
@test "monitor probes the API over the in-cluster Service, not the public hostname" {
  # Same trap as the runner's CONTROL_PLANE_URL: the public hostname
  # resolves to this cluster's own PROXY-protocol ingress from inside the
  # cluster, so a probe of it reproduces the 2026-08-10 outage instead of
  # detecting it. See docs/adr/0035-the-watcher-is-a-third-process.md.
  grep -q 'value: http://discernive-api.default.svc.cluster.local/readyz' infra/kubernetes/production/monitor.yml
  ! grep -q 'value: https://api.discernive.com' infra/kubernetes/production/monitor.yml
}

@test "monitor does not mount the API's or runner's runtime secret" {
  # The API's runtime secret carries RUNNER_HMAC_SECRET, SECRETS_MASTER_KEY_LOCAL
  # and the GitHub App private key. A process that only reads run status and
  # sends alert mail has no more claim to that scope than the runner does —
  # PROD-CONFIG.md already forbids the App key from reaching the runner/dispatcher
  # deployment for the same reason.
  grep -q 'name: discernive-monitor-runtime' infra/kubernetes/production/monitor.yml

  if grep -q 'name: discernive-api-runtime' infra/kubernetes/production/monitor.yml; then
    echo 'monitor must not mount discernive-api-runtime (RUNNER_HMAC_SECRET, SECRETS_MASTER_KEY_LOCAL, GitHub App key)' >&2
    return 1
  fi

  ! grep -q 'name: discernive-runner-runtime' infra/kubernetes/production/monitor.yml
}

@test "monitor pod does not mount its Kubernetes service account token" {
  grep -q 'automountServiceAccountToken: false' infra/kubernetes/production/monitor.yml
}

@test "monitor refuses to start in production with nowhere to send alerts" {
  grep -q 'MONITOR_ALERT_RECIPIENTS must be set in production' backend/cmd/monitor/main.go
  grep -q 'name: MONITOR_ALERT_RECIPIENTS' infra/kubernetes/production/monitor.yml
}

@test "every alert AlertID has a runbook, enforced by the monitor package's own test" {
  grep -q 'func TestEveryAlertHasARunbook' backend/internal/monitor/runbook_test.go
  # And the runbooks actually exist as files, independent of Go ever running:
  for id in run-stalled api-unready dispatch-failure-rate run-budget-breached; do
    [ -s "docs/runbooks/$id.md" ] || { echo "missing or empty docs/runbooks/$id.md" >&2; return 1; }
  done
}
@test "API and monitor send through the transactional SES configuration set, and IAM allows it" {
  # Unset, mail bypasses the set and none of its event destinations (CloudWatch,
  # the SNS feedback topic) ever receive anything.
  for manifest in api monitor; do
    grep -A1 'name: SES_CONFIGURATION_SET' "infra/kubernetes/production/$manifest.yml" \
      | grep -q 'value: discernive-production-transactional' \
      || { echo "$manifest.yml must set SES_CONFIGURATION_SET=discernive-production-transactional" >&2; return 1; }
  done

  # Naming a configuration set makes it a resource of the send. Both SES grants
  # (api_runtime for SMTP, monitor_runtime for the SES API) must cover it.
  [ "$(grep -c 'module.data.ses_configuration_set_arn,' infra/production/iam.tf)" -eq 2 ]
}
