# Secrets Manager — platform-owned credentials only (the control plane's
# own runtime secrets). Customer-supplied secrets (env vars, test Stripe
# keys, test credentials injected into a run's sandbox) are explicitly
# PRD §10.2 "SSM Parameter Store as SecureString under per-tenant paths",
# not Secrets Manager, and are provisioned per-tenant at runtime by the
# application — not declared statically here.
#
# No aws_secretsmanager_secret_version is declared for any of these: this
# module creates the empty, KMS-encrypted secret containers only. Values
# are populated out-of-band by a human/CI secret-rotation job after
# `apply` (which this task never runs — see README.md). Committing a
# secret value, even a placeholder, into this repo would violate
# docs/CONVENTIONS.md invariant 8.
#
# recovery_window_in_days is bounded away from 0 by
# var.secrets_recovery_window_in_days's validation (variables.tf) — an
# accidental `terraform destroy`/delete can still be recovered within the
# window rather than purging a live platform credential immediately.
#
# CKV2_AWS_57 (automatic rotation) is skipped on all four secrets below:
# rotation needs a Lambda rotation function, which needs a compute layer
# and a network path to the rotated system (backend for the HMAC secret,
# SES for the SMTP credentials, Stripe for the live key) — none of which
# this data-plane-only module provisions. Wiring rotation is compute-layer
# work for whichever future task adds the Lambda/compute module; tracked
# there, not silently dropped here.

#checkov:skip=CKV2_AWS_57:No rotation Lambda/compute layer exists in this data-plane-only module — see the file-level comment above.
resource "aws_secretsmanager_secret" "runner_hmac" {
  name        = "${var.name_prefix}/runner-hmac-secret"
  description = "Shared secret backend/internal/transport's hmac-http Transport uses to sign/verify POST /internal/runs/{id}/events between the control plane and the runner sidecar. Local dev uses config.DefaultRunnerHMACSecretLocal instead — see that constant's doc comment."
  kms_key_id  = aws_kms_key.secrets.arn

  recovery_window_in_days = var.secrets_recovery_window_in_days

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-runner-hmac-secret"
  })
}

#checkov:skip=CKV2_AWS_57:No rotation Lambda/compute layer exists in this data-plane-only module — see the file-level comment above.
resource "aws_secretsmanager_secret" "secrets_master_key" {
  name        = "${var.name_prefix}/secrets-master-key"
  description = "Exactly 32-byte AES-256 master key for backend/internal/secrets' local KeyProvider in deployed environments. The API task alone reads this value; it is never committed or placed in plaintext task configuration."
  kms_key_id  = aws_kms_key.secrets.arn

  recovery_window_in_days = var.secrets_recovery_window_in_days

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-secrets-master-key"
  })
}

#checkov:skip=CKV2_AWS_57:No rotation Lambda/compute layer exists in this data-plane-only module — see the file-level comment above.
resource "aws_secretsmanager_secret" "ses_smtp_credentials" {
  name        = "${var.name_prefix}/ses-smtp-credentials"
  description = "SES SMTP credentials for backend's SMTPMailer (MAIL_MODE=smtp) in a deployed environment. Local dev instead points at MailHog with the unauthenticated MAILHOG_SMTP_PORT — see docker-compose.yml / .env.example."
  kms_key_id  = aws_kms_key.secrets.arn

  recovery_window_in_days = var.secrets_recovery_window_in_days

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-ses-smtp-credentials"
  })
}

#checkov:skip=CKV2_AWS_57:No rotation Lambda/compute layer exists in this data-plane-only module — see the file-level comment above.
resource "aws_secretsmanager_secret" "stripe_live" {
  name        = "${var.name_prefix}/stripe-live-key"
  description = "The platform's own live Stripe API key for its own billing (PRD FR-3.14). Kept on a separate KMS key and a separate Secrets Manager path from every customer/tenant secret on purpose — FR-3.14 requires this credential and target-product Stripe credentials never share an IAM path."
  kms_key_id  = aws_kms_key.secrets.arn

  recovery_window_in_days = var.secrets_recovery_window_in_days

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-stripe-live-key"
  })
}
