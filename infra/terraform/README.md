# infra/terraform

Committed, reviewable infrastructure-as-code — **never applied by an agent,
in this run or any other automated run.** `terraform init -backend=false`,
`fmt -check -recursive`, `validate` and `plan` (against a human-supplied
backend and credentials, outside this repository's automation) are the
verification loop this agent runs. `apply`, `destroy`, `import` and any
`state` write are human-only, performed by an operator outside this task,
after review.

**No AWS account, DNSCove, Steada or Nightlamp provisioning happens as a
result of anything in this directory or this task.** No backend
configuration points at a real state bucket/account (there is no `backend`
block at all — see `versions.tf`), no credentials or account IDs are
hardcoded anywhere in this configuration, and no resource here is created,
modified or destroyed by running `init`, `validate`, `fmt` or `plan`.
`plan` additionally requires AWS credentials this environment does not
have configured, so it cannot succeed here even if invoked — only
`init -backend=false`, `validate` and `fmt -check` are expected to run
green in this task's environment.

## What this provisions (once a human applies it)

The **data plane** only — `modules/data`:

- **DynamoDB** — the single table from `docs/PRD.md` §8.5, with GSI1
  (capability history) and GSI2 (run queue/status), `PAY_PER_REQUEST`
  billing, point-in-time recovery, and SSE with a customer-managed KMS
  key. Mirrors `backend/internal/db/schema.go::CreateTableInput` exactly —
  see that file's doc comment and `dynamodb.tf`'s.
- **S3** — the evidence bucket (screenshots, HARs, traces, logs), with
  versioning, SSE-KMS, a lifecycle expiration rule (`evidence_retention_days`,
  default 90 per §8.5), all four public-access-block flags on, and a
  deny-only bucket policy that rejects non-TLS and non-KMS-encrypted
  requests (see `s3.tf`'s comment on why that policy's wildcard
  `Principal` does not grant anything).
- **SQS** — the run queue plus its dead-letter queue, both KMS-encrypted,
  with a redrive policy from the main queue to the DLQ and a
  redrive-allow policy restricting the DLQ to that one source queue.
- **KMS** — three customer-managed keys: `data` (DynamoDB/S3/SQS),
  `secrets` (Secrets Manager + the production `KeyProvider` named in
  `backend/internal/secrets/doc.go`) and `ses_feedback` (the SES feedback
  SNS topic only), kept separate on purpose — see `kms.tf`.
- **SES** — a domain identity, DKIM signing config and a transactional
  configuration set (TLS-required, reputation metrics on, delivery events
  to CloudWatch, and bounce/complaint/delivery events to the
  `<name_prefix>-ses-feedback` SNS topic, which only SES may publish to;
  subscriptions are owned by consumers and not declared here). Declaring these resources verifies nothing and touches
  no DNS provider; a human still has to publish the DKIM/verification
  records this module outputs (`ses_dkim_tokens`) at wherever DNS for
  `var.ses_domain` actually lives.
- **Secrets Manager** — empty, KMS-encrypted containers for the platform's
  own runtime credentials (runner↔control-plane HMAC secret, SES SMTP
  credentials, the platform's own live Stripe key per FR-3.14). No secret
  *values* are declared anywhere in this configuration — see
  `secretsmanager.tf`'s comment and `docs/CONVENTIONS.md` invariant 8.
  Customer-supplied secrets are a separate, per-tenant SSM Parameter
  Store path per PRD §10.2 and are not provisioned here.

Out of scope for this module (owned by other tasks or later milestones,
not provisioned anywhere in this directory): IAM roles/policies for the
backend/runner to assume, the compute layer itself (ECS/Lambda/etc.), VPC
networking, CloudFront/frontend hosting, WebAuthn/relying-party config,
and anything from D3-D7, Mode A, the GitHub App or multi-tenancy.

## Verifying without applying

```sh
cd infra/terraform
terraform init -backend=false
terraform validate
terraform fmt -check -recursive
```

All three run with zero AWS credentials and make zero network calls to
AWS.

## Static analysis

```sh
checkov -d infra/terraform --config-file infra/terraform/.checkov.yaml
tfsec infra/terraform
```

Both pass with zero HIGH/CRITICAL findings (tfsec: 0 critical/high/medium/
low, 1 explicitly ignored; checkov: 0 failed).

Every suppression is justified where the finding fires, not silently
dropped:

- Resource-scoped suppressions live as an inline comment directly above
  the resource — `#checkov:skip=<ID>:<reason>` or
  `# tfsec:ignore:<rule>` — for checks each tool actually honors inline
  (confirmed per-check, not assumed: checkov 3.3.9's CKV1-class checks,
  e.g. `CKV_AWS_18`, respect the inline comment; tfsec respects
  `tfsec:ignore` throughout).
- `.checkov.yaml`'s `skip-check` list exists **only** because checkov
  3.3.9's OSS build does not honor an inline `#checkov:skip` for three
  specific graph-based (`CKV2_`/cross-resource) checks — confirmed by
  re-running with the inline comment in place and observing `FAILED`,
  not `SKIPPED`, in the output. The justification for each of those three
  still lives as a comment on the resource it applies to
  (`modules/data/s3.tf`, `modules/data/secretsmanager.tf`); the config
  file only makes the suppression actually take effect. Nothing is
  skipped through `.checkov.yaml` without a matching inline comment
  explaining why.
