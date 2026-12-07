/**
 * Run budget — the counter that survives `turn_end`, and that RESETS when a
 * new run starts.
 *
 * Every other guard is per turn: the ledger, the correction controller and the
 * repetition monitor are all rebuilt in `beginCorrectionTurn()`, and the
 * core's own `maxTurns` is per chat cycle. This module counts across the whole
 * RUN (steps, ACTIVE wall clock, consecutive non-progress, identical probes)
 * so "one more attempt" cannot run all night inside one user request.
 *
 * Two historical bugs this fixes (approved run-continuity plan, Phase 0):
 *   - the wall clock was measured from the first step of the SESSION, so a
 *     conversation opened yesterday could trip the 6h breach on its first new
 *     message today. It now accumulates only ACTIVE time: the gap between two
 *     consecutive steps is capped (MAX_STEP_GAP_MS), so an idle overnight gap
 *     contributes nothing while a real 6h working run still trips it.
 *   - identical probes were counted over the session window, so the 30th
 *     legitimate `npm test` of a long repair task tripped a "spin" breach. A
 *     step that counts as PROGRESS now clears the probe counters: repetitions
 *     only accumulate inside a no-progress window.
 *
 * It knows nothing about domains: a repeated `ffprobe` and a repeated
 * `npm test` are the same signal.
 */

import type { Outcome } from './progress-ledger.js';

export interface SessionBudgetOptions {
  /** 0 disables. */
  maxSteps?: number;
  /** 0 disables. Accumulated ACTIVE wall clock (idle gaps capped). */
  maxWallClockMs?: number;
  /** Consecutive non-progress steps (across turns). */
  maxNoProgressSteps?: number;
  /** Identical probe (same tool + args) repetitions inside one no-progress window. */
  maxRepeatProbes?: number;
  now?: () => number;
}

export type BudgetBreachKind = 'steps' | 'wall_clock' | 'no_progress' | 'repeat_probe';

export interface BudgetBreach {
  kind: BudgetBreachKind;
  severity: 'soft' | 'hard';
  /** Human-readable facts; a breach without evidence must never be acted on. */
  evidence: string[];
}

export interface SessionBudgetSnapshot {
  /** Session-scoped totals (diagnostics only — they never gate a turn). */
  steps: number;
  progressSteps: number;
  sessionElapsedMs: number;
  /** Counters of the CURRENT run (these are what fire a breach). */
  runSteps: number;
  runProgressSteps: number;
  runElapsedMs: number;
  noProgressStreak: number;
  topProbe?: { key: string; count: number };
}

/** Model-facing steer for a soft breach. Evidence first, no encouragement. */
export function formatBudgetSteer(breach: BudgetBreach): string {
  const lines = breach.evidence.slice(0, 4).map((e) => `- ${e}`).join('\n');
  return [
    `<harness_correction kind="session_budget" dimension="${breach.kind}">`,
    'This run has spent its allowance on the task without moving the deliverable:',
    lines,
    '',
    'Stop probing. In your next message:',
    '1) list what has actually been verified, with the command that verified it;',
    '2) list the hypotheses already disproved;',
    '3) state the single missing fact/decision you need — or take one NEW action that produces acceptance evidence.',
    'Do not repeat a probe that has already run in this run.',
    '</harness_correction>',
  ].join('\n');
}

const DEFAULTS: Required<Omit<SessionBudgetOptions, 'now'>> = {
  maxSteps: 0,
  // Active wall clock stays the hard watchdog for the RUN. The no-progress /
  // repeat counters are relaxed for long unattended coding runs; production
  // always overrides these via CorrectionConfig.session, but keep the fallback
  // consistent with DEFAULT_CORRECTION_CONFIG.
  maxWallClockMs: 6 * 60 * 60 * 1000,
  maxNoProgressSteps: 40,
  maxRepeatProbes: 20,
};

