/**
 * `BringUpClock` — states one wall-clock ceiling over the whole mobile
 * bring-up (build + boot + install + launch), measures what each stage
 * actually cost, and reports the excess when the ceiling is passed.
 *
 * PRD NFR-M3: "Wall-clock ceiling for build + boot + install stated and
 * measured. [...] Per the standing rule, a run that reaches its ceiling
 * finishes measuring and reports the overrun — it never blocks capabilities
 * and scores a fraction."
 *
 * ## What did not exist before this
 *
 * Per-command timeouts did: `build.ts`'s `BUILD_STEP_TIMEOUT_MS`,
 * `device.ts`'s `BOOT_TIMEOUT_MS`, `session.ts`'s `LAUNCH_READY_TIMEOUT_MS`.
 * Each of those bounds one command and none of them adds up, so a run could
 * spend a nineteen-minute build, a two-minute boot and a forty-second install
 * without any of the three noticing that bring-up alone had eaten the phase.
 * The aggregate was never stated, so it was never measured, so NFR-M3 had no
 * term to check a plan against.
 *
 * ## Why it is advisory, and why it has no `'stop'`
 *
 * `budget.ts`'s `BudgetGovernor` carries both `'stop'` and `'continue'`
 * because unbounded spend is unbounded money — there is a real reason to hold
 * the cost ceiling hard. Time is not in that position: every command
 * underneath this clock already has its own hard stop, so the run is bounded
 * whatever this says. Adding a second hard stop over the top would invent a
 * *new* way for a capability to come back `blocked (timeout)`, which is
 * precisely the outcome NFR-M3 and the standing rule forbid — and it is what
 * `phases/testing.ts`'s timebox already does one layer up. So this clock
 * measures and reports; it never stops anything. `enforcement` is carried as
 * a field anyway, so the hand-off says which discipline produced the number
 * rather than leaving a reader to infer it (the same reason
 * `budget.enforcement` is on the wire).
 *
 * ## Where the stated ceiling comes from
 *
 * ADR 0042, measurements 8-10, on the 4 vCPU droplet the platform actually
 * uses: build 8 m 57 s, boot 96.9 s, install 40 s, launch 12 s — about
 * 11 m 30 s end to end for one React Native repository built for one ABI.
 * `DEFAULT_CEILING_MS` is 15 minutes, roughly 1.3x that.
 *
 * That is a *stated* ceiling and not a characterised budget, and the ADR says
 * so itself: two build samples of one repository, one sample each of install
 * and launch. Being advisory is what makes it safe to state on that evidence.
 * An over-estimate costs an unfired notice; an under-estimate costs a notice
 * that fires on a healthy run. Neither costs a capability, which is the whole
 * point — the number can be wrong and the report is still true.
 */

/** What the clock does once the ceiling is passed. One value today; see the module comment. */
export type CeilingEnforcement = 'continue';

/** The bring-up steps this clock separates. Named for the report, not for the code path — a reader asks "what did the build cost", never "what did `buildMobileTarget` cost". */
export type BringUpStage = 'build' | 'boot' | 'install' | 'launch';

const STAGES: readonly BringUpStage[] = ['build', 'boot', 'install', 'launch'];

/**
 * 15 minutes. Derived in the module comment from ADR 0042's measured terms;
 * exported so a caller that wants to say what it enforced can name the same
 * constant rather than re-deriving the number.
 */
export const DEFAULT_CEILING_MS = 900_000;

export interface BringUpClockConfig {
  /** The stated aggregate ceiling. Must be > 0. Defaults to `DEFAULT_CEILING_MS`. */
  readonly ceilingMs?: number;
  /** Injectable clock, so a test can pass the ceiling without waiting for it. Defaults to `Date.now`. */
  readonly now?: () => number;
}

/** Per-stage and aggregate wall clock, plus the ceiling it was measured against. What reaches the hand-off. */
export interface BringUpReport {
  readonly ceiling_ms: number;
  readonly elapsed_ms: number;
  /** Milliseconds beyond the ceiling; 0 while still inside it. */
  readonly overrun_ms: number;
  readonly ceiling_reached: boolean;
  readonly enforcement: CeilingEnforcement;
  /** Only the stages that actually ran — a supplied artifact has no `build`, a session that never booted has no `install`. */
  readonly stages: Partial<Record<BringUpStage, number>>;
}

export class BringUpClock {
  readonly ceilingMs: number;
  readonly enforcement: CeilingEnforcement = 'continue';
  private readonly now: () => number;
  private readonly stages = new Map<BringUpStage, number>();

  constructor(config: BringUpClockConfig = {}) {
    const ceilingMs = config.ceilingMs ?? DEFAULT_CEILING_MS;
    if (!Number.isFinite(ceilingMs) || ceilingMs <= 0) {
      throw new RangeError(`BringUpClock: ceilingMs must be a positive number; got ${String(config.ceilingMs)}.`);
    }
    this.ceilingMs = ceilingMs;
    this.now = config.now ?? Date.now;
  }

  /**
   * Times `work` and records it against `stage`, then returns whatever `work`
   * returned.
   *
   * Wrapping rather than a start/stop pair on purpose: a stage that throws
   * still cost the run its wall clock, and a caller holding a `stop()` it has
   * to remember to call in a `finally` is a caller that will eventually not.
   * A failed build is exactly the case NFR-M3 cares about — twenty minutes
   * spent and no artifact is the most expensive bring-up there is.
   */
  async time<T>(stage: BringUpStage, work: () => Promise<T>): Promise<T> {
    const started = this.now();
    try {
      return await work();
    } finally {
      this.record(stage, Math.max(0, this.now() - started));
    }
  }

