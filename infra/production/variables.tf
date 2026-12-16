variable "aws_account_id" {
  description = "Approved AWS account ID. The AWS provider rejects credentials for every other account."
  type        = string
  default     = "123456789012"

  validation {
    condition     = var.aws_account_id == "123456789012"
    error_message = "Production is approved only for AWS account 123456789012."
  }
}

variable "aws_region" {
  description = "AWS region for the production data plane."
  type        = string
  default     = "us-east-1"

  validation {
    condition     = var.aws_region == "us-east-1"
    error_message = "Production resources are approved only in us-east-1."
  }
}

variable "domain_name" {
  description = "Canonical production domain."
  type        = string
  default     = "discernive.com"

  validation {
    condition     = var.domain_name == "discernive.com"
    error_message = "Production is approved only for discernive.com."
  }
}

variable "DNSCOVE_ZONE_ID" {
  description = "Existing active DNSCove zone ID for discernive.com. This root never creates or destroys a zone."
  type        = string

  validation {
    condition     = length(trimspace(var.DNSCOVE_ZONE_ID)) > 0
    error_message = "DNSCOVE_ZONE_ID must identify the existing active discernive.com zone."
  }
}

variable "DNSCOVE_API_TOKEN" {
  description = "DNSCove zone-admin token for the existing zone. Supply only at apply time, for example TF_VAR_DNSCOVE_API_TOKEN."
  type        = string
  sensitive   = true

  validation {
    condition     = length(trimspace(var.DNSCOVE_API_TOKEN)) > 0
    error_message = "A DNSCove zone-admin token is required to upsert and publish DNS records."
  }
}

variable "dnscove_api_url" {
  description = "DNSCove control-plane base URL."
  type        = string
  default     = "https://api.dnscove.com"
}

variable "ci_runner_user_name" {
  description = "Name of the pre-existing CI runner IAM user to receive the production deployment policy. Terraform does not create this user."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9+=,.@_-]{1,64}$", var.ci_runner_user_name))
    error_message = "ci_runner_user_name must be a valid IAM user name."
  }
}

variable "evidence_retention_days" {
  description = "Retention for evidence artifacts in the shared data module."
  type        = number
  default     = 90
}

variable "frontend_bucket_name_prefix" {
  description = "Prefix for the globally unique private frontend bucket."
  type        = string
  default     = "discernive-production-frontend"
}
