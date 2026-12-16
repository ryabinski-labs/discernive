import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ConfigError } from '../errors.js';
import type { CapturedEvidence } from '../evidence/recorder.js';
import { containsSecretShape, mustRedactBeforeWrite } from '../redact/redact.js';
import {
  checkFixtureMeta,
  checkRecordedMessage,
  type FixtureMeta,
  type RecordedMessage,
  type RunFixture,
} from './fixture-schema.js';

/** A fixture directory's two required files — see docs/CONVENTIONS.md and this task's acceptance criteria. */
export const FIXTURE_META_FILE = 'meta.json';
export const FIXTURE_MESSAGES_FILE = 'messages.ndjson';

/**
 * A fixture's third, optional file: the artifacts the recording run's tools
 * actually captured.
 *
 * Optional because every fixture committed before this existed has none, and
 * a fixture with no `evidence.json` is a fixture whose run captured nothing
 * *that we know of* — which is a different fact from a run that captured
 * nothing, and must not be written as an empty array on its behalf.
 */
export const FIXTURE_EVIDENCE_FILE = 'evidence.json';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNodeErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

async function readRequiredFile(path: string, dir: string, fileName: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isNodeErrnoException(error) && error.code === 'ENOENT') {
      throw new ConfigError(`Fixture not found at "${dir}" (missing ${fileName}).`);
    }
    throw error;
  }
}

/**
 * Reads and schema-validates a recorded fixture from `dir` — `dir` must
 * contain `meta.json` and `messages.ndjson`. Used by `replay` (always,
 * never over the network) and by tests asserting record/replay round-trips
 * — both share this one definition of what a fixture is.
 */
export async function readFixture(dir: string): Promise<RunFixture> {
  const metaPath = join(dir, FIXTURE_META_FILE);
  const metaRaw = await readRequiredFile(metaPath, dir, FIXTURE_META_FILE);

  let metaParsed: unknown;
  try {
    metaParsed = JSON.parse(metaRaw);
  } catch (error) {
    throw new ConfigError(`Fixture meta at "${metaPath}" is not valid JSON: ${errorMessage(error)}`);
  }
  const metaCheck = checkFixtureMeta(metaParsed);
  if (!metaCheck.valid) {
    throw new ConfigError(
      `Fixture meta at "${metaPath}" does not match the fixture-meta schema: ${metaCheck.errors.join('; ')}`,
    );
  }
  const meta = metaParsed as FixtureMeta;

  const messagesPath = join(dir, FIXTURE_MESSAGES_FILE);
  const messagesRaw = await readRequiredFile(messagesPath, dir, FIXTURE_MESSAGES_FILE);

  const messages: RecordedMessage[] = [];
  const lines = messagesRaw.split('\n').filter((line) => line.trim().length > 0);
  lines.forEach((line, index) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new ConfigError(`${messagesPath}:${index + 1} is not valid JSON: ${errorMessage(error)}`);
    }
    const check = checkRecordedMessage(parsed);
    if (!check.valid) {
      throw new ConfigError(
        `${messagesPath}:${index + 1} does not match the recorded-message schema: ${check.errors.join('; ')}`,
      );
    }
    messages.push(parsed as RecordedMessage);
  });

  if (meta.message_count !== messages.length) {
    throw new ConfigError(
      `Fixture at "${dir}" is inconsistent: meta.json says message_count=${meta.message_count} but ` +
        `${FIXTURE_MESSAGES_FILE} has ${messages.length} line(s).`,
    );
  }

  const evidence = await readFixtureEvidence(dir);

  return evidence === undefined ? { meta, messages } : { meta, messages, evidence };
}

/**
 * Reads `evidence.json` if the fixture has one. Absent is not an error: it is
 * the normal state of every fixture recorded before evidence was persisted.
 *
 * A present-but-unreadable file *is* an error. A fixture that claims to carry
 * artifacts and cannot produce them would replay as though it never had any,
 * which is precisely the silent degradation this file exists to end.
 */
async function readFixtureEvidence(dir: string): Promise<CapturedEvidence[] | undefined> {
  const path = join(dir, FIXTURE_EVIDENCE_FILE);
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (isNodeErrnoException(error) && error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ConfigError(`Fixture evidence at "${path}" is not valid JSON: ${errorMessage(error)}`);
  }
  if (!Array.isArray(parsed)) {
    throw new ConfigError(`Fixture evidence at "${path}" must be a JSON array of captured artifacts.`);
  }
  return parsed as CapturedEvidence[];
}

