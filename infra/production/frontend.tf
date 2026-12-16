resource "random_id" "frontend_bucket_suffix" {
  byte_length = 4
}

resource "aws_s3_bucket" "frontend" {
  bucket = "${var.frontend_bucket_name_prefix}-${random_id.frontend_bucket_suffix.hex}"

  tags = merge(local.common_tags, {
    Name = "${local.name_prefix}-frontend"
  })
}

resource "aws_s3_bucket_public_access_block" "frontend" {
  bucket = aws_s3_bucket.frontend.id

  block_public_acls       = true
  ignore_public_acls      = true
  block_public_policy     = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "frontend" {
  bucket = aws_s3_bucket.frontend.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_versioning" "frontend" {
  bucket = aws_s3_bucket.frontend.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "frontend" {
  bucket = aws_s3_bucket.frontend.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_cloudfront_origin_access_control" "frontend" {
  name                              = "${local.name_prefix}-frontend"
  description                       = "CloudFront-only access to the private Discernive frontend bucket"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_acm_certificate" "frontend" {
  provider          = aws.us_east_1
  domain_name       = local.frontend_domain
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

data "aws_cloudfront_response_headers_policy" "managed_security" {
  name = "Managed-SecurityHeadersPolicy"
}

# The account's custom response-header-policy quota is shared by other sites.
# Use AWS's managed policy for the standard headers and add this app's CSP at
# viewer response time without consuming another custom-policy slot.
#
# img-src is our own origins only, never a blanket `https:`. Findings carry
# model-authored strings, and the model reads an untrusted repository, so a
# blanket https: turns any string the model can place in an image position
# into an outbound request from an operator's authenticated browser. The
# console renders those refs as inert text (FindingDetailPage.vue), and this
# is the second control so a future template that forgets is not a beacon.
# Evidence images, when those kinds land, are served by our own API.
# font-src is not redundant with default-src. Vite inlines any asset under its
# 4 KB assetsInlineLimit as a data: URI, and the build does exactly that to at
# least one @font-face (the 2 KB JetBrains Mono Cyrillic-Extended subset).
# default-src 'self' does not permit data:, so that face was blocked on every
# page load in production, and only in production — this header comes from a
# CloudFront function, so it exists in no local, dev or preview environment.
#
# Which subset gets inlined is decided by a byte-size threshold, not by anyone's
# intent. The day a latin subset of Archivo or Public Sans falls under 4 KB, the
# primary typeface would fail the same way and nothing would have caught it.
# tests/frontend_csp_permits_bundle.bats checks the built bundle against this
# value rather than trusting it.
#
# This explanation lives out here, in HCL, and not inside the heredoc below.
# The heredoc is the function's JavaScript source and terraform passes it
# through literally, so `#` lines in there are not comments — they are a syntax
# error at the edge. That exact mistake published a function that threw on every
# response and took app.discernive.com to 503 until it was reverted. Nothing in
# `terraform plan` can catch it, because the code is a valid HCL string either
# way. Keep the heredoc to the smallest possible amount of JavaScript.
resource "aws_cloudfront_function" "frontend_csp" {
  name    = "${local.name_prefix}-frontend-csp"
  runtime = "cloudfront-js-2.0"
  comment = "CSP for app.discernive.com"
  publish = true
  code    = <<-EOT
    function handler(event) {
      var response = event.response;
      response.headers['content-security-policy'] = {
        value: "default-src 'self'; connect-src 'self' https://${local.api_domain}; img-src 'self' data: https://${local.api_domain}; font-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'; upgrade-insecure-requests"
      };
      return response;
    }
  EOT
}

resource "aws_cloudfront_distribution" "frontend" {
  enabled             = true
  is_ipv6_enabled     = true
  comment             = "Discernive production frontend"
  default_root_object = "index.html"
  aliases             = [local.frontend_domain]
  price_class         = "PriceClass_All"
  http_version        = "http2and3"

  origin {
    domain_name              = aws_s3_bucket.frontend.bucket_regional_domain_name
    origin_id                = "private-frontend-s3"
    origin_access_control_id = aws_cloudfront_origin_access_control.frontend.id
  }

  default_cache_behavior {
    allowed_methods            = ["GET", "HEAD", "OPTIONS"]
    cached_methods             = ["GET", "HEAD"]
    target_origin_id           = "private-frontend-s3"
    viewer_protocol_policy     = "redirect-to-https"
    compress                   = true
    response_headers_policy_id = data.aws_cloudfront_response_headers_policy.managed_security.id

    function_association {
      event_type   = "viewer-response"
      function_arn = aws_cloudfront_function.frontend_csp.arn
    }

    forwarded_values {
      query_string = false

      cookies {
        forward = "none"
      }
    }
  }

  # S3 returns AccessDenied for a missing SPA route because its origin is
  # private. Map both that result and a true 404 back to the SPA entrypoint.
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

  viewer_certificate {
    acm_certificate_arn            = aws_acm_certificate_validation.frontend.certificate_arn
    ssl_support_method             = "sni-only"
    minimum_protocol_version       = "TLSv1.2_2021"
    cloudfront_default_certificate = false
  }
}

resource "aws_s3_bucket_policy" "frontend" {
  bucket = aws_s3_bucket.frontend.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AllowCloudFrontReadOnly"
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
      },
    ]
  })

  depends_on = [aws_s3_bucket_public_access_block.frontend]
}
