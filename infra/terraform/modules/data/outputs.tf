output "dynamodb_table_name" {
  description = "Name of the single-table DynamoDB table (TABLE_NAME env var — see .env.example / backend/internal/config)."
  value       = aws_dynamodb_table.main.name
}

output "dynamodb_table_arn" {
  value = aws_dynamodb_table.main.arn
}

output "evidence_bucket_name" {
  description = "S3 bucket backend/internal/db.Evidence.S3Key pointers resolve into."
  value       = aws_s3_bucket.evidence.id
}

output "evidence_bucket_arn" {
  value = aws_s3_bucket.evidence.arn
}

output "run_queue_url" {
  value = aws_sqs_queue.run_queue.id
}

output "run_queue_arn" {
  value = aws_sqs_queue.run_queue.arn
}

output "run_queue_dlq_url" {
  value = aws_sqs_queue.run_queue_dlq.id
}

output "run_queue_dlq_arn" {
  value = aws_sqs_queue.run_queue_dlq.arn
}

output "data_kms_key_arn" {
  description = "CMK protecting DynamoDB, the evidence bucket and the run queue/DLQ."
  value       = aws_kms_key.data.arn
}

output "secrets_kms_key_arn" {
  description = "CMK for Secrets Manager and the production KeyProvider backend/internal/secrets.NewKMSKeyProvider takes."
  value       = aws_kms_key.secrets.arn
}

output "ses_domain_identity_arn" {
  value = aws_ses_domain_identity.main.arn
}

output "ses_configuration_set_arn" {
  description = "ARN of the transactional configuration set. A sender that names it needs ses:SendEmail/ses:SendRawEmail on this ARN as well as on the identity."
  value       = aws_ses_configuration_set.main.arn
}

output "ses_domain_verification_token" {
  description = "TXT record value that verifies the SES domain identity."
  value       = aws_ses_domain_identity.main.verification_token
}

output "ses_dkim_tokens" {
  description = "DKIM CNAME record values a human must publish at the DNS provider before SES DKIM-signs outbound mail for var.ses_domain. Not published anywhere by this module."
  value       = aws_ses_domain_dkim.main.dkim_tokens
}

output "ses_configuration_set_name" {
  value = aws_ses_configuration_set.main.name
}

output "ses_feedback_topic_arn" {
  description = "SNS topic receiving bounce, complaint and delivery events from the transactional configuration set. Subscriptions are managed by each consumer, not here."
  value       = aws_sns_topic.ses_feedback.arn
}

output "secrets_manager_secret_arns" {
  description = "ARNs of the platform-owned Secrets Manager entries this module declares. Values are populated out-of-band — see secretsmanager.tf."
  value = {
    runner_hmac_secret   = aws_secretsmanager_secret.runner_hmac.arn
    secrets_master_key   = aws_secretsmanager_secret.secrets_master_key.arn
    ses_smtp_credentials = aws_secretsmanager_secret.ses_smtp_credentials.arn
    stripe_live_key      = aws_secretsmanager_secret.stripe_live.arn
  }
}
