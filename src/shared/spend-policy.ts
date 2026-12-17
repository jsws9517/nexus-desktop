/**
 * Spend-mode policy: how aggressively the harness paces a provider depending
 * on how it bills. Pure data + selectors only — importable from the worker,
 * the main process and the renderer (all bundled as plain ESM, no Node APIs).
 *
 * The billing way a provider works is a property of the ACCOUNT / ENDPOINT, not
 * of the model, so the mode is remembered per provider (keyed by host) in
 * `~/.nexus/desktop.json` — never in the core's config.json (its zod schema
 * strips unknown keys, see src/main/desktop-state.ts).
 *
 * Three tiers:
 *   token  — pay-per-call. Frugality is the constraint: tight RPM, short
 *            idle budget, conservative retry / fan-out / correction budgets.
 *   coding — subscription / bundled-credit plan (coding plan, monthly pack).
 *            The quota is the backstop, so pacing can be generous.
 *   free   — free tier / local. Money is NOT the constraint but the rate limit
 *            usually is: most patient thinking, tightest RPM, longer backoff.
 *
 * Every tier treats `idle` thinking as WARN-ONLY (never aborts): that matches
 * `handleThinkingStall()` in service.ts and is what keeps deep reasoning from
 * being killed to save tokens. The tiers only change pace, never correctness.
 */

export type SpendMode = 'token' | 'coding' | 'free';

/**
 * Optional desktop.json overrides for the unattended-coding relaxation floors
 * (see SpendPolicy.relaxedTurns / relaxedSubAgentTurns). Shape mirrors the
 * `spendMode` section already dual-written by the /billing worker, so both
 * surfaces can persist through the same mtime-cached read.
 *
 *   "spendMode": {
 *     "default": "coding",
 *     "relax": { "turns": 300, "subAgentTurns": 90 },
 *     "providers": { ... }
 *   }
 */
export interface SpendModeOverride {
  turns?: number;
  subAgentTurns?: number;
}

/** Per-tier strategy. Single source of truth for every injection point. */
export interface SpendPolicy {
  /** Sliding-window RPM the rate limiter paces to. */
  rpm: number;
  /** Base backoff after a 429 (ms); doubles per consecutive 429, capped at cap. */
  backoffBaseMs: number;
  backoffCapMs: number;
  /** Consecutive identical thinking deltas before a `loop` is flagged. */
  maxRepeat: number;
  /** Thinking tokens since last progress before an `idle` stall is flagged. */
  idleThinkingTokens: number;
  /** Max parallel sub-tasks a fan-out turn may spawn. */
  fanoutCap: number;
  /** Max 429 retries callLlm() attempts before surfacing the error. */
  retryBudget: number;
  /** Multiplier applied to the correction-loop budgets (L1–L4) per turn. */
  correctionScale: number;
  /**
   * Consecutive same-class tool failures (RepetitionMonitor `fail_seq`) before
   * the spin guard aborts the turn. A pacing knob: generous tiers tolerate
   * longer failure storms (a model repairing bad args or probing a flaky
   * tool) before the harness calls it a spin; frugal tiers stop early.
   */
  failSeqMax: number;
  /**
   * Per-cycle turn floor historically applied to the main chat. Kept for
   * backwards compatibility with the `spendMode.relax` surface and for the
   * `/billing` summary; the RUNTIME source of truth is
   * `src/shared/run-policy.ts` (billing tier + autonomy), see
   * docs/agent-turn-budgets.md.
   *
   * Floor, never ceiling: a user-configured value above this is preserved
   * (Math.max against the configured baseline). Default 300.
   */
  relaxedTurns?: number;
  /**
   * Per-cycle turn floor applied to every sub-agent role (same semantics as
   * `relaxedTurns`). Default 90.
   */
  relaxedSubAgentTurns?: number;
}

export const SPEND_MODES: readonly SpendMode[] = ['token', 'coding', 'free'] as const;

