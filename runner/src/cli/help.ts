import type { CommandSpec, FlagSpec } from './types.js';

export const PROGRAM_NAME = 'runner';

function flagUsage(flag: FlagSpec): string {
  const long = `--${flag.name}`;
  const alias = flag.alias !== undefined ? `-${flag.alias}, ` : '';
  const value = flag.isBoolean === true ? '' : ` ${flag.valuePlaceholder ?? '<value>'}`;
  return `${alias}${long}${value}`;
}

function renderFlagLines(flags: readonly FlagSpec[]): string[] {
  if (flags.length === 0) {
    return [];
  }
  const usages = flags.map(flagUsage);
  const width = Math.max(...usages.map((usage) => usage.length));
  return flags.map((flag, i) => {
    const usage = usages[i] ?? '';
    const suffix = flag.required === true ? ' (required)' : '';
    return `        ${usage.padEnd(width)}   ${flag.description}${suffix}`;
  });
}

function renderCommandBlock(command: CommandSpec): string[] {
  const usageHead = command.positional !== undefined
    ? `${command.name} <${command.positional.name}>`
    : command.name;
  const lines = [`  ${usageHead}`, `      ${command.summary}`];
  if (command.positional !== undefined) {
    lines.push(`        <${command.positional.name}>   ${command.positional.description}`);
  }
  lines.push(...renderFlagLines(command.flags));
  return lines;
}

/** Full `--help` text: usage line, every subcommand, and every flag it takes. */
export function renderTopLevelHelp(commands: readonly CommandSpec[]): string {
  const lines: string[] = [
    `${PROGRAM_NAME} — Testing Platform runner CLI`,
    '',
    `Usage: ${PROGRAM_NAME} <command> [options]`,
    '',
    'Commands:',
  ];
  for (const command of commands) {
    lines.push(...renderCommandBlock(command), '');
  }
  lines.push(
    'Global options:',
    '  -h, --help       Show help and exit',
    '  -v, --version    Show the runner version and exit',
    '',
    `Run "${PROGRAM_NAME} <command> --help" to see this same information for one command.`,
  );
  return lines.join('\n');
}

/** `--help` text scoped to a single command, e.g. `runner replay --help`. */
export function renderCommandHelp(command: CommandSpec): string {
  const lines = [
    `${PROGRAM_NAME} ${command.name} — ${command.summary}`,
    '',
    `Usage: ${PROGRAM_NAME} ${command.name}${command.positional !== undefined ? ` <${command.positional.name}>` : ''} [options]`,
    '',
  ];
  if (command.positional !== undefined) {
    lines.push('Arguments:', `  <${command.positional.name}>   ${command.positional.description}`, '');
  }
  if (command.flags.length > 0) {
    lines.push('Options:', ...renderFlagLines(command.flags).map((line) => line.trimStart().replace(/^/, '  ')));
  }
  return lines.join('\n');
}
