import { describe, expect, it } from 'vitest';
import { EvidenceRecorder } from '../evidence/recorder.js';
import {
  captureConsoleLog,
  type ConsoleEmittingPage,
  formatConsoleLog,
  MAX_BUFFERED_ENTRIES,
  MAX_ENTRIES_PER_ARTIFACT,
  MAX_ENTRY_CHARS,
  PageConsoleLedger,
} from './console-capture.js';

const FIXED_NOW = new Date('2026-08-30T00:00:00.000Z');

/**
 * A page that emits, standing in for Playwright's.
 *
 * `on` is the whole surface the ledger uses, so the stub is the whole surface
 * too — see the note on `ConsoleMessageLike` for why this module does not
 * depend on Playwright's classes.
 */
function emittingPage() {
  const consoleHandlers: ((message: { type(): string; text(): string; location(): Record<string, unknown> }) => void)[] = [];
  const errorHandlers: ((error: Error) => void)[] = [];
  const page = {
    on(event: string, handler: (arg: never) => void) {
      if (event === 'console') consoleHandlers.push(handler as never);
      if (event === 'pageerror') errorHandlers.push(handler as never);
    },
  } as unknown as ConsoleEmittingPage;
  return {
    page,
    console(type: string, text: string, location: Record<string, unknown> = {}) {
      for (const handler of consoleHandlers) handler({ type: () => type, text: () => text, location: () => location });
    },
    pageError(error: Error) {
      for (const handler of errorHandlers) handler(error);
    },
    get listeners() {
      return consoleHandlers.length + errorHandlers.length;
    },
  };
}

