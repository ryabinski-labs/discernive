import { describe, expect, it } from 'vitest';
import { parseFlags } from './flags.js';
import type { FlagSpec, PositionalSpec } from './types.js';

const PROJECT_FLAG: FlagSpec = {
  name: 'project',
  alias: 'p',
  description: 'project path',
  required: true,
  valuePlaceholder: '<path>',
};

const VERBOSE_FLAG: FlagSpec = {
  name: 'verbose',
  description: 'be loud',
  isBoolean: true,
};

const FIXTURE_POSITIONAL: PositionalSpec = {
  name: 'fixture',
  description: 'fixture path',
  required: true,
};

describe('parseFlags', () => {
  it('parses --flag value pairs', () => {
    const { parsed, errors } = parseFlags(['--project', './samples/target-cli'], [PROJECT_FLAG]);
    expect(errors).toEqual([]);
    expect(parsed.values.project).toBe('./samples/target-cli');
  });

  it('parses --flag=value form', () => {
    const { parsed, errors } = parseFlags(['--project=./samples/target-cli'], [PROJECT_FLAG]);
    expect(errors).toEqual([]);
    expect(parsed.values.project).toBe('./samples/target-cli');
  });

  it('parses a short alias', () => {
    const { parsed, errors } = parseFlags(['-p', './x'], [PROJECT_FLAG]);
    expect(errors).toEqual([]);
    expect(parsed.values.project).toBe('./x');
  });

  it('parses boolean flags without consuming the next token', () => {
    const { parsed, errors } = parseFlags(
      ['--verbose', '--project', './x'],
      [VERBOSE_FLAG, PROJECT_FLAG],
    );
    expect(errors).toEqual([]);
    expect(parsed.values.verbose).toBe(true);
    expect(parsed.values.project).toBe('./x');
  });

  it('reports a missing required flag', () => {
    const { errors } = parseFlags([], [PROJECT_FLAG]);
    expect(errors).toEqual(['Missing required flag "--project" (project path).']);
  });

  it('reports an unknown flag', () => {
    const { errors } = parseFlags(['--nope', 'x'], [PROJECT_FLAG, VERBOSE_FLAG]);
    expect(errors.some((error) => error.includes('Unknown flag "--nope"'))).toBe(true);
  });

  it('reports a value flag given with no value', () => {
    const { errors } = parseFlags(['--project'], [PROJECT_FLAG]);
    expect(errors.some((error) => error.includes('requires a value'))).toBe(true);
  });

  it('collects a required positional', () => {
    const { parsed, errors } = parseFlags(['fixtures/example-run.json'], [], FIXTURE_POSITIONAL);
    expect(errors).toEqual([]);
    expect(parsed.positionals).toEqual(['fixtures/example-run.json']);
  });

  it('reports a missing required positional', () => {
    const { errors } = parseFlags([], [], FIXTURE_POSITIONAL);
    expect(errors).toEqual(['Missing required argument <fixture> (fixture path).']);
  });

  it('applies a flag default when absent', () => {
    const flagWithDefault: FlagSpec = { ...PROJECT_FLAG, required: false, defaultValue: '.' };
    const { parsed, errors } = parseFlags([], [flagWithDefault]);
    expect(errors).toEqual([]);
    expect(parsed.values.project).toBe('.');
  });

  it('rejects an unexpected extra positional when none is declared', () => {
    const { errors } = parseFlags(['unexpected'], [PROJECT_FLAG]);
    expect(errors.some((error) => error.includes('Unexpected argument'))).toBe(true);
  });
});
