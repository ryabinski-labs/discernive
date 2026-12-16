#!/usr/bin/env node
import { runCli } from './cli/run-cli.js';
import { EnvironScrubUnsupportedError, scrubEnviron } from './sandbox/environ-scrub.js';

// #278. Before anything else, and before any command can spawn a repository
// command: take the platform's secrets out of this process's exec-time environ
// block, which `buildChildEnv` cannot reach and a same-uid child can read
// straight out of /proc. See sandbox/environ-scrub.ts for why an allowlist on
// the child's own environment was never enough.
//
// Advisory, never fatal. A runner that cannot scrub is still a runner carrying
// a documented exposure; refusing to start would turn defence in depth into a
// way for every queued run to stop.
try {
  const result = scrubEnviron();
  if (!result.verified) {
    console.error('runner: environ scrub reported success but its own re-read still found a scrubbed value');
  }
} catch (error: unknown) {
  if (!(error instanceof EnvironScrubUnsupportedError)) {
    console.error(
      'runner: environ scrub failed; platform secrets remain readable via /proc to any process running as this uid:',
      error instanceof Error ? error.message : String(error),
    );
  }
}

runCli(process.argv.slice(2))
  .then((exitCode) => {
    process.exitCode = exitCode;
  })
  .catch((error: unknown) => {
    // Anything reaching here is a bug in the CLI itself, not an
    // anticipated user error — those are all handled inside runCli().
    console.error('runner: unexpected error');
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
