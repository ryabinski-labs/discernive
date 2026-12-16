# DNSCove has no first-class Terraform provider. These null resources use the
# documented rrsets UPSERT endpoint only; they never create, adopt, delete, or
# destroy the existing zone. DNSCove requires a separate publish after writes.
# The token is passed to curl as an environment variable, not interpolated into
# a command or trigger, so it is neither logged in the command nor stored with
# resource identity in Terraform state.
locals {
  frontend_acm_validation = one(aws_acm_certificate.frontend.domain_validation_options)
}

resource "null_resource" "dnscove_acm_validation" {
  triggers = {
    zone_id = var.DNSCOVE_ZONE_ID
    name    = local.frontend_acm_validation.resource_record_name
    type    = local.frontend_acm_validation.resource_record_type
    records = local.frontend_acm_validation.resource_record_value
    ttl     = tostring(local.dns_record_ttl)
    api_url = var.dnscove_api_url
  }

  provisioner "local-exec" {
    command = <<-EOT
      curl --fail --silent --show-error -X POST "$DNSCOVE_API_URL/api/zones/${self.triggers.zone_id}/rrsets" \
        -H "Authorization: Bearer $DNSCOVE_API_TOKEN" \
        -H "Content-Type: application/json" \
        --data @- <<'JSON'
      ${jsonencode({
    action  = "UPSERT"
    name    = self.triggers.name
    type    = self.triggers.type
    ttl     = tonumber(self.triggers.ttl)
    records = [self.triggers.records]
})}
      JSON
    EOT
environment = {
  DNSCOVE_API_TOKEN = var.DNSCOVE_API_TOKEN
  DNSCOVE_API_URL   = var.dnscove_api_url
}
}
}

# Publish ACM's validation CNAME before asking ACM to wait for DNS validation.
resource "null_resource" "dnscove_publish_acm_validation" {
  triggers = {
    record_id = null_resource.dnscove_acm_validation.id
    zone_id   = var.DNSCOVE_ZONE_ID
    api_url   = var.dnscove_api_url
  }

  provisioner "local-exec" {
    command = "curl --fail --silent --show-error -X POST \"$DNSCOVE_API_URL/api/publish\" -H \"Authorization: Bearer $DNSCOVE_API_TOKEN\""
    environment = {
      DNSCOVE_API_TOKEN = var.DNSCOVE_API_TOKEN
      DNSCOVE_API_URL   = var.dnscove_api_url
    }
  }
}

resource "aws_acm_certificate_validation" "frontend" {
  provider                = aws.us_east_1
  certificate_arn         = aws_acm_certificate.frontend.arn
  validation_record_fqdns = [local.frontend_acm_validation.resource_record_name]

  depends_on = [null_resource.dnscove_publish_acm_validation]
}

resource "null_resource" "dnscove_ses_domain_identity" {
  triggers = {
    zone_id = var.DNSCOVE_ZONE_ID
    name    = "_amazonses.${var.domain_name}."
    type    = "TXT"
    records = module.data.ses_domain_verification_token
    ttl     = tostring(local.dns_record_ttl)
    api_url = var.dnscove_api_url
  }

  provisioner "local-exec" {
    command = <<-EOT
      curl --fail --silent --show-error -X POST "$DNSCOVE_API_URL/api/zones/${self.triggers.zone_id}/rrsets" \
        -H "Authorization: Bearer $DNSCOVE_API_TOKEN" \
        -H "Content-Type: application/json" \
        --data @- <<'JSON'
      ${jsonencode({
    action  = "UPSERT"
    name    = self.triggers.name
    type    = self.triggers.type
    ttl     = tonumber(self.triggers.ttl)
    records = [self.triggers.records]
})}
      JSON
    EOT
environment = {
  DNSCOVE_API_TOKEN = var.DNSCOVE_API_TOKEN
  DNSCOVE_API_URL   = var.dnscove_api_url
}
}
}

resource "null_resource" "dnscove_ses_dkim" {
  triggers = {
    zone_id = var.DNSCOVE_ZONE_ID
    tokens  = join(",", module.data.ses_dkim_tokens)
    ttl     = tostring(local.dns_record_ttl)
    api_url = var.dnscove_api_url
  }

  provisioner "local-exec" {
    command = <<-EOT
      payloads='${jsonencode([
    for token in module.data.ses_dkim_tokens : {
      action  = "UPSERT"
      name    = "${token}._domainkey.${var.domain_name}."
      type    = "CNAME"
      ttl     = local.dns_record_ttl
      records = ["${token}.dkim.amazonses.com."]
    }
])}'
      printf '%s' "$payloads" | jq -c '.[]' | while IFS= read -r payload; do
        curl --fail --silent --show-error --retry 5 --retry-all-errors --retry-delay 2 \
          -X POST "$DNSCOVE_API_URL/api/zones/${self.triggers.zone_id}/rrsets" \
          -H "Authorization: Bearer $DNSCOVE_API_TOKEN" \
          -H "Content-Type: application/json" \
          --data "$payload"
      done
    EOT
