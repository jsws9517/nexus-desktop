/**
 * Desktop-only persisted settings (~/.nexus/desktop.json).
 *
 * The core's config.json is validated by a zod schema that strips unknown
 * fields, so a desktop-only flag would be dropped on the next config
 * save/parse. Desktop state therefore lives in its own file, behind a memory
 * cache so per-IPC reads never touch the disk.
 *
 * Also absorbs the former top-level jobs.json / model-blacklist.json as
 * namespaced sections so ~/.nexus keeps ~4 config-type JSON files
 * (config / engines / state / desktop). Legacy files are migrated on first
 * read with the crash-safe rename→rm retire pattern (a complete copy exists
 * at every instant; a failed write leaves the legacy file untouched).
 */

import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ResourceMonitor } from './resource-monitor.js';
import { clampPermissionTimeoutMs } from '../shared/permission-timeout.js';
import {
  clampIdleThinking,
  normalizeIdleThinkingPerTier,
} from '../shared/spend-policy.js';
import {
  clampSidebarWidth,
  clampWorkbenchShare,
  WORKBENCH_SHARE_DEFAULT,
} from '../shared/constants.js';

// Resolved at call time so tests can point NEXUS_CONFIG_DIR at a temp dir.
function configDir(): string {
  return process.env.NEXUS_CONFIG_DIR || join(homedir(), '.nexus');
}
function desktopConfigPath(): string { return join(configDir(), 'desktop.json'); }

interface DesktopStateData {
  deferMcp?: boolean;
  // PDF visual QA (the pdf-qa native package) feature switch. Absent means ON
  // (opt-out): once the package is installed it is active; a deliberate `false`
  // turns the .pdf render_inspect path off without uninstalling the package.
  renderPdfQa?: boolean;
  lastCwd?: string;
  windowBounds?: WindowBounds;
  pinnedIds?: string[];
  minimizeToTray?: boolean;
  inputRows?: number;
  // Initial root-sidebar widths applied on every launch (desktop-only). The
  // drag handle updates these too; reads clamp to the safe fallback range so a
  // hand-edited file can never squash a panel.
  leftSidebarWidth?: number;
  rightSidebarWidth?: number;
  // Maximum sidebar width as a fraction of the viewport width (0.25-0.8, default 0.66).
  sidebarWidthMaxRatio?: number;
  // Lower-left workbench panel's share of the sidebar's free vertical space
  // (percent). Defaults to 75; reads clamp to 50–100.
  workbenchShare?: number;
  restoreSessionOnLaunch?: boolean;
  lastOpenTabs?: string[];
  // Idle auto-collapse delay for the sidebar/file-browser panels (ms).
  panelIdleMs?: number;
  // Linux-style clipboard affordances (select-to-copy / middle-click copy /
  // right-click paste in the composer). Defaults to true.
  linuxClipboard?: boolean;
  // Reduce visual effects for performance/accessibility. Defaults to false.
  reduceEffects?: boolean;
  // Resource/session governance (desktop-only; the core schema strips unknowns).
  maxTabs?: number;
  memThresholdPct?: number;
  cpuThresholdPct?: number;
  monitorEnabled?: boolean;
  lazyWorker?: boolean;
  // Opt-in beta channel: when true, update discovery also probes the newest
  // GitHub prerelease (e.g. 0.3.5-beta.1), so stable builds can surface a
  // beta update in-app. Persisted to ~/.nexus/desktop.json.
  allowBetaUpdates?: boolean;
  // Per-provider spend mode (token/coding/free) + global default + optional
  // relaxation-override section. Written by the settings page (main) AND the
  // /billing slash command (worker) — so reads are mtime-aware. See
  // src/shared/spend-policy.ts for the `relax` section's semantics.
  spendMode?: {
    v?: number;
    default?: string;
    providers?: Record<string, { mode?: string; host?: string; updatedAt?: string }>;
    /** Unattended-coding relaxation floors (optional override). */
    relax?: { turns?: number; subAgentTurns?: number };
    /** Per-tier idle-thinking threshold override; a value of 0 = that tier off. */
    idleThinkingTokens?: Partial<Record<string, number>>;
    /** Master switch for the idle-thinking warning; absent = on (true). */
    idleWarningEnabled?: boolean;
  };
  // H2: how long an unanswered permission card may wait (ms) before it
  // auto-denies. Read by the worker (src/agent/desktop-config.ts) with an
  // mtime cache; written here from the settings UI. Absent = 10-minute default.
  permissionTimeoutMs?: number;
  // Namespaced sections absorbed from former top-level files.
  modelBlacklist?: Record<string, Record<string, string>>;
  // Long-run continuity block shared with the worker: src/agent/spend-mode-store.ts
  // writes the full block (`/billing long`), the settings UI patches only
  // `stallWarnMs` / `stallRemindMs`. The index signature keeps the worker's
  // keys alive through a main-side merge-write.
  runContinuity?: { stallWarnMs?: number; stallRemindMs?: number; [k: string]: unknown };
  // Model-provider egress proxy (desktop.json `proxy`): the default proxy URL
  // + which providers' model traffic is tunneled through it (provider name →
  // `true` = use `url`, or a per-provider proxy URL). The worker's fetch
  // wrapper (src/agent/proxy-fetch.ts) reads this mtime-cached, so a write
  // takes effect on the NEXT request of the selected providers — every other
  // provider stays direct. See src/shared/proxy-policy.ts for the contract.
  proxy?: { url?: string; providers?: Record<string, string | true> };
}

