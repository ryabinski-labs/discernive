# Frontend hosting: a private S3 bucket, reachable only through CloudFront
# via an Origin Access Control (OAC) — never directly, never publicly. This
# is the Vue 3 + Vite pre-render build's origin (frontend/, see
# docs/CONVENTIONS.md "pre-render public routes only").

locals {
  # A synthetic placeholder alias, not dnscove_frontend_domain (which stays
  # unwired/unreferenced per this run — see variables.tf). Needed so this
  # distribution can use a real (self-signed) ACM certificate with a
  # configurable minimum_protocol_version instead of
  # cloudfront_default_certificate's fixed, non-configurable TLS policy —
  # see tls.tf. A human replaces this with the real domain (and a real,
  # DNS-validated certificate) the moment DNSCove is wired up; nothing else
  # in this module changes when they do.
  cloudfront_alias = "frontend.${var.name_prefix}.invalid"
}

resource "random_id" "frontend_bucket_suffix" {
  byte_length = 4
}

resource "aws_s3_bucket" "frontend" {
  #checkov:skip=CKV2_AWS_62:Event notifications are a compute-layer concern the deploy pipeline (out of scope here) doesn't need — a frontend deploy uploads a full build then invalidates the CloudFront cache itself; nothing needs to react to individual ObjectCreated events.
  #checkov:skip=CKV_AWS_144:A static-asset origin rebuilt and redeployed from source on every release is not a system of record — cross-region replication is disproportionate.
  bucket = "${var.name_prefix}-frontend-${random_id.frontend_bucket_suffix.hex}"

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-frontend"
  })
}

# All four public-access-block settings true, and no bucket policy statement
# below ever grants a public principal anything — see the Allow statement's
# comment.
resource "aws_s3_bucket_public_access_block" "frontend" {
  bucket = aws_s3_bucket.frontend.id

  block_public_acls       = true
  ignore_public_acls      = true
  block_public_policy     = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "frontend" {
  bucket = aws_s3_bucket.frontend.id

  versioning_configuration {
    status = "Enabled"
  }
}

# Customer-managed KMS (kms.tf's dedicated "frontend" key), whose policy
# grants the cloudfront.amazonaws.com service principal decrypt access
# scoped to exactly this distribution's ARN — so the OAC path
# (aws_s3_bucket_policy.frontend below) keeps working with a CMK, unlike
# the ALB access-log bucket (alb.tf), where AWS's own ELB log-delivery
# service account only ever supports SSE-S3.
resource "aws_s3_bucket_server_side_encryption_configuration" "frontend" {
  bucket = aws_s3_bucket.frontend.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.frontend.arn
    }
    bucket_key_enabled = true
  }
}

