# ADR 0014: Production containers run on DOKS

## Status

Accepted.

## Context

The Go API is a long-running HTTP service and the runner can execute agent work for 20 to 90 minutes. AWS Lambda cannot safely host the runner within its execution limit. The existing Terraform includes an ECS skeleton, but the production platform standard is the shared DigitalOcean Kubernetes cluster.

The active context is `do-nyc3-runner-cluster` (`runner-cluster`, `nyc3`). It has three Ready nodes and already runs ingress-nginx, cert-manager with the DNSCove ACME webhook, and ECR pull-secret refresh jobs.

## Decision

- Deploy the API as a two-replica Kubernetes Deployment, Service, Ingress, readiness probe, and PodDisruptionBudget in the `default` namespace.
- Deploy the dispatcher and runner as a separate one-replica Kubernetes Deployment in the `default` namespace. It polls the existing DynamoDB run queue and does not use the legacy SQS-to-ECS Lambda path.
- Build immutable API and runner images in AWS ECR. Reuse the cluster's ECR pull-secret refresh pattern; do not use DOCR.
- Host the frontend on private S3 behind CloudFront. Use the existing ingress-nginx and cert-manager/DNSCove infrastructure for the API's public TLS endpoint.
- Keep all Kubernetes resources as plain committed manifests. Do not introduce Helm.

## Consequences

- The ECS compute module and SQS-to-ECS launcher are not deployment targets and must not be applied for this application.
- DOKS in `nyc3` reaching AWS data services in `us-east-1` creates cross-cloud latency and egress cost. The initial deployment must measure both before runner replica count or concurrency increases.
- Kubernetes secret synchronization from the AWS managed secret store is a launch blocker; no plaintext secret values will be committed to manifests.
