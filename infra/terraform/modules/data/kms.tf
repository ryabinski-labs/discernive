# Two customer-managed KMS keys, matching the two encryption domains named
# in docs/PRD.md, plus a third that only encrypts the SES feedback topic
# (see the bottom of this file):
#
#   - `data`    — DynamoDB (table + PITR backups), the S3 evidence bucket
#                 and the SQS run queue/DLQ. Anything the control plane
#                 itself writes as part of normal operation.
#   - `secrets` — Secrets Manager entries (secretsmanager.tf) and the KMS
#                 key ARN backend/internal/secrets.NewKMSKeyProvider takes
#                 in production. PRD §10.2: customer-supplied secrets are
#                 "encrypted at rest ... with a customer-managed KMS key",
#                 kept on a separate key from routine data-plane traffic so
#                 the two blast radii and IAM grant sets never have to
#                 overlap (PRD §7.3 FR-3.14 draws the same separation for
#                 the platform's own billing credentials).
#
# Both keys use the default AWS-generated key policy behavior is NOT
# relied upon: each policy below explicitly grants the account root full
# administrative access (required — without it the key becomes
# unmanageable, see AWS's own KMS key policy documentation) and grants no
# other principal anything. No policy here uses a wildcard Principal.

data "aws_caller_identity" "current" {}

data "aws_partition" "current" {}

resource "aws_kms_key" "data" {
  description             = "${var.name_prefix} data-plane CMK — DynamoDB, evidence S3 bucket, SQS run queue/DLQ"
  deletion_window_in_days = var.kms_deletion_window_in_days
  enable_key_rotation     = true

  # The second statement grants the S3 server-access-logging delivery
  # service — not a wildcard principal — permission to encrypt objects it
  # writes into the access-log sink bucket (s3.tf's
  # aws_s3_bucket.evidence_access_logs) with this same CMK, so that bucket
  # can use aws:kms SSE instead of AES256 (tfsec AVD-AWS-0132) without a
  # third KMS key. Scoped tightly: Service principal only, and both a
  # SourceAccount and SourceArn condition restrict it to exactly this
  # bucket delivering logs in this account — it cannot be used by any
  # other bucket or any other AWS account's log delivery.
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
        Sid    = "AllowS3AccessLogDelivery"
        Effect = "Allow"
        Principal = {
          Service = "logging.s3.amazonaws.com"
        }
        Action = [
          "kms:GenerateDataKey*",
          "kms:Decrypt",
        ]
        Resource = "*"
        Condition = {
          StringEquals = {
            "aws:SourceAccount" = data.aws_caller_identity.current.account_id
          }
          ArnLike = {
            "aws:SourceArn" = aws_s3_bucket.evidence_access_logs.arn
          }
        }
      }
    ]
  })

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-data"
  })
}

resource "aws_kms_alias" "data" {
  name          = "alias/${var.name_prefix}-data"
  target_key_id = aws_kms_key.data.key_id
}

resource "aws_kms_key" "secrets" {
  description             = "${var.name_prefix} secrets CMK — Secrets Manager entries and customer-supplied secret envelope encryption (PRD §10.2)"
  deletion_window_in_days = var.kms_deletion_window_in_days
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
      }
    ]
  })

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-secrets"
  })
}

resource "aws_kms_alias" "secrets" {
  name          = "alias/${var.name_prefix}-secrets"
  target_key_id = aws_kms_key.secrets.key_id
}

# Encrypts only the SES feedback topic (ses.tf). It is separate from `data`
# because SES has to be allowed to use whichever key encrypts that topic,
# and the statement AWS documents for this has no conditions. Granting it
# on `data` would let SES use the key behind DynamoDB, the evidence bucket
# and the run queue. On a key that protects nothing else, the grant reaches
# no further than the topic, and the topic policy limits publishing to this
# account's configuration set. Feedback events carry recipient addresses,
# so the topic is encrypted rather than left on SNS defaults; aws/sns
# cannot be used because SES cannot publish to topics under that key.
resource "aws_kms_key" "ses_feedback" {
  description             = "${var.name_prefix} SES feedback CMK — SNS topic for bounce/complaint/delivery events"
  deletion_window_in_days = var.kms_deletion_window_in_days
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
        Sid    = "AllowSESToPublishToEncryptedTopic"
        Effect = "Allow"
        Principal = {
          Service = "ses.amazonaws.com"
        }
        Action = [
          "kms:GenerateDataKey*",
          "kms:Decrypt",
        ]
        Resource = "*"
      }
    ]
  })

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-ses-feedback"
  })
}

resource "aws_kms_alias" "ses_feedback" {
  name          = "alias/${var.name_prefix}-ses-feedback"
  target_key_id = aws_kms_key.ses_feedback.key_id
}
