import { describe, expect, it } from 'vitest';
import { asToolResult } from '../sdk/agent-tool.js';
import { EvidenceRecorder } from '../evidence/recorder.js';
import type { DeviceActionResult, DeviceDriver, ScreenCapture } from '../mobile/driver.js';
import type { DeviceSession } from '../mobile/device.js';
import { DEVICE_LOG_ARTIFACT_LIMIT, createDeviceTools, truncateDeviceLog } from './device-capture.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);

const session: DeviceSession = { platform: 'android', serial: 'emulator-5558', describe: 'fixture', env: {} };

const INTERACTIVE =
  '<hierarchy><node package="com.example.app" text="Sign in" clickable="true" bounds="[0,0][100,50]"/></hierarchy>';

interface StubOptions {
  readonly hierarchy?: string;
  readonly log?: string;
  readonly interactionFailure?: string | null;
  readonly screenshot?: ScreenCapture;
}

function stubDriver(options: StubOptions = {}): { driver: DeviceDriver; actions: string[] } {
  const actions: string[] = [];
  const ok = (name: string): Promise<DeviceActionResult> => {
    actions.push(name);
    return Promise.resolve({ ok: true, output: '' });
  };
  const driver: DeviceDriver = {
    session,
    interactionFailure: () => options.interactionFailure ?? null,
    uninstall: () => ok('uninstall'),
    install: () => ok('install'),
    installedApplicationIds: () => Promise.resolve(null),
    launch: () => ok('launch'),
    hierarchy: () => {
      actions.push('hierarchy');
      return Promise.resolve({ ok: true, output: options.hierarchy ?? INTERACTIVE });
    },
    screenshot: () => {
      actions.push('screenshot');
      return Promise.resolve(options.screenshot ?? { png: PNG, truncated: false });
    },
    tap: () => ok('tap'),
    swipe: () => ok('swipe'),
    typeText: () => ok('type'),
    pressBack: () => ok('back'),
    deviceLog: () => {
      actions.push('deviceLog');
      return Promise.resolve(options.log ?? 'W/App: started');
    },
    stop: () => ok('stop'),
  };
  return { driver, actions };
}

function toolsFor(options: StubOptions & { nonDestructiveOnly?: boolean; secrets?: string[] } = {}) {
  const recorder = new EvidenceRecorder(options.secrets ?? []);
  const { driver, actions } = stubDriver(options);
  const tools = createDeviceTools({
    driver,
    recorder,
    applicationId: 'com.example.app',
    ...(options.nonDestructiveOnly === undefined ? {} : { nonDestructiveOnly: options.nonDestructiveOnly }),
  });
  return { tools: tools ?? [], recorder, actions };
}

const emptyContext = {} as never;

describe('createDeviceTools — SC-M06-a: every capture returns a citable evidence_id', () => {
  it('returns a resolvable evidence_id from a screenshot, an inspect, and a log', async () => {
    const { tools, recorder } = toolsFor();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    const shot = await byName.get('device_screenshot')?.run({ summary: 'sign-in screen' }, emptyContext);
    const inspect = await byName.get('device_inspect')?.run({}, emptyContext);
    const log = await byName.get('device_log')?.run({}, emptyContext);

    for (const result of [shot, inspect, log]) {
      const output = result === undefined ? undefined : asToolResult(result).text;
      const id = /evidence_id: (\S+)/.exec(output ?? '')?.[1];
      expect(id, output).toBeTypeOf('string');
      // Citable means resolvable. A ref that names nothing is the dead badge
      // this platform has already shipped once.
      expect(recorder.all().some((item) => item.evidence_id === id)).toBe(true);
    }
  });

  it('uses only kinds that have a producer', async () => {
    const { tools, recorder } = toolsFor();
    for (const tool of tools) {
      await tool.run({ summary: 's', x: 1, y: 2, text: 'a' }, emptyContext);
    }
    // The list is the runner's producible set, not a convenience: storing under
    // a kind nothing produces would put a citable ref in front of the model
    // that resolves to nothing. `log` is on it as of #212 and is what a device
    // log is stored as — the app's own process output, not the bytes a test
    // command printed.
    for (const item of recorder.all()) {
      expect(['screenshot', 'test_output', 'api_response', 'log']).toContain(item.kind);
    }
  });
});

