import { describe, expect, it } from 'vitest';
import { BringUpClock, DEFAULT_CEILING_MS, summarizeBringUps } from './bringup-clock.js';

/** A clock the test drives by hand — the scenario's `doubles: clock stub`. */
function stubClock(): { now: () => number; advance: (ms: number) => void } {
  let t = 1_000;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe('BringUpClock — states a ceiling and measures against it', () => {
  it('reports nothing measured before any stage has run', () => {
    const clock = new BringUpClock();

    expect(clock.measured).toBe(false);
    expect(clock.elapsedMs).toBe(0);
    expect(clock.ceilingReached).toBe(false);
  });

  it('states a default ceiling derived from ADR 0042 rather than leaving it unset', () => {
    // NFR-M3 asks for a ceiling *stated* and measured. A clock whose ceiling
    // is only ever whatever a caller passes states nothing.
    expect(new BringUpClock().ceilingMs).toBe(DEFAULT_CEILING_MS);
    expect(DEFAULT_CEILING_MS).toBeGreaterThan(11 * 60_000);
  });

  it('refuses a ceiling that cannot be reached', () => {
    expect(() => new BringUpClock({ ceilingMs: 0 })).toThrow(RangeError);
    expect(() => new BringUpClock({ ceilingMs: Number.NaN })).toThrow(RangeError);
  });

  it('records each stage separately and sums them', async () => {
    const { now, advance } = stubClock();
    const clock = new BringUpClock({ ceilingMs: 900_000, now });

    await clock.time('build', () => {
      advance(537_107);
      return Promise.resolve('apk');
    });
    await clock.time('boot', () => {
      advance(96_882);
      return Promise.resolve(null);
    });
    await clock.time('install', () => {
      advance(40_000);
      return Promise.resolve(null);
    });

    const report = clock.report();
    expect(report.stages).toEqual({ build: 537_107, boot: 96_882, install: 40_000 });
    expect(report.elapsed_ms).toBe(673_989);
    // ADR 0042's measured bring-up sits inside the stated ceiling, which is
    // the only reason the ceiling is worth stating at that number.
    expect(report.ceiling_reached).toBe(false);
    expect(report.overrun_ms).toBe(0);
  });

  it('returns the work\'s own value, so timing a stage is not a rewrite of it', async () => {
    const { now } = stubClock();
    const clock = new BringUpClock({ now });

    await expect(clock.time('build', () => Promise.resolve({ artifactPath: '/tmp/app.apk' }))).resolves.toEqual({
      artifactPath: '/tmp/app.apk',
    });
  });

  it('still charges a stage that threw', async () => {
    // The most expensive bring-up there is: twenty minutes spent and no
    // artifact. A clock that only counts successful stages would report that
    // run as having cost nothing.
    const { now, advance } = stubClock();
    const clock = new BringUpClock({ ceilingMs: 900_000, now });

    await expect(
      clock.time('build', () => {
        advance(1_200_000);
        return Promise.reject(new Error('gradle exploded'));
      }),
    ).rejects.toThrow('gradle exploded');

    expect(clock.report().stages.build).toBe(1_200_000);
    expect(clock.ceilingReached).toBe(true);
  });

  it('reports the excess when the ceiling is passed, and never stops anything', async () => {
    const { now, advance } = stubClock();
    const clock = new BringUpClock({ ceilingMs: 900_000, now });

    await clock.time('build', () => {
      advance(1_000_000);
      return Promise.resolve(null);
    });
    await clock.time('boot', () => {
      advance(100_000);
      return Promise.resolve(null);
    });

    const report = clock.report();
    expect(report.ceiling_reached).toBe(true);
    expect(report.overrun_ms).toBe(200_000);
    expect(report.enforcement).toBe('continue');
    // There is deliberately no `exhausted` and no `stop`: this clock has no
    // way to express "and therefore the capability is blocked", which is the
    // outcome NFR-M3 forbids.
    expect(Object.keys(report)).not.toContain('exhausted');
  });

  it('names the per-stage split in the overrun notice, not only the total', () => {
    // ADR 0042's whole finding was that one stage was three quarters of the
    // cost. A notice carrying only the total sends the reader nowhere.
    const clock = new BringUpClock({ ceilingMs: 60_000 });
    clock.record('build', 100_000);
    clock.record('boot', 30_000);

    const notice = clock.overrunNotice();
    expect(notice).toContain('build');
    expect(notice).toContain('boot');
    expect(notice).toContain('1m 40s');
    expect(notice).toContain('measured rather than reported as blocked');
  });

  it('treats a malformed duration as zero rather than corrupting the total', () => {
    const clock = new BringUpClock({ ceilingMs: 1_000 });
    clock.record('build', Number.NaN);
    clock.record('boot', -5_000);

    expect(clock.elapsedMs).toBe(0);
    // Still `measured`: the stages ran, they just reported nothing usable.
    expect(clock.measured).toBe(true);
  });
});

describe('summarizeBringUps — one run, several bring-ups', () => {
  it('has nothing to say about a run with no mobile surface', () => {
    expect(summarizeBringUps([])).toBeUndefined();
  });

  it('sums the cost across batches without multiplying the ceiling', () => {
    // The ceiling is a property of one bring-up. Summing it would produce a
    // number no measurement supports, and would hide a run that paid it twice.
    const one = new BringUpClock({ ceilingMs: 900_000 });
    one.record('build', 800_000);
    const two = new BringUpClock({ ceilingMs: 900_000 });
    two.record('build', 1_000_000);

    const summary = summarizeBringUps([one.report(), two.report()]);

    expect(summary?.ceiling_ms).toBe(900_000);
    expect(summary?.bring_ups).toBe(2);
    expect(summary?.elapsed_ms).toBe(1_800_000);
    expect(summary?.stages).toEqual({ build: 1_800_000 });
  });

  it('reports the ceiling as reached when any single bring-up passed it', () => {
    const inside = new BringUpClock({ ceilingMs: 900_000 });
    inside.record('build', 100_000);
    const over = new BringUpClock({ ceilingMs: 900_000 });
    over.record('build', 1_100_000);

    const summary = summarizeBringUps([inside.report(), over.report()]);

    expect(summary?.ceiling_reached).toBe(true);
    // Summed per bring-up: the one that stayed inside contributes nothing, so
    // the excess describes what was actually overspent.
    expect(summary?.overrun_ms).toBe(200_000);
  });
});
