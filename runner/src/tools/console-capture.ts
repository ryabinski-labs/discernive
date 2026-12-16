/**
 * The target's own runtime output, as evidence.
 *
 * `models.EvidenceKind` has carried `log` since the vocabulary existed, and
 * until now nothing could produce one. #212 removed `har`, `trace` and `email`
 * for exactly that — an enum value nothing emits is a medium a finding's
 * author may reasonably believe is available — and kept `log` only because 13
 * corpus findings already cite it, so deleting it would have moved published
 * NFR figures for a reason that has nothing to do with any product. It was
 * left as the one promise the report could not keep, waiting on Mode A (#199)
 * to own a target's process.
 *
 * That wait was the mistake. A web target driven through a real Chromium is
 * already emitting its process output, into a stream this runner has always
 * had a handle on and never listened to: the browser console. An uncaught
 * `TypeError`, a rejected promise nobody caught, a subresource that 404s, a
 * CSP violation — these are the product speaking about its own execution,
 * rather than a call this runner made to it, which is precisely what separates
 * `log` from `api_response`.
 *
 * ## Why it is not a tool
 *
 * There is no `browser_console` for the model to call. The capture is a side
 * effect of every page-driving tool, and the reason is the success metric #212
 * wrote for itself: "If HAR and trace never get cited once they exist, the
 * constraint was never the capture path." A tool the model must think to call
 * fails in the case that matters most — the model does not know a console
 * error happened, because not knowing is the whole defect. Before this, a page
 * that threw on submit reached the model as a rendering that did not change,
 * and the write-up that followed described a symptom and invented a cause. The
 * error is now put in front of it, already stored, with an id to cite.
 *
 * ## What is captured, and what is dropped
 *
 * `error` and `warning` console messages, and every uncaught page error. Not
 * `console.log`/`info`/`debug`: those are unbounded application chatter with
 * no evidentiary value, and a run that stored them would be recording a
 * product's telemetry rather than its defects. The residue is real and is
 * stated rather than papered over — a product that reports its own failures at
 * `info`, or through a logger that never reaches the console at all, is
 * invisible here, and this module's silence is not evidence that a page ran
 * clean.
 *
 * Redaction is the recorder's, over the run's injected credentials, and a
 * console line is a likelier carrier than most: an app that logs its own
 * failed request logs the headers with it.
 */
import type { EvidenceRecorder } from '../evidence/recorder.js';

/**
 * One console line's severity, after mapping.
 *
 * Playwright reports a dozen `ConsoleMessage` types; only these two are kept,
 * and an uncaught page error is folded into `error` because that is what it is
 * to a reader.
 */
export type ConsoleSeverity = 'error' | 'warning';

/** Where the line came from, which changes what it proves. */
export type ConsoleSource = 'console' | 'uncaught';

/** One deduplicated line as it will be written into the artifact. */
export interface ConsoleEntry {
  readonly severity: ConsoleSeverity;
  readonly source: ConsoleSource;
  readonly text: string;
  /** Where the page reported it, or null when it said nothing. */
  readonly location: string | null;
  /** How many times this exact line appeared in the drained window. */
  readonly repeats: number;
}

/** What one drain of the ledger found. Never returned when it found nothing. */
export interface ConsoleDrain {
  readonly entries: readonly ConsoleEntry[];
  readonly errors: number;
  readonly warnings: number;
  /**
   * Whether lines were discarded before they could be counted. Reported
   * rather than hidden: a truncated log that reads as a complete one is the
   * failure mode this platform exists to avoid.
   */
  readonly overflowed: boolean;
}

/**
 * The `ConsoleMessage` surface this needs, structurally.
 *
 * Declared here rather than imported from Playwright for the reason
 * `env/self-provisioned.ts` declares its own `on('pageerror')`: the tests
 * drive this with a stub page, and a nominal dependency on a class the stub
 * cannot construct would make the listener untestable without a real browser.
 */
export interface ConsoleMessageLike {
  type(): string;
  text(): string;
  location(): { url?: string; lineNumber?: number; columnNumber?: number };
}

/** The page surface this attaches to. A real Playwright `Page` satisfies it. */
export interface ConsoleEmittingPage {
  on(event: 'console', handler: (message: ConsoleMessageLike) => void): unknown;
  on(event: 'pageerror', handler: (error: Error) => void): unknown;
}

/** Longest a single line is kept at. A stack trace is useful; a serialised DOM is not. */
export const MAX_ENTRY_CHARS = 1000;

/**
 * Most lines held before the ledger stops accepting them.
 *
 * A page in a render loop can emit thousands of identical warnings a second,
 * and the buffer is memory this run holds for as long as the browser lives.
 */
export const MAX_BUFFERED_ENTRIES = 500;

/** Most deduplicated lines written into one artifact. */
export const MAX_ENTRIES_PER_ARTIFACT = 50;

function truncate(text: string): string {
  const flattened = text.split('\r\n').join('\n').trimEnd();
  return flattened.length > MAX_ENTRY_CHARS ? `${flattened.slice(0, MAX_ENTRY_CHARS)} [truncated]` : flattened;
}

function describeLocation(location: { url?: string; lineNumber?: number; columnNumber?: number }): string | null {
  const url = location.url;
  if (typeof url !== 'string' || url.length === 0) return null;
  const line = location.lineNumber;
  return typeof line === 'number' ? `${url}:${String(line + 1)}:${String((location.columnNumber ?? 0) + 1)}` : url;
}

interface RawEntry {
  readonly severity: ConsoleSeverity;
  readonly source: ConsoleSource;
  readonly text: string;
  readonly location: string | null;
}

