# Minimal VPC for the ALB + ECS Fargate tasks + NAT egress. No other task in
# this run provisions networking (see variables.tf's networking comment
# block) — everything here is self-contained to this module and touches
# nothing modules/data creates (DynamoDB/S3/SQS/KMS/SES/Secrets Manager are
# all regional AWS services reached over the public AWS API endpoints, not
# inside this VPC).
#
# Layout: az_count public subnets (ALB, NAT gateway) + az_count private
# subnets (ECS Fargate tasks), one Internet Gateway, one NAT Gateway. A
# single NAT (not one per AZ) is a deliberate cost/complexity tradeoff for
# this compute skeleton — it is a single point of failure for private-subnet
# egress, acceptable for M0/M1 scope; a later task can add one NAT per AZ
# without changing anything downstream of aws_subnet.private[*].id.

# CKV2_AWS_11: VPC flow logs. Deferred — flow logs need their own
# CloudWatch log group/S3 destination and IAM role; wiring them is
# reasonable follow-up hardening once this module is actually applied, not
# a blocker for the M0 compute skeleton this task builds. Tracked here
# rather than silently dropped. checkov 3.3.9's OSS build does not honor
# this inline comment for this graph-based (CKV2_) check — see
# infra/terraform/.checkov.yaml, which enforces the skip via config
# instead, same pattern modules/data already established.
#checkov:skip=CKV2_AWS_11:VPC flow logs are follow-up hardening once this module is actually applied (needs its own log destination + IAM role); not required for the M0/M1 compute skeleton this task builds. Enforced via infra/terraform/.checkov.yaml — see note above.
resource "aws_vpc" "main" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-vpc"
  })
}

# Every VPC gets a default security group whether this module references
# it or not — AWS creates one automatically. Left alone, it permits all
# traffic to/from itself (AWS's own default rule set), which is a live,
# unused attack surface for anything accidentally launched into it without
# an explicit security group. Managing it here with no ingress/egress
# blocks makes Terraform revoke every default rule and enforce deny-all.
resource "aws_default_security_group" "main" {
  vpc_id = aws_vpc.main.id

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-default-deny-all"
  })
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-igw"
  })
}

resource "aws_subnet" "public" {
  count = var.az_count

  vpc_id                  = aws_vpc.main.id
  cidr_block              = cidrsubnet(var.vpc_cidr, 4, count.index)
  availability_zone       = data.aws_availability_zones.available.names[count.index]
  map_public_ip_on_launch = false

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-public-${count.index}"
    Tier = "public"
  })
}

resource "aws_subnet" "private" {
  count = var.az_count

  vpc_id            = aws_vpc.main.id
  cidr_block        = cidrsubnet(var.vpc_cidr, 4, count.index + 8)
  availability_zone = data.aws_availability_zones.available.names[count.index]

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-private-${count.index}"
    Tier = "private"
  })
}

resource "aws_eip" "nat" {
  domain = "vpc"

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-nat"
  })

  depends_on = [aws_internet_gateway.main]
}

resource "aws_nat_gateway" "main" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.public[0].id

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-nat"
  })

  depends_on = [aws_internet_gateway.main]
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-public"
  })
}

resource "aws_route_table_association" "public" {
  count = var.az_count

  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

resource "aws_route_table" "private" {
  vpc_id = aws_vpc.main.id

  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.main.id
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-private"
  })
}

resource "aws_route_table_association" "private" {
  count = var.az_count

  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = aws_route_table.private.id
}

# ---------------------------------------------------------------------------
# Security groups. Modern split ingress/egress rule resources
# (aws_vpc_security_group_*_rule) rather than inline blocks: each rule is
# its own resource with its own required description, which is both more
# auditable and what current checkov/tfsec releases expect for
# CKV_AWS_23-class "rule has no description" findings.
# ---------------------------------------------------------------------------

resource "aws_security_group" "alb" {
  name_prefix = "${var.name_prefix}-alb-"
  description = "Public ALB in front of the API service — ingress from the internet, egress only to the API service security group."
  vpc_id      = aws_vpc.main.id

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-alb"
  })

  lifecycle {
    create_before_destroy = true
  }
}

# The ALB is the platform's intended public entry point (PRD §8.4) —
# 0.0.0.0/0:80 ingress is by design, not an oversight.
#checkov:skip=CKV_AWS_260:This is the public API ALB by design — see aws_security_group.alb's description. HTTPS-only enforcement (redirect-to-https) happens at the listener level once acm_certificate_arn is supplied; :80 stays open unconditionally so the ALB can 301-redirect it once a cert is wired up rather than dropping the connection.
resource "aws_vpc_security_group_ingress_rule" "alb_http" {
  security_group_id = aws_security_group.alb.id
  description       = "HTTP from the internet."
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 80
  to_port           = 80
  ip_protocol       = "tcp"
}

#checkov:skip=CKV_AWS_260:Same as alb_http above — public ALB by design; only created when a certificate is actually supplied.
resource "aws_vpc_security_group_ingress_rule" "alb_https" {
  count = var.acm_certificate_arn != null ? 1 : 0

  security_group_id = aws_security_group.alb.id
  description       = "HTTPS from the internet."
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "alb_to_api" {
  security_group_id            = aws_security_group.alb.id
  description                  = "Forward to the API service on its container port."
  referenced_security_group_id = aws_security_group.api.id
  from_port                    = var.api_container_port
  to_port                      = var.api_container_port
  ip_protocol                  = "tcp"
}

resource "aws_security_group" "api" {
  name_prefix = "${var.name_prefix}-api-"
  description = "API ECS Fargate service — ingress from the ALB only, egress to AWS APIs (DynamoDB/S3/SQS/KMS/Secrets Manager/ECR/CloudWatch Logs) via the NAT gateway."
  vpc_id      = aws_vpc.main.id

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-api"
  })

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_ingress_rule" "api_from_alb" {
  security_group_id            = aws_security_group.api.id
  description                  = "API traffic from the ALB."
  referenced_security_group_id = aws_security_group.alb.id
  from_port                    = var.api_container_port
  to_port                      = var.api_container_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "api_https_egress" {
  security_group_id = aws_security_group.api.id
  description       = "HTTPS to AWS service endpoints (DynamoDB/S3/SQS/KMS/Secrets Manager/ECR/CloudWatch Logs) via the NAT gateway."
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}

resource "aws_security_group" "runner" {
  name_prefix = "${var.name_prefix}-runner-"
  description = "Runner worker ECS Fargate task — no ingress (never accepts inbound connections; invoked per-run by the Lambda consumer via ecs:RunTask), egress to AWS APIs and the API service's HMAC-signed event-ingest endpoint."
  vpc_id      = aws_vpc.main.id

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-runner"
  })

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_egress_rule" "runner_to_api" {
  security_group_id            = aws_security_group.runner.id
  description                  = "POST /internal/runs/{id}/events on the API service (HMAC-signed event ingest)."
  referenced_security_group_id = aws_security_group.api.id
  from_port                    = var.api_container_port
  to_port                      = var.api_container_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "runner_https_egress" {
  security_group_id = aws_security_group.runner.id
  description       = "HTTPS to AWS service endpoints (S3/KMS/Secrets Manager/ECR/CloudWatch Logs) and the Agent SDK's model endpoint, via the NAT gateway."
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}