describe('createDeviceTools — SC-M06-b: the action is recorded as structure, not prose', () => {
  it('writes the tap coordinate into the stored call, from the runner and not the model', async () => {
    const { tools, recorder } = toolsFor();
    const tap = tools.find((tool) => tool.name === 'device_tap');

    await tap?.run({ x: 540, y: 1200, summary: 'submit the sign-in form' }, emptyContext);

    const shot = recorder.all().find((item) => item.kind === 'screenshot');
    // Not a sentence. `tap@(540,1200)` is something a report can render, group
    // by, and check a finding against — ADR 0026's whole point.
    expect(shot?.call?.path).toBe('tap@(540,1200)');
  });

  it('does not let the model\'s summary reach the recorded call', async () => {
    const { tools, recorder } = toolsFor();
    const tap = tools.find((tool) => tool.name === 'device_tap');

    await tap?.run({ x: 10, y: 20, summary: 'GET /pretend/this/was/a/path' }, emptyContext);

    const shot = recorder.all().find((item) => item.kind === 'screenshot');
    expect(shot?.call?.path).not.toContain('pretend');
    expect(shot?.call?.path).toBe('tap@(10,20)');
  });

  it('never writes the typed value into the call, since it can be an injected credential', async () => {
    const { tools, recorder } = toolsFor({ secrets: ['NOT-A-REAL-PASSWORD'] });
    const type = tools.find((tool) => tool.name === 'device_type');

    await type?.run({ text: 'NOT-A-REAL-PASSWORD' }, emptyContext);

    const shot = recorder.all().find((item) => item.kind === 'screenshot');
    // `call` is structure rendered verbatim, not body text the recorder
    // redacts — so the value must never get there in the first place.
    expect(shot?.call?.path).toBe('type');
    expect(JSON.stringify(shot?.call)).not.toContain('NOT-A-REAL-PASSWORD');
  });
});

describe('createDeviceTools — SC-M06-c: a device log carrying a secret is redacted before write', () => {
  it('stores the log without the injected token', async () => {
    const token = 'NOT-A-REAL-TENANT-TOKEN-9f8e7d6c';
    const { tools, recorder } = toolsFor({
      secrets: [token],
      log: `W/OkHttp: --> GET /api/me\nW/OkHttp: Authorization: Bearer ${token}\nW/App: 200`,
    });

    await tools.find((tool) => tool.name === 'device_log')?.run({}, emptyContext);

    const stored = recorder.all().find((item) => item.kind === 'log');
    // An app logging its own request headers is one of the likeliest places a
    // tenant credential surfaces on a device.
    expect(stored?.body.includes(token)).toBe(false);
    expect(Buffer.from(stored?.body ?? '', 'utf8').toString()).toContain('[REDACTED]');
  });
});

describe('truncateDeviceLog — SC-M06-d: oversized is truncated with a stated ceiling, never dropped', () => {
  it('keeps the tail and states the ceiling', () => {
    const text = `${'A'.repeat(DEVICE_LOG_ARTIFACT_LIMIT * 2)}FATAL EXCEPTION`;
    const out = truncateDeviceLog(text);
    expect(out.length).toBeLessThanOrEqual(DEVICE_LOG_ARTIFACT_LIMIT + 200);
    // A crash is at the end of a log, not the start — a head-only truncation
    // keeps the boot banner and throws away the reason.
    expect(out.endsWith('FATAL EXCEPTION')).toBe(true);
    expect(out).toContain('ceiling reached');
  });

  it('stores an oversized screenshot rather than dropping it', async () => {
    const { tools, recorder } = toolsFor({ screenshot: { png: PNG, truncated: true } });

    const output = await tools.find((tool) => tool.name === 'device_screenshot')?.run({ summary: 's' }, emptyContext);

    expect(output).toContain('truncated at the artifact ceiling');
    expect(recorder.all().some((item) => item.kind === 'screenshot')).toBe(true);
  });
});

describe('createDeviceTools — what is offered, and what is withheld', () => {
  it('withholds the interaction tools under a non-destructive policy but keeps observation', () => {
    const { tools } = toolsFor({ nonDestructiveOnly: true });
    const names = tools.map((tool) => tool.name);
    // The same split `./browser.ts` makes: photographing a screen changes
    // nothing, tapping a button might, and which buttons are safe is a fact
    // about the product that nothing here can read.
    expect(names).toContain('device_inspect');
    expect(names).toContain('device_screenshot');
    expect(names).not.toContain('device_tap');
    expect(names).not.toContain('device_type');
    // Scrolling does not change what the product stores, and device_swipe is
    // still withheld: a horizontal swipe across a list row is delete on both
    // platforms and a downward one at the top of a list is refresh, and
    // nothing in the arguments tells those apart from a scroll.
    expect(names).not.toContain('device_swipe');
  });

  it('withholds the interaction tools when the driver cannot interact at all', () => {
    const { tools } = toolsFor({ interactionFailure: 'no Maestro on this host' });
    expect(tools.map((tool) => tool.name)).not.toContain('device_tap');
    // Offering a tool that always errors is exactly how a `surface` enum value
    // with no producer looked from the model's side.
    expect(tools.map((tool) => tool.name)).toContain('device_screenshot');
  });

  it('reports launch readiness from device_inspect rather than leaving it to the model', async () => {
    const { tools } = toolsFor({
      hierarchy: '<hierarchy><node package="com.example.app" resource-id="com.example.app:id/splash"/></hierarchy>',
    });
    const output = await tools.find((tool) => tool.name === 'device_inspect')?.run({}, emptyContext);
    expect(output).toContain('launch_reached: false');
  });

  it('refuses a non-numeric coordinate without touching the device', async () => {
    const { tools, actions } = toolsFor();
    const output = await tools.find((tool) => tool.name === 'device_tap')?.run({ x: 'left', y: 20, summary: 's' }, emptyContext);
    expect(output).toContain('must be numbers');
    expect(actions).not.toContain('tap');
  });

  it('stores nothing when a screenshot fails, rather than storing the platform\'s own error', async () => {
    const recorder = new EvidenceRecorder([]);
    const { driver } = stubDriver();
    const tools =
      createDeviceTools({
        driver: { ...driver, screenshot: () => Promise.reject(new Error('device offline')) },
        recorder,
        applicationId: 'com.example.app',
      }) ?? [];

    const output = await tools.find((tool) => tool.name === 'device_screenshot')?.run({ summary: 's' }, emptyContext);

    expect(output).toContain('Nothing was stored');
    expect(recorder.all()).toHaveLength(0);
  });
});