/**
 * Upper bound on the wall-clock contribution of a single step gap (ms).
 * A longer gap is treated as idle time (the user was away, or the machine
 * slept) and does not count toward `maxWallClockMs`. Real working time between
 * two steps — even a 20-minute build — is still counted up to this bound,
 * which is enough for the 6h watchdog to stay meaningful.
 */
const MAX_STEP_GAP_MS = 5 * 60 * 1000;

export class SessionBudget {
  private readonly opts: Required<Omit<SessionBudgetOptions, 'now'>>;
  private readonly now: () => number;
  /** Wall clock accumulated between steps, idle gaps capped at MAX_STEP_GAP_MS. */
  private activeMs = 0;
  private lastStepAt: number | null = null;
  private steps = 0;
  private progressSteps = 0;
  private noProgressStreak = 0;
  /** Session-scoped totals: diagnostics only, never reset by beginRun(). */
  private totalSteps = 0;
  private totalProgressSteps = 0;
  private totalActiveMs = 0;
  private readonly probes = new Map<string, number>();
  private readonly softFired = new Set<BudgetBreachKind>();
  private readonly hardFired = new Set<BudgetBreachKind>();

  constructor(opts: SessionBudgetOptions = {}) {
    this.opts = {
      maxSteps: opts.maxSteps ?? DEFAULTS.maxSteps,
      maxWallClockMs: opts.maxWallClockMs ?? DEFAULTS.maxWallClockMs,
      maxNoProgressSteps: opts.maxNoProgressSteps ?? DEFAULTS.maxNoProgressSteps,
      maxRepeatProbes: opts.maxRepeatProbes ?? DEFAULTS.maxRepeatProbes,
    };
    this.now = opts.now ?? Date.now;
  }

  get stepCount(): number {
    return this.steps;
  }

  get progressStepCount(): number {
    return this.progressSteps;
  }

  get currentNoProgressStreak(): number {
    return this.noProgressStreak;
  }

  reset(): void {
    this.activeMs = 0;
    this.lastStepAt = null;
    this.steps = 0;
    this.progressSteps = 0;
    this.noProgressStreak = 0;
    this.probes.clear();
    this.softFired.clear();
    this.hardFired.clear();
    this.totalSteps = 0;
    this.totalProgressSteps = 0;
    this.totalActiveMs = 0;
  }

  /**
   * Start a new run. Called at every user message / automation run boundary:
   * the budget dimensions that fire a breach describe ONE request, not the
   * whole conversation. Session totals survive for diagnostics.
   */
  beginRun(): void {
    this.activeMs = 0;
    this.lastStepAt = null;
    this.steps = 0;
    this.progressSteps = 0;
    this.noProgressStreak = 0;
    this.probes.clear();
    this.softFired.clear();
    this.hardFired.clear();
  }

  /**
   * Record one model step. Returns the breaches that JUST crossed a threshold
   * (each severity fires once), so callers can act without re-firing forever.
   */
  noteStep(input: { outcome: Outcome; probeKeys?: string[] }): BudgetBreach[] {
    const now = this.now();
    if (this.lastStepAt !== null) {
      // Count only active time: a gap bigger than one max step budget is idle
      // time, not work (see MAX_STEP_GAP_MS).
      const delta = Math.min(now - this.lastStepAt, MAX_STEP_GAP_MS);
      this.activeMs += delta;
      this.totalActiveMs += delta;
    }
    this.lastStepAt = now;
    this.steps += 1;
    this.totalSteps += 1;
    if (input.outcome === 'progress') {
      this.progressSteps += 1;
      this.totalProgressSteps += 1;
      this.noProgressStreak = 0;
      // Repetition is only a spin signal WHILE nothing moves. A step that
      // moved the deliverable resets the probe window, so the Nth legitimate
      // `npm test` after N edits is not a spin.
      this.probes.clear();
    } else {
      this.noProgressStreak += 1;
    }
    for (const key of input.probeKeys ?? []) {
      this.probes.set(key, (this.probes.get(key) ?? 0) + 1);
    }
    return this.evaluate();
  }

