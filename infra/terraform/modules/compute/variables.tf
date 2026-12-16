# ---------------------------------------------------------------------------
# Identity / tagging — mirrors modules/data's variables.tf conventions.
# ---------------------------------------------------------------------------

variable "name_prefix" {
  description = <<-EOT
    Prefix applied to every resource name/tag in this module, e.g.
    "testing-platform-staging". Keep it short — ALB, ECS and Lambda all
    impose name-length limits that a long prefix eats into.
  EOT
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,40}$", var.name_prefix))
    error_message = "name_prefix must be lowercase alphanumeric/hyphen, 2-41 chars, starting with a letter."
  }
}

variable "environment" {
  description = "Deployment environment tag (e.g. \"staging\", \"production\")."
  type        = string
}

variable "tags" {
  description = "Tags merged onto every resource this module creates."
  type        = map(string)
  default     = {}
}

# ---------------------------------------------------------------------------
# Networking — this module provisions its own minimal VPC (2 public + 2
# private subnets across az_count AZs, one NAT gateway) rather than taking
# one as input, because no other task in this run provisions networking —
# see infra/terraform/README.md. A future task can replace this with
# variables accepting an existing VPC/subnet set without changing anything
# downstream of aws_vpc.main's id.
# ---------------------------------------------------------------------------

variable "vpc_cidr" {
  description = "CIDR block for the VPC this module creates for the ALB, ECS Fargate tasks and NAT gateway."
  type        = string
  default     = "10.30.0.0/16"
}

variable "az_count" {
  description = "Number of Availability Zones to spread public/private subnets across."
  type        = number
  default     = 2

  validation {
    condition     = var.az_count >= 2 && var.az_count <= 3
    error_message = "az_count must be 2 or 3."
  }
}

# ---------------------------------------------------------------------------
# API service (ECS Fargate behind the ALB)
# ---------------------------------------------------------------------------

variable "api_image" {
  description = <<-EOT
    Container image URI for the API service task (backend/Dockerfile,
    ENTRYPOINT ["/app/api"], EXPOSE 8080). Defaults to a publicly pullable
    placeholder so `validate`/`plan` never depend on a real registry/account
    — a deploy pipeline (out of scope here) pushes the real image to ECR and
    updates the running service's task definition; this module only shapes
    the task definition/service around whatever image it is given.
  EOT
  type        = string
  default     = "public.ecr.aws/docker/library/hello-world:latest"
}

variable "api_container_port" {
  description = "Container port the API listens on — matches backend's PORT env var (config.go default 8080)."
  type        = number
  default     = 8080
}

variable "api_cpu" {
  description = "Fargate task-level vCPU units for the API service (256 = 0.25 vCPU)."
  type        = number
  default     = 512
}

variable "api_memory" {
  description = "Fargate task-level memory (MiB) for the API service."
  type        = number
  default     = 1024
}

variable "api_desired_count" {
  description = "Desired number of running API tasks."
  type        = number
  default     = 2

  validation {
    condition     = var.api_desired_count >= 1
    error_message = "api_desired_count must be at least 1."
  }
}

variable "api_health_check_path" {
  description = "HTTP path the ALB target group health check probes — matches backend's GET /healthz (backend/cmd/api/main.go)."
  type        = string
  default     = "/healthz"
}

variable "acm_certificate_arn" {
  description = <<-EOT
    ACM certificate ARN (us-east-1 not required here — this is the regional
    ALB, not CloudFront) for the ALB's HTTPS listener. Left unset (null) by
    default: no certificate is issued or referenced by this module. When
    null, the ALB serves HTTP only on :80. A human supplies a real
    certificate ARN once a domain is actually pointed at the ALB — see the
    dnscove_* variables below, which are declared but not wired to any DNS
    record in this run.
  EOT
  type        = string
  default     = null
}