export type WindowBounds = { x?: number; y?: number; width?: number; height?: number };

const DEFAULT_MAX_TABS = 5;
/** Default idle delay before the sidebar / file-browser panels auto-collapse. */
const DEFAULT_PANEL_IDLE_MS = 10_000;

/** Read/write surface the IPC layer depends on (kept narrow so registerIpc
 * never touches the store internals). */
export interface DesktopStateAccess {
  getDeferMcp(): boolean;
  setDeferMcp(enabled: boolean): void;
  /** PDF visual QA on/off; defaults to ON when absent (opt-out, see data field). */
  getRenderPdfQa(): boolean;
  setRenderPdfQa(enabled: boolean): void;
  getPinnedIds(): string[];
  setPinnedIds(ids: string[]): void;
  getMinimizeToTray(): boolean;
  setMinimizeToTray(enabled: boolean): void;
  getRestoreSessionOnLaunch(): boolean;
  setRestoreSessionOnLaunch(enabled: boolean): void;
  getLastOpenTabs(): string[];
  setLastOpenTabs(ids: string[]): void;
  getInputRows(): number;
  setInputRows(rows: number): void;
  /** Persisted initial root-sidebar widths; null when never configured (the
   *  renderer then migrates its localStorage seed). Reads clamp to the safe
   *  fallback range. */
  getSidebarWidths(): { left: number | null; right: number | null };
  setSidebarWidths(widths: { left?: number; right?: number }): void;
  getSidebarWidthMaxRatio(): number;
  setSidebarWidthMaxRatio(ratio: number): void;
  /** Workbench panel height share (50–100%, default 75). */
  getWorkbenchShare(): number;
  setWorkbenchShare(pct: number): void;
  getMaxTabs(): number;
  setMaxTabs(n: number): void;
  getMemThresholdPct(): number;
  setMemThresholdPct(n: number): void;
  getCpuThresholdPct(): number;
  setCpuThresholdPct(n: number): void;
  getMonitorEnabled(): boolean;
  setMonitorEnabled(enabled: boolean): void;
  getLazyWorker(): boolean;
  setLazyWorker(enabled: boolean): void;
  getPanelIdleMs(): number;
  setPanelIdleMs(ms: number): void;
  /** Beta update channel: when true, discovery also probes the newest GitHub
   *  prerelease so stable installs can move to a same-baseline beta build.
   *  Absent means ON (opt-out); a deliberate `false` disables the channel. */
  getAllowBetaUpdates(): boolean;
  setAllowBetaUpdates(enabled: boolean): void;
  /** Linux-style clipboard affordances; defaults to enabled. */
  getLinuxClipboard(): boolean;
  setLinuxClipboard(enabled: boolean): void;
  /** Reduce visual effects for performance/accessibility; defaults to false. */
  getReduceEffects(): boolean;
  setReduceEffects(enabled: boolean): void;
  /** Model capability blacklist (absorbed from model-blacklist.json). */
  getModelBlacklist(): Record<string, Record<string, string>>;
  setModelBlacklist(data: Record<string, Record<string, string>>): void;
  /** Per-provider spend mode + global default (see src/shared/spend-policy.ts). */
  getSpendMode(): {
    default: string;
    providers: Record<string, { mode: string; host?: string; updatedAt?: string }>;
    /** Unattended-coding relaxation floors (optional override). */
    relax?: { turns?: number; subAgentTurns?: number };
  };
  setSpendModeDefault(mode: string): void;
  setProviderSpendMode(provider: string, host: string, mode: string | null): void;
  /** Unattended-coding relaxation floors (desktop.json `spendMode.relax`). */
  setSpendModeRelax(r: { turns?: number; subAgentTurns?: number }): void;
  /** Per-tier idle-thinking threshold override (desktop.json
   *  `spendMode.idleThinkingTokens`); `{}` when none configured. */
  getIdleThinkingPerTier(): Partial<Record<string, number>>;
  /** Set or clear one tier's idle-thinking threshold (`null` clears it). */
  setIdleThinkingPerTier(mode: string, tokens: number | null): void;
  /** Master switch for the idle-thinking warning; absent = on (true). */
  getIdleWarningEnabled(): boolean;
  setIdleWarningEnabled(enabled: boolean): void;
  /** H2: permission-card timeout (ms); absent/invalid → 10-minute default. */
  getPermissionTimeoutMs(): number;
  setPermissionTimeoutMs(ms: number): void;
  /** LLM stall-warn threshold (ms) (desktop.json `runContinuity.stallWarnMs`);
   *  null when unset (the worker falls back to its 120 s default). */
  getStallWarnMs(): number | null;
  setStallWarnMs(ms: number | null): void;
  /** LLM stall re-remind cadence (ms) (desktop.json `runContinuity.stallRemindMs`);
   *  null when unset (the worker falls back to its 180 s default). */
  getStallRemindMs(): number | null;
  setStallRemindMs(ms: number | null): void;
  /** Model egress proxy (desktop.json `proxy`): default proxy URL + which
   *  providers' model traffic is tunneled through it. Normalized through the
   *  shared policy — `url: ''` + `providers: {}` when nothing is actionable.
   *  The worker applies the change mtime-cached on its next request. */
  getProxy(): { url: string; providers: Record<string, string | true> };
  setProxy(p: { url?: string; providers?: Record<string, string | true> }): void;
}

