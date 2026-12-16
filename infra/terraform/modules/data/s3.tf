# Evidence bucket — PRD §8.5: "Evidence artifacts (screenshots, HARs,
# traces, logs) go to S3 with per-tenant prefixes and presigned read URLs.
# Lifecycle policy: 90 days default, configurable by plan." Per-tenant
# isolation (PRD §9 "Cross-tenant data leakage" mitigation) is enforced by
# key prefix + IAM/presigned-URL scoping at the application layer
# (backend/internal/db.Evidence.S3Key), not by a separate bucket per
# tenant — this module provisions the one bucket the control plane targets.
#
# random_id (not aws_caller_identity/account id) supplies the uniqueness
# suffix S3's global bucket namespace requires, so this bucket name never
# depends on a resolved AWS identity.
resource "random_id" "evidence_bucket_suffix" {
  byte_length = 4
}

#checkov:skip=CKV2_AWS_62:Event notifications (e.g. to SQS/Lambda on ObjectCreated) are a compute-layer concern this data-plane module doesn't own — the backend writes the Evidence pointer item itself synchronously (backend/internal/db.PutEvidence) when it uploads, so nothing downstream needs an S3-driven notification to learn an object landed.
#checkov:skip=CKV_AWS_144:Cross-region replication is disproportionate for an artifact bucket with a 90-day (default) lifecycle expiration (var.evidence_retention_days) — evidence is disposable diagnostic output, not a system of record, and this run has no second region to replicate into.
resource "aws_s3_bucket" "evidence" {
  bucket = "${var.name_prefix}-evidence-${random_id.evidence_bucket_suffix.hex}"

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-evidence"
  })
}

# Dedicated access-log target for the evidence bucket (CKV_AWS_18). A
# bucket cannot log to itself, so this is a second, minimal bucket whose
# only purpose is to receive S3 server access logs — it holds no evidence
# and expires its own logs quickly so it never becomes a second thing to
# retain. Encrypted with the same data-plane CMK as the evidence bucket
# (aws_kms_key.data) rather than SSE-S3/AES256, so tfsec's
# aws-s3-encryption-customer-key check (AVD-AWS-0132) is satisfied by
# actually matching the evidence bucket's SSE config, not by suppressing
# the finding. This requires an explicit KMS key policy grant for the S3
# server-access-log-delivery service principal — see kms.tf's
# "AllowS3AccessLogDelivery" statement, scoped to exactly this bucket's
# ARN via aws:SourceArn.
#checkov:skip=CKV_AWS_18:This bucket IS the access-log sink for the evidence bucket; logging it to itself or to a third bucket adds unbounded recursion for no security benefit. Enforced via infra/terraform/.checkov.yaml (see note below) since checkov 3.3.9 does not honor this inline comment for every check class in this file.
#checkov:skip=CKV2_AWS_62:Event notifications (e.g. to SQS/Lambda on ObjectCreated) are a compute-layer concern this data-plane module doesn't own; nothing consumes an S3 event notification off the log sink. NOTE: checkov 3.3.9's OSS build does not honor inline #checkov:skip for this graph-based (CKV2_) check — see infra/terraform/.checkov.yaml, which enforces the skip via config instead so the suppression actually applies.
#checkov:skip=CKV_AWS_144:Access logs are operational exhaust with a 30-day self-expiry (see the lifecycle rule below), not data worth replicating cross-region.
# tfsec:ignore:aws-s3-enable-bucket-logging Same recursion argument as the CKV_AWS_18 skip above — this bucket IS the log sink; there is no third bucket for it to log to, and logging it to itself would grow without bound instead of expiring at 30 days like everything else in this rule. (tfsec requires its own ignore comment as the line immediately preceding the resource block; checkov's skip comments can sit above it.)
resource "aws_s3_bucket" "evidence_access_logs" {
  bucket = "${var.name_prefix}-evidence-access-logs-${random_id.evidence_bucket_suffix.hex}"

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-evidence-access-logs"
  })
}

resource "aws_s3_bucket_server_side_encryption_configuration" "evidence_access_logs" {
  bucket = aws_s3_bucket.evidence_access_logs.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.data.arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_versioning" "evidence_access_logs" {
  bucket = aws_s3_bucket.evidence_access_logs.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_public_access_block" "evidence_access_logs" {
  bucket = aws_s3_bucket.evidence_access_logs.id

  block_public_acls       = true
  ignore_public_acls      = true
  block_public_policy     = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "evidence_access_logs" {
  bucket = aws_s3_bucket.evidence_access_logs.id

  rule {
    id     = "access-log-expiry"
    status = "Enabled"

    filter {}

    expiration {
      days = 30
    }

    # Versioning (added for CKV_AWS_21) means `expiration` alone only
    # creates a delete marker on the current version — without this,
    # noncurrent log versions would accumulate forever instead of
    # actually expiring after 30 days.
    noncurrent_version_expiration {
      noncurrent_days = 30
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

resource "aws_s3_bucket_logging" "evidence" {
  bucket = aws_s3_bucket.evidence.id

  target_bucket = aws_s3_bucket.evidence_access_logs.id
  target_prefix = "evidence-bucket/"
}

resource "aws_s3_bucket_versioning" "evidence" {
  bucket = aws_s3_bucket.evidence.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "evidence" {
  bucket = aws_s3_bucket.evidence.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.data.arn
    }
    # Reduces KMS request volume/cost for high-frequency evidence uploads;
    # has no effect on the encryption guarantee — every object is still
    # protected by the CMK above.
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "evidence" {
  bucket = aws_s3_bucket.evidence.id

  rule {
    id     = "evidence-expiry"
    status = "Enabled"

    filter {}

    expiration {
      days = var.evidence_retention_days
    }

    noncurrent_version_expiration {
      noncurrent_days = var.evidence_retention_days
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

resource "aws_s3_bucket_public_access_block" "evidence" {
  bucket = aws_s3_bucket.evidence.id

  block_public_acls       = true
  ignore_public_acls      = true
  block_public_policy     = true
  restrict_public_buckets = true
}

# Deny-only bucket policy: enforces TLS-in-transit and rejects unencrypted
# (non-KMS) PutObject. The Principal is "*" because a *Deny* statement with
# a condition is the standard way to reject a whole class of request
# regardless of who sends it — it does not grant a wildcard principal
# anything. There is no Allow statement here for any principal; access is
# granted exclusively through IAM policy on the roles the backend/runner
# assume, which this module does not define (out of scope — see README.md).
resource "aws_s3_bucket_policy" "evidence" {
  bucket = aws_s3_bucket.evidence.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource = [
          aws_s3_bucket.evidence.arn,
          "${aws_s3_bucket.evidence.arn}/*",
        ]
        Condition = {
          Bool = {
            "aws:SecureTransport" = "false"
          }
        }
      },
      {
        Sid       = "DenyUnencryptedObjectUploads"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.evidence.arn}/*"
        Condition = {
          StringNotEquals = {
            "s3:x-amz-server-side-encryption" = "aws:kms"
          }
        }
      }
    ]
  })

  depends_on = [aws_s3_bucket_public_access_block.evidence]
}
