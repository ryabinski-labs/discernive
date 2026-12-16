terraform {
  required_version = ">= 1.5"

  # This root intentionally begins with Terraform's local backend: it creates
  # the S3/DynamoDB backend that the parent production root will use.
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}