environment = {
  DNSCOVE_API_TOKEN = var.DNSCOVE_API_TOKEN
  DNSCOVE_API_URL   = var.dnscove_api_url
}
}
}

# SES signs mail with discernive.com. Start in monitoring mode so aligned DKIM
# passes DMARC without quarantining any other senders before they are audited.
resource "null_resource" "dnscove_dmarc" {
  triggers = {
    zone_id = var.DNSCOVE_ZONE_ID
    name    = "_dmarc.${var.domain_name}."
    type    = "TXT"
    records = "v=DMARC1; p=none; adkim=r; aspf=r"
    ttl     = tostring(local.dns_record_ttl)
    api_url = var.dnscove_api_url
  }

  provisioner "local-exec" {
    command = <<-EOT
      curl --fail --silent --show-error -X POST "$DNSCOVE_API_URL/api/zones/${self.triggers.zone_id}/rrsets" \
        -H "Authorization: Bearer $DNSCOVE_API_TOKEN" \
        -H "Content-Type: application/json" \
        --data @- <<'JSON'
      ${jsonencode({
    action  = "UPSERT"
    name    = self.triggers.name
    type    = self.triggers.type
    ttl     = tonumber(self.triggers.ttl)
    records = [self.triggers.records]
})}
      JSON
    EOT
environment = {
  DNSCOVE_API_TOKEN = var.DNSCOVE_API_TOKEN
  DNSCOVE_API_URL   = var.dnscove_api_url
}
}
}

resource "null_resource" "dnscove_frontend_alias" {
  triggers = {
    zone_id = var.DNSCOVE_ZONE_ID
    name    = "${local.frontend_domain}."
    type    = "ALIAS"
    records = "${aws_cloudfront_distribution.frontend.domain_name}."
    ttl     = tostring(local.dns_record_ttl)
    api_url = var.dnscove_api_url
  }

  provisioner "local-exec" {
    command = <<-EOT
      curl --fail --silent --show-error -X POST "$DNSCOVE_API_URL/api/zones/${self.triggers.zone_id}/rrsets" \
        -H "Authorization: Bearer $DNSCOVE_API_TOKEN" \
        -H "Content-Type: application/json" \
        --data @- <<'JSON'
      ${jsonencode({
    action  = "UPSERT"
    name    = self.triggers.name
    type    = self.triggers.type
    ttl     = tonumber(self.triggers.ttl)
    records = [self.triggers.records]
})}
      JSON
    EOT
environment = {
  DNSCOVE_API_TOKEN = var.DNSCOVE_API_TOKEN
  DNSCOVE_API_URL   = var.dnscove_api_url
}
}
}

resource "null_resource" "dnscove_api_a" {
  triggers = {
    zone_id = var.DNSCOVE_ZONE_ID
    name    = "${local.api_domain}."
    type    = "A"
    records = local.doks_ingress_ip
    ttl     = tostring(local.dns_record_ttl)
    api_url = var.dnscove_api_url
  }

  provisioner "local-exec" {
    command = <<-EOT
      curl --fail --silent --show-error -X POST "$DNSCOVE_API_URL/api/zones/${self.triggers.zone_id}/rrsets" \
        -H "Authorization: Bearer $DNSCOVE_API_TOKEN" \
        -H "Content-Type: application/json" \
        --data @- <<'JSON'
      ${jsonencode({
    action  = "UPSERT"
    name    = self.triggers.name
    type    = self.triggers.type
    ttl     = tonumber(self.triggers.ttl)
    records = [self.triggers.records]
})}
      JSON
    EOT
environment = {
  DNSCOVE_API_TOKEN = var.DNSCOVE_API_TOKEN
  DNSCOVE_API_URL   = var.dnscove_api_url
}
}
}

# This final publish makes the SES, frontend, and API record sets live. It is
# separate from the ACM publish because ACM must observe its CNAME before the
# CloudFront distribution, and therefore the app ALIAS, can be created.
resource "null_resource" "dnscove_publish_production_records" {
  triggers = {
    ses_identity_id = null_resource.dnscove_ses_domain_identity.id
    ses_dkim_id     = null_resource.dnscove_ses_dkim.id
    dmarc_id        = null_resource.dnscove_dmarc.id
    frontend_id     = null_resource.dnscove_frontend_alias.id
    api_id          = null_resource.dnscove_api_a.id
    zone_id         = var.DNSCOVE_ZONE_ID
    api_url         = var.dnscove_api_url
  }

  provisioner "local-exec" {
    command = "curl --fail --silent --show-error -X POST \"$DNSCOVE_API_URL/api/publish\" -H \"Authorization: Bearer $DNSCOVE_API_TOKEN\""
    environment = {
      DNSCOVE_API_TOKEN = var.DNSCOVE_API_TOKEN
      DNSCOVE_API_URL   = var.dnscove_api_url
    }
  }
}

# SES refuses mail from an unverified identity. DNSCove publishes the TXT
# record above before this resource waits for SES to observe it.
resource "aws_ses_domain_identity_verification" "main" {
  domain = var.domain_name

  depends_on = [null_resource.dnscove_publish_production_records]
}
