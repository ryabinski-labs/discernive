variable "name_prefix" {
  description = <<-EOT
    Prefix applied to every resource name/tag in this module, e.g.
    "testing-platform-staging". Keep it short — DynamoDB, S3 and SQS all
    impose name-length limits that a long prefix eats into.
  EOT
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,40}$", var.name_prefix))
    error_message = "name_prefix must be lowercase alphanumeric/hyphen, 2-41 chars, starting with a letter (S3 bucket naming is the tightest constraint)."
  }
}

variable "evidence_retention_days" {
  description = "S3 lifecycle expiration for run evidence artifacts (screenshots, HARs, traces, logs). PRD §8.5: 90 days default, configurable by plan."
  type        = number
  default     = 90

  validation {
    condition     = var.evidence_retention_days >= 1
    error_message = "evidence_retention_days must be at least 1."
  }
}

variable "sqs_max_receive_count" {
  description = "Number of deliveries a run-queue message gets before SQS redrives it to the dead-letter queue."
  type        = number
  default     = 5

  validation {
    condition     = var.sqs_max_receive_count >= 1
    error_message = "sqs_max_receive_count must be at least 1."
  }
}

variable "sqs_visibility_timeout_seconds" {
  description = "Visibility timeout for the run queue. Should exceed the longest expected single-message processing time (a full runner phase pipeline invocation)."
  type        = number
  default     = 900 # 15 minutes
}

variable "sqs_message_retention_seconds" {
  description = "How long an unconsumed message survives in the run queue / DLQ before SQS drops it."
  type        = number
  default     = 1209600 # 14 days — SQS's own maximum
}

variable "ses_domain" {
  description = <<-EOT
    Domain to create an SES domain identity for (transactional email:
    magic links, run notifications). A placeholder value is fine —
    declaring the resource here does not send any verification request or
    register anything with a real registrar/DNS provider unless a human
    runs `terraform apply` against real credentials, which this task never
    does. See README.md.
  EOT
  type        = string
  default     = "notifications.example.invalid"
}

variable "kms_deletion_window_in_days" {
  description = "Waiting period before a deleted KMS key is actually destroyed. AWS minimum is 7, maximum 30."
  type        = number
  default     = 30

  validation {
    condition     = var.kms_deletion_window_in_days >= 7 && var.kms_deletion_window_in_days <= 30
    error_message = "kms_deletion_window_in_days must be between 7 and 30."
  }
}

variable "secrets_recovery_window_in_days" {
  description = "Waiting period before a deleted Secrets Manager secret is actually purged. 0 (immediate, irreversible) is refused here on purpose — see secretsmanager.tf."
  type        = number
  default     = 30

  validation {
    condition     = var.secrets_recovery_window_in_days >= 7
    error_message = "secrets_recovery_window_in_days must be at least 7 — 0 would allow immediate, irreversible loss of a platform credential."
  }
}

variable "tags" {
  description = "Tags merged onto every resource this module creates."
  type        = map(string)
  default     = {}
}