  /** Adds `ms` to `stage`. Public for the caller that already has a duration in hand; `time` is the usual door. A malformed value records 0 rather than corrupting the total. */
  record(stage: BringUpStage, ms: number): void {
    const amount = Number.isFinite(ms) && ms > 0 ? ms : 0;
    this.stages.set(stage, (this.stages.get(stage) ?? 0) + amount);
  }

  /**
   * True once any stage has been recorded at all.
   *
   * Separate from `elapsedMs > 0` because a stubbed clock legitimately
   * measures a stage as 0 ms, and "bring-up was instant" and "bring-up never
   * started" must not collapse into one answer — a session that stopped at
   * detection has no bring-up to report, and reporting an all-zero one would
   * put a 0 s build in front of a reader as if it had happened.
   */
  get measured(): boolean {
    return this.stages.size > 0;
  }

  /** Total wall clock across every stage recorded so far. */
  get elapsedMs(): number {
    let total = 0;
    for (const ms of this.stages.values()) total += ms;
    return total;
  }

  /** True once bring-up has cost at least the stated ceiling. The honest "did this run reach its ceiling" signal — reporting reads it, and nothing else consults it, because nothing stops. */
  get ceilingReached(): boolean {
    return this.elapsedMs >= this.ceilingMs;
  }

  /** Milliseconds beyond the ceiling; 0 while still inside it. */
  get overrunMs(): number {
    return Math.max(0, this.elapsedMs - this.ceilingMs);
  }

  /** What was measured, in the shape the hand-off carries. Stages that never ran are absent rather than 0 — "the build took no time" and "there was no build" are different facts. */
  report(): BringUpReport {
    const stages: Partial<Record<BringUpStage, number>> = {};
    for (const stage of STAGES) {
      const ms = this.stages.get(stage);
      if (ms !== undefined) stages[stage] = ms;
    }
    return {
      ceiling_ms: this.ceilingMs,
      elapsed_ms: this.elapsedMs,
      overrun_ms: this.overrunMs,
      ceiling_reached: this.ceilingReached,
      enforcement: this.enforcement,
      stages,
    };
  }

  /**
   * The sentence for a bring-up that passed its ceiling and kept going —
   * `budget.ts`'s `overrunNotice()` in the time dimension, and phrased the
   * same way so a reader meeting both recognises the second.
   *
   * It names the per-stage split rather than only the total, because the total
   * alone sends the reader to the wrong place: ADR 0042's whole finding was
   * that one stage (a four-ABI native compile) was three quarters of the cost.
   */
  overrunNotice(): string {
    const split = STAGES.filter((stage) => this.stages.has(stage))
      .map((stage) => `${stage} ${formatSeconds(this.stages.get(stage) ?? 0)}`)
      .join(', ');
    return (
      `mobile bring-up: build, boot and install took ${formatSeconds(this.elapsedMs)}, ` +
      `passing the stated ${formatSeconds(this.ceilingMs)} ceiling by ${formatSeconds(this.overrunMs)} ` +
      `(${split}); bring-up continued so the mobile capabilities are measured rather than reported as blocked.`
    );
  }
}

/** Seconds to one decimal for anything under a minute, `m s` above it — the same shape the build's own step lines use, so two durations in one report read alike. */
function formatSeconds(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes)}m ${(seconds - minutes * 60).toFixed(0)}s`;
}

/**
 * One run's mobile bring-up cost, summed over every bring-up it performed.
 *
 * A run brings a device up once per testing batch that names a mobile
 * capability, so a run can pay for several. The ceiling is a property of one
 * bring-up — NFR-M3 asks what "build + boot + install" costs, not what a
 * batching decision multiplies it by — so it is carried unchanged and
 * `bring_ups` says how many were measured against it. Summing the ceiling
 * instead would produce a number no measurement in ADR 0042 supports and would
 * hide a run that paid it three times.
 */
export interface BringUpSummary {
  /** The ceiling each individual bring-up was measured against. Not multiplied by `bring_ups`. */
  readonly ceiling_ms: number;
  /** How many bring-ups this run performed. */
  readonly bring_ups: number;
  /** Total wall clock across all of them. */
  readonly elapsed_ms: number;
  /** Total excess, summed per bring-up — so two bring-ups a minute over each report two minutes, not one. */
  readonly overrun_ms: number;
  /** True iff at least one bring-up passed the ceiling on its own. */
  readonly ceiling_reached: boolean;
  readonly enforcement: CeilingEnforcement;
  /** Per-stage totals across every bring-up. A stage no bring-up ran is absent. */
  readonly stages: Partial<Record<BringUpStage, number>>;
}

/** Folds each batch's `BringUpReport` into the one summary the hand-off carries. Returns `undefined` for a run with no mobile bring-up at all, which is not the same as one that measured zero. */
export function summarizeBringUps(reports: readonly BringUpReport[]): BringUpSummary | undefined {
  if (reports.length === 0) return undefined;
  const stages: Partial<Record<BringUpStage, number>> = {};
  let elapsed = 0;
  let overrun = 0;
  let reached = false;
  for (const report of reports) {
    elapsed += report.elapsed_ms;
    overrun += report.overrun_ms;
    reached = reached || report.ceiling_reached;
    for (const stage of STAGES) {
      const ms = report.stages[stage];
      if (ms !== undefined) stages[stage] = (stages[stage] ?? 0) + ms;
    }
  }
  return {
    // Every bring-up in one run is configured from the same place, so the
    // first report's ceiling is the run's. Taking the max would paper over a
    // configuration bug rather than let it show.
    ceiling_ms: reports[0]?.ceiling_ms ?? DEFAULT_CEILING_MS,
    bring_ups: reports.length,
    elapsed_ms: elapsed,
    overrun_ms: overrun,
    ceiling_reached: reached,
    enforcement: 'continue',
    stages,
  };
}
