terraform {
  required_version = ">= 1.5"

  # Deliberately no `backend` block. This configuration is committed and
  # reviewed but never applied by an agent — see README.md. Adding a
  # remote backend here would be the first step toward pointing this at a
  # real AWS account/state bucket from an unattended session, which is
  # exactly what this task must not do. A human adds a backend block (or
  # passes `-backend-config`) at the point they actually run `apply`.

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}
