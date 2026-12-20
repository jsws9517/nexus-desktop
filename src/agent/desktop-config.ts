/**
 * Worker-side reader for desktop-only settings in `~/.nexus/desktop.json`.
 *
 * The main process owns the file (src/main/desktop-state.ts, mtime-aware
 * cache); this module gives workers the same view for values that gate
 * worker-side behaviour. Reads are mtime-cached (one `stat` per call,
 * re-parse only when the file changed) so a per-card read is cheap, and a
 * main-side settings write takes effect on the NEXT card — no worker
 * restart needed.
 *
 * Pattern mirrors src/agent/spend-mode-store.ts (the earlier worker-side
 * desktop.json surface).
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { clampPermissionTimeoutMs } from '../shared/permission-timeout.js';
import { normalizeModelProxy, type ModelProxyConfig } from '../shared/proxy-policy.js';
import type { SpendMode, SpendModeOverride } from '../shared/spend-policy.js';
import { normalizeIdleThinkingPerTier } from '../shared/spend-policy.js';
import { normalizeRunContinuity, type RunContinuitySettings } from '../shared/run-policy.js';

// Resolved at call time so tests can point NEXUS_CONFIG_DIR at a temp dir.
function desktopPath(): string {
  return join(process.env.NEXUS_CONFIG_DIR || join(homedir(), '.nexus'), 'desktop.json');
}

let cachedMtime = -1;
let cachedFile: Record<string, unknown> = {};

function readWhole(): Record<string, unknown> {
  const path = desktopPath();
  if (!existsSync(path)) return {};
  try {
    const raw = readFileSync(path, 'utf-8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readCached(): Record<string, unknown> {
  let mtime = -1;
  const path = desktopPath();
  if (existsSync(path)) {
    try {
      mtime = statSync(path).mtimeMs;
    } catch {
      mtime = -1;
    }
  }
  if (mtime !== cachedMtime) {
    cachedFile = readWhole();
    cachedMtime = mtime;
  }
  return cachedFile;
}

/** Test hook: drop the mtime cache so the next read re-hits disk. */
export function invalidateDesktopConfigCache(): void {
  cachedMtime = -1;
  cachedFile = {};
}

/**
 * H2: how long a permission card may wait for an answer (ms) before it
 * auto-denies. Loose clamp to 10 s–1 h; any invalid/absent value yields
 * the 10-minute default.
 */
export function readPermissionTimeoutMs(): number {
  return clampPermissionTimeoutMs(readCached().permissionTimeoutMs);
}

/**
 * Unattended-coding relaxation floors: desktop.json
 * `spendMode.relax` → `{ turns?, subAgentTurns? }`.
 *
 * Mirrors the spend-mode-store pattern: the file is dual-written by the
 * /billing worker and the main-process settings UI, so this reader is the
 * worker-side view for the relaxation knobs. The spend-mode-store.ts file
 * owns `spendMode.default` / `spendMode.providers`; the optional
 * `spendMode.relax` section is read here so the two modules stay
 * independent and the override path can evolve separately.
 *
 * The value is NOT persisted by the settings page (yet) — a user can hand-edit
 * desktop.json to raise the floor above the spend-policy default (300 / 90).
 * A value is only honoured when finite and > 0; anything else falls back to
 * the spend-policy default. This keeps a hand-edited garbage value from ever
 * silently lowering the safety floor.
 */
export function readSpendModeOverride(): { relax?: SpendModeOverride } {
  const spendMode = readCached().spendMode;
  if (!spendMode || typeof spendMode !== 'object' || Array.isArray(spendMode)) {
    return {};
  }
  const relax = (spendMode as Record<string, unknown>).relax;
  if (!relax || typeof relax !== 'object' || Array.isArray(relax)) {
    return {};
  }
  const r = relax as Record<string, unknown>;
  const out: SpendModeOverride = {};
  if (typeof r.turns === 'number' && Number.isFinite(r.turns) && r.turns > 0) {
    out.turns = Math.round(r.turns);
  }
  if (typeof r.subAgentTurns === 'number' && Number.isFinite(r.subAgentTurns) && r.subAgentTurns > 0) {
    out.subAgentTurns = Math.round(r.subAgentTurns);
  }
  return { relax: out.turns !== undefined || out.subAgentTurns !== undefined ? out : undefined };
}

/**
 * Idle-thinking override knobs: desktop.json `spendMode.idleThinkingTokens`
 * (per-tier thresholds, a value of 0 = that tier off) +
 * `spendMode.idleWarningEnabled` (master off-switch, absent = on).
 *
 * Applied in `getSpendContext` (service.ts); both are normalized through the
 * shared spend-policy helpers so a hand-edited desktop.json can never smuggle
 * an out-of-range threshold into the worker. `enabled` is `true|false|
 * undefined`; only an explicit `false` turns the warning off globally.
 */
export function readIdleThinkingOverride(): {
  perTier?: Partial<Record<SpendMode, number>>;
  enabled?: boolean;
} {
  const spendMode = readCached().spendMode;
  if (!spendMode || typeof spendMode !== 'object' || Array.isArray(spendMode)) {
    return {};
  }
  const s = spendMode as Record<string, unknown>;
  const perTier = normalizeIdleThinkingPerTier(s.idleThinkingTokens);
  const enabled = typeof s.idleWarningEnabled === 'boolean' ? s.idleWarningEnabled : undefined;
  return { perTier, enabled };
}

/**
 * Long-task continuity settings: desktop.json `runContinuity`.
 *
 * Written by the settings pane (main process `desktop-state.ts`), read here by
 * the worker with the same mtime cache, so a change applies to the NEXT run
 * without a worker restart. Validation lives in the shared normalizer
 * (src/shared/run-policy.ts) — out-of-range or garbage values fall back to the
 * tier defaults instead of widening a safety limit.
 */
export function readRunContinuity(): RunContinuitySettings {
  return normalizeRunContinuity(readCached().runContinuity);
}

/**
 * Current on-disk mtime of desktop.json (-1 when the file is absent).
 *
 * The proxy-fetch wrapper stats this before each intercepted request so a
 * settings-page write (main process) takes effect on the NEXT model request
 * of the selected providers — no RPC round-trip, no worker restart.
 */
export function desktopConfigMtime(): number {
  let mtime = -1;
  try {
    mtime = statSync(desktopPath()).mtimeMs;
  } catch {
    mtime = -1;
  }
  // Keep the shared cache coherent with the wrapper's mtime view.
  if (mtime !== cachedMtime) readCached();
  return mtime;
}

/**
 * Model egress proxy section (desktop.json `proxy`): the default proxy URL +
 * which providers' traffic is tunneled through it. Normalized through the
 * shared policy (src/shared/proxy-policy.ts): garbage entries are dropped, and
 * `null` means "no actionable proxy" — every provider stays direct.
 */
export function readProxyConfig(): ModelProxyConfig | null {
  return normalizeModelProxy(readCached().proxy);
}
