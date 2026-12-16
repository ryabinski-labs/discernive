# Fresh data sources for this module — modules/data declares the same ones
# for its own KMS key policies; each module resolves them independently
# rather than threading them through as variables, matching that module's
# own pattern (see modules/data/kms.tf).

data "aws_caller_identity" "current" {}

data "aws_partition" "current" {}

data "aws_region" "current" {}

data "aws_availability_zones" "available" {
  state = "available"
}
