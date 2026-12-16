# Public Application Load Balancer in front of the API ECS service.
# Access logs go to a dedicated S3 bucket (not the CloudFront/frontend
# bucket) — same "bucket cannot usefully log to itself, and a log sink is
# not the artifact bucket" separation modules/data/s3.tf uses for the
# evidence bucket's own access-log sink. cloudfront.tf's frontend bucket
# reuses this same sink (target_prefix "frontend-bucket/") for its own S3
# server access logs, rather than standing up a third bucket.

resource "random_id" "alb_logs_bucket_suffix" {
  byte_length = 4
}

resource "aws_s3_bucket" "alb_logs" {
  #checkov:skip=CKV2_AWS_62:Event notifications are not needed — nothing consumes an S3 event off the ALB access-log sink; logs are read by CloudWatch/Athena tooling out of band, not event-driven.
  #checkov:skip=CKV_AWS_144:ALB access logs are operational exhaust with a 30-day self-expiry (see the lifecycle rule below), not data worth cross-region replication.
  #checkov:skip=CKV_AWS_145:The ELB access-log delivery service account only supports SSE-S3, never SSE-KMS, for the destination bucket — see the encryption-configuration resource's own comment below and https://docs.aws.amazon.com/elasticloadbalancing/latest/application/enable-access-logging.html. A customer-managed key here would make every log delivery fail with AccessDenied.
  bucket = "${var.name_prefix}-alb-logs-${random_id.alb_logs_bucket_suffix.hex}"

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-alb-logs"
  })
}

resource "aws_s3_bucket_public_access_block" "alb_logs" {
  bucket = aws_s3_bucket.alb_logs.id

  block_public_acls       = true
  ignore_public_acls      = true
  block_public_policy     = true
  restrict_public_buckets = true
}

# SSE-S3 (not KMS) on purpose: the ELB access-log delivery service account
# (a fixed, per-region AWS principal — see AWS's ALB access-logging docs)
# only supports SSE-S3 as a destination bucket default encryption; a
# customer-managed KMS key here would make delivery fail with AccessDenied.
# tfsec:ignore:aws-s3-encryption-customer-key
resource "aws_s3_bucket_server_side_encryption_configuration" "alb_logs" {
  bucket = aws_s3_bucket.alb_logs.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_versioning" "alb_logs" {
  bucket = aws_s3_bucket.alb_logs.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "alb_logs" {
  bucket = aws_s3_bucket.alb_logs.id

  rule {
    id     = "alb-log-expiry"
    status = "Enabled"

    filter {}

    expiration {
      days = 30
    }

    noncurrent_version_expiration {
      noncurrent_days = 30
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

# ELB access-log delivery is a fixed per-region AWS account principal
# (documented by AWS, not this account/module's own identity) — this
# statement grants exactly that account, exactly this bucket, nothing else.
# See: https://docs.aws.amazon.com/elasticloadbalancing/latest/application/enable-access-logging.html
resource "aws_s3_bucket_policy" "alb_logs" {
  bucket = aws_s3_bucket.alb_logs.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AWSLogDeliveryWrite"
        Effect = "Allow"
        Principal = {
          Service = "logdelivery.elasticloadbalancing.amazonaws.com"
        }
        Action   = "s3:PutObject"
        Resource = "${aws_s3_bucket.alb_logs.arn}/alb/AWSLogs/${data.aws_caller_identity.current.account_id}/*"
      },
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource = [
          aws_s3_bucket.alb_logs.arn,
          "${aws_s3_bucket.alb_logs.arn}/*",
        ]
        Condition = {
          Bool = {
            "aws:SecureTransport" = "false"
          }
        }
      }
    ]
  })

  depends_on = [aws_s3_bucket_public_access_block.alb_logs]
}

# This is the platform's intended public entry point (PRD §8.4) — a
# CloudFront-fronted internal ALB is not this architecture; the API is
# reached directly. WAF (aws_wafv2_web_acl_association.alb, waf.tf) is the
# actual perimeter control for this public surface, not network placement.
# tfsec:ignore:aws-elb-alb-not-public
resource "aws_lb" "api" {
  #checkov:skip=CKV_AWS_150:Ephemeral, never-applied demo infrastructure — deletion protection would block `terraform destroy` in every environment this module is actually exercised in (validate/plan only, no real ALB exists yet). A human turns this on explicitly once a real environment goes live.
  name               = "${var.name_prefix}-api"
  internal           = false
  load_balancer_type = "application"
  security_groups    = [aws_security_group.alb.id]
  subnets            = aws_subnet.public[*].id

  drop_invalid_header_fields = true
  enable_deletion_protection = false

  access_logs {
    bucket  = aws_s3_bucket.alb_logs.id
    prefix  = "alb"
    enabled = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-api-alb"
  })

  depends_on = [aws_s3_bucket_policy.alb_logs]
}

resource "aws_lb_target_group" "api" {
  #checkov:skip=CKV_AWS_378:Target-group protocol is the ALB-to-Fargate-task hop inside the private subnets (aws_security_group.api only accepts traffic from aws_security_group.alb — see network.tf), not a path exposed to the internet. The ALB itself terminates TLS (aws_lb_listener.https above); adding a second cert on every task for the internal hop is out of proportion for this milestone.
  name        = "${var.name_prefix}-api"
  port        = var.api_container_port
  protocol    = "HTTP"
  vpc_id      = aws_vpc.main.id
  target_type = "ip"

  health_check {
    path                = var.api_health_check_path
    protocol            = "HTTP"
    healthy_threshold   = 2
    unhealthy_threshold = 3
    interval            = 15
    timeout             = 5
    matcher             = "200"
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-api"
  })
}

# Fail-closed HTTP listener: it NEVER forwards a request to the target
# group — its only possible action is a 301 redirect to :443. Port 80 stays
# open (aws_vpc_security_group_ingress_rule.alb_http) purely so a plaintext
# client gets redirected rather than connection-refused; no request body or
# credential this listener receives is ever proxied to the API in
# plaintext. See CKV_AWS_2/CKV_AWS_103's suppression below for why checkov
# still flags this listener resource itself (it looks only at `protocol`,
# not at whether the listener can forward).
resource "aws_lb_listener" "http" {
  #checkov:skip=CKV_AWS_2:This listener's only action is redirect-to-HTTPS (see default_action below) — it can never forward a request to the target group in plaintext. Removing it entirely would mean a plaintext client gets connection-refused instead of redirected to HTTPS.
  #checkov:skip=CKV_AWS_103:TLS-version checks don't apply to a redirect-only HTTP listener — it never terminates TLS at all; ssl_policy is on aws_lb_listener.https below.
  load_balancer_arn = aws_lb.api.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type = "redirect"
    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }
}

# Always created — local.alb_certificate_arn (tls.tf) resolves to
# var.acm_certificate_arn when supplied, otherwise this module's
# self-signed fallback. There is no configuration of this module in which
# the ALB has no HTTPS listener.
resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.api.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = local.alb_certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }
}
