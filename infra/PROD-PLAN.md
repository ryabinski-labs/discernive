# Production Deployment Plan

## Status

Discovery complete. No production infrastructure was created or changed. Kubernetes is approved as the container runtime; the production-target policy is approved for an internal, broad-authorized rollout only.

## Current Application Inventory

| Component | Runtime | Production fit | Dependencies |
| --- | --- | --- | --- |
| Frontend | Vue 3 / Vite SPA with pre-rendered public routes | Private S3 origin behind CloudFront | API origin, CloudFront, DNS/TLS |
| API | Long-running Go HTTP service | Kubernetes Deployment and Service | DynamoDB, S3, SES, managed secrets, KMS |
| Run dispatcher / runner | Long-running Go dispatcher that starts TypeScript agent runs | Kubernetes Deployment | DynamoDB run queue, API, S3 evidence bucket, Anthropic, managed secrets |
| Data plane | DynamoDB, S3, SQS, KMS, SES, Secrets Manager | Terraform modules exist | AWS account, SES domain DNS records |

## Existing Infrastructure

`infra/terraform` models the AWS data plane and a legacy ECS/CloudFront compute skeleton. ECS is not the production compute target and the skeleton must not be applied. It was verified with:

```sh
terraform init -backend=false
terraform validate
terraform fmt -check -recursive
```

The existing DOKS cluster is `runner-cluster` in `nyc3`, with three Ready nodes. It already has `ingress-nginx`, cert-manager with the DNSCove ACME webhook, and ECR pull-secret refresh jobs. The production deployment will reuse these platform capabilities without modifying them. The configuration deliberately has no real Terraform backend, domain, image, secret values, DNS integration, or deployment workflow. It must not be applied until those gaps are resolved and reviewed.

## Approved Architecture

The requested `fullstack-app` architecture confirms the existing Go, Vue, DynamoDB, SES, S3/CloudFront, Steada, and Nightlamp stack. The API and runner will run as Kubernetes Deployments on `runner-cluster`, in the `default` namespace, using plain manifests rather than Helm. Container images will be hosted in AWS ECR and pulled into the cluster through the existing cross-cloud ECR pull-secret refresh pattern. The current runner polls the DynamoDB GSI run queue, so the unused SQS-to-ECS launcher is not part of this deployment.

```
Browser -> CloudFront/S3 frontend -> ingress-nginx -> API Deployment
                                             API -> DynamoDB, S3, SES
Runner Deployment -> DynamoDB run queue -> API -> S3 evidence
ECR -> existing pull-secret refresh -> API/runner Pods
DNSCove -> cert-manager -> ingress TLS certificate
Nightlamp -> HTTPS and critical-flow checks
```

The API starts at two replicas with a PodDisruptionBudget and readiness probe; the runner starts at one replica because each dispatcher processes one run at a time and agent spending is bounded by its project budget. Scale settings require observed run volume and node-capacity measurements.

The recommendation assumes modest, variable traffic and cross-cloud latency between DOKS `nyc3` and AWS `us-east-1`. `discernive.com` is the acquired canonical public domain; its DNS, ingress hostname, TLS certificate, and sender identity remain to be configured. Expected traffic, latency objectives, budget, compliance constraints, and on-call recipients remain open inputs.

## Production Target Testing

Production-looking URLs are intentionally refused today. The product requirements state that production testing and live customer/payment data are hard-blocked, and the backend and UI enforce that policy. The change must replace this with a narrowly authorized production-testing mode, not a blanket hostname allowlist.

The selected policy is broad authorized mode. Its first implementation is:

1. Keep production targets disabled by default through a server-side production feature flag.
2. Permit public HTTP(S) targets only for the configured operator, while rejecting private, loopback, link-local, cluster, and metadata destinations.
3. Require a separate caller acknowledgement that the target is authorized for production testing.
4. Fail closed when the feature flag, production environment, operator authentication, acknowledgement, or public-destination check is absent.

DNS/HTTPS ownership proof, per-run expiry, audit history, dedicated test accounts, and action-level controls are a required second phase before broad production testing can be exposed to external tenants.

This policy needs a product/security decision before implementation because the current single-tenant authentication model has no roles or second approver.

## Delivery Sequence

1. Complete the second production-target security phase: ownership challenge, authorization expiry/revocation, dedicated test-account enforcement, action policy, and audit events. The initial operator-gated public-target and API/UI authorization flow are implemented.
2. Complete production app configuration: SES delivery path, frontend API origin, CORS, and production runner transport.
3. Add ECR repository IaC, `api.yml` and `runner.yml` Kubernetes manifests, a pull-token refresh job, ingress/TLS using the existing DNSCove/cert-manager integration, runtime configuration, and managed-secret synchronization.
4. Add PR CI for each component, then self-hosted-runner CD with the `github-actions` AWS profile, immutable SHA artifacts, rollout checks, and manifest rollback.
5. Deploy staging first and exercise the authorized target-test flow there.
6. Populate production secrets out of band, deploy after approval, and run the public-surface, authentication, data-plane, queue, rollback, and Nightlamp validation checks.

## Blocking Gaps

- `discernive.com` is acquired, but its DNSCove records, ingress hostname, TLS certificate, sender identity, and AWS region still need configuration.
- No project ECR repositories, Kubernetes manifests, CI artifact publishing, CD workflows, or Terraform state backend.
- Kubernetes Deployments still need production mail configuration, `APP_BASE_URL`, production frontend API configuration, the runner live-model secret, and managed-secret synchronization.
- Kubernetes secret synchronization from the Terraform-provisioned master-key secret is not designed yet. The KMS key-provider seam is also unimplemented.
- The runner-to-API path currently uses HMAC over HTTP; the documented mTLS production transport is unimplemented.
- The legacy SQS-to-ECS Lambda is unused by the approved Kubernetes architecture and should not be deployed.
- Nightlamp is declared as an input only; checks, alert recipients, and release instrumentation are not configured.
- Broad production target testing still lacks ownership proof, authorization expiry/revocation, audit history, dedicated test-account enforcement, and action-level safety controls. Do not expose it to external tenants until these controls are complete.
