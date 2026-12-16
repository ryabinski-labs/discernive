# CloudWatch Log groups for every compute surface this module runs.
# retention_in_days is required on all three (AC4) — var.log_retention_days,
# validated in variables.tf against the values CloudWatch Logs actually
# accepts. Each is encrypted with the compute module's own "logs" CMK
# (kms.tf) rather than left on CloudWatch's default AWS-owned key.

resource "aws_cloudwatch_log_group" "api" {
  name              = "/ecs/${var.name_prefix}-api"
  retention_in_days = var.log_retention_days
  kms_key_id        = aws_kms_key.logs.arn

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-api-logs"
  })
}

resource "aws_cloudwatch_log_group" "runner" {
  name              = "/ecs/${var.name_prefix}-runner"
  retention_in_days = var.log_retention_days
  kms_key_id        = aws_kms_key.logs.arn

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-runner-logs"
  })
}

resource "aws_cloudwatch_log_group" "run_queue_consumer" {
  name              = "/aws/lambda/${var.name_prefix}-run-queue-consumer"
  retention_in_days = var.log_retention_days
  kms_key_id        = aws_kms_key.logs.arn

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-run-queue-consumer-logs"
  })
}

# WAF logging destinations (waf.tf's aws_wafv2_web_acl_logging_configuration).
# The "aws-waf-logs-" name prefix is a hard AWS requirement for a WAFv2
# CloudWatch Logs destination — a differently-named log group is silently
# rejected at apply time. No kms_key_id: unlike this module's other log
# groups, granting a CMK to WAF's logging delivery path would need a key
# policy change scoped to the WAF logging service, which is out of
# proportion for what is itself already follow-on hardening (CKV2_AWS_31)
# on a compute skeleton with no live traffic yet.
resource "aws_cloudwatch_log_group" "waf_alb" {
  #checkov:skip=CKV_AWS_158:No kms_key_id — see the file-level comment above this resource for why granting a CMK to WAF's logging delivery path is out of proportion for this milestone.
  name              = "aws-waf-logs-${var.name_prefix}-alb"
  retention_in_days = var.log_retention_days

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-alb-waf-logs"
  })
}

# Not us-east-1-provider-scoped even though aws_wafv2_web_acl.cloudfront
# (waf.tf) is: AWS WAF permits a CLOUDFRONT-scope Web ACL's CloudWatch Logs
# destination to live in any region, unlike the ACL resource itself or the
# ACM certificate in tls.tf.
resource "aws_cloudwatch_log_group" "waf_cloudfront" {
  #checkov:skip=CKV_AWS_158:Same as aws_cloudwatch_log_group.waf_alb above.
  name              = "aws-waf-logs-${var.name_prefix}-frontend"
  retention_in_days = var.log_retention_days

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-frontend-waf-logs"
  })
}