describe('device_swipe — #336: the control below the fold is reachable', () => {
  it('is offered alongside the other interaction tools', () => {
    const { tools } = toolsFor();
    // Its absence is what stopped a live run on a scrollable consent gate: the
    // hierarchy held no clickable node, and the harness had no verb that could
    // have revealed one.
    expect(tools.map((tool) => tool.name)).toContain('device_swipe');
  });

  it('writes both endpoints into the stored call, from the runner and not the model', async () => {
    const { tools, recorder } = toolsFor();
    const swipe = tools.find((tool) => tool.name === 'device_swipe');

    await swipe?.run(
      { from_x: 540, from_y: 1800, to_x: 540, to_y: 600, summary: 'GET /pretend/this/was/a/path' },
      emptyContext,
    );

    const shot = recorder.all().find((item) => item.kind === 'screenshot');
    // Both ends, because a swipe's direction is the whole content of the
    // action — one endpoint would record a gesture that could have gone
    // either way.
    expect(shot?.call?.path).toBe('swipe@(540,1800)->(540,600)');
    expect(shot?.call?.path).not.toContain('pretend');
  });

  it('captures a screenshot after the gesture, so the revealed screen is evidence', async () => {
    const { tools, actions } = toolsFor();
    const swipe = tools.find((tool) => tool.name === 'device_swipe');

    const output = await swipe?.run(
      { from_x: 100, from_y: 900, to_x: 100, to_y: 300, summary: 'scroll to the accept button' },
      emptyContext,
    );

    expect(actions).toEqual(['swipe', 'screenshot']);
    expect(output).toContain('evidence_id: ');
  });

  it('refuses a partial coordinate pair without touching the device', async () => {
    const { tools, actions } = toolsFor();
    // A swipe missing one end is not a shorter swipe; it is an unknown one.
    const output = await tools
      .find((tool) => tool.name === 'device_swipe')
      ?.run({ from_x: 100, from_y: 900, to_x: 100, summary: 's' }, emptyContext);

    expect(output).toContain('must all be numbers');
    expect(actions).not.toContain('swipe');
  });
});

describe('device captures — #340: a collapsed capture says so', () => {
  it('tells the model when a screenshot is byte-identical to an earlier one', async () => {
    // The live shape #340 was filed about: a swipe reveals a screen, a tap on
    // it changes nothing, and the tap's screenshot collapses into the swipe's
    // artifact. The model is handed that id either way, so a finding could
    // otherwise cite "after I tapped Accept" against a record that names no
    // action at all.
    const { tools, recorder } = toolsFor();
    const swipe = tools.find((tool) => tool.name === 'device_swipe');
    const tap = tools.find((tool) => tool.name === 'device_tap');

    const swiped = await swipe?.run(
      { from_x: 540, from_y: 1800, to_x: 540, to_y: 600, summary: 'reveal the content below the fold' },
      emptyContext,
    );
    const tapped = await tap?.run({ x: 540, y: 1200, summary: 'tap Accept' }, emptyContext);

    expect(swiped).not.toContain('byte-identical');
    expect(tapped).toContain('byte-identical');
    expect(tapped).toContain('the screen did not change');

    // One artifact, and it now says the attribution was withdrawn rather than
    // simply having none — which is what a reader could not tell before.
    const shots = recorder.all().filter((item) => item.kind === 'screenshot');
    expect(shots).toHaveLength(1);
    expect(shots[0]?.call).toBeUndefined();
    expect(shots[0]?.call_withdrawn).toBe(true);
    expect(shots[0]?.summary).toBe('after reveal the content below the fold');
  });

  it('says nothing about a collapse when the screen actually changed', async () => {
    const { tools } = toolsFor();
    const swipe = tools.find((tool) => tool.name === 'device_swipe');

    const output = await swipe?.run(
      { from_x: 540, from_y: 1800, to_x: 540, to_y: 600, summary: 'reveal the content below the fold' },
      emptyContext,
    );

    expect(output).not.toContain('byte-identical');
  });
});
