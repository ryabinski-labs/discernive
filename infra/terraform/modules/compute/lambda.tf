# SQS run-queue consumer — see lambda/run_queue_consumer/index.mjs for the
# handler and why it's a Node.js placeholder rather than the Go
# implementation docs/PRD.md's architecture diagram names.
#
# data.archive_file zips the handler at plan/apply time (this task never
# runs either — see infra/terraform/README.md); the output zip is
# git-ignored (infra/terraform/.gitignore), never committed.

data "archive_file" "run_queue_consumer" {
  type        = "zip"
  source_file = "${path.module}/lambda/run_queue_consumer/index.mjs"
  output_path = "${path.module}/lambda/run_queue_consumer.zip"
}

resource "aws_lambda_function" "run_queue_consumer" {
  function_name = "${var.name_prefix}-run-queue-consumer"
  role          = aws_iam_role.lambda_run_queue_consumer.arn

  filename         = data.archive_file.run_queue_consumer.output_path
  source_code_hash = data.archive_file.run_queue_consumer.output_base64sha256

  handler = "index.handler"
  runtime = "nodejs20.x"
  timeout = 30

  # Bounds how many runner tasks a single burst of run-queue messages can
  # launch concurrently — 10 concurrent runs is a deliberate ceiling for
  # this milestone's expected load, not an arbitrary AWS default.
  reserved_concurrent_executions = 10

  tracing_config {
    mode = "Active"
  }

  # Not deployed inside the VPC on purpose: its only job is calling the SQS
  # and ECS AWS APIs (both reached over the public AWS API endpoints from
  # Lambda's own managed networking), and it never talks to DynamoDB/S3/the
  # ALB directly — see lambda/run_queue_consumer/index.mjs. Keeping it out
  # of the VPC avoids needing an ENI/NAT path or VPC interface endpoints for
  # a function with no VPC-resident dependency.
  environment {
    variables = {
      ECS_CLUSTER_ARN            = aws_ecs_cluster.main.arn
      RUNNER_TASK_DEFINITION_ARN = aws_ecs_task_definition.runner.arn
      RUNNER_SUBNET_IDS          = join(",", aws_subnet.private[*].id)
      RUNNER_SECURITY_GROUP_ID   = aws_security_group.runner.id
    }
  }

  # CKV_AWS_116 (DLQ configured) is intentionally not set here: this
  # Lambda's own input is already an SQS event source with a redrive policy
  # to modules/data's run_queue_dlq (modules/data/sqs.tf) — a message that
  # exhausts sqs_max_receive_count lands there. A *second*, Lambda-native
  # DLQ would only catch a different failure class (the invocation itself
  # erroring after successfully receiving the message, which is already the
  # case this handler's rethrow-on-failure covers via SQS's own visibility
  # timeout/redrive) and is redundant with the queue-level redrive policy
  # already in place.
  #checkov:skip=CKV_AWS_116:SQS event source already has a redrive policy to run_queue_dlq (modules/data/sqs.tf) — see comment above.
  #checkov:skip=CKV_AWS_117:Not VPC-resident by design — see the environment block's comment above; this function has no VPC-resident dependency (SQS/ECS are both reached over public AWS API endpoints).
  #checkov:skip=CKV_AWS_173:Environment variables here are AWS resource identifiers (ARNs/subnet/security-group IDs), not secrets — the one credential this module's compute surfaces need (the runner HMAC secret) is injected via ECS "secrets" in ecs.tf, not as a Lambda environment variable.
  #checkov:skip=CKV_AWS_272:Code signing needs a Signer signing profile and a CI/CD pipeline that signs every build — disproportionate for this Node.js placeholder handler (see lambda/run_queue_consumer/index.mjs's own comment on why it's a placeholder), and orthogonal to the runtime replacing it later.

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-run-queue-consumer"
  })

  depends_on = [aws_cloudwatch_log_group.run_queue_consumer]
}

resource "aws_lambda_event_source_mapping" "run_queue_consumer" {
  event_source_arn = var.run_queue_arn
  function_name    = aws_lambda_function.run_queue_consumer.arn

  batch_size                         = 1
  maximum_batching_window_in_seconds = 0
}
