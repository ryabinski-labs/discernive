locals {
  runtime_secret_descriptions = {
    api_runtime          = "AWS credentials for the Discernive API runtime IAM user; populate manually after the access key is created."
    runner_runtime       = "AWS credentials for the Discernive runner runtime IAM user; populate manually after the access key is created."
    monitor_runtime      = "AWS credentials for the discernive-production-monitor-runtime IAM user; populate manually after the access key is created. Used both for cmd/monitor's DynamoDB reads and its SES API alert delivery (see backend/internal/monitor/notifier.go's SESAPINotifier). Deliberately a separate container from api_runtime, which also carries RUNNER_HMAC_SECRET, SECRETS_MASTER_KEY_LOCAL and the GitHub App private key — see infra/kubernetes/production/monitor.yml's envFrom comment for why the watcher does not get that scope."
    ecr_pull_credentials = "AWS credentials for the DOKS ECR pull-token refresh job; populate manually after the access key is created."
    dnscove_acme_token   = "DNSCove acme-dns01 token for the existing DOKS cert-manager DNS-01 integration."
  }
}

# Containers only: no secret versions or placeholder values are declared.
resource "aws_secretsmanager_secret" "runtime" {
  for_each = local.runtime_secret_descriptions

  name                    = "${local.name_prefix}/${replace(each.key, "_", "-")}"
  description             = each.value
  kms_key_id              = module.data.secrets_kms_key_arn
  recovery_window_in_days = 30

  tags = merge(local.common_tags, {
    Name = "${local.name_prefix}-${replace(each.key, "_", "-")}"
  })
}
