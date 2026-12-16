locals {
  environment     = "production"
  name_prefix     = "discernive-production"
  frontend_domain = "app.${var.domain_name}"
  api_domain      = "api.${var.domain_name}"
  doks_ingress_ip = "203.0.113.10"
  dns_record_ttl  = 300
  common_tags = {
    Project     = "discernive"
    Environment = local.environment
    ManagedBy   = "terraform"
  }
}

# This is the production data-plane invocation. The legacy infra/terraform
# root is intentionally not referenced or changed by this independent root.
module "data" {
  source = "../terraform/modules/data"

  name_prefix             = local.name_prefix
  evidence_retention_days = var.evidence_retention_days
  ses_domain              = var.domain_name
  tags                    = local.common_tags
}