/**
 * Buffers a page's error output between tool calls.
 *
 * One ledger per browser runtime, not per page: a batch that closes a page and
 * opens another is still one run, and an error on the page that was closed is
 * still that run's evidence. `attach` is idempotent per page so a re-prepared
 * page does not double-count.
 */
export class PageConsoleLedger {
  private readonly buffered: RawEntry[] = [];
  private drainedThrough = 0;
  private overflowed = false;
  private readonly attached = new WeakSet<object>();

  /**
   * Starts listening. Best-effort by contract, like everything else
   * `preparePage` does: a page object without `on` is the stub case, and a
   * missing console is not a reason to fail a navigation.
   */
  attach(page: ConsoleEmittingPage): void {
    const listenable = page as { on?: unknown };
    if (typeof listenable.on !== 'function' || this.attached.has(page)) return;
    this.attached.add(page);
    page.on('console', (message) => {
      const type = message.type();
      const severity: ConsoleSeverity | null = type === 'error' ? 'error' : type === 'warning' ? 'warning' : null;
      if (severity === null) return;
      this.push({
        severity,
        source: 'console',
        text: truncate(message.text()),
        location: describeLocation(message.location()),
      });
    });
    page.on('pageerror', (error) => {
      // The stack, not the message: an uncaught error's value is the frame it
      // came from, and a bare "TypeError: x is not a function" names no code.
      this.push({ severity: 'error', source: 'uncaught', text: truncate(error.stack ?? error.message), location: null });
    });
  }

  private push(entry: RawEntry): void {
    if (this.buffered.length >= MAX_BUFFERED_ENTRIES) {
      this.overflowed = true;
      return;
    }
    if (entry.text.length === 0) return;
    this.buffered.push(entry);
  }

  /**
   * Everything seen since the last drain, deduplicated, or `null` when the
   * page has said nothing new.
   *
   * Deduplication is by severity, source, text and location together, so a
   * warning fired once per render collapses to one line carrying its count.
   * Without it a single re-render loop would fill an artifact and push every
   * other line out of it.
   */
  drain(): ConsoleDrain | null {
    const fresh = this.buffered.slice(this.drainedThrough);
    this.drainedThrough = this.buffered.length;
    const overflowed = this.overflowed;
    this.overflowed = false;
    if (fresh.length === 0) {
      return overflowed ? { entries: [], errors: 0, warnings: 0, overflowed } : null;
    }

    const collapsed = new Map<string, ConsoleEntry>();
    for (const entry of fresh) {
      const key = `${entry.severity} ${entry.source} ${entry.location ?? ''} ${entry.text}`;
      const seen = collapsed.get(key);
      collapsed.set(key, seen === undefined ? { ...entry, repeats: 1 } : { ...seen, repeats: seen.repeats + 1 });
    }
    const entries = [...collapsed.values()];
    return {
      entries: entries.slice(0, MAX_ENTRIES_PER_ARTIFACT),
      errors: fresh.filter((entry) => entry.severity === 'error').length,
      warnings: fresh.filter((entry) => entry.severity === 'warning').length,
      overflowed: overflowed || entries.length > MAX_ENTRIES_PER_ARTIFACT,
    };
  }
}

/**
 * The artifact's bytes: the path it was observed on, then the lines.
 *
 * Deliberately carries no timestamp. An artifact is content-addressed, so a
 * body that changed on every capture would store the same page's same error
 * as a new artifact each time it was seen, and a report would show a reader
 * six artifacts where there was one defect.
 */
export function formatConsoleLog(path: string, drain: ConsoleDrain): string {
  const lines = [`Console output while on ${path}`, ''];
  for (const entry of drain.entries) {
    const repeats = entry.repeats > 1 ? ` (seen ${String(entry.repeats)} times)` : '';
    const where = entry.location === null ? '' : ` at ${entry.location}`;
    lines.push(`[${entry.severity}] ${entry.source}${repeats}${where}`);
    lines.push(entry.text);
    lines.push('');
  }
  if (drain.overflowed) {
    lines.push(
      `[the page produced more than this run kept: at most ${String(MAX_ENTRIES_PER_ARTIFACT)} distinct lines per ` +
        `capture and ${String(MAX_BUFFERED_ENTRIES)} in total, so this is not the whole console]`,
    );
  }
  return lines.join('\n').trimEnd();
}

function countPhrase(count: number, noun: string): string | null {
  return count === 0 ? null : `${String(count)} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * Drains the ledger, stores what it found, and returns the line to put in
 * front of the model — or `null` when the page ran clean, which must add
 * nothing at all to a tool result.
 *
 * The first error is quoted inline. The id alone would tell the model that
 * something happened without telling it what, and a model that has to spend a
 * turn finding out will often spend it on something else instead.
 */
export function captureConsoleLog(recorder: EvidenceRecorder, ledger: PageConsoleLedger, path: string): string | null {
  const drain = ledger.drain();
  if (drain === null || drain.entries.length === 0) return null;

  const stored = recorder.record({
    kind: 'log',
    contentType: 'text/plain',
    summary: `console output on ${path}`,
    body: formatConsoleLog(path, drain),
    call: { path },
  });

  const counted = [countPhrase(drain.errors, 'error'), countPhrase(drain.warnings, 'warning')].filter(
    (phrase): phrase is string => phrase !== null,
  );
  const first = drain.entries.find((entry) => entry.severity === 'error') ?? drain.entries[0];
  return [
    `The page reported ${counted.join(' and ')} while this ran. This is the product's own output, not this tool's.`,
    `evidence_id: ${stored.evidence_id} (kind: log) — cite THIS id in any finding about it.`,
    first === undefined ? null : `first: ${first.text.split('\n')[0] ?? ''}`,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
}
