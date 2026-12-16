# A third customer-managed key, scoped to this module's own concern:
# CloudWatch Logs. Kept separate from modules/data's "data" and "secrets"
# CMKs (modules/data/kms.tf) rather than threading one of those through as a
# variable and granting the logs.<region>.amazonaws.com service principal
# on a key that module owns and whose policy this module doesn't control —
# a compute-owned log-encryption key keeps that policy change local to the
# module that actually needs it.
#
# Same pattern as modules/data/kms.tf: explicit account-root grant (Resource
# "*" on a KMS *key policy* — not an IAM identity-based policy statement,
# so this is not what AC3/this task's "no kms statement uses Resource *"
# rule targets; that rule is about the aws_iam_policy_document statements in
# iam.tf, all of which scope kms:Decrypt/GenerateDataKey* to specific key
# ARNs) plus a narrowly-scoped grant to the CloudWatch Logs service
# principal for exactly the log groups this module creates.

resource "aws_kms_key" "logs" {
  description             = "${var.name_prefix} compute CMK — CloudWatch Log group encryption (API service, runner worker, Lambda run-queue consumer)"
  deletion_window_in_days = 30
  enable_key_rotation     = true

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AccountRootFullAccess"
        Effect = "Allow"
        Principal = {
          AWS = "arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:root"
        }
        Action   = "kms:*"
        Resource = "*"
      },
      {
        Sid    = "AllowCloudWatchLogsForThisAccountAndRegion"
        Effect = "Allow"
        Principal = {
          Service = "logs.${data.aws_region.current.name}.amazonaws.com"
        }
        Action = [
          "kms:Encrypt*",
          "kms:Decrypt*",
          "kms:ReEncrypt*",
          "kms:GenerateDataKey*",
          "kms:Describe*",
        ]
        Resource = "*"
        Condition = {
          ArnLike = {
            "kms:EncryptionContext:aws:logs:arn" = "arn:${data.aws_partition.current.partition}:logs:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:log-group:${var.name_prefix}-*"
          }
        }
      }
    ]
  })

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-logs"
  })
}

resource "aws_kms_alias" "logs" {
  name          = "alias/${var.name_prefix}-logs"
  target_key_id = aws_kms_key.logs.key_id
}

# A fourth key, for the frontend S3 bucket (cloudfront.tf). Kept separate
# from "logs" above rather than reused: this key's only non-root grant is
# to the CloudFront service principal, scoped to exactly this
# distribution's ARN via aws:SourceArn — a distinct grant for a distinct
# purpose, not something to bolt onto the CloudWatch Logs key's policy.
resource "aws_kms_key" "frontend" {
  description             = "${var.name_prefix} compute CMK — frontend S3 origin bucket encryption"
  deletion_window_in_days = 30
  enable_key_rotation     = true

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AccountRootFullAccess"
        Effect = "Allow"
        Principal = {
          AWS = "arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:root"
        }
        Action   = "kms:*"
        Resource = "*"
      },
      {
        Sid    = "AllowCloudFrontServicePrincipalForThisDistribution"
        Effect = "Allow"
        Principal = {
          Service = "cloudfront.amazonaws.com"
        }
        Action = [
          "kms:Decrypt",
          "kms:GenerateDataKey*",
        ]
        Resource = "*"
        Condition = {
          StringEquals = {
            "AWS:SourceArn" = aws_cloudfront_distribution.frontend.arn
          }
        }
      }
    ]
  })

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-frontend"
  })
}

resource "aws_kms_alias" "frontend" {
  name          = "alias/${var.name_prefix}-frontend"
  target_key_id = aws_kms_key.frontend.key_id
}