/**
 * Writes a fixture to `dir` as `meta.json` (pretty-printed) plus
 * `messages.ndjson` (one compact JSON object per line, LF-terminated).
 * Every string in both `meta` and every message is redacted via
 * `mustRedactBeforeWrite` before anything reaches disk — `knownSecrets`
 * (an `ANTHROPIC_API_KEY`, any user-supplied secret injected into the
 * recording run) is on top of the unconditional shape-pattern layer, so a
 * fixture is safe to commit even if the caller forgets to pass a value
 * that ended up in the transcript. See docs/CONVENTIONS.md hard invariant
 * 8.
 */
export async function writeFixture(
  dir: string,
  fixture: {
    readonly meta: FixtureMeta;
    readonly messages: readonly RecordedMessage[];
    /**
     * What the run's capture tools produced. Omit when the phase had no
     * recorder; pass the (possibly empty) array when it had one, so a replay
     * can tell "captured nothing" from "nobody was watching".
     */
    readonly evidence?: readonly CapturedEvidence[];
  },
  knownSecrets: readonly string[] = [],
): Promise<void> {
  const metaCheck = checkFixtureMeta(fixture.meta);
  if (!metaCheck.valid) {
    throw new ConfigError(`Refusing to write invalid fixture meta to "${dir}": ${metaCheck.errors.join('; ')}`);
  }
  fixture.messages.forEach((msg, index) => {
    const check = checkRecordedMessage(msg);
    if (!check.valid) {
      throw new ConfigError(`Refusing to write invalid fixture message #${index} to "${dir}": ${check.errors.join('; ')}`);
    }
  });
  if (fixture.meta.message_count !== fixture.messages.length) {
    throw new ConfigError(
      `Refusing to write fixture to "${dir}": meta.message_count=${fixture.meta.message_count} but ` +
        `${fixture.messages.length} message(s) were given.`,
    );
  }

  const redactedMeta = mustRedactBeforeWrite(fixture.meta, knownSecrets);
  const redactedMessages = fixture.messages.map((message) => mustRedactBeforeWrite(message, knownSecrets));

  await mkdir(dir, { recursive: true });
  const ndjson = redactedMessages.map((message) => JSON.stringify(message)).join('\n') + (redactedMessages.length > 0 ? '\n' : '');
  await writeFile(join(dir, FIXTURE_MESSAGES_FILE), ndjson, 'utf8');
  await writeFile(join(dir, FIXTURE_META_FILE), `${JSON.stringify(redactedMeta, null, 2)}\n`, 'utf8');

  if (fixture.evidence !== undefined) {
    await writeFile(join(dir, FIXTURE_EVIDENCE_FILE), `${JSON.stringify(safeEvidence(fixture.evidence, knownSecrets), null, 2)}\n`, 'utf8');
  }
}

/**
 * Drops any artifact that still carries something secret-shaped, and returns
 * the rest.
 *
 * Every other byte of a fixture goes through `mustRedactBeforeWrite`, which
 * layers an unconditional shape-pattern scrub on top of `knownSecrets` — the
 * layer that catches a credential the caller forgot to declare. Artifacts
 * cannot take that layer: an artifact's id is the digest of its bytes, so
 * changing one byte to `[REDACTED]` yields something that no longer hashes to
 * its own name, unresolvable on replay and refused by the control plane on
 * ingest. Writing them unscrubbed instead put a live-looking key into a
 * committed file, which is hard invariant 8 exactly.
 *
 * So the artifact is dropped rather than rewritten. Dropping is a state the
 * system already models — a finding citing it reconciles to `captured: false`,
 * the same as any ref naming nothing — and it costs one exhibit instead of the
 * whole paid recording, which is what throwing here would cost.
 *
 * The count is reported; the value never is, not even in the warning.
 */
function safeEvidence(
  evidence: readonly CapturedEvidence[],
  knownSecrets: readonly string[],
): readonly CapturedEvidence[] {
  const safe = evidence.filter(
    (item) => !containsSecretShape(item.body, knownSecrets) && !containsSecretShape(item.summary, knownSecrets),
  );
  if (safe.length !== evidence.length) {
    console.warn(
      `runner record: ${String(evidence.length - safe.length)} captured artifact(s) still carried secret-shaped content ` +
        `after redaction and were not written to the fixture. Findings citing them will report as not captured.`,
    );
  }
  return safe;
}