describe('PageConsoleLedger — what the page says about itself', () => {
  it('keeps errors and warnings and drops the chatter', () => {
    const ledger = new PageConsoleLedger();
    const emitter = emittingPage();
    ledger.attach(emitter.page);

    emitter.console('error', 'Failed to load resource: 404');
    emitter.console('log', 'checkout: step 2 of 3');
    emitter.console('info', 'analytics ready');
    emitter.console('debug', 'render 41ms');
    emitter.console('warning', 'deprecated prop `size`');

    const drain = ledger.drain();
    // `console.log` is unbounded application chatter with no evidentiary
    // value. A run that stored it would be recording a product's telemetry
    // rather than its defects.
    expect(drain?.entries.map((entry) => entry.text)).toEqual(['Failed to load resource: 404', 'deprecated prop `size`']);
    expect(drain?.errors).toBe(1);
    expect(drain?.warnings).toBe(1);
  });

  it('records an uncaught error by its stack, not its message', () => {
    const ledger = new PageConsoleLedger();
    const emitter = emittingPage();
    ledger.attach(emitter.page);

    const thrown = new Error('Cannot read properties of null (reading value)');
    thrown.stack = 'TypeError: Cannot read properties of null (reading value)\n    at submit (https://app.test/main.js:42:17)';
    emitter.pageError(thrown);

    const entry = ledger.drain()?.entries[0];
    // The frame is the whole value of an uncaught error. A bare "TypeError: x
    // is not a function" names no code, and a finding built on it can only
    // describe the symptom.
    expect(entry?.text).toContain('at submit (https://app.test/main.js:42:17)');
    expect(entry?.severity).toBe('error');
    expect(entry?.source).toBe('uncaught');
  });

  it('reports the location a console message came from, one-based', () => {
    const ledger = new PageConsoleLedger();
    const emitter = emittingPage();
    ledger.attach(emitter.page);

    // Playwright counts lines and columns from zero and every editor and stack
    // trace a reader will compare this against counts from one.
    emitter.console('error', 'boom', { url: 'https://app.test/main.js', lineNumber: 41, columnNumber: 16 });

    expect(ledger.drain()?.entries[0]?.location).toBe('https://app.test/main.js:42:17');
  });

  it('collapses a line repeated in a render loop into one carrying its count', () => {
    const ledger = new PageConsoleLedger();
    const emitter = emittingPage();
    ledger.attach(emitter.page);

    for (let i = 0; i < 12; i += 1) emitter.console('warning', 'each child in a list should have a unique key');
    emitter.console('error', 'boom');

    const drain = ledger.drain();
    // Without this, one re-render loop fills the artifact and pushes every
    // other line out of it — including the error that was worth reading.
    expect(drain?.entries).toHaveLength(2);
    expect(drain?.entries[0]?.repeats).toBe(12);
    // The counts are of lines seen, not of lines kept: 12 warnings happened.
    expect(drain?.warnings).toBe(12);
  });

  it('drains only what is new, and returns null for a page that has gone quiet', () => {
    const ledger = new PageConsoleLedger();
    const emitter = emittingPage();
    ledger.attach(emitter.page);

    emitter.console('error', 'first');
    expect(ledger.drain()?.entries.map((entry) => entry.text)).toEqual(['first']);
    // Nothing new: a tool result must gain nothing at all, not an empty note.
    expect(ledger.drain()).toBeNull();

    emitter.console('error', 'second');
    expect(ledger.drain()?.entries.map((entry) => entry.text)).toEqual(['second']);
  });

  it('attaches once per page, however often the page is prepared', () => {
    const ledger = new PageConsoleLedger();
    const emitter = emittingPage();
    ledger.attach(emitter.page);
    ledger.attach(emitter.page);
    ledger.attach(emitter.page);

    emitter.console('error', 'boom');

    // A re-prepared page double-counting would report three errors where the
    // product produced one, and the count is what a reader weighs.
    expect(emitter.listeners).toBe(2);
    expect(ledger.drain()?.errors).toBe(1);
  });

  it('survives a page that cannot emit at all', () => {
    const ledger = new PageConsoleLedger();
    // The stub case, and the reason `preparePage`'s contract is best-effort: a
    // missing console is not a reason to fail a navigation.
    expect(() => {
      ledger.attach({} as unknown as ConsoleEmittingPage);
    }).not.toThrow();
    expect(ledger.drain()).toBeNull();
  });

  it('truncates a line that is a serialised document rather than a message', () => {
    const ledger = new PageConsoleLedger();
    const emitter = emittingPage();
    ledger.attach(emitter.page);

    emitter.console('error', 'x'.repeat(MAX_ENTRY_CHARS * 3));

    const text = ledger.drain()?.entries[0]?.text ?? '';
    expect(text.length).toBeLessThan(MAX_ENTRY_CHARS + 50);
    expect(text).toContain('[truncated]');
  });

  it('stops buffering at the ceiling and says so rather than reporting a shorter log', () => {
    const ledger = new PageConsoleLedger();
    const emitter = emittingPage();
    ledger.attach(emitter.page);

    for (let i = 0; i < MAX_BUFFERED_ENTRIES + 25; i += 1) emitter.console('error', `boom ${String(i)}`);

    const drain = ledger.drain();
    // A truncated log that reads as a complete one is the failure this
    // platform exists to avoid, so the overflow is carried into the artifact.
    expect(drain?.overflowed).toBe(true);
    expect(drain?.entries.length).toBe(MAX_ENTRIES_PER_ARTIFACT);
    expect(formatConsoleLog('/checkout', drain!)).toContain('not the whole console');
  });
});

describe('formatConsoleLog — the artifact a reader opens', () => {
  it('names the page and shows each line with where it came from', () => {
    const ledger = new PageConsoleLedger();
    const emitter = emittingPage();
    ledger.attach(emitter.page);
    emitter.console('error', 'Failed to load resource: 404', { url: 'https://app.test/logo.png', lineNumber: 0 });

    const body = formatConsoleLog('/checkout', ledger.drain()!);

    expect(body).toContain('Console output while on /checkout');
    expect(body).toContain('[error] console at https://app.test/logo.png:1:1');
    expect(body).toContain('Failed to load resource: 404');
  });

  it('carries no timestamp, so the same defect on the same page is one artifact', () => {
    const first = new PageConsoleLedger();
    const firstEmitter = emittingPage();
    first.attach(firstEmitter.page);
    firstEmitter.console('error', 'boom');

    const second = new PageConsoleLedger();
    const secondEmitter = emittingPage();
    second.attach(secondEmitter.page);
    secondEmitter.console('error', 'boom');

    // An artifact is content-addressed. A body that changed on every capture
    // would show a reader six artifacts where there was one defect.
    expect(formatConsoleLog('/checkout', first.drain()!)).toBe(formatConsoleLog('/checkout', second.drain()!));
  });
});

