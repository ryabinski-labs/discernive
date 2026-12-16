# Discernive Production Terraform

This is the independent production root for AWS account `123456789012` in
`us-east-1`. It does not call, modify, or share state with the legacy
`infra/terraform` root, which is not a production deployment target.

The root invokes the existing `../terraform/modules/data` module with
production values and adds the approved DOKS/ECR, private frontend, IAM,
Secrets Manager, ACM, and DNSCove integration around it.

## What It Creates

- Production DynamoDB, evidence S3, SQS, KMS, SES, and existing platform
  secret containers through the data module.
- Private, versioned, encrypted S3 frontend origin and an OAC-only
  CloudFront distribution for `app.discernive.com`, with TLS, SPA fallbacks,
  HTTPS redirect, HTTP/2+3, and security response headers.
- DNS-validated ACM certificate for `app.discernive.com` in `us-east-1`.
- Immutable, scan-on-push ECR repositories: `discernive/api` and
  `discernive/runner`, each with lifecycle retention rules.
- IAM users and narrow customer-managed policies for API runtime, runner
  runtime, and DOKS ECR pulls. Terraform does not create access keys.
- A narrow customer-managed deployment policy attached to a GitHub Actions
  OIDC role. The pre-existing `ci_runner_user_name` IAM user retains the same
  policy during migration, but workflows no longer depend on its host profile.
  The role also has AWS `ReadOnlyAccess` so Terraform can refresh the complete
  production root; state-lock and deployment writes remain explicitly scoped
  by the customer-managed policy.
- Empty Secrets Manager containers for runtime credentials, ECR pulls, and
  the DOKS DNSCove ACME token. No `aws_secretsmanager_secret_version` exists
  in this root.
- DNSCove record-set UPSERTs only: ACM CNAME, SES identity TXT and DKIM CNAME
  records, an aligned monitoring-mode DMARC TXT record, `app` ALIAS to
  CloudFront, and `api` A to `203.0.113.10`.

## State Bootstrap

Create the backend through the IaC-only `bootstrap` root. It provisions the
private versioned SSE-S3 bucket and point-in-time-recoverable DynamoDB lock
table with deletion protection. Follow `bootstrap/README.md` to initialize,
plan, and apply that root once, then initialize this parent root from the
bootstrap outputs. No raw AWS CLI bootstrap commands are used.

## Required Inputs

Use a local, ignored `production.tfvars` or CI environment variables. Never
commit tokens or access keys. `DNSCOVE_ZONE_ID` is the active zone ID, while
the DNS token is a zone-scoped `zone-admin` machine token.

```hcl
DNSCOVE_ZONE_ID     = "Z..."
ci_runner_user_name = "existing-github-actions-user"
```

```sh
export TF_VAR_DNSCOVE_API_TOKEN='dnsc_...'
```

The repository's `production` environment must expose the
`github_actions_deployment_role_arn` output as `AWS_DEPLOY_ROLE_ARN`, the DOKS
cluster ID as `DOKS_CLUSTER_ID`, and a DigitalOcean token as the protected
`DIGITALOCEAN_ACCESS_TOKEN` secret. Deployments exchange GitHub's OIDC token
for short-lived AWS credentials and generate an expiring kubeconfig per run.

## Repository Sources

Production rejects arbitrary URL-backed repository sources. The API accepts
only exact trusted HTTPS URLs configured through
`PRODUCTION_REPOSITORY_ALLOWED_URLS`; local-path sources remain available for
the current Mode B deployment model.

The DNS token is deliberately passed to `curl` through its process
environment. It is not part of a command interpolation or `null_resource`
trigger. Sensitive Terraform inputs still require an encrypted, access-
controlled remote state backend.

## DNSCove Behavior

This root assumes `DNSCOVE_ZONE_ID` already identifies an **active** zone for
`discernive.com`; it never creates, verifies, imports, or destroys a zone.
Every record uses DNSCove's `UPSERT` API, so an existing record set with the
same name/type is replaced on an apply. No destroy provisioner is configured:
destroying Terraform state does not remove DNS record sets it may not
exclusively own.

DNSCove record writes are pending until published. Terraform first publishes
the ACM CNAME so ACM can issue the certificate, then explicitly publishes the
DKIM, DMARC, frontend ALIAS, and API A records after their record writes
complete. DMARC begins at `p=none` with relaxed alignment so authenticated SES
DKIM passes safely while all legitimate senders are audited before enforcement.
DNSCove's `zone-admin` token scope is sufficient for this root.

