import type { FlagSpec, ParsedCommand, PositionalSpec } from './types.js';

/**
 * Parses the argv tail for a single command against its flag/positional
 * contract. Supports `--flag value`, `--flag=value`, `-a value` (alias) and
 * boolean flags (`--verbose`, no value). Never throws — validation failures
 * are returned as messages so the caller can print usage and exit cleanly.
 */
export function parseFlags(
  argv: readonly string[],
  flags: readonly FlagSpec[],
  positional?: PositionalSpec,
): { parsed: ParsedCommand; errors: string[] } {
  const byLongName = new Map(flags.map((flag) => [flag.name, flag]));
  const byAlias = new Map(
    flags.filter((flag) => flag.alias !== undefined).map((flag) => [flag.alias as string, flag]),
  );

  const values: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  const errors: string[] = [];

  let index = 0;
  while (index < argv.length) {
    const token = argv[index];
    if (token === undefined) {
      break;
    }

    if (token === '--') {
      positionals.push(...argv.slice(index + 1));
      break;
    }

    if (token.startsWith('--') || token.startsWith('-')) {
      const isLong = token.startsWith('--');
      const body = isLong ? token.slice(2) : token.slice(1);
      const equalsIndex = body.indexOf('=');
      const rawName = equalsIndex === -1 ? body : body.slice(0, equalsIndex);
      const inlineValue = equalsIndex === -1 ? undefined : body.slice(equalsIndex + 1);

      const flag = isLong ? byLongName.get(rawName) : byAlias.get(rawName);
      if (flag === undefined) {
        errors.push(`Unknown flag "${token}".`);
        index += 1;
        continue;
      }

      if (flag.isBoolean === true) {
        values[flag.name] = true;
        index += 1;
        continue;
      }

      if (inlineValue !== undefined) {
        values[flag.name] = inlineValue;
        index += 1;
        continue;
      }

      const next = argv[index + 1];
      if (next === undefined || next.startsWith('-')) {
        errors.push(`Flag "--${flag.name}" requires a value.`);
        index += 1;
        continue;
      }
      values[flag.name] = next;
      index += 2;
      continue;
    }

    positionals.push(token);
    index += 1;
  }

  for (const flag of flags) {
    if (values[flag.name] === undefined && flag.defaultValue !== undefined) {
      values[flag.name] = flag.defaultValue;
    }
    if (flag.required === true && values[flag.name] === undefined) {
      errors.push(`Missing required flag "--${flag.name}" (${flag.description}).`);
    }
  }

  if (positional !== undefined) {
    if (positional.required && positionals.length === 0) {
      errors.push(`Missing required argument <${positional.name}> (${positional.description}).`);
    }
    if (positionals.length > 1) {
      errors.push(`Unexpected extra argument "${positionals[1] ?? ''}".`);
    }
  } else if (positionals.length > 0) {
    errors.push(`Unexpected argument "${positionals[0] ?? ''}".`);
  }

  return { parsed: { values, positionals }, errors };
}
