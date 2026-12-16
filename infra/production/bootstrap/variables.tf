variable "aws_account_id" {
  description = "Approved AWS account for the production Terraform backend."
  type        = string
  default     = "123456789012"

  validation {
    condition     = var.aws_account_id == "123456789012"
    error_message = "The production state backend is approved only for AWS account 123456789012."
  }
}

variable "aws_region" {
  description = "AWS region for the production Terraform backend."
  type        = string
  default     = "us-east-1"

  validation {
    condition     = var.aws_region == "us-east-1"
    error_message = "The production state backend is approved only in us-east-1."
  }
}

variable "state_bucket_name" {
  description = "Globally unique private S3 bucket name for production Terraform state."
  type        = string
  default     = "discernive-production-tfstate-123456789012"
}

variable "lock_table_name" {
  description = "DynamoDB table name used for Terraform state locking."
  type        = string
  default     = "discernive-production-tf-lock"
}

variable "production_state_key" {
  description = "S3 object key the parent production root uses for its state."
  type        = string
  default     = "testing-platform/production/terraform.tfstate"
}