The existing DOKS cert-manager deployment needs a separate DNSCove
`acme-dns01` token for API certificate issuance. Store that token in the
`discernive-production/dnscove-acme-token` container and synchronize it to
the established DOKS secret mechanism; this Terraform root does not modify
Kubernetes.

## Secret Shapes

Create values out of band after the corresponding IAM access key or DNSCove
token is created. JSON keys are an explicit contract for the future secret
synchronization/deployment manifests.

`discernive-production/api-runtime`:

```json
{
  "AWS_ACCESS_KEY_ID": "AKIA...",
  "AWS_SECRET_ACCESS_KEY": "...",
  "RUNNER_HMAC_SECRET": "...",
  "SECRETS_MASTER_KEY_LOCAL": "exactly-32-bytes",
  "SMTP_USERNAME": "...",
  "SMTP_PASSWORD": "..."
}
```

`SMTP_USERNAME` is the active IAM access-key ID and `SMTP_PASSWORD` is the
SES SMTP password derived from that key for `us-east-1`; they are not the
raw IAM secret access key. The production API uses `MAIL_MODE=smtp`.

`discernive-production/runner-runtime`:

```json
{
  "AWS_ACCESS_KEY_ID": "AKIA...",
  "AWS_SECRET_ACCESS_KEY": "...",
  "RUNNER_HMAC_SECRET": "...",
  "GEMINI_API_KEY": "...",
  "SECRETS_MASTER_KEY_LOCAL": "exactly-32-bytes"
}
```

`GEMINI_API_KEY` is the model credential for the provider the runner
Deployment sets in `RUNNER_MODEL_PROVIDER` (`gemini`). Only that provider's
key is read; an `ANTHROPIC_API_KEY` left in this secret is inert until the
manifest is switched back, and vice versa. Change both together.

The pairing used to have no error path: a provider whose key was absent put
the runner into fixture-replay mode, so runs completed and reported normally
while having tested nothing live. That was not hypothetical — this secret
carried no `GEMINI_API_KEY` at all between the Gemini migration and
2026-08-16, and the next deploy would have replayed every run and scored it
as tested. The production runner Deployment now sets
`RUNNER_REQUIRE_LIVE_MODEL=true`, which turns that silent fallback into a
refusal naming both places the key can go missing. Replay-on-missing-key is
still the default everywhere else, because CI, docker-compose and every
shipped sample target depend on it.

`SECRETS_MASTER_KEY_LOCAL` must be byte-identical to the value in
`discernive-production/api-runtime`. The API seals project credentials with
it and the dispatcher is the only process that unwraps them
(`internal/secrets/doc.go`), so these are not two independent secrets that
happen to share a name — they are one key that must be written to two
containers.

This entry was missing until 2026-08-14, and its absence was invisible:
`config.optionalEnv` falls back to the local-dev default, so the dispatcher
booted clean and drained the queue, and only runs carrying a credential
failed — with `cipher: message authentication failed`, which reads as
corrupt data rather than a missing setting. Because
`projects.OpenCredentialsForRunDispatch` returns early when a project has no
credential, every run up to that date passed without ever touching the key.
`cmd/dispatcher` now refuses to boot on the default outside `Env=local`, so a
future omission fails the rollout instead of silently failing credentialed
runs.

`discernive-production/monitor-runtime`:

```json
{
  "AWS_ACCESS_KEY_ID": "AKIA...",
  "AWS_SECRET_ACCESS_KEY": "..."
}
```

For the `discernive-production-monitor-runtime` IAM user (`infra/production/iam.tf`), scoped to read-only DynamoDB access on the production table and `ses:SendEmail`/`ses:SendRawEmail`. The monitor calls the SES API directly rather than deriving an SES SMTP password — there is no IRSA/OIDC pod identity on this DOKS cluster, so this static pair also doubles as its DynamoDB credentials. See `infra/PROD-CONFIG.md`.

`discernive-production/ecr-pull-credentials`:

```json
{
  "AWS_ACCESS_KEY_ID": "AKIA...",
  "AWS_SECRET_ACCESS_KEY": "...",
  "AWS_REGION": "us-east-1"
}
```

`discernive-production/dnscove-acme-token`:

```json
{
  "DNSCOVE_ACME_TOKEN": "dnsc_..."
}
```

