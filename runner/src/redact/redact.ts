/**
 * Secret redaction for anything the runner is about to write to disk —
 * today that's exclusively `record/`'s fixture files, but this module has
 * no fixture-specific knowledge so it can be reused wherever the runner
 * persists model output later. See docs/CONVENTIONS.md hard invariant 8
 * ("Secrets are redacted by internal/redact before anything is persisted —
 * logs, transcripts, evidence, reports") and docs/adr/0003-redact-fail-closed.md.
 *
 * This is a deliberate TypeScript port of backend/internal/redact's design
 * (same two-layer approach, same "[redacted:<label>]" marker format, same
 * pattern set) rather than a shared library, because the runner and the Go
 * control plane are separate deployable processes with no shared code path
 * — see docs/PRD.md §8.2. Keep the two in sync by hand if either's pattern
 * set changes.
 *
 * Two layers, applied in order:
 *   1. `knownSecrets` — literal values the caller knows belong to this run
 *      (an `ANTHROPIC_API_KEY`, a user-supplied env var/secret injected into
 *      the sandbox) are replaced first, in both plain-text and standard
 *      base64-encoded form, so a known value is labeled by its known
 *      identity even if it happens not to match any shape pattern below.
 *   2. Shape patterns — private key blocks, basic-auth URLs, bearer tokens,
 *      JWTs, AWS/GitHub/Slack/Google/Stripe/npm token shapes, and a generic
 *      `key: value` catch-all for anything whose key name looks secret
 *      (password, token, api_key, ...). This is the defense-in-depth layer:
 *      it catches secrets the caller never enumerated.
 *
 * `redactValue` walks an arbitrary JSON-serializable value (what a recorded
 * `SDKMessage` is) and applies both layers to every string it finds, at any
 * depth, in both object values and array elements — an `SDKMessage`'s
 * secret-bearing string can be a tool_use input, a tool_result output, or
 * assistant message text, and this module doesn't try to enumerate which
 * field shapes those are; it treats every string as untrusted.
 */

// ---------------------------------------------------------------------------
// Labels + marker format — kept string-identical to backend/internal/redact
// so a human reading both fixture and backend-log output recognizes the
// same vocabulary.
// ---------------------------------------------------------------------------

export const REDACT_LABELS = {
  knownSecret: 'known_secret',
  knownSecretBase64: 'known_secret_base64',
  privateKeyBlock: 'private_key_block',
  basicAuthUrl: 'basic_auth_url',
  bearerToken: 'bearer_token',
  jwt: 'jwt',
  awsAccessKeyId: 'aws_access_key_id',
  slackToken: 'slack_token',
  slackWebhookUrl: 'slack_webhook_url',
  githubToken: 'github_token',
  googleApiKey: 'google_api_key',
  stripeKey: 'stripe_key',
  npmToken: 'npm_token',
  keyValueSecret: 'key_value_secret',
} as const;

function marker(label: string): string {
  return `[redacted:${label}]`;
}

/** Below this length a "known secret" is refused — an empty string or "ok" would blow away unrelated text everywhere it occurs. */
const MIN_KNOWN_SECRET_LEN = 6;

interface ShapePattern {
  readonly label: string;
  readonly re: RegExp;
  /** Capture group to replace; 0 (or omitted) replaces the whole match. */
  readonly group?: number;
}

// Order matters: more specific shapes run before the generic key/value
// catch-all, so a value matching both a specific shape (e.g. an AWS access
// key ID) and the generic pattern is labeled by the specific, more
// informative shape.
const KEY_NAME_PART =
  '[A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key|credential)[A-Za-z0-9_.-]*';

const SHAPE_PATTERNS: readonly ShapePattern[] = [
  {
    label: REDACT_LABELS.privateKeyBlock,
    re: /-----BEGIN ([A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END ([A-Z0-9 ]+ )?PRIVATE KEY-----/g,
  },
  {
    // scheme://user:pass@host — replace only the "user:pass" credential
    // pair. '[' and ']' excluded from the userinfo class so this can never
    // re-match a "[redacted:<label>]" marker on a second pass.
    label: REDACT_LABELS.basicAuthUrl,
    re: /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^\s:@/[\]]+:[^\s@/[\]]+)@/g,
    group: 1,
  },
  {
    label: REDACT_LABELS.bearerToken,
    re: /\bBearer\s+([A-Za-z0-9\-_.=]+)/gi,
    group: 1,
  },
  {
    label: REDACT_LABELS.jwt,
    re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    label: REDACT_LABELS.awsAccessKeyId,
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    label: REDACT_LABELS.slackToken,
    re: /\bxox[baprs]-[0-9A-Za-z-]{10,72}\b/g,
  },
  {
    label: REDACT_LABELS.slackWebhookUrl,
    re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]+/g,
  },
  {
    label: REDACT_LABELS.githubToken,
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[^\s]{1,512})\b/g,
  },
  {
    label: REDACT_LABELS.googleApiKey,
    re: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    label: REDACT_LABELS.stripeKey,
    re: /\b(?:sk|pk|rk)_(?:test|live)_[0-9A-Za-z]{10,99}\b/g,
  },
  {
    label: REDACT_LABELS.npmToken,
    re: /\bnpm_[A-Za-z0-9]{36}\b/g,
  },
  {
    // Generic catch-all: password=..., api_key: "...", token='...',
    // including JSON's quoted-key shape ("api_key": "...") since every
    // fixture message is JSON. Runs last so anything a more specific
    // pattern already handled is gone.
    //
    // Both '[' and ']' are excluded from the bare-value class so this can
    // never re-match a "[redacted:<label>]" marker on a second pass, the same
    // guard the basic-auth pattern above carries — and the same class
    // backend/internal/redact/patterns.go uses, which this is a port of. With
    // '[' admitted, "tokens: [redacted:key_value_secret]" matched again and
    // redacted to "...secret]]", so redaction was not idempotent: a fixture
    // the recorder had already cleaned still tripped the committed-tree scan
    // in record/fixture-secret-scan.test.ts, which asks exactly whether
    // redacting the file again would change it.
    label: REDACT_LABELS.keyValueSecret,
    re: new RegExp(`["']?\\b(${KEY_NAME_PART})["']?\\s*[:=]\\s*("[^"]*"|'[^']*'|[^\\s"'),}\\[\\]]+)`, 'gi'),
    group: 2,
  },
];

