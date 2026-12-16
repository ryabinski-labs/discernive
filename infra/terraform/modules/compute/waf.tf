# WAFv2 Web ACLs for both public surfaces this module creates — the ALB
# (regional) and the CloudFront distribution (global scope, but the ACL
# resource itself must be created via the us-east-1 provider regardless of
# where the rest of the module deploys, same requirement as the
# CloudFront ACM certificate in tls.tf).
#
# Three AWS-managed rule groups on both ACLs, not two: checkov's
# CKV2_AWS_47/CKV2_AWS_76 ("WAF has AMR for Log4j vulnerability") graph
# check requires BOTH AWSManagedRulesKnownBadInputsRuleSet AND
# AWSManagedRulesAnonymousIpList to be present — Known Bad Inputs alone
# does not satisfy it, confirmed by re-running checkov with only the first
# two rule groups in place and seeing this check still FAILED.

resource "aws_wafv2_web_acl" "alb" {
  name        = "${var.name_prefix}-alb"
  description = "Perimeter WAF for the public API ALB — AWS-managed core rule set + known-bad-inputs (Log4Shell etc.) + anonymous-IP list."
  scope       = "REGIONAL"

  default_action {
    allow {}
  }

  rule {
    name     = "AWSManagedRulesCommonRuleSet"
    priority = 0

    override_action {
      none {}
    }

    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesCommonRuleSet"
        vendor_name = "AWS"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name_prefix}-alb-common"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "AWSManagedRulesKnownBadInputsRuleSet"
    priority = 1

    override_action {
      none {}
    }

    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesKnownBadInputsRuleSet"
        vendor_name = "AWS"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name_prefix}-alb-known-bad-inputs"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "AWSManagedRulesAnonymousIpList"
    priority = 2

    override_action {
      none {}
    }

    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesAnonymousIpList"
        vendor_name = "AWS"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name_prefix}-alb-anonymous-ip"
      sampled_requests_enabled   = true
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "${var.name_prefix}-alb"
    sampled_requests_enabled   = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-alb-waf"
  })
}

resource "aws_wafv2_web_acl_association" "alb" {
  resource_arn = aws_lb.api.arn
  web_acl_arn  = aws_wafv2_web_acl.alb.arn
}

resource "aws_wafv2_web_acl" "cloudfront" {
  provider = aws.us_east_1

  name        = "${var.name_prefix}-frontend"
  description = "Perimeter WAF for the frontend CloudFront distribution — AWS-managed core rule set + known-bad-inputs (Log4Shell etc.) + anonymous-IP list."
  scope       = "CLOUDFRONT"

  default_action {
    allow {}
  }

  rule {
    name     = "AWSManagedRulesCommonRuleSet"
    priority = 0

    override_action {
      none {}
    }

    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesCommonRuleSet"
        vendor_name = "AWS"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name_prefix}-frontend-common"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "AWSManagedRulesKnownBadInputsRuleSet"
    priority = 1

    override_action {
      none {}
    }

    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesKnownBadInputsRuleSet"
        vendor_name = "AWS"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name_prefix}-frontend-known-bad-inputs"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "AWSManagedRulesAnonymousIpList"
    priority = 2

    override_action {
      none {}
    }

    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesAnonymousIpList"
        vendor_name = "AWS"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name_prefix}-frontend-anonymous-ip"
      sampled_requests_enabled   = true
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "${var.name_prefix}-frontend"
    sampled_requests_enabled   = true
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-frontend-waf"
  })
}

# ---------------------------------------------------------------------------
# WAF logging (CKV2_AWS_31) — both ACLs deliver to the dedicated
# "aws-waf-logs-"-prefixed CloudWatch log groups in logs.tf. WAF's logging
# delivery is a distinct AWS service identity (delivery.logs.amazonaws.com)
# from the CloudWatch Logs execution-role grants elsewhere in this module —
# it writes directly via a resource policy on the destination log group,
# not via any IAM role this module's own compute surfaces assume.
# ---------------------------------------------------------------------------

resource "aws_cloudwatch_log_resource_policy" "waf" {
  policy_name = "${var.name_prefix}-waf-logging"

  policy_document = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AllowWAFLogDelivery"
        Effect = "Allow"
        Principal = {
          Service = "delivery.logs.amazonaws.com"
        }
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ]
        Resource = [
          "${aws_cloudwatch_log_group.waf_alb.arn}:*",
          "${aws_cloudwatch_log_group.waf_cloudfront.arn}:*",
        ]
        Condition = {
          StringEquals = {
            "aws:SourceAccount" = data.aws_caller_identity.current.account_id
          }
          ArnLike = {
            "aws:SourceArn" = [
              aws_wafv2_web_acl.alb.arn,
              aws_wafv2_web_acl.cloudfront.arn,
            ]
          }
        }
      }
    ]
  })
}

resource "aws_wafv2_web_acl_logging_configuration" "alb" {
  resource_arn            = aws_wafv2_web_acl.alb.arn
  log_destination_configs = [aws_cloudwatch_log_group.waf_alb.arn]

  depends_on = [aws_cloudwatch_log_resource_policy.waf]
}

resource "aws_wafv2_web_acl_logging_configuration" "cloudfront" {
  provider = aws.us_east_1

  resource_arn            = aws_wafv2_web_acl.cloudfront.arn
  log_destination_configs = [aws_cloudwatch_log_group.waf_cloudfront.arn]

  depends_on = [aws_cloudwatch_log_resource_policy.waf]
}
