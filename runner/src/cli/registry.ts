import type { CommandSpec } from './types.js';
import { recordCommand } from '../record/record-command.js';
import { replayCommand } from '../record/replay-command.js';
import { heartbeatCommand } from './commands/heartbeat-command.js';
import { runCommand } from './commands/run-command.js';

/** Every subcommand the CLI exposes, in the order `--help` lists them. */
export const COMMANDS: readonly CommandSpec[] = [runCommand, recordCommand, replayCommand, heartbeatCommand];
