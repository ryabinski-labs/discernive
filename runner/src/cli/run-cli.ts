import { NotImplementedError, UsageError } from '../errors.js';
import { parseFlags } from './flags.js';
import { renderCommandHelp, renderTopLevelHelp } from './help.js';
import { COMMANDS } from './registry.js';
import { readRunnerVersion } from './version.js';

const HELP_FLAGS = new Set(['-h', '--help']);
const VERSION_FLAGS = new Set(['-v', '--version']);

export interface CliIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

const defaultIo: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

/**
 * Parses argv, dispatches to the matching subcommand, and returns the
 * process exit code. Never throws — every anticipated failure (bad flags,
 * unknown command, not-yet-implemented feature) is turned into a message on
 * `io.stderr` and a non-zero exit code instead of an unhandled rejection.
 */
export async function runCli(argv: readonly string[], io: CliIo = defaultIo): Promise<number> {
  const [head, ...rest] = argv;

  if (head === undefined || HELP_FLAGS.has(head)) {
    io.stdout(renderTopLevelHelp(COMMANDS));
    return 0;
  }

  if (VERSION_FLAGS.has(head)) {
    io.stdout(readRunnerVersion());
    return 0;
  }

  const command = COMMANDS.find((candidate) => candidate.name === head);
  if (command === undefined) {
    io.stderr(`Unknown command "${head}".\n`);
    io.stdout(renderTopLevelHelp(COMMANDS));
    return 2;
  }

  if (rest.some((token) => HELP_FLAGS.has(token))) {
    io.stdout(renderCommandHelp(command));
    return 0;
  }

  const { parsed, errors } = parseFlags(rest, command.flags, command.positional);
  if (errors.length > 0) {
    for (const error of errors) {
      io.stderr(error);
    }
    io.stderr('');
    io.stdout(renderCommandHelp(command));
    return 2;
  }

  try {
    return await command.handler(parsed);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(error.message);
      io.stdout(renderCommandHelp(command));
      return 2;
    }
    if (error instanceof NotImplementedError) {
      io.stderr(`${error.message}\n`);
      return 1;
    }
    io.stderr(`runner ${command.name} failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
