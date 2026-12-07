/**
 * Run policy: how much room one RUN gets, and what happens when a per-cycle
 * budget is used up.
 *
 * Historical problem this module exists to kill: the harness treated the
 * per-`chat()` turn cap as the end of the TASK. A 25-turn cap therefore ended
 * a perfectly healthy long task, and the only mitigation was a narrow
 * relaxation gated on `unattended && spendMode==='coding' && inferTaskKind(
 * input)==='coding'` — so a follow-up like "继续" (classified `chat`) lost the
 * relaxation mid-task, `auto` users never got it at all, and scheduled runs
 * were not `unattended` either.
 *
 * The fix is to split the budgets (see docs/agent-turn-budgets.md):
 *   - turn   (per cycle): a CHECKPOINT — the host continues in a new cycle;
 *   - run    (this module): the real hard boundary — wall clock, cycles,
 *             total turns;
 *   - session: statistics/security only, never decides "is the task done";
 *   - security: the one path that stops immediately and never resumes.
 *
 * This module is pure data + selectors (no Node APIs) so the worker, the main
 * process and the renderer can all resolve the same numbers.
 *
 * Defaults by billing tier (approved plan):
 *   coding (subscription) 300 turns / 90 sub-agent / auto-continue
 *   free                  200 / 60 / auto-continue
 *   token (pay-per-call)  configured value (no automatic relaxation) / manual
 *   unattended|automation max(tier, 300/90), auto-continue
 * An explicit desktop.json `runContinuity` value always wins; the legacy
 * `spendMode.relax` section keeps working as a floor (backwards compatibility
 * with hand-edited configs and the old /billing surface).
 */

import type { SpendMode } from './spend-policy.js';

/** What started this run. `wake` = background-job wake prompt. */
export type RunOrigin = 'user' | 'wake' | 'automation' | 'fanout' | 'plan';

/** What the host does when a cycle budget runs out. */
export type ContinuityMode = 'auto' | 'manual' | 'off';

/** Stop reasons a run may continue from (security/user stops never appear). */
export type RunStopKind =
  | 'turn_cap'
  | 'stalled'
  | 'thinking_loop'
  | 'repetition'
  | 'budget';

export const RUN_STOP_KINDS: readonly RunStopKind[] = [
  'turn_cap',
  'stalled',
  'thinking_loop',
  'repetition',
  'budget',
] as const;

/** `desktop.json` → `runContinuity` (all fields optional). */
export interface RunContinuitySettings {
  mode?: ContinuityMode;
  /** Hard wall clock for one run, in minutes. 0 = no wall-clock cap. */
  maxMinutes?: number;
  /** Upper bound on cycles (checkpoint restarts) per run. */
  maxCycles?: number;
  /** Explicit turns per cycle; 0/absent = tier default. */
  turnsPerCycle?: number;
  /** Explicit sub-agent turns per cycle; 0/absent = tier default. */
  subAgentTurnsPerCycle?: number;
  /** Stream idle window (ms) for this tier. 0/absent = tier default. */
  streamIdleMs?: number;
  /** Longest silence (minutes) a single tool call may have before it is killed. */
  toolExecMinutes?: number;
  continueOn?: RunStopKind[];
}

/** Fully resolved budget for one run. */
export interface RunBudgetPolicy {
  /** Floor for the per-cycle main-chat turn cap. 0 = keep the configured value. */
  turnsPerCycle: number;
  /** Floor for every sub-agent role's per-cycle cap. 0 = keep configured. */
  subAgentTurnsPerCycle: number;
  /** Stream idle window (ms) the core applies for this run. */
  streamIdleMs: number;
  /** Longest silence (ms) a single tool call may have. */
  toolExecMs: number;
  /** Hard wall clock for the whole run (ms). 0 = unlimited. */
  maxRunMs: number;
  maxCycles: number;
  /** What to do at a cycle boundary. */
  continuity: ContinuityMode;
  /** Stop reasons that are checkpoints rather than failures. */
  continueOn: RunStopKind[];
  /** True when the tier/autonomy combination earned the long-run defaults. */
  longRun: boolean;
  spend: SpendMode;
  origin: RunOrigin;
  autonomous: boolean;
  /** One-line provenance for logs / /billing status. */
  reason: string;
}

export const DEFAULT_RUN_CONTINUITY: Required<
  Pick<RunContinuitySettings, 'mode' | 'maxMinutes' | 'maxCycles' | 'continueOn'>
