locals {
  common_tags = merge(
    {
      Project     = "testing-platform"
      Environment = var.environment
      ManagedBy   = "terraform"
    },
  )
}

# The data-plane module: DynamoDB single table (GSI1/GSI2), the evidence
# S3 bucket, the SQS run queue + DLQ, the two customer-managed KMS keys,
# the SES domain identity/configuration set, and the platform's own
# Secrets Manager entries. See modules/data for the resources and
# infra/terraform/README.md for why nothing here is ever applied by an
# agent.
module "data" {
  source = "./modules/data"

  name_prefix             = var.name_prefix
  evidence_retention_days = var.evidence_retention_days
  ses_domain              = var.ses_domain
  tags                    = local.common_tags
}

# The compute-plane module: the VPC/ALB/ECS Fargate services for the API and
# runner worker, CloudFront + a private S3 origin for the frontend, the
# Lambda run-queue consumer, and every task/Lambda IAM role. See
# modules/compute for the resources and infra/terraform/README.md for why
# nothing here is ever applied by an agent. Every data-plane ARN it needs
# (DynamoDB table, evidence bucket, run queue, both CMKs, the runner HMAC
# secret) is wired through from module.data's own outputs above — this
# module never re-derives or hardcodes one of those ARNs itself.
module "compute" {
  source = "./modules/compute"

  # Explicit provider passing (required once a module declares a
  # configuration_aliases entry — see modules/compute/versions.tf) for the
  # us-east-1 certificate CloudFront's self-signed fallback needs.
  providers = {
    aws           = aws
    aws.us_east_1 = aws.us_east_1
  }

  name_prefix = var.name_prefix
  environment = var.environment
  tags        = local.common_tags

  dynamodb_table_arn     = module.data.dynamodb_table_arn
  dynamodb_table_name    = module.data.dynamodb_table_name
  evidence_bucket_arn    = module.data.evidence_bucket_arn
  evidence_bucket_name   = module.data.evidence_bucket_name
  run_queue_arn          = module.data.run_queue_arn
  run_queue_url          = module.data.run_queue_url
  data_kms_key_arn       = module.data.data_kms_key_arn
  secrets_kms_key_arn    = module.data.secrets_kms_key_arn
  runner_hmac_secret_arn = module.data.secrets_manager_secret_arns["runner_hmac_secret"]

  log_retention_days = var.log_retention_days

  # DNSCove, Steada and Nightlamp — declared here and passed straight
  # through, never defaulted or synthesized. See
  # modules/compute/variables.tf's file-level comment for why each is
  # unset in this run.
  dnscove_zone_id           = var.dnscove_zone_id
  dnscove_api_domain        = var.dnscove_api_domain
  dnscove_frontend_domain   = var.dnscove_frontend_domain
  steada_endpoint           = var.steada_endpoint
  steada_auth_token         = var.steada_auth_token
  nightlamp_ingest_endpoint = var.nightlamp_ingest_endpoint
  nightlamp_api_key         = var.nightlamp_api_key
}
