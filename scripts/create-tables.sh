#!/usr/bin/env bash
# Creates the single-table DynamoDB schema (docs/PRD.md §8.5) against
# DynamoDB Local: one table, PK/SK primary key, GSI1 (capability history)
# and GSI2 (run queue/status), both ALL-projection, pay-per-request billing.
#
# This must stay in lockstep with backend/internal/db.CreateTableInput —
# that Go function builds the identical schema for the package's own tests.
# If you change one, change the other.
#
# Idempotent: if the table already exists, this exits 0 without modifying
# it (DynamoDB Local's create-table call fails on an existing table name,
# so existence is checked first rather than relying on that failure).
#
# Env vars:
#   DYNAMODB_ENDPOINT  DynamoDB Local endpoint (default: http://localhost:21584,
#                       matching docker-compose.yml's DYNAMODB_LOCAL_PORT
#                       default in the 21584-21599 host-port range — see
#                       .env.example)
#   TABLE_NAME         Table name (default: testing-platform, matches
#                       backend/internal/db.DefaultTableName)
#   AWS_REGION         Region DynamoDB Local requires but ignores (default: us-east-1)
set -euo pipefail

DYNAMODB_ENDPOINT="${DYNAMODB_ENDPOINT:-http://localhost:21584}"
TABLE_NAME="${TABLE_NAME:-testing-platform}"
export AWS_REGION="${AWS_REGION:-us-east-1}"
export AWS_ACCESS_KEY_ID="${AWS_ACCESS_KEY_ID:-local}"
export AWS_SECRET_ACCESS_KEY="${AWS_SECRET_ACCESS_KEY:-local}"

aws_ddb() {
	aws dynamodb "$@" --endpoint-url "$DYNAMODB_ENDPOINT" --region "$AWS_REGION"
}

if aws_ddb describe-table --table-name "$TABLE_NAME" >/dev/null 2>&1; then
	echo "create-tables.sh: table '$TABLE_NAME' already exists at $DYNAMODB_ENDPOINT — nothing to do." >&2
	exit 0
fi

echo "create-tables.sh: creating table '$TABLE_NAME' at $DYNAMODB_ENDPOINT ..." >&2

aws_ddb create-table \
	--table-name "$TABLE_NAME" \
	--billing-mode PAY_PER_REQUEST \
	--attribute-definitions \
		AttributeName=PK,AttributeType=S \
		AttributeName=SK,AttributeType=S \
		AttributeName=GSI1PK,AttributeType=S \
		AttributeName=GSI1SK,AttributeType=S \
		AttributeName=GSI2PK,AttributeType=S \
		AttributeName=GSI2SK,AttributeType=S \
	--key-schema \
		AttributeName=PK,KeyType=HASH \
		AttributeName=SK,KeyType=RANGE \
	--global-secondary-indexes \
		'[
			{
				"IndexName": "GSI1",
				"KeySchema": [
					{"AttributeName": "GSI1PK", "KeyType": "HASH"},
					{"AttributeName": "GSI1SK", "KeyType": "RANGE"}
				],
				"Projection": {"ProjectionType": "ALL"}
			},
			{
				"IndexName": "GSI2",
				"KeySchema": [
					{"AttributeName": "GSI2PK", "KeyType": "HASH"},
					{"AttributeName": "GSI2SK", "KeyType": "RANGE"}
				],
				"Projection": {"ProjectionType": "ALL"}
			}
		]' \
	>/dev/null

aws_ddb wait table-exists --table-name "$TABLE_NAME"

echo "create-tables.sh: table '$TABLE_NAME' is ACTIVE with GSI1 and GSI2." >&2
