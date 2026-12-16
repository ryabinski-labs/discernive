variable "aws_region" {
  description = "AWS region the data plane is provisioned in. No default account or region is implied by this value being set — it only shapes what a future `plan`/`apply` would target."
  type        = string
  default     = "us-east-1"
}

variable "name_prefix" {
  description = "Prefix applied to every resource this configuration creates, e.g. \"testing-platform-staging\"."
  type        = string
  default     = "testing-platform"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,40}$", var.name_prefix))
    error_message = "name_prefix must be lowercase alphanumeric/hyphen, 2-41 chars, starting with a letter."
  }
}

variable "environment" {
  description = "Deployment environment tag (e.g. \"staging\", \"production\")."
  type        = string
  default     = "staging"
}

variable "evidence_retention_days" {
  description = "S3 lifecycle expiration for run evidence artifacts. PRD §8.5: 90 days default, configurable by plan."
  type        = number
  default     = 90
}

variable "ses_domain" {
  description = "Domain to create an SES domain identity for. See modules/data/variables.tf's ses_domain doc comment — declaring this creates no real verification request from `validate`/`plan`, and this task never runs `apply`."
  type        = string
  default     = "notifications.example.invalid"
}

variable "log_retention_days" {
  description = "Retention period (days) for every CloudWatch log group modules/compute creates. See modules/compute/variables.tf's log_retention_days for the accepted values."
  type        = number
  default     = 365
}

# ---------------------------------------------------------------------------
# DNSCove, Steada and Nightlamp — declared at the root and passed straight
# through to modules/compute, which does not reference any of them in a
# resource. See modules/compute/variables.tf's file-level comment above
# these same seven variables for the full rationale: no default is a
# deliberate signal that the integration is unset in this run, not an
# oversight, and `terraform validate`/`fmt` (this task's verification loop)
# never need a value for a variable without a default.
# ---------------------------------------------------------------------------

variable "dnscove_zone_id" {
  description = "DNSCove hosted zone ID for the platform's domain. Unset in this run — see modules/compute/variables.tf's dnscove_zone_id."
  type        = string
}

variable "dnscove_api_domain" {
  description = "Domain name the API ALB would be reachable at once DNSCove is wired up. Unset in this run — see modules/compute/variables.tf's dnscove_api_domain."
  type        = string
}

variable "dnscove_frontend_domain" {
  description = "Domain name the frontend CloudFront distribution would serve once DNSCove is wired up. Unset in this run — see modules/compute/variables.tf's dnscove_frontend_domain."
  type        = string
}

variable "steada_endpoint" {
  description = "Connection endpoint for Steada (managed Redis). Unset in this run — see modules/compute/variables.tf's steada_endpoint and docs/adr/0006-in-process-sse-fanout.md."
  type        = string
}

variable "steada_auth_token" {
  description = "Auth token for the Steada endpoint above. Unset in this run, never defaulted — see modules/compute/variables.tf's steada_auth_token."
  type        = string
  sensitive   = true
}

variable "nightlamp_ingest_endpoint" {
  description = "Ingest endpoint URL for Nightlamp (observability/APM). Unset in this run — see modules/compute/variables.tf's nightlamp_ingest_endpoint."
  type        = string
}

variable "nightlamp_api_key" {
  description = "API key for the Nightlamp ingest endpoint above. Unset in this run, never defaulted — see modules/compute/variables.tf's nightlamp_api_key."
  type        = string
  sensitive   = true
}