/** Full store: the 20 IPC accessors plus the app-bootstrap helpers. */
export interface DesktopStateStore extends DesktopStateAccess {
  loadSavedCwd(): string | undefined;
  saveSavedCwd(cwd: string): void;
  loadWindowBounds(): WindowBounds | undefined;
  saveWindowBounds(bounds: WindowBounds): void;
  applyResourceConfig(monitor: ResourceMonitor): void;
}

export function createDesktopState(): DesktopStateStore {
  let cache: DesktopStateData | null = null;
  // mtime of the file that produced `cache`. Reads re-parse when an external
  // writer (the /billing worker) bumps it, so main's cache never goes stale.
  let cachedMtime: number | null = null;

  /** Current on-disk mtime, or -1 when absent. */
  const fileMtime = (): number => {
    try {
      return statSync(desktopConfigPath()).mtimeMs;
    } catch {
      return -1;
    }
  };

  /** Crash-safe legacy retire: rename → rm keeps a complete copy at every instant. */
  const retireLegacy = (legacyPath: string): void => {
    try {
      if (existsSync(`${legacyPath}.legacy`)) rmSync(`${legacyPath}.legacy`, { force: true });
      renameSync(legacyPath, `${legacyPath}.legacy`);
      rmSync(`${legacyPath}.legacy`, { force: true });
    } catch {
      // Rename failed — leave the original; next startup retries.
    }
  };

  /** One-time section migration from a former top-level file. */
  const migrateLegacy = <T>(
    section: keyof DesktopStateData,
    legacyPath: string,
    parse: (raw: string) => T,
  ): void => {
    if (!cache || cache[section] !== undefined) return;
    if (!existsSync(legacyPath)) return;
    let parsed: T;
    try {
      parsed = parse(readFileSync(legacyPath, 'utf-8'));
    } catch {
      try { renameSync(legacyPath, `${legacyPath}.corrupt.${Date.now()}`); } catch { /* best-effort */ }
      return;
    }
    // Durably write the section FIRST, then retire the legacy file.
    (cache as Record<string, unknown>)[section] = parsed;
    try {
      flushSync();
    } catch {
      // New write failed — leave legacy untouched (no config gap).
      return;
    }
    retireLegacy(legacyPath);
  };

  /** Synchronous durable write of the full cache (atomic tmp→rename). */
  const flushSync = (): void => {
    const path = desktopConfigPath();
    mkdirSync(configDir(), { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf-8');
    try {
      renameSync(tmp, path);
    } catch {
      try { writeFileSync(path, JSON.stringify(cache, null, 2), 'utf-8'); }
      finally { try { rmSync(tmp, { force: true }); } catch { /* ignore */ } }
    }
    cachedMtime = fileMtime();
  };

  /**
   * The optional spendMode sub-keys that must survive EVERY spendMode write:
   * a rebuild that omits one silently loses the override (the same lost-field
   * class the `relax` preserve-guards already cover). Only fields actually
   * present on `s` are returned, so a fresh record writes a minimal section.
   */
  const pickSpendOverrideFields = (
    s: DesktopStateData['spendMode'],
  ): Partial<NonNullable<DesktopStateData['spendMode']>> => {
    const out: Partial<NonNullable<DesktopStateData['spendMode']>> = {};
    if (s?.relax) out.relax = s.relax;
    if (s?.idleThinkingTokens && Object.keys(s.idleThinkingTokens).length > 0) {
      out.idleThinkingTokens = s.idleThinkingTokens;
    }
    if (typeof s?.idleWarningEnabled === 'boolean') out.idleWarningEnabled = s.idleWarningEnabled;
    return out;
  };

  const load = (): DesktopStateData => {
    const path = desktopConfigPath();
    try {
      if (!existsSync(path)) {
        cache = {};
      } else {
        const parsed = JSON.parse(readFileSync(path, 'utf-8')) as DesktopStateData;
        cache = parsed && typeof parsed === 'object' ? parsed : {};
      }
    } catch {
      // Corrupt desktop.json — quarantine (never delete) and start fresh.
      try { renameSync(path, `${path}.corrupt.${Date.now()}`); } catch { /* best-effort */ }
      cache = {};
    }
    cachedMtime = fileMtime();
    return cache as DesktopStateData;
  };

  const read = (): DesktopStateData => {
    // Serve the cache only while the file is unchanged; an external writer
    // (the /billing worker) bumps the mtime, which forces a reload so main's
    // view of spendMode never goes stale.
    if (cache && cachedMtime === fileMtime()) return cache;
    load();
    const dir = configDir();
    migrateLegacy<Record<string, Record<string, string>>>(
      'modelBlacklist', join(dir, 'model-blacklist.json'),
      (raw) => {
        const v = JSON.parse(raw);
        return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
      },
    );
    return cache as DesktopStateData;
  };

  const write = (patch: DesktopStateData): void => {
    try {
      const cur = read();
      cache = { ...cur, ...patch };
      flushSync();
    } catch {}
  };

  const getMaxTabs = (): number => {
    const v = read().maxTabs;
    return typeof v === 'number' && v >= 1 && v <= 20 ? Math.round(v) : DEFAULT_MAX_TABS;
  };
  const getMemThresholdPct = (): number => {
    const v = read().memThresholdPct;
    return typeof v === 'number' && v >= 50 && v <= 99 ? Math.round(v) : 80;
  };
  const getCpuThresholdPct = (): number => {
    const v = read().cpuThresholdPct;
    return typeof v === 'number' && v >= 50 && v <= 99 ? Math.round(v) : 70;
  };
  const getMonitorEnabled = (): boolean => {
    const v = read().monitorEnabled;
    return typeof v === 'boolean' ? v : true;
  };
  const getLazyWorker = (): boolean => {
    const v = read().lazyWorker;
    return typeof v === 'boolean' ? v : true;
  };
  const getPanelIdleMs = (): number => {
    const v = read().panelIdleMs;
    return typeof v === 'number' && v >= 5_000 && v <= 300_000 ? Math.round(v) : DEFAULT_PANEL_IDLE_MS;
  };
  /** Linux-style clipboard is opt-out: absent means enabled. */
  const getLinuxClipboard = (): boolean => {
    const v = read().linuxClipboard;
    return typeof v === 'boolean' ? v : true;
  };
  /** Reduce visual effects is opt-in: absent means disabled. */
  const getReduceEffects = (): boolean => {
    const v = read().reduceEffects;
    return typeof v === 'boolean' ? v : false;
  };
  /** Beta channel is opt-out: absent means enabled (betas surface in update checks). */
  const getAllowBetaUpdates = (): boolean => {
    const v = read().allowBetaUpdates;
    return v !== false;
  };

  /** H2: permission-card timeout; a hand-edited/absent value clamps to the default. */
  const getPermissionTimeoutMs = (): number => clampPermissionTimeoutMs(read().permissionTimeoutMs);
  const setPermissionTimeoutMs = (ms: number): void => {
    write({ permissionTimeoutMs: clampPermissionTimeoutMs(ms) });
  };

  return {
    getDeferMcp(): boolean {
      return read().deferMcp === true;
    },
    setDeferMcp(enabled: boolean): void {
      write({ deferMcp: enabled });
    },
    getRenderPdfQa(): boolean {
      return read().renderPdfQa !== false;
    },
    setRenderPdfQa(enabled: boolean): void {
      write({ renderPdfQa: enabled });
    },
    getPinnedIds(): string[] {
      const ids = read().pinnedIds;
      return Array.isArray(ids) ? ids : [];
    },
    setPinnedIds(ids: string[]): void {
      write({ pinnedIds: ids });
    },
    getMinimizeToTray(): boolean {
      return read().minimizeToTray === true;
    },
    setMinimizeToTray(enabled: boolean): void {
      write({ minimizeToTray: enabled });
    },
    getRestoreSessionOnLaunch(): boolean {
      return read().restoreSessionOnLaunch !== false;
    },
    setRestoreSessionOnLaunch(enabled: boolean): void {
      write({ restoreSessionOnLaunch: enabled });
    },
    getLastOpenTabs(): string[] {
      const tabs = read().lastOpenTabs;
      return Array.isArray(tabs) ? tabs : [];
    },
    setLastOpenTabs(ids: string[]): void {
      write({ lastOpenTabs: ids.length > 0 ? ids : undefined });
    },
    getInputRows(): number {
      const v = read().inputRows;
      return typeof v === 'number' && v >= 1 && v <= 20 ? v : 4;
    },
    setInputRows(rows: number): void {
      const clamped = Math.max(1, Math.min(20, Math.round(rows)));
      write({ inputRows: clamped });
    },
    getSidebarWidthMaxRatio(): number {
      const v = read().sidebarWidthMaxRatio;
      return typeof v === 'number' && v >= 0.25 && v <= 0.8 ? Math.round(v * 1000) / 1000 : 0.66;
    },
    setSidebarWidthMaxRatio(ratio: number): void {
      const clamped = typeof ratio === 'number' && Number.isFinite(ratio) ? Math.max(0.25, Math.min(0.8, ratio)) : 0.66;
      write({ sidebarWidthMaxRatio: clamped });
    },
    getSidebarWidths(): { left: number | null; right: number | null } {
      const data = read();
      // Safety-floor clamp only; viewport-ratio min is enforced in renderer (it knows window width).
      const norm = (v: unknown): number | null =>
        typeof v === 'number' && Number.isFinite(v) ? clampSidebarWidth(v) : null;
      return { left: norm(data.leftSidebarWidth), right: norm(data.rightSidebarWidth) };
    },
    setSidebarWidths(widths: { left?: number; right?: number }): void {
      const patch: DesktopStateData = {};
      if (typeof widths.left === 'number' && Number.isFinite(widths.left)) {
        patch.leftSidebarWidth = clampSidebarWidth(widths.left);
      }
      if (typeof widths.right === 'number' && Number.isFinite(widths.right)) {
        patch.rightSidebarWidth = clampSidebarWidth(widths.right);
      }
      if (patch.leftSidebarWidth !== undefined || patch.rightSidebarWidth !== undefined) {
        write(patch);
      }
    },
    getWorkbenchShare(): number {
      const v = read().workbenchShare;
      return typeof v === 'number' && Number.isFinite(v)
        ? clampWorkbenchShare(v)
        : WORKBENCH_SHARE_DEFAULT;
    },
    setWorkbenchShare(pct: number): void {
      write({ workbenchShare: clampWorkbenchShare(pct) });
    },
    getMaxTabs,
    setMaxTabs(n: number): void {
      write({ maxTabs: Math.max(1, Math.min(20, Math.round(n))) });
    },
    getMemThresholdPct,
    setMemThresholdPct(n: number): void {
      write({ memThresholdPct: Math.max(50, Math.min(99, Math.round(n))) });
    },
    getCpuThresholdPct,
    setCpuThresholdPct(n: number): void {
      write({ cpuThresholdPct: Math.max(50, Math.min(99, Math.round(n))) });
    },
    getMonitorEnabled,
    setMonitorEnabled(enabled: boolean): void {
      write({ monitorEnabled: enabled });
    },
    getLazyWorker,
    setLazyWorker(enabled: boolean): void {
      write({ lazyWorker: enabled });
    },
    getPanelIdleMs,
    setPanelIdleMs(ms: number): void {
      write({ panelIdleMs: Math.max(5_000, Math.min(300_000, Math.round(ms))) });
    },
    getLinuxClipboard,
    setLinuxClipboard(enabled: boolean): void {
      write({ linuxClipboard: enabled });
    },
    getReduceEffects,
    setReduceEffects(enabled: boolean): void {
      write({ reduceEffects: enabled });
    },
    getAllowBetaUpdates,
    setAllowBetaUpdates(enabled: boolean): void {
      write({ allowBetaUpdates: enabled });
    },
    getPermissionTimeoutMs,
    setPermissionTimeoutMs,
    getModelBlacklist(): Record<string, Record<string, string>> {
      const bl = read().modelBlacklist;
      return bl && typeof bl === 'object' && !Array.isArray(bl) ? bl : {};
    },
    setModelBlacklist(data: Record<string, Record<string, string>>): void {
      write({ modelBlacklist: data });
    },
    getStallWarnMs(): number | null {
      const v = read().runContinuity?.stallWarnMs;
      return typeof v === 'number' && Number.isFinite(v) ? v : null;
    },
    setStallWarnMs(ms: number | null): void {
      // `runContinuity` is co-owned by the /billing worker — merge over the
      // current block instead of overwriting, so its keys survive.
      const block: DesktopStateData['runContinuity'] = { ...(read().runContinuity ?? {}) };
      if (ms === null) delete block.stallWarnMs;
      else block.stallWarnMs = ms;
      write({ runContinuity: block });
    },
    getStallRemindMs(): number | null {
      const v = read().runContinuity?.stallRemindMs;
      return typeof v === 'number' && Number.isFinite(v) ? v : null;
    },
    setStallRemindMs(ms: number | null): void {
      // Same co-ownership merge contract as setStallWarnMs.
      const block: DesktopStateData['runContinuity'] = { ...(read().runContinuity ?? {}) };
      if (ms === null) delete block.stallRemindMs;
      else block.stallRemindMs = ms;
      write({ runContinuity: block });
    },
    getProxy(): { url: string; providers: Record<string, string | true> } {
      // Return the RAW stored section (validated shape): the worker's
      // normalizer (readProxyConfig) decides what is actionable per request,
      // so a half-typed / scheme-less URL still shows up in the settings UI
      // instead of silently clearing on save.
      const s = read().proxy;
      const url = s?.url && typeof s.url === 'string' ? s.url : '';
      const providers: Record<string, string | true> = {};
      const raw = s?.providers && typeof s.providers === 'object' && !Array.isArray(s.providers)
        ? s.providers
        : null;
      if (raw) {
        for (const [name, val] of Object.entries(raw)) {
          if (val === true || (typeof val === 'string' && val.trim())) providers[name] = val as string | true;
        }
      }
      return { url, providers };
    },
    setProxy(p: { url?: string; providers?: Record<string, string | true> }): void {
      const url = typeof p?.url === 'string' ? p.url.trim() : '';
      const providers: Record<string, string | true> = {};
      const provRaw = p?.providers && typeof p.providers === 'object' && !Array.isArray(p.providers)
        ? p.providers
        : {};
      for (const [name, val] of Object.entries(provRaw as Record<string, unknown>)) {
        if (val === true || (typeof val === 'string' && val.trim())) providers[name] = val as string | true;
      }
      if (!url && Object.keys(providers).length === 0) {
        // Nothing stored: clear the section entirely so a worker picking up
        // the mtime bump routes every provider direct again.
        write({ proxy: undefined });
        return;
      }
      write({
        proxy: {
          ...(url ? { url } : {}),
          ...(Object.keys(providers).length ? { providers } : {}),
        },
      });
    },
    getSpendMode() {
      const s = read().spendMode;
      const raw = s?.providers && typeof s.providers === 'object' ? s.providers : {};
      // Normalize entries to the access contract (mode: string required): the
      // file is dual-written by the /billing worker, which may carry odd shapes.
      const providers: Record<string, { mode: string; host?: string; updatedAt?: string }> = {};
      for (const [name, entry] of Object.entries(raw)) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as { mode?: unknown; host?: unknown; updatedAt?: unknown };
        providers[name] = {
          mode: typeof e.mode === 'string' && e.mode ? e.mode : 'token',
          host: typeof e.host === 'string' && e.host ? e.host : undefined,
          updatedAt: typeof e.updatedAt === 'string' ? e.updatedAt : undefined,
        };
      }
      // Normalize the optional `relax` section (unattended-coding floors).
      // Garbage values are dropped rather than forwarded so a hand-edited
      // desktop.json cannot ever silently lower the spend-policy default.
      let relax: { turns?: number; subAgentTurns?: number } | undefined;
      const r = s?.relax;
      if (r && typeof r === 'object' && !Array.isArray(r)) {
        const rr = r as { turns?: unknown; subAgentTurns?: unknown };
        const out: { turns?: number; subAgentTurns?: number } = {};
        if (typeof rr.turns === 'number' && Number.isFinite(rr.turns) && rr.turns > 0) {
          out.turns = Math.round(rr.turns);
        }
        if (typeof rr.subAgentTurns === 'number' && Number.isFinite(rr.subAgentTurns) && rr.subAgentTurns > 0) {
          out.subAgentTurns = Math.round(rr.subAgentTurns);
        }
        if (out.turns !== undefined || out.subAgentTurns !== undefined) relax = out;
      }
      return {
        default: typeof s?.default === 'string' && s.default ? s.default : 'token',
        providers,
        relax,
      };
    },
    setSpendModeDefault(mode: string): void {
      const s = read().spendMode;
      write({
        spendMode: {
          v: 1,
          default: typeof mode === 'string' && mode ? mode : 'token',
          providers: s?.providers ?? {},
          // Preserve the optional override sub-keys across a default write.
          ...pickSpendOverrideFields(s),
        },
      });
    },
    setProviderSpendMode(provider: string, host: string, mode: string | null): void {
      const s = read().spendMode;
      const providers: Record<string, { mode: string; host?: string; updatedAt?: string }> = {
        ...((s?.providers as Record<string, { mode: string; host?: string; updatedAt?: string }>) ?? {}),
      };
      if (mode === null || mode === undefined || mode === '') {
        delete providers[provider];
      } else {
        providers[provider] = { mode, host: host || undefined, updatedAt: new Date().toISOString() };
      }
      write({
        spendMode: {
          v: 1,
          default: typeof s?.default === 'string' ? s.default : 'token',
          providers,
          // Preserve the optional override sub-keys across a provider-mode write.
          ...pickSpendOverrideFields(s),
        },
      });
    },
    setSpendModeRelax(r: { turns?: number; subAgentTurns?: number }): void {
      const s = read().spendMode;
      const cur = s?.relax ?? {};
      const next: { turns?: number; subAgentTurns?: number } = { ...cur };
      if (r.turns !== undefined) next.turns = r.turns;
      if (r.subAgentTurns !== undefined) next.subAgentTurns = r.subAgentTurns;
      write({
        spendMode: {
          v: 1,
          default: typeof s?.default === 'string' ? s.default : 'token',
          providers: s?.providers ?? {},
          // Preserve the other override sub-keys; this write's relax wins.
          ...pickSpendOverrideFields(s),
          relax: next,
        },
      });
    },
    getIdleThinkingPerTier(): Partial<Record<string, number>> {
      // Normalize through the shared helper so a hand-edited desktop.json can
      // never smuggle an out-of-range threshold into the worker.
      return normalizeIdleThinkingPerTier(read().spendMode?.idleThinkingTokens) ?? {};
    },
    setIdleThinkingPerTier(mode: string, tokens: number | null): void {
      if (typeof mode !== 'string' || !mode) return;
      const s = read().spendMode;
      // Copy only well-formed numeric entries (the field is a Partial index
      // signature, so individual values may be undefined).
      const perTier: Record<string, number> = {};
      for (const [k, v] of Object.entries(s?.idleThinkingTokens ?? {})) {
        if (typeof v === 'number' && Number.isFinite(v)) perTier[k] = v;
      }
      if (tokens === null || tokens === undefined) {
        delete perTier[mode];
      } else {
        const clamped = clampIdleThinking(tokens);
        if (clamped === undefined) return; // invalid -> leave the record untouched
        perTier[mode] = clamped;
      }
      const cleaned = Object.keys(perTier).length > 0 ? perTier : undefined;
      write({
        spendMode: {
          v: 1,
          default: typeof s?.default === 'string' ? s.default : 'token',
          providers: s?.providers ?? {},
          // Preserve the other sub-keys; this write's per-tier map wins.
          ...pickSpendOverrideFields(s),
          idleThinkingTokens: cleaned,
        },
      });
    },
    getIdleWarningEnabled(): boolean {
      // Opt-out: absent means the warning is enabled; only an explicit false
      // turns it off (mirrors renderPdfQa / linuxClipboard).
      return read().spendMode?.idleWarningEnabled !== false;
    },
    setIdleWarningEnabled(enabled: boolean): void {
      const s = read().spendMode;
      write({
        spendMode: {
          v: 1,
          default: typeof s?.default === 'string' ? s.default : 'token',
          providers: s?.providers ?? {},
          ...pickSpendOverrideFields(s),
          idleWarningEnabled: enabled,
        },
      });
    },
    loadSavedCwd(): string | undefined {
      const cwd = read().lastCwd;
      return typeof cwd === 'string' && cwd && existsSync(cwd) ? cwd : undefined;
    },
    saveSavedCwd(cwd: string): void {
      if (typeof cwd === 'string' && cwd) write({ lastCwd: cwd });
    },
    loadWindowBounds(): WindowBounds | undefined {
      const b = read().windowBounds;
      if (!b || typeof b.width !== 'number' || typeof b.height !== 'number') return undefined;
      return b;
    },
    saveWindowBounds(bounds: WindowBounds): void {
      write({ windowBounds: bounds });
    },
    applyResourceConfig(monitor: ResourceMonitor): void {
      monitor.apply({
        maxTabs: getMaxTabs(),
        memThresholdPct: getMemThresholdPct(),
        cpuThresholdPct: getCpuThresholdPct(),
        monitorEnabled: getMonitorEnabled(),
      });
    },
  };
}