describe('captureConsoleLog — the evidence and the line the model reads', () => {
  function ledgerWith(emit: (emitter: ReturnType<typeof emittingPage>) => void) {
    const recorder = new EvidenceRecorder([], () => FIXED_NOW);
    const ledger = new PageConsoleLedger();
    const emitter = emittingPage();
    ledger.attach(emitter.page);
    emit(emitter);
    return { recorder, ledger };
  }

  it('stores the log as `log` and hands back an id to cite', () => {
    const { recorder, ledger } = ledgerWith((emitter) => {
      emitter.console('error', 'Failed to load resource: 404');
      emitter.console('warning', 'deprecated prop');
    });

    const notice = captureConsoleLog(recorder, ledger, '/checkout');

    const stored = recorder.all();
    expect(stored).toHaveLength(1);
    // The kind #212 left citable with no producer. This is the producer.
    expect(stored[0]?.kind).toBe('log');
    expect(stored[0]?.content_type).toBe('text/plain');
    expect(stored[0]?.call?.path).toBe('/checkout');
    expect(notice).toContain(`evidence_id: ${String(stored[0]?.evidence_id)} (kind: log)`);
    expect(notice).toContain('1 error and 1 warning');
  });

  it('quotes the first error inline, so the model does not have to spend a turn finding out', () => {
    const { recorder, ledger } = ledgerWith((emitter) => {
      emitter.console('warning', 'deprecated prop');
      emitter.console('error', 'TypeError: submit is not a function');
    });

    const notice = captureConsoleLog(recorder, ledger, '/checkout');

    // The error, not the warning that happened to arrive first: the id alone
    // would say something happened without saying what.
    expect(notice).toContain('first: TypeError: submit is not a function');
  });

  it('says nothing at all when the page ran clean', () => {
    const { recorder, ledger } = ledgerWith((emitter) => {
      emitter.console('log', 'checkout: step 2 of 3');
    });

    expect(captureConsoleLog(recorder, ledger, '/checkout')).toBeNull();
    expect(recorder.all()).toHaveLength(0);
  });

  it('redacts an injected credential the product logged', () => {
    const token = 'NOT-A-REAL-SESSION-TOKEN-4b2c9a11';
    const recorder = new EvidenceRecorder([token], () => FIXED_NOW);
    const ledger = new PageConsoleLedger();
    const emitter = emittingPage();
    ledger.attach(emitter.page);
    // An app that logs its own failed request logs the headers with it, which
    // makes a console line a likelier carrier than most.
    emitter.console('error', `POST /api/session failed — Authorization: Bearer ${token}`);

    captureConsoleLog(recorder, ledger, '/login');

    const stored = recorder.all()[0];
    expect(stored?.body.includes(token)).toBe(false);
    expect(stored?.body).toContain('[REDACTED]');
  });

  it('collapses the same page reporting the same error twice into one artifact', () => {
    const recorder = new EvidenceRecorder([], () => FIXED_NOW);
    const ledger = new PageConsoleLedger();
    const emitter = emittingPage();
    ledger.attach(emitter.page);

    emitter.console('error', 'boom');
    const first = captureConsoleLog(recorder, ledger, '/checkout');
    emitter.console('error', 'boom');
    const second = captureConsoleLog(recorder, ledger, '/checkout');

    expect(first).toBe(second);
    expect(recorder.all()).toHaveLength(1);
  });
});
