# Single-table design per docs/PRD.md §8.5, mirroring
# backend/internal/db/schema.go::CreateTableInput exactly — same primary
# key, same two GSIs with the same names and key schemas, same
# PAY_PER_REQUEST billing. That function is what provisions this table in
# local dev / CI (against DynamoDB Local); this resource is the equivalent
# for a real deployment. If the two drift, backend/internal/db/schema_test.go
# only catches it against DynamoDB Local — there is no automated check that
# this file matches Go, so a change to one must come with the matching
# change to the other.

resource "aws_dynamodb_table" "main" {
  name         = "${var.name_prefix}-table"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "PK"
  range_key    = "SK"

  attribute {
    name = "PK"
    type = "S"
  }

  attribute {
    name = "SK"
    type = "S"
  }

  attribute {
    name = "GSI1PK"
    type = "S"
  }

  attribute {
    name = "GSI1SK"
    type = "S"
  }

  attribute {
    name = "GSI2PK"
    type = "S"
  }

  attribute {
    name = "GSI2SK"
    type = "S"
  }

  # GSI1 — capability history: GSI1PK = PROJECT#<id>#CAP#<key>,
  # GSI1SK = <run_ts>. Per-capability score trend across runs in one query.
  global_secondary_index {
    name            = "GSI1"
    hash_key        = "GSI1PK"
    range_key       = "GSI1SK"
    projection_type = "ALL"
  }

  # GSI2 — run queue/status: GSI2PK = STATUS#<status>, GSI2SK = <ts>.
  # Operator view of queued/active runs in FIFO order.
  global_secondary_index {
    name            = "GSI2"
    hash_key        = "GSI2PK"
    range_key       = "GSI2SK"
    projection_type = "ALL"
  }

  # Run event items (PK=RUN#<run_id>, SK=EVENT#<seq>) are documented in
  # §8.5 as "Live timeline; TTL 90d". A single table-level TTL attribute
  # applies only to items that set it — every other entity simply never
  # populates `expires_at` and is unaffected.
  ttl {
    attribute_name = "expires_at"
    enabled        = true
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled     = true
    kms_key_arn = aws_kms_key.data.arn
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-table"
  })
}
