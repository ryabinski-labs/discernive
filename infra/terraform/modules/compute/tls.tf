# Self-managed fallback TLS certificates. dnscove_api_domain and
# dnscove_frontend_domain (variables.tf) are unset in this run — no real,
# DNS-validated ACM certificate can exist for either the ALB or CloudFront
# without a domain a human actually controls in DNSCove. Rather than
# leaving either surface without HTTPS at all (a plaintext ALB listener
# was this module's prior CRITICAL finding — AVD-AWS-0054/CKV_AWS_378),
# this module generates a self-signed certificate and imports it into ACM
# as the default, so the module is HTTPS-only out of the box with zero
# external inputs. A human swaps either `aws_acm_certificate` for a real,
# DNS-validated one (or sets var.acm_certificate_arn for the ALB) the
# moment DNSCove is actually wired up — nothing about that swap changes
# any other resource in this module.
#
# Self-signed certs are why this module also carries the `tls` provider —
# see versions.tf.

resource "tls_private_key" "alb" {
  algorithm = "RSA"
  rsa_bits  = 2048
}

resource "tls_self_signed_cert" "alb" {
  private_key_pem = tls_private_key.alb.private_key_pem

  subject {
    common_name  = "${var.name_prefix}-api.invalid"
    organization = var.name_prefix
  }

  validity_period_hours = 8760 # 1 year
  early_renewal_hours   = 720  # 30 days

  allowed_uses = [
    "key_encipherment",
    "digital_signature",
    "server_auth",
  ]
}

# Regional ACM certificate (ALB certificates live in the region the ALB is
# in — no us-east-1 requirement, unlike CloudFront below).
resource "aws_acm_certificate" "alb_self_signed" {
  count = var.acm_certificate_arn == null ? 1 : 0

  private_key      = tls_private_key.alb.private_key_pem
  certificate_body = tls_self_signed_cert.alb.cert_pem

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-api-self-signed"
  })

  lifecycle {
    create_before_destroy = true
  }
}

locals {
  # The ALB always terminates TLS with either the operator-supplied
  # var.acm_certificate_arn or this module's self-signed fallback — never
  # neither. See alb.tf: the HTTP listener only ever redirects, it never
  # forwards, so there is no plaintext path regardless of which cert is in
  # use.
  alb_certificate_arn = var.acm_certificate_arn != null ? var.acm_certificate_arn : aws_acm_certificate.alb_self_signed[0].arn
}

# --- CloudFront's certificate must be in us-east-1 regardless of the ---
# --- region the rest of this module deploys into (aws.us_east_1 alias, ---
# --- required from the caller — see versions.tf/root main.tf). ---

resource "tls_private_key" "cloudfront" {
  algorithm = "RSA"
  rsa_bits  = 2048
}

resource "tls_self_signed_cert" "cloudfront" {
  private_key_pem = tls_private_key.cloudfront.private_key_pem

  subject {
    common_name  = local.cloudfront_alias
    organization = var.name_prefix
  }

  dns_names = [local.cloudfront_alias]

  validity_period_hours = 8760
  early_renewal_hours   = 720

  allowed_uses = [
    "key_encipherment",
    "digital_signature",
    "server_auth",
  ]
}

resource "aws_acm_certificate" "cloudfront_self_signed" {
  provider = aws.us_east_1

  private_key      = tls_private_key.cloudfront.private_key_pem
  certificate_body = tls_self_signed_cert.cloudfront.cert_pem

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-frontend-self-signed"
  })

  lifecycle {
    create_before_destroy = true
  }
}