export const SPEND_POLICIES: Record<SpendMode, SpendPolicy> = {
  // `token` MUST equal today's unknown-family behaviour (TurnMonitor DEFAULTS:
  // maxRepeat 6 / idle 2500, rate limiter rpm 5) — it is the SAFE default for
  // every provider with no explicit override, so it must be zero-regression.
  token: {
    rpm: 5,
    backoffBaseMs: 20_000,
    backoffCapMs: 120_000,
    maxRepeat: 6,
    idleThinkingTokens: 2_500,
    fanoutCap: 2,
    retryBudget: 1,
    correctionScale: 0.6,
    // = today's RepetitionMonitor default; the safe tier must stay zero-regression.
    failSeqMax: 3,
  },
  coding: {
    rpm: 30,
    backoffBaseMs: 10_000,
    backoffCapMs: 60_000,
    maxRepeat: 8,
    idleThinkingTokens: 4_000,
    fanoutCap: 6,
    retryBudget: 3,
    correctionScale: 1.0,
    // Subscription backstop: tolerate longer same-class failure storms (a model
    // repairing bad args or probing a flaky tool) before the spin guard aborts.
    failSeqMax: 6,
    // Long-run floors (mirrors src/shared/run-policy.ts tier defaults).
    // Overridable in desktop.json; these are the safe defaults.
    relaxedTurns: 300,
    relaxedSubAgentTurns: 90,
  },
  free: {
    rpm: 3,
    backoffBaseMs: 30_000,
    backoffCapMs: 180_000,
    maxRepeat: 8,
    idleThinkingTokens: 4_000,
    fanoutCap: 3,
    retryBudget: 2,
    correctionScale: 0.9,
    // Rate-limited tier: stop a failure storm early, same as the safe default.
    failSeqMax: 3,
  },
};

/** The safe default when a provider has no explicit override. */
export const DEFAULT_SPEND_MODE: SpendMode = 'token';

export function isSpendMode(v: unknown): v is SpendMode {
  return v === 'token' || v === 'coding' || v === 'free';
}

export function resolveSpendPolicy(mode: SpendMode): SpendPolicy {
  return SPEND_POLICIES[mode] ?? SPEND_POLICIES[DEFAULT_SPEND_MODE];
}

/**
 * Resolve the relaxed-turns floor for the coding tier.
 *
 * `override` (when finite and > 0) wins; otherwise the policy's built-in
 * `relaxedTurns` (or the 200 fallback for tiers that don't declare one, e.g.
 * the `token` / `free` tiers where the relaxation itself is off anyway).
 *
 * Callers are expected to combine with Math.max(configured, floor) so that a
 * user value above the floor is never lowered — this function only returns
 * the floor component, never the final effective value.
 */
export function resolveRelaxedTurns(policy: SpendPolicy, override?: number): number {
  const base = policy.relaxedTurns ?? 300;
  return typeof override === 'number' && Number.isFinite(override) && override > 0 ? override : base;
}

/** Resolve the relaxed sub-agent floor for the coding tier (same semantics). */
export function resolveRelaxedSubAgentTurns(policy: SpendPolicy, override?: number): number {
  const base = policy.relaxedSubAgentTurns ?? 90;
  return typeof override === 'number' && Number.isFinite(override) && override > 0 ? override : base;
}

// ---------------------------------------------------------------------------
// Idle-thinking threshold overrides (desktop.json `spendMode`).
//
// Two independent knobs let the user quiet the WARN-ONLY idle-thinking
// reminder without touching the loop guard (which stays on for every tier):
//
//   1. Per-tier threshold `idleThinkingTokens` (Partial<Record<SpendMode, number>>):
//      raise a tier's threshold above its default so a longer-but-legitimate
//      silent-thought span no longer warns. A value of `0` on a tier is the
//      IMPLICIT off-switch for that tier (the value class doubles as "stop the
//      reminder"), falling through to `resolveSpendPolicy(tier)` when absent.
//   2. Master switch `idleWarningEnabled` (boolean, absent = true): a global
//      kill-switch that turns the idle warning off across ALL tiers at once,
//      taking precedence over the per-tier values.
//
// Both are resolved to a single effective number in `resolveIdleThinking`:
//   master off -> 0 (off); else the tier's per-tier override (0 -> off);
//   else the tier default. The TurnMonitor treats 0 as "never flag idle"
//   (see the `> 0` guard in its checkStall), so every off-path funnels to 0.
//
// Pure, no Node APIs: shared by the main process (settings accessor), the
// worker (spend-context resolver) and the renderer (settings UI).
// ---------------------------------------------------------------------------