> & RunContinuitySettings = {
  mode: 'auto',
  maxMinutes: 360,
  maxCycles: 30,
  continueOn: [...RUN_STOP_KINDS],
};

/** Per-tier defaults. `turns: 0` = do not relax a configured value. */
const TIER_DEFAULTS: Record<
  SpendMode,
  { turns: number; subAgentTurns: number; streamIdleMs: number; toolExecMs: number; continuity: ContinuityMode }
> = {
  // Pay-per-call: frugality is the constraint. Keep today's behaviour unless
  // the user opts in via desktop.json runContinuity.
  token: { turns: 0, subAgentTurns: 0, streamIdleMs: 300_000, toolExecMs: 900_000, continuity: 'manual' },
  // Subscription plan: the quota is the backstop, so long tasks must not be
  // cut by a per-chat turn cap.
  coding: { turns: 300, subAgentTurns: 90, streamIdleMs: 600_000, toolExecMs: 1_800_000, continuity: 'auto' },
  // Free tier: money is not the constraint but the rate limit is. Patient.
  free: { turns: 200, subAgentTurns: 60, streamIdleMs: 600_000, toolExecMs: 1_800_000, continuity: 'auto' },
};

/** Floor earned by an explicitly autonomous run (unattended mode / automation). */
const AUTONOMY_FLOOR = { turns: 300, subAgentTurns: 90, streamIdleMs: 600_000, toolExecMs: 3_600_000 };

export const RUN_POLICY_LIMITS = {
  turnsMin: 1,
  turnsMax: 1000,
  subAgentTurnsMin: 1,
  subAgentTurnsMax: 1000,
  maxMinutesMax: 24 * 60,
  maxCyclesMin: 1,
  maxCyclesMax: 200,
  streamIdleMinMs: 5_000,
  streamIdleMaxMs: 60 * 60 * 1000,
  toolExecMinMinutes: 1,
  toolExecMaxMinutes: 240,
} as const;

export function isContinuityMode(v: unknown): v is ContinuityMode {
  return v === 'auto' || v === 'manual' || v === 'off';
}

function isRunStopKind(v: unknown): v is RunStopKind {
  return typeof v === 'string' && (RUN_STOP_KINDS as readonly string[]).includes(v);
}

function intInRange(v: unknown, min: number, max: number): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  const n = Math.round(v);
  if (n < min || n > max) return undefined;
  return n;
}

/**
 * Validate/normalize a `runContinuity` block from desktop.json (or any IPC
 * payload). Unknown keys are ignored, out-of-range numbers are dropped (the
 * tier default then applies) — a hand-edited garbage value can never widen a
 * safety limit past RUN_POLICY_LIMITS.
 */
export function normalizeRunContinuity(raw: unknown): RunContinuitySettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const r = raw as Record<string, unknown>;
  const out: RunContinuitySettings = {};
  if (isContinuityMode(r.mode)) out.mode = r.mode;
  // 0 is a meaningful value for maxMinutes (no wall-clock cap).
  if (r.maxMinutes === 0) out.maxMinutes = 0;
  else {
    const m = intInRange(r.maxMinutes, 1, RUN_POLICY_LIMITS.maxMinutesMax);
    if (m !== undefined) out.maxMinutes = m;
  }
  const cycles = intInRange(r.maxCycles, RUN_POLICY_LIMITS.maxCyclesMin, RUN_POLICY_LIMITS.maxCyclesMax);
  if (cycles !== undefined) out.maxCycles = cycles;
  const turns = intInRange(r.turnsPerCycle, RUN_POLICY_LIMITS.turnsMin, RUN_POLICY_LIMITS.turnsMax);
  if (turns !== undefined) out.turnsPerCycle = turns;
  const subTurns = intInRange(
    r.subAgentTurnsPerCycle,
    RUN_POLICY_LIMITS.subAgentTurnsMin,
    RUN_POLICY_LIMITS.subAgentTurnsMax,
  );
  if (subTurns !== undefined) out.subAgentTurnsPerCycle = subTurns;
  const idle = intInRange(
    r.streamIdleMs,
    RUN_POLICY_LIMITS.streamIdleMinMs,
    RUN_POLICY_LIMITS.streamIdleMaxMs,
  );
  if (idle !== undefined) out.streamIdleMs = idle;
  const toolMin = intInRange(
    r.toolExecMinutes,
    RUN_POLICY_LIMITS.toolExecMinMinutes,
    RUN_POLICY_LIMITS.toolExecMaxMinutes,
  );
  if (toolMin !== undefined) out.toolExecMinutes = toolMin;
  if (Array.isArray(r.continueOn)) {
    const kinds = r.continueOn.filter(isRunStopKind);
    // An empty list is meaningful ("never auto-continue") only when the user
    // wrote it explicitly; keep it, but never let unknown strings through.
    if (kinds.length === (r.continueOn as unknown[]).length) out.continueOn = kinds;
  }
  return out;
}

