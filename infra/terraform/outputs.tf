output "dynamodb_table_name" {
  value = module.data.dynamodb_table_name
}

output "dynamodb_table_arn" {
  value = module.data.dynamodb_table_arn
}

output "evidence_bucket_name" {
  value = module.data.evidence_bucket_name
}

output "evidence_bucket_arn" {
  value = module.data.evidence_bucket_arn
}

output "run_queue_url" {
  value = module.data.run_queue_url
}

output "run_queue_arn" {
  value = module.data.run_queue_arn
}

output "run_queue_dlq_url" {
  value = module.data.run_queue_dlq_url
}

output "run_queue_dlq_arn" {
  value = module.data.run_queue_dlq_arn
}

output "data_kms_key_arn" {
  value = module.data.data_kms_key_arn
}

output "secrets_kms_key_arn" {
  value = module.data.secrets_kms_key_arn
}

output "ses_domain_identity_arn" {
  value = module.data.ses_domain_identity_arn
}

output "ses_dkim_tokens" {
  value = module.data.ses_dkim_tokens
}

output "ses_configuration_set_name" {
  value = module.data.ses_configuration_set_name
}

output "secrets_manager_secret_arns" {
  value = module.data.secrets_manager_secret_arns
}

# --- compute plane -----------------------------------------------------

output "api_url" {
  value = module.compute.api_url
}

output "cloudfront_distribution_domain_name" {
  value = module.compute.cloudfront_distribution_domain_name
}

output "cloudfront_distribution_id" {
  value = module.compute.cloudfront_distribution_id
}

output "frontend_bucket_name" {
  value = module.compute.frontend_bucket_name
}

output "ecs_cluster_name" {
  value = module.compute.ecs_cluster_name
}

output "ecs_runner_task_definition_arn" {
  value = module.compute.ecs_runner_task_definition_arn
}

output "run_queue_consumer_function_name" {
  value = module.compute.run_queue_consumer_function_name
}

output "vpc_id" {
  value = module.compute.vpc_id
}
