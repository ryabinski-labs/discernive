import { Buffer } from 'node:buffer';
import { loadEnvConfig } from '../../config/env.js';
import { UsageError } from '../../errors.js';
import { EventTransportClient } from '../../transport/client.js';
import { HMACHTTP } from '../../transport/hmac-http.js';
import type { CommandSpec } from '../types.js';

/**
 * `runner heartbeat --run-id <id>` — posts one signed, HMAC-verified
 * `heartbeat` event to `POST /internal/runs/{id}/events` and exits.
 *
 * This is not part of the §8.4 phase pipeline (`run` owns that, and is not
 * implemented yet — see run-command.ts) — it exists so the docker-compose
 * stack has something concrete to prove end-to-end connectivity with: the
 * runner container resolves the control plane by its compose service DNS
 * name, signs an envelope with the shared secret, and the API accepts and
 * logs it. `backend/cmd/seedrun` (the compose init step) seeds the target
 * run and claims it to "running" before this ever runs, so the single
 * event posted here only ever needs to be a non-transition, "the run is
 * already running" event — see `eventTypePattern`/`runEventTargetStatus` in
 * `backend/internal/runs/service.go`.
 */
export const heartbeatCommand: CommandSpec = {
  name: 'heartbeat',
  summary: 'Post one signed heartbeat event to the control plane and exit (docker-compose smoke test).',
  flags: [
    {
      name: 'run-id',
      description: 'Run id to post the event against — must already exist and be "running" (see backend/cmd/seedrun)',
      required: true,
      valuePlaceholder: '<id>',
    },
    {
      name: 'message',
      description: 'Heartbeat message body',
      valuePlaceholder: '<text>',
      defaultValue: 'runner heartbeat: resolved the control plane and posted a signed event',
    },
  ],
  handler: async (parsed) => {
    const runId = parsed.values['run-id'] as string;
    const message = parsed.values.message as string;

    if (runId.trim().length === 0) {
      throw new UsageError('--run-id must not be empty.');
    }

    const env = loadEnvConfig();
    if (env.controlPlaneUrl === undefined || env.controlPlaneUrl.trim().length === 0) {
      throw new UsageError('CONTROL_PLANE_URL must be set — e.g. http://backend:8080 in docker-compose.yml.');
    }

    const transport = new HMACHTTP(new Uint8Array(Buffer.from(env.runnerHmacSecret, 'utf8')));

    let deliveryError: string | undefined;
    const client = new EventTransportClient({
      baseUrl: env.controlPlaneUrl,
      runId,
      transport,
      onDeliveryError: (event, error, _attempt, willRetry) => {
        if (!willRetry) {
          deliveryError = `${event.eventType}: ${error instanceof Error ? error.message : String(error)}`;
        }
      },
    });

    client.send({ eventType: 'heartbeat', message });
    await client.flush();
    client.close();

    if (deliveryError !== undefined) {
      throw new Error(`runner heartbeat: the control plane did not accept the event — ${deliveryError}`);
    }

    console.log(`runner heartbeat: posted a signed "heartbeat" event for run "${runId}" to ${env.controlPlaneUrl} — accepted.`);
    return 0;
  },
};
