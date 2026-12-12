/**
 * Persisted "run in flight" record (Phase 3 crash recovery).
 *
 * A run lives only in the worker process: if that process dies (crash, core
 * hot-restart, app quit) the in-flight turn is gone even though its transcript
 * is already persisted by the core. The next worker that binds the same session
 * has no idea a task was unfinished.
 *
 * This module is the durable side of that hand-off: `runTurn()` writes one
 * record before the first LLM call and deletes it when the run settles. A
 * record that is still on disk when a session is (re)bound therefore means the
 * previous process DID NOT finish the run — the exact condition for resuming
 * it with a continuation prompt instead of asking the user to reconstruct what
 * was happening.
 *
 * Storage is a tiny per-session JSON file under
 * `<dataRoot>/run-state/<sessionId>.json` (the same config dir the
 * worker already reads for desktop.json), so it survives both a worker crash
 * and a full app restart. Writes are best-effort: a read-only home directory
 * must never break a turn.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paths } from 'nexus-coder/dist/src/config/paths.js';

/** A record older than this can no longer describe a live task. */
export const RUN_STATE_TTL_MS = 24 * 60 * 60 * 1000;

export interface RunStateRecord {
  version: 1;
  sessionId: string;
  /** The original user/automation prompt (kept for previews and debugging). */
  input: string;
  /** What started the run — decides crash-resume behaviour (auto vs prompt). */
  origin: string;
  /** Permission mode in effect when the run started. */
  permissionMode?: string;
  /** When the run started; the run wall clock continues across a recovery. */
  startedAt: number;
  /** Last write, used only for TTL and diagnostics. */
  updatedAt: number;
}

/**
 * `<dataRoot>/run-state` — resolved through the named coder path registry
 * accessor `paths.runState()` (`NEXUS_CONFIG_DIR > LLMA_DATA_DIR > ~/.nexus`),
 * so it tracks the rest of the registry instead of open-coding the config
 * root. The test-sandbox override (`NEXUS_CONFIG_DIR`) is honoured as the top
 * precedence tier.
 */
export function runStateDir(): string {
  return paths.runState();
}

/** Session ids are opaque, but keep a filename-safe subset for the path. */
function statePath(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 160);
  return join(runStateDir(), `${safe}.json`);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** Write (or refresh) the record for one run. Never throws. */
export function writeRunState(record: RunStateRecord): void {
  if (!record.sessionId) return;
  try {
    mkdirSync(runStateDir(), { recursive: true });
    const path = statePath(record.sessionId);
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(record), 'utf-8');
    renameSync(tmp, path);
  } catch {
    /* a turn must never fail because the run record could not be written */
  }
}

/** Remove the record (the run settled). Never throws. */
export function clearRunState(sessionId: string): void {
  if (!sessionId) return;
  try {
    rmSync(statePath(sessionId), { force: true });
  } catch {}
}

/**
 * Read the record for a session, or null when absent, unreadable or past
 * `maxAgeMs` (a stale record must never resurrect a task the user long forgot).
 */
export function readRunState(
  sessionId: string,
  maxAgeMs: number = RUN_STATE_TTL_MS,
): RunStateRecord | null {
  if (!sessionId) return null;
  const path = statePath(sessionId);
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return null;
    if (maxAgeMs > 0 && Date.now() - stat.mtimeMs > maxAgeMs) {
      clearRunState(sessionId);
      return null;
    }
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    if (!raw || raw.version !== 1) return null;
    if (typeof raw.origin !== 'string' || !raw.origin) return null;
    if (!isFiniteNumber(raw.startedAt) || !isFiniteNumber(raw.updatedAt)) return null;
    return {
      version: 1,
      sessionId,
      input: typeof raw.input === 'string' ? raw.input : '',
      origin: raw.origin,
      permissionMode: typeof raw.permissionMode === 'string' ? raw.permissionMode : undefined,
      startedAt: raw.startedAt,
      updatedAt: raw.updatedAt,
    };
  } catch {
    return null;
  }
}
