// SQS run-queue consumer — one Lambda invocation per batch of run-queue
// messages (see lambda.tf's aws_lambda_event_source_mapping). For each
// message this launches exactly one Fargate task from the runner worker's
// task definition (ecs.tf's aws_ecs_task_definition.runner) via ecs:RunTask,
// passing the run identifier through as a container environment override.
//
// docs/PRD.md names the production Lambdas as Go ("Lambdas (Go) — scheduled
// triggers, webhook handlers, SES sends" — PRD §8.1 architecture diagram).
// This Node.js handler is a deliberate placeholder for the compute module's
// structure (task definition, IAM, event source mapping, log group) rather
// than the final implementation — it uses only the AWS SDK v3 clients the
// Node.js 20.x Lambda runtime already bundles, so this module needs no build
// step to be valid, deployable Terraform. A future task can replace this
// file with a Go build artifact without changing anything else in this
// module: the environment-variable contract below (ECS_CLUSTER_ARN,
// RUNNER_TASK_DEFINITION_ARN, RUNNER_SUBNET_IDS, RUNNER_SECURITY_GROUP_ID)
// is the seam.
//
// A message that fails to launch a task is rethrown, not swallowed — SQS
// redelivers it up to modules/data's sqs_max_receive_count, after which its
// own redrive policy moves it to the DLQ. Nothing here retries silently or
// drops a message on the floor.

import { ECSClient, RunTaskCommand } from "@aws-sdk/client-ecs";

const ecs = new ECSClient({});

export const handler = async (event) => {
  const cluster = requireEnv("ECS_CLUSTER_ARN");
  const taskDefinition = requireEnv("RUNNER_TASK_DEFINITION_ARN");
  const subnets = requireEnv("RUNNER_SUBNET_IDS").split(",").filter(Boolean);
  const securityGroup = requireEnv("RUNNER_SECURITY_GROUP_ID");

  const results = await Promise.allSettled(
    (event.Records ?? []).map((record) => launchRunnerTask(record, { cluster, taskDefinition, subnets, securityGroup }))
  );

  const failures = results.filter((r) => r.status === "rejected");
  if (failures.length > 0) {
    for (const failure of failures) {
      console.error("run-queue-consumer: failed to launch runner task", failure.reason);
    }
    throw new Error(`run-queue-consumer: ${failures.length}/${results.length} messages failed to launch a runner task`);
  }
};

async function launchRunnerTask(record, { cluster, taskDefinition, subnets, securityGroup }) {
  const message = JSON.parse(record.body);
  const runId = message.run_id;
  if (!runId) {
    throw new Error(`run-queue-consumer: message ${record.messageId} has no run_id`);
  }

  console.log(`run-queue-consumer: launching runner task for run_id=${runId}`);

  await ecs.send(
    new RunTaskCommand({
      cluster,
      taskDefinition,
      launchType: "FARGATE",
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets,
          securityGroups: [securityGroup],
          assignPublicIp: "DISABLED",
        },
      },
      overrides: {
        containerOverrides: [
          {
            name: "runner",
            environment: [{ name: "RUN_ID", value: String(runId) }],
          },
        ],
      },
    })
  );
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`run-queue-consumer: missing required env var ${name}`);
  }
  return value;
}
