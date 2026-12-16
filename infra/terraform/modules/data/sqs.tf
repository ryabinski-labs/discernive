# Run queue — PRD §8.4 architecture diagram: "SQS  run queue, event
# ingest, issue-filing jobs." One redrive-protected queue plus its DLQ.
# NOTE: FR-7.5/FR-7.6 issue-filing is explicitly out of scope for this run
# (M5, and see docs/adr and the operator feedback that deleted the
# issue-maintainer prompt) — this queue provisions the run-queue/event-
# ingest access pattern PRD §8.5's GSI2 backs; it does not imply
# issue-filing jobs are wired up anywhere yet.

resource "aws_sqs_queue" "run_queue_dlq" {
  name                      = "${var.name_prefix}-run-queue-dlq"
  message_retention_seconds = var.sqs_message_retention_seconds

  kms_master_key_id                 = aws_kms_key.data.arn
  kms_data_key_reuse_period_seconds = 300

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-run-queue-dlq"
  })
}

resource "aws_sqs_queue" "run_queue" {
  name                       = "${var.name_prefix}-run-queue"
  message_retention_seconds  = var.sqs_message_retention_seconds
  visibility_timeout_seconds = var.sqs_visibility_timeout_seconds

  kms_master_key_id                 = aws_kms_key.data.arn
  kms_data_key_reuse_period_seconds = 300

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.run_queue_dlq.arn
    maxReceiveCount     = var.sqs_max_receive_count
  })

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-run-queue"
  })
}

# Restricts the DLQ's redrive source to exactly this queue, so a
# misconfigured/unrelated queue elsewhere in the account cannot be pointed
# at it.
resource "aws_sqs_queue_redrive_allow_policy" "run_queue_dlq" {
  queue_url = aws_sqs_queue.run_queue_dlq.id

  redrive_allow_policy = jsonencode({
    redrivePermission = "byQueue"
    sourceQueueArns   = [aws_sqs_queue.run_queue.arn]
  })
}