/**
 * Resolve the effective budget for one run.
 *
 * Precedence, highest first:
 *   1. explicit `runContinuity` fields (user's own setting)
 *   2. autonomy floor (unattended mode / automation origin)
 *   3. tier default (coding 300 / free 200 / token = configured value)
 *   4. legacy `spendMode.relax` as an additional FLOOR (never lowers anything)
 */
export function resolveRunPolicy(input: {
  spend: SpendMode;
  permissionMode?: string | null;
  origin?: RunOrigin;
  settings?: RunContinuitySettings | null;
  legacyRelax?: { turns?: number; subAgentTurns?: number } | null;
}): RunBudgetPolicy {
  const spend = input.spend;
  const origin = input.origin ?? 'user';
  const settings = normalizeRunContinuity(input.settings ?? {});
  const tier = TIER_DEFAULTS[spend] ?? TIER_DEFAULTS.token;
  const autonomous = input.permissionMode === 'unattended' || origin === 'automation';

  const legacyTurns = intInRange(input.legacyRelax?.turns, 1, RUN_POLICY_LIMITS.turnsMax) ?? 0;
  const legacySubTurns =
    intInRange(input.legacyRelax?.subAgentTurns, 1, RUN_POLICY_LIMITS.subAgentTurnsMax) ?? 0;

  const turnsPerCycle =
    settings.turnsPerCycle ??
    Math.max(tier.turns, autonomous ? AUTONOMY_FLOOR.turns : 0, legacyTurns);
  const subAgentTurnsPerCycle =
    settings.subAgentTurnsPerCycle ??
    Math.max(tier.subAgentTurns, autonomous ? AUTONOMY_FLOOR.subAgentTurns : 0, legacySubTurns);
  const streamIdleMs =
    settings.streamIdleMs ??
    Math.max(tier.streamIdleMs, autonomous ? AUTONOMY_FLOOR.streamIdleMs : 0);
  const toolExecMs =
    (settings.toolExecMinutes !== undefined ? settings.toolExecMinutes * 60_000 : 0) ||
    Math.max(tier.toolExecMs, autonomous ? AUTONOMY_FLOOR.toolExecMs : 0);

  const continuity: ContinuityMode =
    settings.mode ?? (autonomous ? 'auto' : tier.continuity);
  const maxMinutes = settings.maxMinutes ?? DEFAULT_RUN_CONTINUITY.maxMinutes;
  const maxCycles = settings.maxCycles ?? DEFAULT_RUN_CONTINUITY.maxCycles;

  return {
    turnsPerCycle,
    subAgentTurnsPerCycle,
    streamIdleMs,
    toolExecMs,
    maxRunMs: maxMinutes > 0 ? maxMinutes * 60_000 : 0,
    maxCycles,
    continuity,
    continueOn: settings.continueOn ?? [...DEFAULT_RUN_CONTINUITY.continueOn],
    longRun: turnsPerCycle > 0 && (tier.turns > 0 || autonomous || !!settings.turnsPerCycle),
    spend,
    origin,
    autonomous,
    reason:
      `spend=${spend} · origin=${origin} · autonomy=${autonomous ? 'yes' : 'no'} · ` +
      `continuity=${continuity} · turns/cycle=${turnsPerCycle || 'configured'}`,
  };
}

/** One-line summary for `/billing status` and the settings pane. */
export function describeRunPolicy(policy: RunBudgetPolicy): string {
  const wall = policy.maxRunMs > 0 ? `${Math.round(policy.maxRunMs / 60_000)}min` : 'no wall-clock cap';
  return [
    `turns/cycle ${policy.turnsPerCycle || 'configured'}`,
    `sub-agent ${policy.subAgentTurnsPerCycle || 'configured'}`,
    `stream idle ${Math.round(policy.streamIdleMs / 1000)}s`,
    `tool silence ${Math.round(policy.toolExecMs / 60_000)}min`,
    `run ≤ ${wall}`,
    `cycles ≤ ${policy.maxCycles}`,
    `continuity ${policy.continuity}`,
  ].join(' · ');
}