/** Sentinel: a value of `0` (or the master switch off) disables the idle warning. */
export const IDLE_THINKING_DISABLED = 0;
/** Loose ceiling: ~1M tokens of silent thinking; anything larger is a misconfiguration. */
export const MAX_IDLE_THINKING = 1_000_000;

/**
 * Clamp a single idle-thinking threshold. `0` is a meaningful value (off);
 * a finite positive number is rounded and capped at MAX_IDLE_THINKING;
 * anything else (absent / NaN / negative / non-number) yields `undefined`
 * so the caller falls back to the tier default.
 */
export function clampIdleThinking(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  if (v < 0) return undefined;
  return Math.min(MAX_IDLE_THINKING, Math.round(v));
}

/**
 * Normalize a per-tier override block from desktop.json
 * (`spendMode.idleThinkingTokens`). Unknown tier keys are dropped, each
 * present tier is clamped via {@link clampIdleThinking}; invalid values are
 * omitted so they fall through to the tier default. Returns `undefined`
 * when no tier survives normalization.
 */
export function normalizeIdleThinkingPerTier(
  raw: unknown,
): Partial<Record<SpendMode, number>> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Partial<Record<SpendMode, number>> = {};
  for (const mode of SPEND_MODES) {
    const clamped = clampIdleThinking((raw as Record<string, unknown>)[mode]);
    if (clamped !== undefined) out[mode] = clamped;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Resolve the EFFECTIVE idle-thinking threshold for a tier, applying the two
 * knobs in precedence order:
 *   1. master switch off (`enabled === false`) -> `IDLE_THINKING_DISABLED`;
 *   2. the tier's per-tier override (`perTier[mode]`, `0` -> off);
 *   3. the tier's built-in default.
 *
 * The TurnMonitor's `checkStall` treats the returned `0` as "never flag
 * idle" (the loop guard is independent and unaffected).
 */
export function resolveIdleThinking(
  mode: SpendMode,
  perTier?: Partial<Record<SpendMode, number>>,
  enabled?: boolean,
): number {
  const base = SPEND_POLICIES[mode]?.idleThinkingTokens ?? SPEND_POLICIES[DEFAULT_SPEND_MODE].idleThinkingTokens;
  if (enabled === false) return IDLE_THINKING_DISABLED;
  const tier = perTier?.[mode];
  if (typeof tier === 'number' && Number.isFinite(tier)) return tier; // 0 -> disabled for this tier
  return base;
}

/** Human-readable short label per tier (renderer chip). */
export const SPEND_MODE_LABEL: Record<SpendMode, string> = {
  token: 'Token',
  coding: 'Coding',
  free: 'Free',
};

/** A one-line policy summary for the /billing status card. */
export function describeSpendPolicy(mode: SpendMode, overrides?: SpendModeOverride): string {
  const p = resolveSpendPolicy(mode);
  const lines = [
    `RPM ${p.rpm}`,
    `429 backoff ${Math.round(p.backoffBaseMs / 1000)}s–${Math.round(p.backoffCapMs / 1000)}s`,
    `loop ≥ ${p.maxRepeat}`,
    `idle ≥ ${p.idleThinkingTokens}t`,
    `fan-out ≤ ${p.fanoutCap}`,
    `retry ≤ ${p.retryBudget}`,
    `fail-seq ≥ ${p.failSeqMax}`,
  ];
  // The relaxation knobs only mean something on the coding tier; surfacing
  // them there (with the effective value incl. desktop.json overrides) is what
  // makes the previously-hardcoded 200/60 floors discoverable from /billing.
  if (mode === 'coding') {
    lines.push(
      `relax turns ≥ ${resolveRelaxedTurns(p, overrides?.turns)}`,
      `relax sub-agent turns ≥ ${resolveRelaxedSubAgentTurns(p, overrides?.subAgentTurns)}`,
    );
  }
  return lines.join(' · ');
}
