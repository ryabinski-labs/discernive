# Every IAM policy in this module is built from a data "aws_iam_policy_document"
# and attached as a standalone customer-managed aws_iam_policy — never an
# inline jsonencode() policy, and never an AWS-managed policy (so every
# statement here is auditable in this file, not inherited from an
# AWS-owned document this repo doesn't control). No dynamodb, s3 or kms
# statement below uses Resource "*" — every one is scoped to the specific
# table/bucket/key ARN it needs (data-plane ARNs come in as variables from
# modules/data, wired by the root module).
#
# Four roles:
#   - ecs_execution      — shared by both task definitions: pull the task's
#                           image, write its own log stream. No data-plane
#                           access at all.
#   - ecs_api_task        — the API service's task role.
#   - ecs_runner_task      — the runner worker's task role.
#   - lambda_run_queue_consumer — the SQS-triggered Lambda's execution role.

# ---------------------------------------------------------------------------
# Trust policies
# ---------------------------------------------------------------------------

data "aws_iam_policy_document" "ecs_tasks_assume_role" {
  statement {
    sid     = "ECSTasksAssumeRole"
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "lambda_assume_role" {
  statement {
    sid     = "LambdaAssumeRole"
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

# ---------------------------------------------------------------------------
# ECS task execution role — shared by both task definitions. Image pull +
# its own CloudWatch Logs stream only; never touches DynamoDB/S3/SQS/KMS
# data-plane resources (that is the task *role*'s job, below), so this role
# alone getting compromised cannot reach any customer/tenant data.
# ---------------------------------------------------------------------------

resource "aws_iam_role" "ecs_execution" {
  name               = "${var.name_prefix}-ecs-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume_role.json

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-ecs-execution"
  })
}

data "aws_iam_policy_document" "ecs_execution" {
  # ECR authorization tokens are account-wide by AWS API design — the
  # GetAuthorizationToken action has no resource-level permissions at all
  # (AWS's own documentation lists it as one of the few actions that must
  # use Resource "*"). This is an ECR statement, not dynamodb/s3/kms, so it
  # is outside this module's "no Resource *" rule.
  statement {
    sid       = "ECRAuth"
    effect    = "Allow"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid    = "ECRPull"
    effect = "Allow"
    actions = [
      "ecr:BatchGetImage",
      "ecr:GetDownloadUrlOfLayer",
    ]
    # Scoped to repositories under this module's own name prefix — not "*".
    # The default placeholder images (variables.tf's api_image/runner_image)
    # are public.ecr.aws pulls that need no IAM grant at all; this statement
    # only matters once a deploy pipeline points either variable at a
    # private ECR repository named "<name_prefix>-*".
    resources = [
      "arn:${data.aws_partition.current.partition}:ecr:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:repository/${var.name_prefix}-*",
    ]
  }

  # The ":*" suffix is AWS's own documented pattern for granting
  # CloudWatch Logs stream-level actions on every log stream *within* a
  # specific, already-scoped log group — not a resource-wildcard shortcut.
  # There is no narrower resource shape CreateLogStream/PutLogEvents
  # accept; the log GROUP itself (before the ":*") is what scopes this to
  # exactly the two log groups this module owns.
  # tfsec:ignore:aws-iam-no-policy-wildcards
  statement {
    sid    = "WriteOwnLogStream"
    effect = "Allow"
    actions = [
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]
    resources = [
      "${aws_cloudwatch_log_group.api.arn}:*",
      "${aws_cloudwatch_log_group.runner.arn}:*",
    ]
  }
}

resource "aws_iam_policy" "ecs_execution" {
  name   = "${var.name_prefix}-ecs-execution"
  policy = data.aws_iam_policy_document.ecs_execution.json
}

resource "aws_iam_role_policy_attachment" "ecs_execution" {
  role       = aws_iam_role.ecs_execution.name
  policy_arn = aws_iam_policy.ecs_execution.arn
}

# ---------------------------------------------------------------------------
# API service task role
# ---------------------------------------------------------------------------

resource "aws_iam_role" "ecs_api_task" {
  name               = "${var.name_prefix}-ecs-api-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume_role.json

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-ecs-api-task"
  })
}

data "aws_iam_policy_document" "ecs_api_task" {
  statement {
    sid    = "DynamoDBSingleTable"
    effect = "Allow"
    actions = [
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
      "dynamodb:Query",
      "dynamodb:BatchGetItem",
      "dynamodb:BatchWriteItem",
    ]
    resources = [
      var.dynamodb_table_arn,
      "${var.dynamodb_table_arn}/index/*",
    ]
  }

  statement {
    sid    = "EvidenceBucketReadWrite"
    effect = "Allow"
    actions = [
      "s3:GetObject",
      "s3:PutObject",
    ]
    resources = ["${var.evidence_bucket_arn}/*"]
  }

  statement {
    sid       = "EvidenceBucketList"
    effect    = "Allow"
    actions   = ["s3:ListBucket"]
    resources = [var.evidence_bucket_arn]
  }

  statement {
    sid       = "EnqueueRun"
    effect    = "Allow"
    actions   = ["sqs:SendMessage"]
    resources = [var.run_queue_arn]
  }

  statement {
    sid    = "DataPlaneKMS"
    effect = "Allow"
    actions = [
      "kms:Decrypt",
      "kms:GenerateDataKey",
      "kms:GenerateDataKeyWithoutPlaintext",
    ]
    resources = [var.data_kms_key_arn]
  }

  statement {
    sid       = "SecretsPlaneKMS"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = [var.secrets_kms_key_arn]
  }

  statement {
    sid       = "ReadRunnerHMACSecret"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [var.runner_hmac_secret_arn]
  }
}

