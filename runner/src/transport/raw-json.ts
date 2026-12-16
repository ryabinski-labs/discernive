/**
 * A minimal, non-validating JSON scanner used for exactly one thing: finding
 * the *exact byte span* of a top-level field's value inside a JSON object,
 * without re-serializing it.
 *
 * This exists because of how `backend/internal/transport/envelope.go` signs
 * an envelope's `payload` field. Go's `json.RawMessage` captures a JSON
 * value's bytes verbatim — including whatever internal whitespace the
 * original text happened to have — and `canonicalSigningBytes` signs those
 * exact bytes, never a re-marshaled copy. A JS `JSON.parse` followed by
 * `JSON.stringify` would normalize whitespace (compacting `{\n  "a": 1\n}` to
 * `{"a":1}`) and silently produce a *different* signature for a
 * semantically-identical payload — which is exactly the ambiguity
 * `testdata/README.md` and `canonicalization_security_test.go` call out as a
 * defect. See `envelope.ts`'s `decodeEnvelope`/`encodeEnvelope`, which are
 * the production callers: `decodeEnvelope` uses this to preserve an inbound
 * envelope's payload bytes exactly as received (required for `verify()` to
 * ever succeed against a genuine sender), and the golden-vector tests use it
 * to reproduce the committed fixtures byte-for-byte.
 */

function charAt(text: string, i: number): string {
  return text.charAt(i);
}

function isJsonWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function skipWhitespace(text: string, start: number): number {
  let i = start;
  while (i < text.length && isJsonWhitespace(charAt(text, i))) i++;
  return i;
}

/** Scans a JSON string literal starting at `start` (which must point at the opening `"`). Returns the index just past the closing `"`. */
function scanJsonString(text: string, start: number): number {
  if (charAt(text, start) !== '"') {
    throw new Error(`raw-json: expected '"' at offset ${String(start)}`);
  }
  let i = start + 1;
  let escaped = false;
  while (i < text.length) {
    const ch = charAt(text, i);
    if (escaped) {
      escaped = false;
    } else if (ch === '\\') {
      escaped = true;
    } else if (ch === '"') {
      return i + 1;
    }
    i++;
  }
  throw new Error(`raw-json: unterminated string starting at offset ${String(start)}`);
}

/** Scans a JSON object or array starting at `start` (which must point at `{` or `[`), tracking nesting depth and skipping over string contents so braces/brackets inside strings never affect depth. Returns the index just past the matching closing brace/bracket. */
function scanJsonContainer(text: string, start: number): number {
  const open = charAt(text, start);
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let i = start;
  while (i < text.length) {
    const ch = charAt(text, i);
    if (ch === '"') {
      i = scanJsonString(text, i);
      continue;
    }
    if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  throw new Error(`raw-json: unterminated ${open} starting at offset ${String(start)}`);
}

/** Scans any single JSON value (string, object, array, number, true, false, null) starting at `start`. Returns the index just past the value's last character. */
function scanJsonValue(text: string, start: number): number {
  const ch = charAt(text, start);
  if (ch === '"') return scanJsonString(text, start);
  if (ch === '{' || ch === '[') return scanJsonContainer(text, start);
  // number / true / false / null — scan up to the next structural delimiter or whitespace.
  let i = start;
  while (i < text.length && !isJsonWhitespace(charAt(text, i)) && charAt(text, i) !== ',' && charAt(text, i) !== '}' && charAt(text, i) !== ']') {
    i++;
  }
  if (i === start) {
    throw new Error(`raw-json: could not scan a value at offset ${String(start)}`);
  }
  return i;
}

/**
 * Returns the exact source substring (bytes as UTF-16 code units, which is a
 * bijection onto UTF-8 bytes for the JSON this repo deals with) of `key`'s
 * value at the top level of the JSON object found starting at or after
 * `fromIndex` in `text`. Only top-level keys of *that* object are
 * considered — a same-named key nested inside a nested object or array value
 * is not matched, so this can't mis-fire on `{"payload": {"payload": 1}}`.
 *
 * Throws if `text` (from the first non-whitespace character at/after
 * `fromIndex`) is not a JSON object, or the key isn't present at its top
 * level.
 */
export function extractTopLevelJsonField(text: string, key: string, fromIndex = 0): string {
  let i = skipWhitespace(text, fromIndex);
  if (charAt(text, i) !== '{') {
    throw new Error(`raw-json: extractTopLevelJsonField: expected an object at offset ${String(i)}`);
  }
  i++; // past the opening '{'
  for (;;) {
    i = skipWhitespace(text, i);
    const ch = charAt(text, i);
    if (ch === '}') break;
    if (ch === ',') {
      i++;
      continue;
    }
    const keyStart = i;
    const keyEnd = scanJsonString(text, i);
    const thisKey = JSON.parse(text.slice(keyStart, keyEnd)) as string;
    i = skipWhitespace(text, keyEnd);
    if (charAt(text, i) !== ':') {
      throw new Error(`raw-json: expected ':' after key at offset ${String(i)}`);
    }
    i = skipWhitespace(text, i + 1);
    const valueEnd = scanJsonValue(text, i);
    if (thisKey === key) {
      return text.slice(i, valueEnd);
    }
    i = valueEnd;
  }
  throw new Error(`raw-json: key "${key}" not found at the top level of the object at offset ${String(fromIndex)}`);
}
