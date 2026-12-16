# SES — PRD §8.4: "Lambdas (Go) ... SES sends" and §8.1: "SES for
# transactional email" (magic-link auth per FR-3.6/FR-3.8, run
# notifications). Declaring a domain identity here does NOT verify a
# domain or touch DNS — that requires publishing the DKIM/TXT records this
# resource outputs at a real DNS provider, which is a human, out-of-band
# step (README.md: no DNSCove provisioning happens in this run).

resource "aws_ses_domain_identity" "main" {
  domain = var.ses_domain
}

# Enables DKIM signing; the three CNAME tokens (ses_domain_dkim.main.dkim_tokens)
# still have to be published at the DNS provider by a human before mail
# actually verifies as DKIM-signed.
resource "aws_ses_domain_dkim" "main" {
  domain = aws_ses_domain_identity.main.domain
}

# Enforces TLS for every send through this configuration set and reports
# delivery events (bounce/complaint/delivery) to CloudWatch so a bounce
# storm against the FR-3.8 shared AgentDraft mailbox is observable.
resource "aws_ses_configuration_set" "main" {
  name = "${var.name_prefix}-transactional"

  delivery_options {
    tls_policy = "Require"
  }

  reputation_metrics_enabled = true
  sending_enabled            = true
}

resource "aws_ses_event_destination" "cloudwatch" {
  name                   = "${var.name_prefix}-cloudwatch"
  configuration_set_name = aws_ses_configuration_set.main.name
  enabled                = true
  matching_types         = ["bounce", "complaint", "delivery", "reject"]

  cloudwatch_destination {
    default_value  = "none"
    dimension_name = "ses:configuration-set"
    value_source   = "messageTag"
  }
}

# Bounce, complaint and delivery events for the same configuration set,
# published to SNS so a subscriber can consume them as they happen. The
# CloudWatch destination above only keeps counters; this one carries the
# event body. Subscriptions are deliberately not declared here: whoever
# consumes the topic owns its subscription. OPEN/CLICK are left out on
# purpose, since they need tracking options this set does not enable.
resource "aws_sns_topic" "ses_feedback" {
  name              = "${var.name_prefix}-ses-feedback"
  kms_master_key_id = aws_kms_key.ses_feedback.arn

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-ses-feedback"
  })
}

# Only SES may publish, and only for this account's own configuration set.
# This replaces SNS's default topic policy. Same-account principals still
# manage and subscribe to the topic through their IAM policies.
resource "aws_sns_topic_policy" "ses_feedback" {
  arn = aws_sns_topic.ses_feedback.arn

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AllowSESEventPublishing"
        Effect = "Allow"
        Principal = {
          Service = "ses.amazonaws.com"
        }
        Action   = "sns:Publish"
        Resource = aws_sns_topic.ses_feedback.arn
        Condition = {
          StringEquals = {
            "AWS:SourceAccount" = data.aws_caller_identity.current.account_id
            "AWS:SourceArn"     = aws_ses_configuration_set.main.arn
          }
        }
      }
    ]
  })
}

resource "aws_ses_event_destination" "sns" {
  name                   = "${var.name_prefix}-sns"
  configuration_set_name = aws_ses_configuration_set.main.name
  enabled                = true
  matching_types         = ["bounce", "complaint", "delivery"]

  sns_destination {
    topic_arn = aws_sns_topic.ses_feedback.arn
  }

  # SES can reject a destination whose topic it is not yet allowed to
  # publish to, so the topic policy has to exist first.
  depends_on = [aws_sns_topic_policy.ses_feedback]
}