# Every prior deploy's build stays as a noncurrent S3 object version once
# versioning (above) is enabled — this expires those after 30 days rather
# than retaining every historical frontend build forever, and cleans up any
# multipart upload a deploy pipeline abandoned mid-way.
resource "aws_s3_bucket_lifecycle_configuration" "frontend" {
  bucket = aws_s3_bucket.frontend.id

  rule {
    id     = "frontend-noncurrent-version-expiry"
    status = "Enabled"

    filter {}

    noncurrent_version_expiration {
      noncurrent_days = 30
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

resource "aws_s3_bucket_logging" "frontend" {
  bucket = aws_s3_bucket.frontend.id

  target_bucket = aws_s3_bucket.alb_logs.id
  target_prefix = "frontend-bucket/"
}

resource "aws_cloudfront_origin_access_control" "frontend" {
  name                              = "${var.name_prefix}-frontend"
  description                       = "OAC for the private frontend S3 origin — CloudFront signs every request to S3; the bucket has no other path in."
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# CKV2_AWS_32: every response CloudFront serves carries a baseline set of
# browser security headers, not just whatever the S3 origin happens to
# send (S3 sends none of these). override = true so a future origin-level
# header (there is none today) can never silently weaken this baseline.
resource "aws_cloudfront_response_headers_policy" "frontend" {
  name    = "${var.name_prefix}-frontend-security-headers"
  comment = "Baseline browser security headers for the frontend SPA — HSTS, no-sniff, deny-framing, referrer, XSS filter."

  security_headers_config {
    content_type_options {
      override = true
    }

    frame_options {
      frame_option = "DENY"
      override     = true
    }

    referrer_policy {
      referrer_policy = "strict-origin-when-cross-origin"
      override        = true
    }

    strict_transport_security {
      access_control_max_age_sec = 63072000 # 2 years
      include_subdomains         = true
      preload                    = true
      override                   = true
    }

    xss_protection {
      protection = true
      mode_block = true
      override   = true
    }
  }
}

# CKV_AWS_86 (classic standard access logging) and CKV_AWS_310 (origin
# failover) are deliberately not addressed here:
#   - CloudFront's classic `logging_config` delivers via an ACL grant to a
#     fixed AWS canonical user, which needs the target bucket to allow
#     ACLs (Object Ownership != BucketOwnerEnforced) — this module keeps
#     every bucket at BucketOwnerEnforced (ACLs disabled) on purpose, the
#     same posture modules/data uses throughout. CloudFront's newer
#     account-level "standard logging v2" (delivery to S3 or CloudWatch
#     Logs without an ACL grant) is the right follow-up once this module
#     is actually applied to a live account.
#   - A second origin/origin group for failover is follow-on hardening
#     once this module protects real traffic — out of proportion for the
#     M0/M1 compute skeleton this task builds. WAF (CKV_AWS_68/
#     CKV2_AWS_32/CKV2_AWS_47/CKV2_AWS_76) is NOT suppressed — see
#     aws_wafv2_web_acl.cloudfront (waf.tf, now three managed rule groups
#     including AWSManagedRulesAnonymousIpList) and web_acl_id below; a
#     response-headers policy (also CKV2_AWS_32) is attached below via
#     response_headers_policy_id, and geo_restriction (CKV_AWS_374) is a
#     deliberate "none": this is a public, globally-available product with
#     no jurisdictional access requirement to enforce.
resource "aws_cloudfront_distribution" "frontend" {
  #checkov:skip=CKV_AWS_86:Classic logging_config needs an ACL grant this module's BucketOwnerEnforced posture (see comment above) deliberately doesn't allow — see comment above for the follow-up (standard logging v2).
  #checkov:skip=CKV_AWS_310:No second origin/origin group for failover in this run — a single S3 origin is proportionate for a pre-rendered static frontend at this milestone.
  #checkov:skip=CKV_AWS_374:Deliberate "none" geo restriction — a public, globally-available product with no jurisdictional access requirement to enforce in this run.
  enabled             = true
  is_ipv6_enabled     = true
  default_root_object = "index.html"
  price_class         = var.cloudfront_price_class
  http_version        = "http2and3"
  aliases             = [local.cloudfront_alias]
  web_acl_id          = aws_wafv2_web_acl.cloudfront.arn

  origin {
    domain_name              = aws_s3_bucket.frontend.bucket_regional_domain_name
    origin_id                = "frontend-s3"
    origin_access_control_id = aws_cloudfront_origin_access_control.frontend.id
  }

  default_cache_behavior {
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    target_origin_id           = "frontend-s3"
    viewer_protocol_policy     = "redirect-to-https"
    compress                   = true
    response_headers_policy_id = aws_cloudfront_response_headers_policy.frontend.id

    forwarded_values {
      query_string = false

      cookies {
        forward = "none"
      }
    }
  }

  # Vue Router's history mode means every deep-link path (e.g. /projects/1)
  # is not a real S3 key — S3 answers those with 403/404, and both are
  # rewritten to /index.html so the SPA router takes over client-side.
  # error_caching_min_ttl 0 so a fix ships immediately rather than being
  # cached at the edge for the default 300s minimum.
  custom_error_response {
    error_code            = 403
    response_code         = 200
    response_page_path    = "/index.html"
    error_caching_min_ttl = 0
  }

  custom_error_response {
    error_code            = 404
    response_code         = 200
    response_page_path    = "/index.html"
    error_caching_min_ttl = 0
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  # A real (self-signed, tls.tf) ACM certificate in us-east-1 rather than
  # cloudfront_default_certificate: the default cert forces a fixed,
  # non-configurable legacy TLS policy that Terraform's own provider
  # refuses to pair with an explicit minimum_protocol_version. Using a real
  # certificate — even a self-signed one, since dnscove_frontend_domain is
  # unset in this run — lets this distribution actually enforce
  # TLSv1.2_2021 rather than whatever CloudFront's default happens to be.
  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate.cloudfront_self_signed.arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-frontend"
  })
}

# Deny-only policy plus exactly one Allow, scoped to the CloudFront service
# principal and conditioned on this distribution's own ARN via
# AWS:SourceArn — not a public grant. No statement here has Principal "*"
# with an Allow effect; the bucket's public-access-block settings above are
# all still true regardless.
resource "aws_s3_bucket_policy" "frontend" {
  bucket = aws_s3_bucket.frontend.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AllowCloudFrontServicePrincipalReadOnly"
        Effect = "Allow"
        Principal = {
          Service = "cloudfront.amazonaws.com"
        }
        Action   = "s3:GetObject"
        Resource = "${aws_s3_bucket.frontend.arn}/*"
        Condition = {
          StringEquals = {
            "AWS:SourceArn" = aws_cloudfront_distribution.frontend.arn
          }
        }
      },
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource = [
          aws_s3_bucket.frontend.arn,
          "${aws_s3_bucket.frontend.arn}/*",
        ]
        Condition = {
          Bool = {
            "aws:SecureTransport" = "false"
          }
        }
      }
    ]
  })

  depends_on = [aws_s3_bucket_public_access_block.frontend]
}