resource "aws_iam_policy" "ecs_api_task" {
  name   = "${var.name_prefix}-ecs-api-task"
  policy = data.aws_iam_policy_document.ecs_api_task.json
}

resource "aws_iam_role_policy_attachment" "ecs_api_task" {
  role       = aws_iam_role.ecs_api_task.name
  policy_arn = aws_iam_policy.ecs_api_task.arn
}

# ---------------------------------------------------------------------------
# Runner worker task role — narrower than the API's: no DynamoDB access at
# all (the runner reports run events to the API over the HMAC-signed
# POST /internal/runs/{id}/events path, per backend/internal/transport;
# it never talks to DynamoDB directly) and S3 write-only (it uploads
# evidence artifacts; it never needs to read one back).
# ---------------------------------------------------------------------------

resource "aws_iam_role" "ecs_runner_task" {
  name               = "${var.name_prefix}-ecs-runner-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume_role.json

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-ecs-runner-task"
  })
}

data "aws_iam_policy_document" "ecs_runner_task" {
  statement {
    sid       = "EvidenceBucketWrite"
    effect    = "Allow"
    actions   = ["s3:PutObject"]
    resources = ["${var.evidence_bucket_arn}/*"]
  }

  statement {
    sid    = "DataPlaneKMS"
    effect = "Allow"
    actions = [
      "kms:Decrypt",
      "kms:GenerateDataKey",
      "kms:GenerateDataKeyWithoutPlaintext",
    ]
    resources = [var.data_kms_key_arn]
  }

  statement {
    sid       = "SecretsPlaneKMS"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = [var.secrets_kms_key_arn]
  }

  statement {
    sid       = "ReadRunnerHMACSecret"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [var.runner_hmac_secret_arn]
  }
}

resource "aws_iam_policy" "ecs_runner_task" {
  name   = "${var.name_prefix}-ecs-runner-task"
  policy = data.aws_iam_policy_document.ecs_runner_task.json
}

resource "aws_iam_role_policy_attachment" "ecs_runner_task" {
  role       = aws_iam_role.ecs_runner_task.name
  policy_arn = aws_iam_policy.ecs_runner_task.arn
}

# ---------------------------------------------------------------------------
# Lambda run-queue consumer role — reads the SQS run queue and launches one
# runner Fargate task per message. No DynamoDB/S3 data-plane access at all;
# it is a dispatcher, not a data reader/writer.
# ---------------------------------------------------------------------------

resource "aws_iam_role" "lambda_run_queue_consumer" {
  name               = "${var.name_prefix}-lambda-run-queue-consumer"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume_role.json

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-lambda-run-queue-consumer"
  })
}

data "aws_iam_policy_document" "lambda_run_queue_consumer" {
  statement {
    sid    = "ConsumeRunQueue"
    effect = "Allow"
    actions = [
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:GetQueueAttributes",
    ]
    resources = [var.run_queue_arn]
  }

  statement {
    sid       = "DecryptRunQueueMessages"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = [var.data_kms_key_arn]
  }

  statement {
    sid       = "LaunchRunnerTask"
    effect    = "Allow"
    actions   = ["ecs:RunTask"]
    resources = [aws_ecs_task_definition.runner.arn]

    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [aws_ecs_cluster.main.arn]
    }
  }

  # ecs:RunTask requires the caller to also be allowed to pass the task's
  # two IAM roles to the ECS service — scoped to exactly the runner task's
  # own execution/task roles, not every role in the account, and further
  # restricted to only ever be passed to ecs-tasks.amazonaws.com.
  statement {
    sid    = "PassRunnerTaskRoles"
    effect = "Allow"
    actions = [
      "iam:PassRole",
    ]
    resources = [
      aws_iam_role.ecs_execution.arn,
      aws_iam_role.ecs_runner_task.arn,
    ]

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }

  # Same ":*" log-stream-suffix rationale as ecs_execution's
  # WriteOwnLogStream statement above.
  # tfsec:ignore:aws-iam-no-policy-wildcards
  statement {
    sid    = "WriteOwnLogStream"
    effect = "Allow"
    actions = [
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]
    resources = ["${aws_cloudwatch_log_group.run_queue_consumer.arn}:*"]
  }

  # X-Ray tracing (lambda.tf's tracing_config). Both actions are on AWS's
  # own documented list of API calls with no resource-level permissions at
  # all (like ecr:GetAuthorizationToken above) — not an s3/dynamodb/kms
  # statement, so Resource "*" here is the only valid value, not a
  # least-privilege shortcut.
  statement {
    sid    = "XRayTracing"
    effect = "Allow"
    actions = [
      "xray:PutTraceSegments",
      "xray:PutTelemetryRecords",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_policy" "lambda_run_queue_consumer" {
  name   = "${var.name_prefix}-lambda-run-queue-consumer"
  policy = data.aws_iam_policy_document.lambda_run_queue_consumer.json
}

resource "aws_iam_role_policy_attachment" "lambda_run_queue_consumer" {
  role       = aws_iam_role.lambda_run_queue_consumer.name
  policy_arn = aws_iam_policy.lambda_run_queue_consumer.arn
}
