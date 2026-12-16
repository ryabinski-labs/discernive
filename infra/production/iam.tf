resource "aws_iam_user" "ecr_pull" {
  name = "discernive-production-ecr-pull"
  tags = local.common_tags
}

resource "aws_iam_user" "api_runtime" {
  name = "discernive-production-api-runtime"
  tags = local.common_tags
}

resource "aws_iam_user" "runner_runtime" {
  name = "discernive-production-runner-runtime"
  tags = local.common_tags
}

resource "aws_iam_user" "monitor_runtime" {
  name = "discernive-production-monitor-runtime"
  tags = local.common_tags
}

data "aws_iam_policy_document" "ecr_pull" {
  # AWS does not support resource-level authorization for this action.
  statement {
    sid       = "GetECRAuthorizationToken"
    effect    = "Allow"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid    = "PullDiscerniveImages"
    effect = "Allow"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchGetImage",
      "ecr:GetDownloadUrlForLayer",
    ]
    resources = [
      aws_ecr_repository.api.arn,
      aws_ecr_repository.runner.arn,
      aws_ecr_repository.monitor.arn,
    ]
  }
}

resource "aws_iam_policy" "ecr_pull" {
  name        = "discernive-production-ecr-pull"
  description = "Pull only the Discernive production API, runner and monitor images."
  policy      = data.aws_iam_policy_document.ecr_pull.json
}

resource "aws_iam_user_policy_attachment" "ecr_pull" {
  user       = aws_iam_user.ecr_pull.name
  policy_arn = aws_iam_policy.ecr_pull.arn
}

