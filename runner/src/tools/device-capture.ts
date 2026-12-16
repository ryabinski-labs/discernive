/**
 * The device tools — what the model is handed for a `mobile` capability, and
 * FR-M6's answer to "who says what the device did".
 *
 * Why this is not `Bash` plus `adb`
 * ---------------------------------
 * Because that is the shape the platform has already been burned by. Invariant
 * 10 / ADR 0026 says the runner records the call it made, and the reason is
 * `../evidence/recorder.ts`'s: a transcript the model retyped into a finding
 * is not evidence of what the product did. `Bash` output passes through the
 * model before anything sees it, so an `adb` session driven that way can only
 * ever produce narration. These tools run the action and store the bytes.
 *
 * It is also the same argument `./cli-capture.ts` makes about `run_command`,
 * and the corpus evidence there is worth repeating: when the only way to
 * describe what had been done was a `test_output` ref with no producer, the
 * model cited one anyway, fourteen times, and every ref named nothing.
 *
 * Structure, not prose (SC-M06-b)
 * -------------------------------
 * Every capture's `call.path` is written by this module from the action it
 * just performed — `tap@(540,1200)`, `screen`, `logcat` — never from anything
 * the model passed. That is what makes a reproduction step something the
 * platform observed rather than something it was told.
 *
 * The `log` kind that does not exist yet
 * --------------------------------------
 * A device log is recorded under `test_output`. `finding.schema.json` has
 * three producible kinds and `log` is not among them — #212 is the issue that
 * gives it one. Storing device logs under a kind that has a producer is the
 * lesser of the two wrongs: the alternative is a citable ref that resolves to
 * nothing, which is exactly the dead badge #212 was filed about.
 */
import type { EvidenceRecorder } from '../evidence/recorder.js';
import type { AgentTool } from '../sdk/agent-tool.js';
import type { DeviceDriver, ScreenPoint } from '../mobile/driver.js';
import { evaluateLaunch } from '../mobile/driver.js';

/** Bytes of a device log stored per capture. A stated truncation is evidence; a dropped artifact is a dead badge. */
export const DEVICE_LOG_ARTIFACT_LIMIT = 256 * 1024;

/** What the model is shown inline. The full bytes live in the artifact. */
const PREVIEW_LIMIT = 4_000;

export interface DeviceToolConfig {
  readonly driver: DeviceDriver;
  readonly recorder: EvidenceRecorder;
  /** The app under test, so `launch` and `stop` need no argument the model could get wrong. */
  readonly applicationId: string;
  /**
   * True when the run may not change the product's state.
   *
   * Withholds the *interaction* tools and keeps the observation ones, which is
   * the same split `./browser.ts` makes: photographing a screen changes
   * nothing, tapping a button might. Not a guess about which buttons are safe
   * — that is a fact about the product and nothing here can read it.
   */
  readonly nonDestructiveOnly?: boolean;
}

/** Renders a point the way `call.path` carries it: rounded, so a recorded step is the pixel the device was actually given. */
function describePoint(point: ScreenPoint): string {
  return `${String(Math.round(point.x))},${String(Math.round(point.y))}`;
}

/** Truncates with the ceiling stated, keeping the tail — a crash is at the end of a log, not the start. */
export function truncateDeviceLog(text: string, limit = DEVICE_LOG_ARTIFACT_LIMIT): string {
  if (text.length <= limit) return text;
  return `[earlier device log omitted; ${String(limit)}-byte ceiling reached]\n\n${text.slice(-limit)}`;
}

export const DEVICE_INSTRUCTIONS =
  'This product ships a mobile app and a device is running it. Use device_inspect to read what is on ' +
  'screen before acting — it returns the view hierarchy with each element\'s bounds — then device_tap ' +
  'with coordinates from those bounds. When the hierarchy reports a scrollable element and the control ' +
  'you need is not in it, the control is below the fold: device_swipe upward inside that element\'s ' +
  'bounds and inspect again. Screenshot every capability you test: a mobile finding with no ' +
  'screenshot behind it cannot be checked by a reader. Do not read the app\'s source to decide whether ' +
  'a capability works; only what the device did counts.';

/**
 * Builds the device tools, or `null` when this run has no device to point them
 * at. Null rather than tools that always error: an offered tool that cannot
 * work is exactly how a `surface` enum value with no producer looked from the
 * model's side, which is the defect this whole epic started from.
 */