# ---------------------------------------------------------------------------
# Runner worker (ECS Fargate task definition only — not a persistent
# service). docker-compose.yml's `runner` service comment is explicit:
# "in production the runner is invoked per-run as a job, never a perpetual
# process." The Lambda consumer below launches one Fargate task per SQS
# run-queue message via ecs:RunTask against this task definition; there is
# no aws_ecs_service for it because a fixed replica pool doesn't fit a
# per-run job.
# ---------------------------------------------------------------------------

variable "runner_image" {
  description = <<-EOT
    Container image URI for the runner worker task (runner/Dockerfile,
    ENTRYPOINT ["node", "dist/index.js"]). Same placeholder-default
    rationale as api_image.
  EOT
  type        = string
  default     = "public.ecr.aws/docker/library/hello-world:latest"
}

variable "runner_cpu" {
  description = "Fargate task-level vCPU units for the runner worker task."
  type        = number
  default     = 1024
}

variable "runner_memory" {
  description = "Fargate task-level memory (MiB) for the runner worker task."
  type        = number
  default     = 2048
}

# ---------------------------------------------------------------------------
# CloudWatch Logs
# ---------------------------------------------------------------------------

variable "log_retention_days" {
  description = "Retention period (days) for every CloudWatch log group this module creates (API, runner, Lambda). Must be one of the values CloudWatch Logs accepts for retention_in_days. Defaults to 365 (checkov CKV_AWS_338: CloudWatch log groups should retain logs for at least 1 year)."
  type        = number
  default     = 365

  validation {
    condition = contains(
      [1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653],
      var.log_retention_days
    )
    error_message = "log_retention_days must be a value CloudWatch Logs accepts for retention_in_days (see aws_cloudwatch_log_group docs)."
  }
}

# ---------------------------------------------------------------------------
# CloudFront + private S3 frontend origin
# ---------------------------------------------------------------------------

variable "cloudfront_price_class" {
  description = "CloudFront distribution price class, trading edge-location coverage for cost."
  type        = string
  default     = "PriceClass_100"

  validation {
    condition     = contains(["PriceClass_100", "PriceClass_200", "PriceClass_All"], var.cloudfront_price_class)
    error_message = "cloudfront_price_class must be one of PriceClass_100, PriceClass_200, PriceClass_All."
  }
}

# ---------------------------------------------------------------------------
# Data-plane wiring — every value below is an output of modules/data, passed
# through by the root module (infra/terraform/main.tf). None of them has a
# default: this module is never meaningfully instantiated without the data
# plane it grants access to, so a missing wire-up should fail loudly rather
# than silently pointing at nothing.
# ---------------------------------------------------------------------------

variable "dynamodb_table_arn" {
  description = "ARN of the single-table DynamoDB table (modules.data.dynamodb_table_arn). Scopes the API/runner task role DynamoDB statements."
  type        = string
}

variable "dynamodb_table_name" {
  description = "Name of the single-table DynamoDB table (modules.data.dynamodb_table_name). Injected as the API task's TABLE_NAME env var."
  type        = string
}

variable "evidence_bucket_arn" {
  description = "ARN of the evidence S3 bucket (modules.data.evidence_bucket_arn). Scopes the API/runner task role S3 statements."
  type        = string
}

variable "evidence_bucket_name" {
  description = "Name of the evidence S3 bucket (modules.data.evidence_bucket_name)."
  type        = string
}

variable "run_queue_arn" {
  description = "ARN of the SQS run queue (modules.data.run_queue_arn). Scopes the API task role's SendMessage statement, the Lambda consumer's receive/delete statements and the SQS-to-Lambda event source mapping."
  type        = string
}

variable "run_queue_url" {
  description = "URL of the SQS run queue (modules.data.run_queue_url)."
  type        = string
}

variable "data_kms_key_arn" {
  description = "ARN of the data-plane CMK (modules.data.data_kms_key_arn) protecting DynamoDB/S3/SQS. Scopes every kms:Decrypt/GenerateDataKey* statement this module grants against data-plane resources."
  type        = string
}

