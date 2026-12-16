resource "aws_ecs_cluster" "main" {
  name = "${var.name_prefix}-cluster"

  setting {
    name  = "containerInsights"
    value = "enabled"
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-cluster"
  })
}

resource "aws_ecs_cluster_capacity_providers" "main" {
  cluster_name = aws_ecs_cluster.main.name

  capacity_providers = ["FARGATE", "FARGATE_SPOT"]

  default_capacity_provider_strategy {
    capacity_provider = "FARGATE"
    weight            = 1
    base              = 1
  }
}

# ---------------------------------------------------------------------------
# API service — long-running, behind the ALB.
# ---------------------------------------------------------------------------

resource "aws_ecs_task_definition" "api" {
  family                   = "${var.name_prefix}-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.api_cpu
  memory                   = var.api_memory
  execution_role_arn       = aws_iam_role.ecs_execution.arn
  task_role_arn            = aws_iam_role.ecs_api_task.arn

  # Only the infra-level wiring this module owns (region/table/port/env)
  # is set here as plaintext environment; the one credential the API needs
  # at boot (the runner<->control-plane HMAC secret) is injected via ECS
  # "secrets" (resolved from Secrets Manager at task start, never baked
  # into the task definition or an image layer) rather than as an
  # environment value. Broader application config (mail mode, auth tenant,
  # app base URL, magic-link TTLs — see backend/internal/config) is
  # deliberately left to task-definition defaults/CI, not hardcoded by the
  # infra module.
  container_definitions = jsonencode([
    {
      name      = "api"
      image     = var.api_image
      essential = true

      portMappings = [
        {
          containerPort = var.api_container_port
          protocol      = "tcp"
        }
      ]

      environment = [
        { name = "APP_ENV", value = var.environment },
        { name = "PORT", value = tostring(var.api_container_port) },
        { name = "TABLE_NAME", value = var.dynamodb_table_name },
        { name = "AWS_REGION", value = data.aws_region.current.name },
      ]

      secrets = [
        { name = "RUNNER_HMAC_SECRET", valueFrom = var.runner_hmac_secret_arn },
      ]

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.api.name
          "awslogs-region"        = data.aws_region.current.name
          "awslogs-stream-prefix" = "ecs"
        }
      }
    }
  ])

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-api"
  })
}

resource "aws_ecs_service" "api" {
  name            = "${var.name_prefix}-api"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.api.arn
  desired_count   = var.api_desired_count
  launch_type     = "FARGATE"

  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  health_check_grace_period_seconds  = 30

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.api.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.api.arn
    container_name   = "api"
    container_port   = var.api_container_port
  }

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-api"
  })

  depends_on = [aws_lb_listener.http]
}

# ---------------------------------------------------------------------------
# Runner worker — Fargate task definition only, no aws_ecs_service.
# docker-compose.yml's `runner` service comment: "in production the runner
# is invoked per-run as a job, never a perpetual process." The Lambda run-
# queue consumer (lambda.tf) launches one task per SQS message via
# ecs:RunTask against this task definition, in the private subnets, with no
# load balancer attachment — a runner task accepts no inbound connections
# (aws_security_group.runner has no ingress rule at all).
# ---------------------------------------------------------------------------

resource "aws_ecs_task_definition" "runner" {
  family                   = "${var.name_prefix}-runner"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.runner_cpu
  memory                   = var.runner_memory
  execution_role_arn       = aws_iam_role.ecs_execution.arn
  task_role_arn            = aws_iam_role.ecs_runner_task.arn

  container_definitions = jsonencode([
    {
      name      = "runner"
      image     = var.runner_image
      essential = true

      environment = [
        { name = "CONTROL_PLANE_URL", value = "http://${aws_lb.api.dns_name}" },
        { name = "RUNNER_LOG_LEVEL", value = "info" },
      ]

      secrets = [
        { name = "RUNNER_HMAC_SECRET", valueFrom = var.runner_hmac_secret_arn },
      ]

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.runner.name
          "awslogs-region"        = data.aws_region.current.name
          "awslogs-stream-prefix" = "ecs"
        }
      }
    }
  ])

  tags = merge(var.tags, {
    Name = "${var.name_prefix}-runner"
  })
}