The data module also creates its established empty application-secret
containers. Populate those separately according to `infra/PROD-CONFIG.md`;
for example, the runner HMAC secret must remain identical for API and runner.

## Manual Identity Steps

1. Apply only after the state backend, DNSCove zone, production review, and
   AWS credentials are ready.
2. After Terraform creates the ECR repositories, manually run the **Publish
   production images** GitHub Actions workflow for the intended `main` commit.
   Image publication is deliberately not merge-triggered: a merge must not
   attempt a production release before its reviewed infrastructure exists.
3. In IAM, create one access key each for `discernive-production-api-runtime`,
   `discernive-production-runner-runtime`,
   `discernive-production-monitor-runtime`, and
   `discernive-production-ecr-pull`. Do not create keys in Terraform.
4. Immediately place each key pair in its matching secret container using the
   JSON shape above, then arrange the existing DOKS synchronization flow to
   consume it. Rotate by creating a replacement key, updating the secret and
   DOKS consumer, then deactivating and deleting the old key.
5. Mint a DNSCove `zone-admin` token for this Terraform root and provide it as
   `TF_VAR_DNSCOVE_API_TOKEN` only during an apply. Mint a separate
   `acme-dns01` token for DOKS/cert-manager and store it in the ACME container.
6. Confirm `ci_runner_user_name` already exists before apply. Its attached
   policy can publish only these ECR repositories, frontend objects, CloudFront
   invalidations, and values for the production application-secret containers.

## Validation

No apply, destroy, import, state write, AWS API operation, or DNS mutation is
performed as part of creating this root. Validate structure without a backend:

```sh
terraform fmt -check
terraform init -backend=false
terraform validate
```

`terraform validate` does not require the required apply-time variables or
AWS/DNSCove credentials. A reviewed operator must run the initialized backend
configuration and a plan before any apply.

## Applying

Use `scripts/apply-production-terraform.sh`. It is the procedure for this root
written down, and it exists because the ordinary careful path is wrong here.

Do **not** `terraform plan -out=plan.tfplan`, review, and apply the file. A
saved plan captures variable values, and `var.DNSCOVE_API_TOKEN` is one of
them, so the file is a zone-admin secret at rest. Worse, the deploy workflow's
drift gate plans with a deliberate *placeholder* token — sound for a read-only
plan, for the reason its own comment gives. Applying such a plan sends the
placeholder as the bearer; `curl --fail` exits non-zero and the apply stops,
but only after every AWS change ordered before the DNS provisioners has already
been made. Production is left in a state no commit describes.

The script therefore runs plan and apply as two separate invocations, both
reading the real token from the environment, and produces no plan file.
`terraform apply` recomputes its own plan and prompts again; that second plan
is what executes.

Inputs come from the gitignored repo-root `.env`, which needs two entries:

```sh
DNSCOVE_API_TOKEN=dnsc_...        # zone-admin, apply only
DNSCOVE_ZONE_ID=Z...
```

These are the unprefixed names `.env` already uses for the DNSCove
credentials; the script maps them onto the `TF_VAR_`-prefixed names terraform
reads variables from. `TF_BACKEND_BUCKET`, `TF_BACKEND_LOCK_TABLE`, and
`TF_VAR_ci_runner_user_name` default to the bootstrap outputs and the
pre-existing CI user, so they only need setting if production is rebuilt
elsewhere. Then:

```sh
scripts/apply-production-terraform.sh
```

The file is read key-by-key, never sourced — sourcing would execute whatever
it contains, and this one holds a zone-admin token. An exported `TF_VAR_*`
always wins over the file, which is the better path on a shared or backed-up
machine: a token in `.env` is on disk permanently, a strictly larger exposure
than the plan file this script refuses to write. That is a deliberate tradeoff
against the alternative of typing it at a prompt, where it lands in shell
history and lives longer still. The script fails outright if `.env` is tracked
by git, and warns if it is readable beyond its owner.

Its preflight otherwise refuses to start on a missing input, the drift gate's
placeholder token, an AWS identity outside account `123456789012`, a missing
`jq` or `curl` (the SES DKIM provisioner shells out to both), or a DNSCove
token the zone rejects.

If an apply does fail partway, re-run the script: every DNSCove write is an
`UPSERT` and both publishes are idempotent, and the AWS changes converge, so a
clean re-run with a good token repairs a partial apply. A destroy is the
exception, which is why the script prints destroy lines separately from the
rest of the plan.