function applyShapePattern(input: string, pattern: ShapePattern): string {
  const group = pattern.group ?? 0;
  if (group === 0) {
    return input.replace(pattern.re, marker(pattern.label));
  }
  return input.replace(pattern.re, (...args: unknown[]) => {
    // String.replace callback args: (match, ...groups, offset, fullString[, namedGroups])
    const groups = args.slice(0, -2) as string[]; // drop offset + fullString (no named groups used above)
    const whole = args[0] as string;
    const captured = groups[group];
    if (captured === undefined) {
      return marker(pattern.label);
    }
    const start = whole.indexOf(captured);
    if (start < 0) {
      return marker(pattern.label);
    }
    return whole.slice(0, start) + marker(pattern.label) + whole.slice(start + captured.length);
  });
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Replaces every literal and standard-base64-encoded occurrence of each non-trivial knownSecrets entry. Runs before the shape patterns. */
function redactKnownSecrets(input: string, knownSecrets: readonly string[]): string {
  let out = input;
  for (const raw of knownSecrets) {
    const secret = raw.trim();
    if (secret.length < MIN_KNOWN_SECRET_LEN) {
      continue;
    }
    out = out.replace(new RegExp(escapeRegExp(secret), 'g'), marker(REDACT_LABELS.knownSecret));
    const encoded = Buffer.from(secret, 'utf8').toString('base64');
    out = out.replace(new RegExp(escapeRegExp(encoded), 'g'), marker(REDACT_LABELS.knownSecretBase64));
  }
  return out;
}

/**
 * Scans `input` for secret-shaped substrings and replaces each with
 * `[redacted:<label>]`, leaving everything else byte-identical. Idempotent:
 * `redactString(redactString(s, k), k) === redactString(s, k)` — an
 * already-emitted `[redacted:<label>]` marker never matches any pattern
 * here, static or knownSecrets-derived (the basic-auth pattern explicitly
 * excludes `[`/`]` from its userinfo class for this reason).
 */
export function redactString(input: string, knownSecrets: readonly string[] = []): string {
  let out = redactKnownSecrets(input, knownSecrets);
  for (const pattern of SHAPE_PATTERNS) {
    out = applyShapePattern(out, pattern);
  }
  return out;
}

/** True if redacting `input` would change it — i.e. it contains at least one secret-shaped or known-secret substring. Shares the same pattern source as `redactString`, so detection and redaction can never drift apart. */
export function containsSecretShape(input: string, knownSecrets: readonly string[] = []): boolean {
  return redactString(input, knownSecrets) !== input;
}

/**
 * Deep-redacts an arbitrary JSON-serializable value: every string, at any
 * depth (object values, array elements, nested structures), is passed
 * through `redactString`. Non-string primitives (numbers, booleans, null)
 * and the structure itself are preserved untouched. This is what a
 * recorded `SDKMessage` — or any other object about to be serialized to a
 * fixture — is run through before it is written.
 */
export function redactValue<T>(value: T, knownSecrets: readonly string[] = []): T {
  if (typeof value === 'string') {
    return redactString(value, knownSecrets) as unknown as T;
  }
  if (Array.isArray(value)) {
    const items = value as unknown[];
    return items.map((entry: unknown) => redactValue(entry, knownSecrets)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactValue(entryValue, knownSecrets);
    }
    return out as T;
  }
  return value;
}

/** Thrown by `mustRedactBeforeWrite` when a known secret survives redaction. Deliberately never includes the secret value itself. */
export class RedactionFailedError extends Error {
  constructor(byteLength: number) {
    super(
      `redact: a known secret survived redaction (serialized length=${byteLength}) — refusing to write. ` +
        'This means a secret value matched neither the known-secrets literal pass nor any shape pattern; ' +
        'see runner/src/redact/redact.ts.',
    );
    this.name = 'RedactionFailedError';
  }
}

/**
 * Belt-and-braces gate every fixture write goes through: redacts `value`
 * exactly as `redactValue` does, then defensively re-scans the redacted
 * result's JSON serialization for every `knownSecrets` entry still being
 * present verbatim. Finding one means the pattern set has a gap for this
 * value's shape — `mustRedactBeforeWrite` throws rather than silently
 * writing a live credential to a file that gets committed to the repo (see
 * `backend/internal/redact/must.go`'s `MustRedactBeforeWrite`, the Go twin
 * of this function, and docs/adr/0003-redact-fail-closed.md).
 */
export function mustRedactBeforeWrite<T>(value: T, knownSecrets: readonly string[] = []): T {
  const redacted = redactValue(value, knownSecrets);
  const serialized = JSON.stringify(redacted);
  for (const raw of knownSecrets) {
    const secret = raw.trim();
    if (secret.length < MIN_KNOWN_SECRET_LEN) {
      continue;
    }
    if (serialized.includes(secret)) {
      throw new RedactionFailedError(serialized.length);
    }
  }
  return redacted;
}