  /**
   * A harness recovery was injected for a hard breach: open a fresh
   * no-progress window so the guard can fire again later. Not a full reset —
   * steps and active wall clock keep accumulating, so the run-level limits
   * still hold.
   */
  rearm(): void {
    this.noProgressStreak = 0;
    this.probes.clear();
    this.softFired.clear();
    this.hardFired.clear();
  }

  snapshot(): SessionBudgetSnapshot {
    let topProbe: { key: string; count: number } | undefined;
    for (const [key, count] of this.probes) {
      if (!topProbe || count > topProbe.count) topProbe = { key, count };
    }
    return {
      steps: this.totalSteps,
      progressSteps: this.totalProgressSteps,
      sessionElapsedMs: this.totalActiveMs,
      runSteps: this.steps,
      runProgressSteps: this.progressSteps,
      runElapsedMs: this.activeMs,
      noProgressStreak: this.noProgressStreak,
      topProbe,
    };
  }

  private evaluate(): BudgetBreach[] {
    const out: BudgetBreach[] = [];
    const push = (breach: BudgetBreach): void => {
      const set = breach.severity === 'hard' ? this.hardFired : this.softFired;
      if (set.has(breach.kind)) return;
      set.add(breach.kind);
      out.push(breach);
    };

    if (this.opts.maxSteps > 0) {
      if (this.steps >= this.opts.maxSteps * 1.5) {
        push({
          kind: 'steps',
          severity: 'hard',
          evidence: [`session steps ${this.steps} >= 1.5 × ${this.opts.maxSteps}`],
        });
      } else if (this.steps >= this.opts.maxSteps) {
        push({
          kind: 'steps',
          severity: 'soft',
          evidence: [`session steps ${this.steps} >= ${this.opts.maxSteps}`],
        });
      }
    }

    if (this.opts.maxWallClockMs > 0 && this.lastStepAt !== null) {
      const elapsed = this.activeMs;
      if (elapsed >= this.opts.maxWallClockMs * 1.5) {
        push({
          kind: 'wall_clock',
          severity: 'hard',
          evidence: [
            `run wall clock ${Math.round(elapsed / 60000)} min >= 1.5 × ${Math.round(
              this.opts.maxWallClockMs / 60000,
            )} min`,
          ],
        });
      } else if (elapsed >= this.opts.maxWallClockMs) {
        push({
          kind: 'wall_clock',
          severity: 'soft',
          evidence: [
            `run wall clock ${Math.round(elapsed / 60000)} min >= ${Math.round(
              this.opts.maxWallClockMs / 60000,
            )} min`,
          ],
        });
      }
    }

    if (this.opts.maxNoProgressSteps > 0) {
      if (this.noProgressStreak >= this.opts.maxNoProgressSteps * 2) {
        push({
          kind: 'no_progress',
          severity: 'hard',
          evidence: [
            `${this.noProgressStreak} consecutive steps without an acceptance/diff/test delta`,
          ],
        });
      } else if (this.noProgressStreak >= this.opts.maxNoProgressSteps) {
        push({
          kind: 'no_progress',
          severity: 'soft',
          evidence: [
            `${this.noProgressStreak} consecutive steps without an acceptance/diff/test delta`,
          ],
        });
      }
    }

    if (this.opts.maxRepeatProbes > 0) {
      for (const [key, count] of this.probes) {
        if (count >= this.opts.maxRepeatProbes * 2) {
          push({
            kind: 'repeat_probe',
            severity: 'hard',
            evidence: [`probe repeated ${count}× in the current no-progress window: ${key}`],
          });
          break;
        }
        if (count >= this.opts.maxRepeatProbes) {
          push({
            kind: 'repeat_probe',
            severity: 'soft',
            evidence: [`probe repeated ${count}× in the current no-progress window: ${key}`],
          });
          break;
        }
      }
    }

    return out;
  }
}
