# No credentials, profile or account id are configured here. The AWS
# provider resolves credentials through its normal default chain (env
# vars / shared config / instance role) only at `plan`/`apply` time, which
# this task never invokes — see README.md. `terraform validate` performs
# no AWS API calls and succeeds with no credentials present at all.
provider "aws" {
  region = var.aws_region

  default_tags {
    tags = local.common_tags
  }
}

# CloudFront requires any ACM certificate it references to live in
# us-east-1, regardless of which region the rest of the stack deploys
# into (modules/compute's cloudfront_self_signed cert — see
# modules/compute/tls.tf). Declared here, at the root, and passed into
# modules/compute explicitly via that module block's `providers` argument
# — same zero-credentials-needed-for-validate rationale as the default
# provider above.
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"

  default_tags {
    tags = local.common_tags
  }
}