variable "secrets_kms_key_arn" {
  description = "ARN of the secrets CMK (modules.data.secrets_kms_key_arn) protecting Secrets Manager entries. Scopes the kms:Decrypt statement granted for reading the runner HMAC secret."
  type        = string
}

variable "runner_hmac_secret_arn" {
  description = "ARN of the runner<->control-plane HMAC secret (modules.data.secrets_manager_secret_arns.runner_hmac_secret). Scopes the API/runner task role's GetSecretValue statement — the only Secrets Manager entry either task role can read."
  type        = string
}

# ---------------------------------------------------------------------------
# DNSCove, Steada and Nightlamp — docs/PRD.md §7.1/§8.1 names all three as
# part of the house stack (DNS, Redis, observability respectively). NONE of
# the three is provisioned, called or wired into any resource in this
# module: DNSCove is DNS hosted outside AWS (nothing here creates a DNS
# record — see dnscove_zone_id's own comment for why not even a documented
# CNAME target is emitted), Steada would back the cross-instance SSE fan-out
# ADR 0006 explicitly defers past this milestone, and Nightlamp is an
# external observability sink CloudWatch (this module's actual logging/
# metrics surface for M0/M1) does not depend on.
#
# Every variable below is declared with a description and NO default on
# purpose, per this task's brief: declaring-with-no-default is the
# documented signal that the integration is unset in this run. Terraform
# validate does not require a value for a variable without a default — see
# infra/terraform/README.md — so this costs nothing in the verification
# loop this task actually runs (init/validate/fmt), and a real value is
# required only at `plan`/`apply`, which a human runs later, once the
# corresponding task wires the integration up for real.
# ---------------------------------------------------------------------------

variable "dnscove_zone_id" {
  description = "DNSCove hosted zone ID for the platform's domain. Unset in this run — no DNS record (ALB alias, CloudFront CNAME, or otherwise) is created anywhere in this module; a future task creates them once DNSCove's Terraform integration (or a manual record) exists."
  type        = string
}

variable "dnscove_api_domain" {
  description = "Domain name the API ALB would be reachable at once a human publishes a DNSCove CNAME to the ALB's DNS name (module output api_url). Unset in this run — not referenced by any resource; the API is reachable only via the ALB's own AWS-assigned DNS name until this is wired up."
  type        = string
}

variable "dnscove_frontend_domain" {
  description = "Domain name the frontend CloudFront distribution would serve once a human publishes a DNSCove CNAME/ALIAS to the distribution and requests a matching ACM certificate in us-east-1. Unset in this run — the distribution has no alias domain and serves only its default *.cloudfront.net domain (module output cloudfront_domain_name)."
  type        = string
}

variable "steada_endpoint" {
  description = "Connection endpoint for Steada (managed Redis), the production cross-instance SSE fan-out named in docs/PRD.md §8.2. Unset in this run — docs/adr/0006-in-process-sse-fanout.md defers standing up Steada past this milestone; no ECS task environment variable or security-group egress rule in this module references it."
  type        = string
}

variable "steada_auth_token" {
  description = "Auth token for the Steada endpoint above. Unset in this run, and never has a default — a real value would be a live credential, never appropriate as a Terraform default. Not referenced by any resource; see steada_endpoint's comment."
  type        = string
  sensitive   = true
}

variable "nightlamp_ingest_endpoint" {
  description = "Ingest endpoint URL for Nightlamp (observability/APM). Unset in this run — this module's actual log/metric surface for M0/M1 is CloudWatch Logs (see log_retention_days); Nightlamp wiring is a later milestone's task."
  type        = string
}

variable "nightlamp_api_key" {
  description = "API key for the Nightlamp ingest endpoint above. Unset in this run, and never has a default for the same reason as steada_auth_token. Not referenced by any resource."
  type        = string
  sensitive   = true
}
