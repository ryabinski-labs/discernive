terraform {
  required_version = ">= 1.5"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
      # cloudfront_self_signed (tls.tf) must be created in us-east-1
      # regardless of the region the rest of this module deploys into —
      # CloudFront requires any ACM certificate it uses to live there. The
      # caller (root main.tf) must pass both the default aws provider and
      # an aws.us_east_1-aliased one explicitly via this module's
      # `providers` argument.
      configuration_aliases = [aws.us_east_1]
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.4"
    }
    tls = {
      source  = "hashicorp/tls"
      version = "~> 4.0"
    }
  }
}