data "aws_iam_policy_document" "api_runtime" {
  statement {
    sid    = "AccessProductionTable"
    effect = "Allow"
    actions = [
      "dynamodb:BatchGetItem",
      "dynamodb:BatchWriteItem",
      "dynamodb:DeleteItem",
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:Query",
      "dynamodb:TransactWriteItems",
      "dynamodb:UpdateItem",
    ]
    resources = [
      module.data.dynamodb_table_arn,
      "${module.data.dynamodb_table_arn}/index/*",
    ]
  }

  statement {
    sid       = "ReadWriteEvidenceObjects"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${module.data.evidence_bucket_arn}/*"]
  }

  statement {
    sid       = "ListEvidenceBucket"
    effect    = "Allow"
    actions   = ["s3:ListBucket"]
    resources = [module.data.evidence_bucket_arn]
  }

  statement {
    sid    = "UseProductionDataKeys"
    effect = "Allow"
    actions = [
      "kms:Decrypt",
      "kms:GenerateDataKey",
      "kms:GenerateDataKeyWithoutPlaintext",
    ]
    resources = [module.data.data_kms_key_arn]
  }

  statement {
    sid       = "DecryptApplicationSecrets"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = [module.data.secrets_kms_key_arn]
  }

  statement {
    sid       = "ReadAPIRuntimeSecrets"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = values(module.data.secrets_manager_secret_arns)
  }

  # The configuration set is a second resource on every send that names it
  # (SES_CONFIGURATION_SET in infra/kubernetes/production/). Without it here,
  # IAM denies the send even though the identity is allowed.
  statement {
    sid    = "SendFromDiscerniveDomain"
    effect = "Allow"
    actions = [
      "ses:SendEmail",
      "ses:SendRawEmail",
    ]
    resources = [
      module.data.ses_domain_identity_arn,
      module.data.ses_configuration_set_arn,
    ]
  }
}

resource "aws_iam_policy" "api_runtime" {
  name        = "discernive-production-api-runtime"
  description = "Runtime access for the Discernive API only."
  policy      = data.aws_iam_policy_document.api_runtime.json
}

resource "aws_iam_user_policy_attachment" "api_runtime" {
  user       = aws_iam_user.api_runtime.name
  policy_arn = aws_iam_policy.api_runtime.arn
}

# The runner pod's AWS identity. It is scoped to exactly what the process it
# runs can call, and nothing more, because this is the one production identity
# whose static key pair sits in a pod that executes repository-supplied code
# (#278). backend/internal/db/client.go uses NewStaticCredentialsProvider
# against real AWS from a DigitalOcean cluster, so there is no IRSA to fall
# back on and no short-lived credential to bound the leak in time — the
# blast radius *is* this policy.
#
# What the binary can actually call, measured rather than assumed:
#
#   $ go list -deps ./cmd/dispatcher | grep aws-sdk-go-v2/service/
#   .../service/dynamodb  .../service/sts  .../service/sso
#   .../service/ssooidc   .../service/signin
#
# No s3, kms or secretsmanager client is linked into the dispatcher, and
# runner/package.json declares no AWS SDK at all — so three of the five
# statements this document used to carry (WriteEvidenceObjects,
# ReadRunnerTransportSecret, DecryptApplicationSecrets) granted access the
# process had no code path to use. Evidence objects are written by the API
# service (backend/internal/runs/evidence.go), under the api_runtime identity,
# not this one.
#
# This shrinks the blast radius of a key that is reachable from sandboxed
# code. It does not close AR-8: a static key pair in that pod is still the
# defect, and narrowing it is not the same as removing it.
data "aws_iam_policy_document" "runner_runtime" {
  # The dispatcher polls GSI2, atomically claims runs, and runs the sweeper.
  statement {
    sid    = "DispatchProductionRuns"
    effect = "Allow"
    actions = [
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:Query",
      "dynamodb:TransactWriteItems",
      "dynamodb:UpdateItem",
    ]
    resources = [
      module.data.dynamodb_table_arn,
      "${module.data.dynamodb_table_arn}/index/GSI2",
    ]
  }

  # Not removable alongside the three that were: the run table is encrypted
  # with this customer-managed key, and DynamoDB evaluates the *caller's* KMS
  # permissions on every item operation. Dropping this does not narrow the
  # runner, it stops it dispatching. The grant is confined to the data key;
  # the separate secrets key it used to hold is gone.
  statement {
    sid    = "UseProductionDataKeys"
    effect = "Allow"
    actions = [
      "kms:Decrypt",
      "kms:GenerateDataKey",
      "kms:GenerateDataKeyWithoutPlaintext",
    ]
    resources = [module.data.data_kms_key_arn]
  }
}

resource "aws_iam_policy" "runner_runtime" {
  name        = "discernive-production-runner-runtime"
  description = "Runtime access for the Discernive dispatcher and runner only."
  policy      = data.aws_iam_policy_document.runner_runtime.json
}

resource "aws_iam_user_policy_attachment" "runner_runtime" {
  user       = aws_iam_user.runner_runtime.name
  policy_arn = aws_iam_policy.runner_runtime.arn
}

# discernive-monitor (cmd/monitor, #190) calls the SES API directly rather
# than the SMTP relay the API and dispatcher use — see
# backend/internal/monitor/notifier.go's SESAPINotifier. There is no
# IRSA/OIDC pod identity on this DOKS cluster (docs/adr/0014), so this
# static key is the same mechanism every other in-cluster identity already
# uses (ecr_pull, api_runtime, runner_runtime above). It also supplies the
# monitor's DynamoDB credentials — cmd/monitor/main.go builds its
# db.Client from the same AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY pair.
data "aws_iam_policy_document" "monitor_runtime" {
  statement {
    sid    = "ReadProductionRunsForAlerting"
    effect = "Allow"
    actions = [
      "dynamodb:GetItem",
      "dynamodb:Query",
    ]
    resources = [
      module.data.dynamodb_table_arn,
      "${module.data.dynamodb_table_arn}/index/*",
    ]
  }

  # The table is SSE-KMS encrypted, so Query/GetItem above are not enough on
  # their own — without this, every read 403s on kms:Decrypt and the monitor
  # runs without ever completing a single check. Read-only: no
  # GenerateDataKey, since this identity never writes to the table.
  statement {
    sid       = "DecryptProductionDataForAlerting"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = [module.data.data_kms_key_arn]
  }

  # The configuration set is a second resource on every send that names it
  # (SES_CONFIGURATION_SET in infra/kubernetes/production/). Without it here,
  # IAM denies the send even though the identity is allowed.
  statement {
    sid    = "SendFromDiscerniveDomain"
    effect = "Allow"
    actions = [
      "ses:SendEmail",
      "ses:SendRawEmail",
    ]
    resources = [
      module.data.ses_domain_identity_arn,
      module.data.ses_configuration_set_arn,
    ]
  }
}

resource "aws_iam_policy" "monitor_runtime" {
  name        = "discernive-production-monitor-runtime"
  description = "Runtime access for the Discernive production watcher only: read-only run data plus SES send."
  policy      = data.aws_iam_policy_document.monitor_runtime.json
}

resource "aws_iam_user_policy_attachment" "monitor_runtime" {
  user       = aws_iam_user.monitor_runtime.name
  policy_arn = aws_iam_policy.monitor_runtime.arn
}

data "aws_iam_policy_document" "ci_deployment" {
  statement {
    sid    = "ManageTerraformStateLock"
    effect = "Allow"
    actions = [
      "dynamodb:DeleteItem",
      "dynamodb:DescribeTable",
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
    ]
    resources = ["arn:aws:dynamodb:${var.aws_region}:${var.aws_account_id}:table/discernive-production-tf-lock"]
  }

  statement {
    sid       = "GetECRAuthorizationToken"
    effect    = "Allow"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid    = "PublishDiscerniveImages"
    effect = "Allow"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchGetImage",
      "ecr:CompleteLayerUpload",
      "ecr:DescribeImages",
      "ecr:GetDownloadUrlForLayer",
      "ecr:InitiateLayerUpload",
      "ecr:PutImage",
      "ecr:UploadLayerPart",
    ]
    resources = [
      aws_ecr_repository.api.arn,
      aws_ecr_repository.runner.arn,
      aws_ecr_repository.monitor.arn,
    ]
  }

  statement {
    sid       = "DeployFrontendAssets"
    effect    = "Allow"
    actions   = ["s3:DeleteObject", "s3:GetObject", "s3:PutObject"]
    resources = ["${aws_s3_bucket.frontend.arn}/*"]
  }

  statement {
    sid       = "InspectFrontendBucket"
    effect    = "Allow"
    actions   = ["s3:GetBucketLocation", "s3:ListBucket"]
    resources = [aws_s3_bucket.frontend.arn]
  }

  statement {
    sid       = "InvalidateFrontendDistribution"
    effect    = "Allow"
    actions   = ["cloudfront:CreateInvalidation"]
    resources = [aws_cloudfront_distribution.frontend.arn]
  }

  statement {
    sid    = "DeployManagedSecretValues"
    effect = "Allow"
    actions = [
      "secretsmanager:DescribeSecret",
      "secretsmanager:GetSecretValue",
      "secretsmanager:PutSecretValue",
    ]
    resources = concat(
      values(module.data.secrets_manager_secret_arns),
      values(aws_secretsmanager_secret.runtime)[*].arn,
    )
  }

  statement {
    sid       = "DecryptManagedSecretValues"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = [module.data.secrets_kms_key_arn]
  }

  # Deploying needs none of these reads. *Proving production has not drifted*
  # does: deploy-production.yml plans this whole root before it deploys, so it
  # has to refresh every resource in it — including the IAM users and group
  # declared above. Without these actions `terraform plan` gets a 403 on
  # GetUser/GetGroup, the gate cannot tell "no drift" from "could not look",
  # and it fails closed. That is exactly what happened on the gate's first ever
  # run (deploy 31654958308): it was added in a3ff280, after the last deploy,
  # so nothing had exercised it until then and it blocked every deploy.
  #
  # Strictly read-only, and scoped by name prefix to this project's own
  # identities. It confers no ability to create, modify, attach or delete
  # anything, and no visibility into IAM outside discernive-production-*.
  #
  # Matched by prefix rather than by `.arn` attribute because this document is
  # itself the source of aws_iam_policy.ci_deployment — referencing that
  # policy's ARN here would be a dependency cycle. The prefix also keeps a
  # future fourth identity from needing another privileged apply just to let
  # the gate read it.
  statement {
    sid    = "InspectManagedIdentitiesForDriftDetection"
    effect = "Allow"
    actions = [
      "iam:GetGroup",
      "iam:GetPolicy",
      "iam:GetPolicyVersion",
      "iam:GetUser",
      "iam:ListAttachedGroupPolicies",
      "iam:ListAttachedUserPolicies",
      "iam:ListPolicyVersions",
      "iam:ListUserTags",
    ]
    # The partition is literal because var.aws_account_id is hard-validated to
    # a single commercial-partition account in variables.tf.
    resources = [
      "arn:aws:iam::${var.aws_account_id}:group/${local.name_prefix}-*",
      "arn:aws:iam::${var.aws_account_id}:policy/${local.name_prefix}-*",
      "arn:aws:iam::${var.aws_account_id}:user/${local.name_prefix}-*",
    ]
  }
}

data "aws_iam_openid_connect_provider" "github_actions" {
  url = "https://token.actions.githubusercontent.com"
}

data "aws_iam_policy_document" "github_actions_assume_role" {
  statement {
    sid     = "GitHubActionsProductionEnvironment"
    effect  = "Allow"
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [data.aws_iam_openid_connect_provider.github_actions.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    # The org and repository IDs are not decoration. GitHub issues this
    # repository an *immutable* subject claim, so the token actually presented
    # carries the numeric IDs, not the names:
    #
    #   repo:ryabinski-labs@85815724/discernive@1324562512:environment:production
    #
    # The name-shaped value every OIDC example uses therefore never matches,
    # and STS answers "Not authorized to perform sts:AssumeRoleWithWebIdentity"
    # -- an error that says nothing about which claim failed. This value was
    # read out of the CloudTrail record of the denial rather than derived from
    # documentation, because the repository's own customization endpoint
    # reports `use_immutable_subject: false` while `sub_claim_prefix` carries
    # the IDs. The endpoint is misleading; the token is not.
    #
    # Only the immutable form is accepted. Adding the name-shaped form as a
    # fallback would widen the trust to a value nothing currently issues, and
    # names -- unlike IDs -- can be released by a rename and reclaimed. A
    # regression here fails at "Configure AWS credentials", before the deploy
    # has touched anything, so pinning the narrower value costs a clean early
    # failure rather than a half-applied production.
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values = [
        "repo:ryabinski-labs@85815724/discernive@1324562512:environment:production",
      ]
    }
  }
}

resource "aws_iam_role" "github_actions_deployment" {
  name                 = "discernive-production-github-actions"
  description          = "Production deployment role for Discernive GitHub Actions."
  assume_role_policy   = data.aws_iam_policy_document.github_actions_assume_role.json
  max_session_duration = 3600
  tags                 = local.common_tags
}

# The shared self-hosted runner has reached both AWS user-policy limits. Keep
# this project's deployment permission isolated in a dedicated IAM group.
resource "aws_iam_policy" "ci_deployment" {
  name        = "discernive-production-deployment"
  description = "Least-privilege production image, frontend, and managed-secret deployment access."
  policy      = data.aws_iam_policy_document.ci_deployment.json
}

resource "aws_iam_role_policy_attachment" "github_actions_deployment" {
  role       = aws_iam_role.github_actions_deployment.name
  policy_arn = aws_iam_policy.ci_deployment.arn
}

# Terraform's drift gate refreshes the whole production root. ReadOnlyAccess
# supplies metadata reads without granting mutation or secret-value access;
# project-specific writes and secret reads remain in ci_deployment above.
resource "aws_iam_role_policy_attachment" "github_actions_read_only" {
  role       = aws_iam_role.github_actions_deployment.name
  policy_arn = "arn:aws:iam::aws:policy/ReadOnlyAccess"
}

resource "aws_iam_group" "ci_deployment" {
  name = "discernive-production-deployment"
}

resource "aws_iam_group_policy_attachment" "ci_deployment" {
  group      = aws_iam_group.ci_deployment.name
  policy_arn = aws_iam_policy.ci_deployment.arn
}

resource "aws_iam_group_membership" "ci_deployment" {
  name  = "discernive-production-deployment"
  group = aws_iam_group.ci_deployment.name
  users = [var.ci_runner_user_name]
}
