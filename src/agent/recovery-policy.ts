/**
 * Recover-first guards.
 *
 * Every desktop guard used to kill the turn on its FIRST verdict:
 * `agent.abort('watchdog')` from the thinking-loop detector, the repetition
 * monitor, the correction controller's level 4 and the session budget's hard
 * breach. That is why a long unattended run ended early even though nothing
 * was actually wrong with the task — the model just spent a few steps on one
 * approach. A kill also loses the turn's in-flight work and needs a human to
 * say "continue".
 *
 * The contract this module enforces instead:
 *
 *   guard trips  → steer (a harness correction in the model's own turn)
 *   guard trips again with NO progress since that steer → stop (resume later)
 *
 * "Progress" is fed from the ledger: a step that moved the deliverable
 * (`Outcome === 'progress'`). It clears the pending marker for every guard, so
 * a second trip after real progress is a new incident, not the same one.
 *
 * This is deliberately small and pure so the counts are testable without a
 * worker, and so `off` / one-shot budgets stay exactly as they were.
 */

/** Guards that may recover instead of stopping. */
export type GuardKind = 'thinking_loop' | 'repetition' | 'session_budget' | 'correction_l4';

export const GUARD_KINDS: readonly GuardKind[] = [
  'thinking_loop',
  'repetition',
  'session_budget',
  'correction_l4',
] as const;

export interface RecoveryOptions {
  /** False for `runContinuity.mode = "off"` and for a caller that opted out. */
  enabled: boolean;
  /**
   * Recoveries allowed per guard inside one run. Default 1: the first trip is
   * steered, a second trip without progress stops — exactly the
   * "abort only after two cycles without progress" rule.
   */
  maxPerKind?: number;
  /** Recoveries allowed in total inside one run (default 4). */
  maxPerRun?: number;
}

export type RecoveryDenyReason = 'disabled' | 'no_progress_since_last' | 'budget';

export interface RecoveryDecision {
  /** True: inject a steer and keep going. False: stop as before. */
  recover: boolean;
  /** 1-based attempt count for this guard (even when denied). */
  attempt: number;
  /** Why the recovery was refused; undefined when `recover` is true. */
  reason?: RecoveryDenyReason;
}

export class RecoveryController {
  private readonly enabled: boolean;
  private readonly maxPerKind: number;
  private readonly maxPerRun: number;
  private readonly byKind = new Map<GuardKind, number>();
  /** Guards whose last recovery has not been followed by real progress yet. */
  private readonly pending = new Set<GuardKind>();
  private used = 0;

  constructor(opts: RecoveryOptions) {
    this.enabled = opts.enabled;
    this.maxPerKind = Math.max(1, opts.maxPerKind ?? 1);
    this.maxPerRun = Math.max(1, opts.maxPerRun ?? 4);
  }

  /**
   * A step moved the deliverable. Clears every pending marker: the previous
   * steer worked, so the next trip of any guard earns a fresh recovery.
   */
  noteProgress(): void {
    this.pending.clear();
  }

  tryRecover(kind: GuardKind): RecoveryDecision {
    const attempt = (this.byKind.get(kind) ?? 0) + 1;
    if (!this.enabled) return { recover: false, attempt, reason: 'disabled' };
    if (this.pending.has(kind)) {
      // The steer for this guard has already been injected and nothing moved
      // since. A second kill would only burn more tokens on the same dead end.
      return { recover: false, attempt, reason: 'no_progress_since_last' };
    }
    if (attempt > this.maxPerKind || this.used >= this.maxPerRun) {
      return { recover: false, attempt, reason: 'budget' };
    }
    this.byKind.set(kind, attempt);
    this.used += 1;
    this.pending.add(kind);
    return { recover: true, attempt };
  }

  snapshot(): { used: number; byKind: Record<GuardKind, number> } {
    const byKind = {} as Record<GuardKind, number>;
    for (const kind of GUARD_KINDS) byKind[kind] = this.byKind.get(kind) ?? 0;
    return { used: this.used, byKind };
  }
}

/** Model-facing steer for a guard recovery. Evidence-free but actionable. */
export const GUARD_STEER: Record<GuardKind, string> = {
  thinking_loop:
    '<harness_correction kind="thinking_loop">\n' +
    'Your reasoning is repeating with no new content. Stop re-deriving what you already know.\n' +
    'In your next step: state one line of what is established, then take ONE NEW action ' +
    '(a different tool/argument) that produces observable progress. Do not repeat the same thinking.\n' +
    '</harness_correction>',
  repetition:
    '<harness_correction kind="repetition">\n' +
    'The same tool call / result just repeated without moving the task.\n' +
    'Do not retry it in the same form. Read the last error, change ONE variable ' +
    '(a different tool, a narrower command, a different file), or record the blocker with its evidence and move to the next step.\n' +
    '</harness_correction>',
  session_budget:
    '<harness_correction kind="session_budget">\n' +
    'This run has spent its allowance on one approach without moving the deliverable.\n' +
    'Switch strategy now: take the single next action that produces acceptance evidence, ' +
    'and do not repeat a probe that already ran in this run.\n' +
    '</harness_correction>',
  correction_l4:
    '<harness_correction kind="no_progress">\n' +
    'The correction controller saw repeated steps without progress.\n' +
    'Do not repeat the failing approach. Re-read the last error, then switch strategy: ' +
    'a different tool, a narrower command, or report the specific blocker with evidence.\n' +
    '</harness_correction>',
};

/** One-line reason used in logs / the resume prompt. */
export const GUARD_LINE: Record<GuardKind, string> = {
  thinking_loop: 'the model kept re-emitting the same reasoning without progress',
  repetition: 'the same tool call/result repeated without progress',
  session_budget: 'the run spent its allowance on one approach without progress',
  correction_l4: 'the correction controller saw repeated no-progress steps',
};

/**
 * Stop kind the run-continuity driver reports for a guard. `correction_l4`
 * shares `repetition` (both are "the same no-progress attempt again").
 */
export function guardStopKind(kind: GuardKind): 'thinking_loop' | 'repetition' | 'budget' {
  switch (kind) {
    case 'session_budget':
      return 'budget';
    case 'repetition':
    case 'correction_l4':
      return 'repetition';
    case 'thinking_loop':
    default:
      return 'thinking_loop';
  }
}

/** Model-facing continuation prompt for an auto-resumed cycle. */
export function buildResumePrompt(line: string): string {
  return [
    '[harness] The previous cycle stopped:',
    line + '.',
    '',
    'This is a checkpoint, NOT a new task. Continue the SAME task from where it stopped:',
    '- do not restart, and do not re-read files you already know;',
    '- state in one line what is left, then take ONE concrete next action;',
    '- if the previous approach already failed twice, switch strategy (a different tool or command) instead of retrying it.',
  ].join('\n');
}
