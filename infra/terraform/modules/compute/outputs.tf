output "api_url" {
  description = "The API's reachable base URL — the ALB's own AWS-assigned DNS name, https:// if acm_certificate_arn is set, http:// otherwise. dnscove_api_domain (variables.tf) is unset in this run, so no friendlier hostname exists yet — a human CNAMEs it at DNSCove once that variable is actually wired up."
  value       = "${var.acm_certificate_arn != null ? "https" : "http"}://${aws_lb.api.dns_name}"
}

output "cloudfront_distribution_domain_name" {
  description = "The frontend CloudFront distribution's default *.cloudfront.net domain. dnscove_frontend_domain (variables.tf) is unset in this run, so this is the only domain the distribution answers on."
  value       = aws_cloudfront_distribution.frontend.domain_name
}

output "cloudfront_distribution_id" {
  value = aws_cloudfront_distribution.frontend.id
}

output "cloudfront_distribution_arn" {
  value = aws_cloudfront_distribution.frontend.arn
}

output "frontend_bucket_name" {
  description = "Private S3 bucket a frontend deploy pipeline uploads the pre-rendered Vite build to. Reachable only via CloudFront's Origin Access Control — never directly or publicly."
  value       = aws_s3_bucket.frontend.id
}

output "alb_dns_name" {
  value = aws_lb.api.dns_name
}

output "alb_zone_id" {
  description = "Hosted zone ID of the ALB, for a future DNSCove/Route53-style ALIAS record once dnscove_api_domain is wired up."
  value       = aws_lb.api.zone_id
}

output "ecs_cluster_name" {
  value = aws_ecs_cluster.main.name
}

output "ecs_cluster_arn" {
  value = aws_ecs_cluster.main.arn
}

output "ecs_api_service_name" {
  value = aws_ecs_service.api.name
}

output "ecs_runner_task_definition_arn" {
  description = "ARN the Lambda run-queue consumer launches one Fargate task from per SQS message (lambda/run_queue_consumer/index.mjs)."
  value       = aws_ecs_task_definition.runner.arn
}

output "run_queue_consumer_function_name" {
  value = aws_lambda_function.run_queue_consumer.function_name
}

output "run_queue_consumer_function_arn" {
  value = aws_lambda_function.run_queue_consumer.arn
}

output "vpc_id" {
  value = aws_vpc.main.id
}

output "public_subnet_ids" {
  value = aws_subnet.public[*].id
}

output "private_subnet_ids" {
  value = aws_subnet.private[*].id
}

output "api_security_group_id" {
  value = aws_security_group.api.id
}

output "runner_security_group_id" {
  value = aws_security_group.runner.id
}

output "log_group_names" {
  description = "Every CloudWatch log group this module creates, all with retention_in_days = var.log_retention_days."
  value = {
    api                = aws_cloudwatch_log_group.api.name
    runner             = aws_cloudwatch_log_group.runner.name
    run_queue_consumer = aws_cloudwatch_log_group.run_queue_consumer.name
  }
}
