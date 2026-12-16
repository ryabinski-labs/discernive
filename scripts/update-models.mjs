#!/usr/bin/env node

/**
 * scripts/update-models.mjs
 *
 * Automated helper to update and validate Gemini models across the repository.
 *
 * Usage:
 *   node scripts/update-models.mjs
 *   node scripts/update-models.mjs --replace gemini-3.7-flash gemini-3.8-flash
 *   node scripts/update-models.mjs --replace gemini-3.7-flash gemini-3.8-flash --input 0.75 --output 3.75 --cached 0.075
 *   node scripts/update-models.mjs --check-api
 *   node scripts/update-models.mjs --skip-tests
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const CONFIG_ROOT_PATH = path.join(REPO_ROOT, 'config', 'models.json');
const CONFIG_RUNNER_PATH = path.join(REPO_ROOT, 'runner', 'src', 'config', 'models.json');

const args = process.argv.slice(2);

function printHelp() {
  console.log(`
Model Update Tool
=================

Safely updates, validates, and tests model configuration across the repository.

Usage:
  node scripts/update-models.mjs [options]
  ./scripts/update-models.sh [options]

Options:
  --help                     Show this help message.
  --replace <old> <new>      Replace occurrences of <old> model with <new> in chains.
  --input <rate>             Input price per million tokens (when adding new model rate).
  --output <rate>            Output price per million tokens (when adding new model rate).
  --cached <rate>            Cached input price per million tokens (when adding new model rate).
  --check-api                Ping the Gemini API (using GEMINI_API_KEY) to verify models are active.
  --skip-tests               Skip running runner tests and build verification.

Examples:
  # Validate current config/models.json and run test verification:
  ./scripts/update-models.sh

  # Replace gemini-3.7-flash with gemini-3.8-flash in all chains:
  ./scripts/update-models.sh --replace gemini-3.7-flash gemini-3.8-flash --input 0.75 --output 3.75 --cached 0.075
`);
}

if (args.includes('--help') || args.includes('-h')) {
  printHelp();
  process.exit(0);
}

function getArgValue(flag) {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return null;
}

const replaceOld = getArgValue('--replace');
const replaceNew = replaceOld ? args[args.indexOf('--replace') + 2] : null;
const inputRate = getArgValue('--input');
const outputRate = getArgValue('--output');
const cachedRate = getArgValue('--cached');
const checkApi = args.includes('--check-api');
const skipTests = args.includes('--skip-tests');

// 1. Read existing config
if (!fs.existsSync(CONFIG_ROOT_PATH)) {
  console.error(`Error: Config file not found at ${CONFIG_ROOT_PATH}`);
  process.exit(1);
}

let config;
try {
  config = JSON.parse(fs.readFileSync(CONFIG_ROOT_PATH, 'utf8'));
} catch (err) {
  console.error(`Error parsing JSON at ${CONFIG_ROOT_PATH}: ${err.message}`);
  process.exit(1);
}

// 2. Perform replacement if requested
if (replaceOld && replaceNew) {
  console.log(`\n==> Replacing "${replaceOld}" with "${replaceNew}" in chains...`);

  for (const tier of ['deep', 'fast']) {
    if (Array.isArray(config.chains[tier])) {
      config.chains[tier] = config.chains[tier].map((m) => (m === replaceOld ? replaceNew : m));
    }
  }

  if (!config.pricing[replaceNew]) {
    if (inputRate && outputRate && cachedRate) {
      config.pricing[replaceNew] = {
        inputPerMillion: parseFloat(inputRate),
        outputPerMillion: parseFloat(outputRate),
        cachedInputPerMillion: parseFloat(cachedRate),
      };
      console.log(`    Added pricing for ${replaceNew}: input=$${inputRate}, output=$${outputRate}, cached=$${cachedRate}`);
    } else if (config.pricing[replaceOld]) {
      // Inherit pricing from old model by default
      config.pricing[replaceNew] = { ...config.pricing[replaceOld] };
      console.log(`    Copied pricing for ${replaceNew} from ${replaceOld} (use --input/--output/--cached to customize).`);
    } else {
      console.error(`Error: No pricing found for ${replaceOld} and no --input/--output/--cached specified for ${replaceNew}`);
      process.exit(1);
    }
  }
}

// 3. Validate Configuration Schema and Integrity
console.log('\n==> Validating model configuration...');

if (!config.chains || typeof config.chains !== 'object') {
  console.error('Error: config must have a "chains" object');
  process.exit(1);
}

for (const tier of ['deep', 'fast']) {
  const chain = config.chains[tier];
  if (!Array.isArray(chain) || chain.length === 0) {
    console.error(`Error: chains.${tier} must be a non-empty array of model names`);
    process.exit(1);
  }
  console.log(`  Tier [${tier}]: preferred="${chain[0]}", fallbacks=[${chain.slice(1).join(', ') || 'none'}]`);
}

if (!config.pricing || typeof config.pricing !== 'object') {
  console.error('Error: config must have a "pricing" object');
  process.exit(1);
}

// Ensure every model in every chain has a rate
const missingRates = [];
for (const tier of ['deep', 'fast']) {
  for (const model of config.chains[tier]) {
    if (!config.pricing[model]) {
      missingRates.push({ tier, model });
    }
  }
}

if (missingRates.length > 0) {
  console.error('\nError: The following models in chains are missing pricing entries in "pricing":');
  for (const m of missingRates) {
    console.error(`  - tier "${m.tier}": model "${m.model}"`);
  }
  console.error('Add pricing entries for these models to config/models.json before continuing.');
  process.exit(1);
}

// Validate rates are numbers >= 0
for (const [model, rate] of Object.entries(config.pricing)) {
  for (const field of ['inputPerMillion', 'outputPerMillion', 'cachedInputPerMillion']) {
    if (typeof rate[field] !== 'number' || rate[field] < 0) {
      console.error(`Error: Pricing for "${model}" has invalid "${field}": expected non-negative number, got ${rate[field]}`);
      process.exit(1);
    }
  }
  if (rate.longContext) {
    for (const field of ['inputPerMillion', 'outputPerMillion', 'cachedInputPerMillion']) {
      if (typeof rate.longContext[field] !== 'number' || rate.longContext[field] < 0) {
        console.error(`Error: Long-context pricing for "${model}" has invalid "${field}"`);
        process.exit(1);
      }
    }
  }
}

console.log('  Validation OK: All chain models have complete pricing definitions.');

// 4. Save and sync to runner
const formattedJson = JSON.stringify(config, null, 2) + '\n';
fs.writeFileSync(CONFIG_ROOT_PATH, formattedJson, 'utf8');
fs.writeFileSync(CONFIG_RUNNER_PATH, formattedJson, 'utf8');
console.log(`  Synced configuration to:
    - ${CONFIG_ROOT_PATH}
    - ${CONFIG_RUNNER_PATH}`);

// 5. Optional API Check
if (checkApi) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.warn('\nWarning: --check-api specified, but GEMINI_API_KEY is not set in environment. Skipping API reachability test.');
  } else {
    console.log('\n==> Checking API reachability with GEMINI_API_KEY...');
    const uniqueModels = Array.from(new Set([...config.chains.deep, ...config.chains.fast]));
    let failed = false;
    for (const model of uniqueModels) {
      try {
        process.stdout.write(`  Checking model "${model}"... `);
        const res = spawnSync(
          'curl',
          [
            '-s',
            '-o',
            '/dev/null',
            '-w',
            '%{http_code}',
            `https://generativelanguage.googleapis.com/v1beta/models/${model}?key=${apiKey}`,
          ],
          { encoding: 'utf8' },
        );
        const status = res.stdout.trim();
        if (status === '200') {
          process.stdout.write('OK (200)\n');
        } else if (status === '404') {
          process.stdout.write(`FAILED (404 Not Found - model may be deprecated/unreachable)\n`);
          failed = true;
        } else {
          process.stdout.write(`Warning (HTTP ${status})\n`);
        }
      } catch (err) {
        process.stdout.write(`Error: ${err.message}\n`);
      }
    }
    if (failed) {
      console.error('\nError: One or more models returned 404. Review model identifiers.');
      process.exit(1);
    }
  }
}

// 6. Build and Test Verification
if (!skipTests) {
  console.log('\n==> Running build and tests to verify changes...');

  console.log('  Building runner (tsc)...');
  const buildRes = spawnSync('npm', ['--prefix', 'runner', 'run', 'build'], {
    stdio: 'inherit',
    cwd: REPO_ROOT,
  });
  if (buildRes.status !== 0) {
    console.error('Error: runner build failed.');
    process.exit(buildRes.status || 1);
  }

  console.log('  Running runner unit tests...');
  const testRes = spawnSync('npm', ['--prefix', 'runner', 'test'], {
    stdio: 'inherit',
    cwd: REPO_ROOT,
  });
  if (testRes.status !== 0) {
    console.error('Error: runner tests failed.');
    process.exit(testRes.status || 1);
  }
}

console.log('\nSUCCESS! Model configuration updated, synced, and verified.');
console.log('\nNext steps:');
console.log('  1. Review git diff: git diff config/models.json runner/src/config/models.json');
console.log('  2. If deploying to production, commit changes and follow docs/MODEL_UPDATES.md.');
