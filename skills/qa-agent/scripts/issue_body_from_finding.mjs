#!/usr/bin/env node
import fs from 'node:fs/promises';

function usage() {
  console.log(`Usage: node scripts/issue_body_from_finding.mjs --type <bug|security|performance|test> --input <finding.json> [--out <file>]

The input JSON may be a single finding or an object with these fields:
summary, environment, severity, steps, expected, actual, evidence, impact,
recommendedFix, notes, trigger, riskIfUntested, recommendedTest, scenario.`);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--type') args.type = argv[++i];
    else if (arg === '--input') args.input = argv[++i];
    else if (arg === '--out') args.out = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

function value(input, key, fallback = '<fill in>') {
  return input[key] || fallback;
}

function list(items) {
  if (Array.isArray(items)) return items.map((item, i) => `${i + 1}. ${item}`).join('\n');
  return items || '1. <fill in>';
}

function bullets(items) {
  if (Array.isArray(items)) return items.map(item => `- ${item}`).join('\n');
  if (items && typeof items === 'object') return Object.entries(items).map(([k, v]) => `- ${k}: ${v}`).join('\n');
  return items || '- <fill in>';
}

function bugTemplate(input) {
  return `## Summary

${value(input, 'summary')}

## Environment

${bullets(input.environment)}

## Severity

${value(input, 'severity', '<Critical | High | Medium | Low>')}

## Steps to Reproduce

${list(input.steps)}

## Expected Result

${value(input, 'expected')}

## Actual Result

${value(input, 'actual')}

## Evidence

${bullets(input.evidence)}

## Impact

${value(input, 'impact')}

## Recommended Fix

${value(input, 'recommendedFix')}

## Regression Test

${bullets(input.regressionTest || input.recommendedTest)}

## Notes

${value(input, 'notes', '')}
`;
}

function testTemplate(input) {
  return `## Summary

${value(input, 'summary')}

## Trigger

${value(input, 'trigger')}

## Risk if Untested

${value(input, 'riskIfUntested')}

## Recommended Test

${bullets(input.recommendedTest)}

## Reproduction / Scenario

${list(input.scenario || input.steps)}

## Notes

${value(input, 'notes', '')}
`;
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help || !args.type || !args.input) {
    usage();
    process.exit(args.help ? 0 : 1);
  }
  const input = JSON.parse(await fs.readFile(args.input, 'utf8'));
  const body = args.type === 'test' ? testTemplate(input) : bugTemplate(input);
  if (args.out) await fs.writeFile(args.out, body);
  else process.stdout.write(body);
}

main().catch(err => {
  console.error(err.stack || err.message);
  process.exit(1);
});
