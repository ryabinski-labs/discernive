terraform {
  required_version = ">= 1.5"

  # Backend settings are intentionally supplied at init time. The backend
  # itself must exist before this root is initialized for a real deployment.
  backend "s3" {}

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
    null = {
      source  = "hashicorp/null"
      version = "~> 3.2"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}
