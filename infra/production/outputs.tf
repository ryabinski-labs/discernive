output "frontend_url" {
  description = "Canonical production frontend URL."
  value       = "https://${local.frontend_domain}"
}

output "api_url" {
  description = "Canonical production API URL."
  value       = "https://${local.api_domain}"
}

output "frontend_bucket_name" {
  value = aws_s3_bucket.frontend.id
}

output "cloudfront_distribution_id" {
  value = aws_cloudfront_distribution.frontend.id
}

output "cloudfront_distribution_domain_name" {
  value = aws_cloudfront_distribution.frontend.domain_name
}

output "ecr_repository_urls" {
  value = {
    api    = aws_ecr_repository.api.repository_url
    runner = aws_ecr_repository.runner.repository_url
  }
}

output "dynamodb_table_name" {
  value = module.data.dynamodb_table_name
}

output "evidence_bucket_name" {
  value = module.data.evidence_bucket_name
}

output "runtime_iam_user_names" {
  value = {
    api      = aws_iam_user.api_runtime.name
    runner   = aws_iam_user.runner_runtime.name
    monitor  = aws_iam_user.monitor_runtime.name
    ecr_pull = aws_iam_user.ecr_pull.name
  }
}

output "github_actions_deployment_role_arn" {
  description = "OIDC role assumed by production GitHub Actions jobs."
  value       = aws_iam_role.github_actions_deployment.arn
}

output "runtime_secret_arns" {
  description = "Empty secret containers. Values are intentionally populated outside Terraform."
  value       = { for name, secret in aws_secretsmanager_secret.runtime : name => secret.arn }
}

output "ses_dkim_tokens" {
  description = "SES DKIM tokens whose CNAME record sets are managed through DNSCove."
  value       = module.data.ses_dkim_tokens
}

output "ses_feedback_topic_arn" {
  description = "SNS topic for SES bounce, complaint and delivery events. Consumers subscribe to it themselves."
  value       = module.data.ses_feedback_topic_arn
}
