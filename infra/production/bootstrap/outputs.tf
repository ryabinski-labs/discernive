output "state_bucket_name" {
  description = "Private versioned S3 bucket for the parent production Terraform state."
  value       = aws_s3_bucket.state.id
}

output "lock_table_name" {
  description = "DynamoDB state-lock table for the parent production Terraform root."
  value       = aws_dynamodb_table.lock.name
}

output "aws_region" {
  description = "Region to pass to the parent root's S3 backend configuration."
  value       = var.aws_region
}

output "production_state_key" {
  description = "S3 state key for the parent production Terraform root."
  value       = var.production_state_key
}