export function createDeviceTools(config: DeviceToolConfig): AgentTool[] | null {
  const { driver, recorder, applicationId } = config;
  const interactive = config.nonDestructiveOnly !== true && driver.interactionFailure() === null;

  const capture = async (
    action: string,
    summary: string,
  ): Promise<{ line: string }> => {
    const shot = await driver.screenshot();
    const stored = recorder.recordBinary({
      kind: 'screenshot',
      contentType: 'image/png',
      summary,
      bytes: shot.png,
      // Written here from the action just performed, never from anything the
      // model passed. ADR 0026: the runner records the call it made.
      call: { path: action },
    });
    // A screen that is byte-identical to one already captured collapses into
    // it, and the recorder withdraws the attribution because two actions now
    // claim the same pixels (#340). The model is handed that id either way, so
    // it has to be told: a finding that cites this artifact as "after I tapped
    // Accept" would otherwise rest on a record that no longer names the tap —
    // and the collapse itself is the more interesting fact, because it means
    // the action changed nothing on screen.
    const collapsed =
      stored.call_withdrawn === true
        ? '\nThis capture is byte-identical to one taken earlier in this run, so the artifact no longer names a single action: the screen did not change.'
        : '';
    return {
      line: `evidence_id: ${stored.evidence_id}${shot.truncated ? ' (screenshot truncated at the artifact ceiling)' : ''}${collapsed}`,
    };
  };

  const tools: AgentTool[] = [
    {
      name: 'device_inspect',
      description:
        'Returns the view hierarchy currently on the device screen, including each element\'s text, ' +
        'identifier and bounds. Read this before tapping so coordinates come from the device rather ' +
        'than from a guess. Also returns whether the app has reached an interactive screen.',
      parameters: { type: 'object', properties: {}, required: [] },
      async run(): Promise<string> {
        const result = await driver.hierarchy();
        if (result.toolError !== undefined) {
          return `device_inspect: ${result.toolError}`;
        }
        const readiness = evaluateLaunch(result.output, applicationId);
        const stored = recorder.record({
          kind: 'test_output',
          contentType: 'text/xml',
          summary: `view hierarchy — ${readiness.reason}`,
          body: result.output,
          call: { path: 'inspect' },
        });
        const preview =
          result.output.length > PREVIEW_LIMIT ? `${result.output.slice(0, PREVIEW_LIMIT)}\n[preview truncated]` : result.output;
        return [
          `launch_reached: ${String(readiness.launchReached)} (${readiness.reason})`,
          `evidence_id: ${stored.evidence_id}`,
          '',
          preview,
        ].join('\n');
      },
    },
    {
      name: 'device_screenshot',
      description:
        'Photographs the device screen and stores it as evidence. Returns an evidence_id you must cite ' +
        'in any finding this screenshot supports.',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'One line naming what this screen shows, e.g. "sign-in screen after a wrong password".' },
        },
        required: ['summary'],
      },
      async run(input: Record<string, unknown>): Promise<string> {
        const summary = typeof input.summary === 'string' ? input.summary : 'device screen';
        try {
          const { line } = await capture('screen', summary);
          return [`Captured the device screen.`, line, 'Cite this exact evidence_id in any finding it supports.'].join('\n');
        } catch (error) {
          // Not stored as evidence. A capture that never happened produced no
          // bytes, and recording the runner's own error under `screenshot`
          // would put a platform failure in front of a reader as though the
          // device had shown it.
          return `device_screenshot: the screen could not be captured (${error instanceof Error ? error.message : String(error)}). Nothing was stored.`;
        }
      },
    },
    {
      name: 'device_log',
      description:
        'Returns the device log since the app started and stores it as evidence. Use it to show what a ' +
        'crash or an error actually was, rather than describing it.',
      parameters: { type: 'object', properties: {}, required: [] },
      async run(): Promise<string> {
        const text = truncateDeviceLog(await driver.deviceLog());
        // Redaction happens inside the recorder, over the exact literals the
        // run injected — a device log is one of the likelier places a tenant
        // token surfaces, because an app logs its own request headers.
        //
        // `log`, not `test_output`. Logcat is the app's own process output,
        // which is what `log` means; `test_output` is the bytes a test command
        // the runner executed printed, which is what `cli-capture.ts` stores.
        // The kind was the second one only because `log` had no producer when
        // this was written, and a crash filed under the kind that means "we
        // ran a test" tells a reader the wrong thing about where it came from.
        const stored = recorder.record({
          kind: 'log',
          contentType: 'text/plain',
          summary: `device log for ${applicationId}`,
          body: text,
          call: { path: 'device_log' },
        });
        const preview = text.length > PREVIEW_LIMIT ? `${text.slice(-PREVIEW_LIMIT)}\n[preview shows the tail only]` : text;
        return [`evidence_id: ${stored.evidence_id}`, '', preview].join('\n');
      },
    },
  ];

  if (!interactive) {
    return tools;
  }

  tools.push(
    {
      name: 'device_tap',
      description:
        'Taps the device screen at a coordinate. Take the coordinate from the centre of an element\'s ' +
        'bounds as reported by device_inspect. A screenshot is captured automatically after the tap.',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'number', description: 'Horizontal pixel coordinate.' },
          y: { type: 'number', description: 'Vertical pixel coordinate.' },
          summary: { type: 'string', description: 'What this tap is meant to do, e.g. "submit the sign-in form".' },
        },
        required: ['x', 'y', 'summary'],
      },
      async run(input: Record<string, unknown>): Promise<string> {
        const x = typeof input.x === 'number' ? input.x : Number.NaN;
        const y = typeof input.y === 'number' ? input.y : Number.NaN;
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          return 'device_tap: "x" and "y" must be numbers. Nothing was tapped.';
        }
        const summary = typeof input.summary === 'string' ? input.summary : 'tap';
        const result = await driver.tap(x, y);
        if (result.toolError !== undefined) return `device_tap: ${result.toolError}`;
        const { line } = await capture(`tap@(${String(Math.round(x))},${String(Math.round(y))})`, `after ${summary}`);
        return [`Tapped (${String(Math.round(x))}, ${String(Math.round(y))}).`, line].join('\n');
      },
    },
    {
      name: 'device_swipe',
      // Grouped with the interaction tools rather than the observation ones,
      // which is not obvious: scrolling does not change what the product
      // stores. A swipe does, though — a horizontal one across a list row is
      // delete on both platforms, and a downward one at the top of a list is
      // refresh. The gesture cannot be told apart from those by its arguments,
      // so it sits on the side of the split that assumes it changed something.
      description:
        'Drags a finger across the device screen. This is how content below the fold is reached: to ' +
        'scroll down through a screen, swipe from a lower point to a higher one (a larger y to a smaller ' +
        'y) inside the scrollable element\'s bounds. A screenshot is captured automatically afterwards; ' +
        'call device_inspect after it to read the hierarchy the swipe revealed.',
      parameters: {
        type: 'object',
        properties: {
          from_x: { type: 'number', description: 'Horizontal pixel coordinate the finger starts at.' },
          from_y: { type: 'number', description: 'Vertical pixel coordinate the finger starts at.' },
          to_x: { type: 'number', description: 'Horizontal pixel coordinate the finger ends at.' },
          to_y: { type: 'number', description: 'Vertical pixel coordinate the finger ends at.' },
          summary: {
            type: 'string',
            description: 'What this swipe is meant to reveal, e.g. "scroll to the accept button".',
          },
        },
        required: ['from_x', 'from_y', 'to_x', 'to_y', 'summary'],
      },
      async run(input: Record<string, unknown>): Promise<string> {
        const point = (xKey: string, yKey: string): ScreenPoint | null => {
          const x = input[xKey];
          const y = input[yKey];
          if (typeof x !== 'number' || !Number.isFinite(x)) return null;
          if (typeof y !== 'number' || !Number.isFinite(y)) return null;
          return { x, y };
        };
        const from = point('from_x', 'from_y');
        const to = point('to_x', 'to_y');
        if (from === null || to === null) {
          return 'device_swipe: "from_x", "from_y", "to_x" and "to_y" must all be numbers. Nothing was swiped.';
        }
        const summary = typeof input.summary === 'string' ? input.summary : 'swipe';
        const result = await driver.swipe(from, to);
        if (result.toolError !== undefined) return `device_swipe: ${result.toolError}`;
        const path = `swipe@(${describePoint(from)})->(${describePoint(to)})`;
        const { line } = await capture(path, `after ${summary}`);
        return [`Swiped (${describePoint(from)}) to (${describePoint(to)}).`, line].join('\n');
      },
    },
    {
      name: 'device_type',
      description:
        'Types text into whatever is focused on the device. Tap the field first. The text is passed to ' +
        'the device as a single value and is never interpreted as a command.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'The literal text to type.' },
        },
        required: ['text'],
      },
      async run(input: Record<string, unknown>): Promise<string> {
        if (typeof input.text !== 'string') {
          return 'device_type: "text" must be a string. Nothing was typed.';
        }
        const result = await driver.typeText(input.text);
        if (result.toolError !== undefined) return `device_type: ${result.toolError}`;
        // The typed value is deliberately not echoed into `call.path`: it can
        // be a password the run injected, and `call` is structure rendered
        // verbatim rather than body text the recorder redacts.
        const { line } = await capture('type', 'after typing into the focused field');
        return [`Typed ${String(input.text.length)} character(s).`, line].join('\n');
      },
    },
    {
      name: 'device_back',
      description: 'Presses the platform back control. A screenshot is captured automatically afterwards.',
      parameters: { type: 'object', properties: {}, required: [] },
      async run(): Promise<string> {
        const result = await driver.pressBack();
        if (result.toolError !== undefined) return `device_back: ${result.toolError}`;
        const { line } = await capture('back', 'after pressing back');
        return [`Pressed back.`, line].join('\n');
      },
    },
  );

  return tools;
}
