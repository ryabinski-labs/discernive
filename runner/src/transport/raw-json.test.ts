import { describe, expect, it } from 'vitest';

import { extractTopLevelJsonField } from './raw-json.js';

describe('extractTopLevelJsonField', () => {
  it('extracts a nested object value byte-for-byte, whitespace and all', () => {
    const text = '{\n  "version": "1",\n  "payload": {\n    "a": 1,\n    "b": [1, 2]\n  }\n}';

    expect(extractTopLevelJsonField(text, 'payload')).toBe('{\n    "a": 1,\n    "b": [1, 2]\n  }');
  });

  it('extracts a string value including its surrounding quotes', () => {
    expect(extractTopLevelJsonField('{"a":"hello world"}', 'a')).toBe('"hello world"');
  });

  it('extracts a number, boolean, and null value', () => {
    expect(extractTopLevelJsonField('{"n":42,"t":true,"f":false,"z":null}', 'n')).toBe('42');
    expect(extractTopLevelJsonField('{"n":42,"t":true,"f":false,"z":null}', 't')).toBe('true');
    expect(extractTopLevelJsonField('{"n":42,"t":true,"f":false,"z":null}', 'f')).toBe('false');
    expect(extractTopLevelJsonField('{"n":42,"t":true,"f":false,"z":null}', 'z')).toBe('null');
  });

  it('extracts an empty object and empty array', () => {
    expect(extractTopLevelJsonField('{"o":{},"arr":[]}', 'o')).toBe('{}');
    expect(extractTopLevelJsonField('{"o":{},"arr":[]}', 'arr')).toBe('[]');
  });

  it('does not match a same-named key nested inside another value', () => {
    const text = '{"payload":{"payload":1},"other":2}';

    expect(extractTopLevelJsonField(text, 'payload')).toBe('{"payload":1}');
  });

  it('handles braces and brackets appearing inside string values without miscounting depth', () => {
    const text = '{"a":"{not really nested} [also not]","b":{"real":1}}';

    expect(extractTopLevelJsonField(text, 'b')).toBe('{"real":1}');
  });

  it('handles escaped quotes inside string keys and values', () => {
    const text = String.raw`{"a\"b":"va\"lue","c":1}`;

    expect(extractTopLevelJsonField(text, 'c')).toBe('1');
  });

  it('reads from a fromIndex offset into a larger text', () => {
    const outer = '{"envelope":{"a":1,"payload":{"x":9}}}';
    const envelopeStart = outer.indexOf('{"a":1');

    expect(extractTopLevelJsonField(outer, 'payload', envelopeStart)).toBe('{"x":9}');
  });

  it('throws when the key is not present at the top level', () => {
    expect(() => extractTopLevelJsonField('{"a":1}', 'missing')).toThrow(/not found/i);
  });

  it('throws when the text is not a JSON object', () => {
    expect(() => extractTopLevelJsonField('[1,2,3]', 'a')).toThrow(/expected an object/i);
  });
});
