/**
 * Main-process IPC registration (single owner of every `nexus:*` handler).
 *
 * Extracted from src/main/index.ts so the app bootstrap stays a thin harness:
 * it constructs services, wires event forwarding, then hands this module the
 * mutable bindings it needs via `IpcContext`. Every handler that existed before
 * the extraction behaves identically —channel names, payload shapes and the
 * early/full-ready gating rules are unchanged.
 */

import { BrowserWindow, app, clipboard, dialog, ipcMain, shell } from 'electron';
import { access, lstat, mkdir, readdir, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join, normalize, sep } from 'node:path';
import { copyFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { MAX_IDLE_THINKING } from '../shared/spend-policy.js';
import type { WorkerHost } from '../main/worker-host.js';
import type { SessionWorkers, OpenTabInfo } from '../main/session-workers.js';
import type { RateLimitRegistry } from '../main/rate-limit-registry.js';
import type { ResourceMonitor, ResourceState } from '../main/resource-monitor.js';
import { Updater } from '../main/updater.js';
import { CoreUpdateManager } from '../core-overlay/manager.js';
import { getRepoGitStatus, type RepoStatusResult } from '../main/git-internal.js';
import type { NativePackageInfo, NativePackageInstallResult } from '../main/native-packages.js';
import type {
  McpCatalogEntry,
  MarketplacePluginEntry,
  RegisteredMarketplaceEntry,
  NativeInstallResult,
} from '../main/native-install.js';
import {
  getRepoDiff,
  findRepoRoot,
  worktreeRootFor,
  addWorktree,
  listWorktrees,
  removeWorktree,
  branchExists,
} from '../main/git-shell.js';
import { createHash } from 'node:crypto';
import { resolvePreviewPath } from '../main/preview-protocol.js';
import { paths } from 'nexus-coder/dist/src/config/paths.js';
import { sanitizeWorktreeName } from '../shared/worktree.js';
import {
  automationDelete,
  automationList,
  automationRunNow,
  automationRuns,
  automationUpsert,
} from '../main/automation-runner.js';
import { globalRulesPath, ensureGlobalRules, resetGlobalRules, resolveConstitutionFiles } from '../tools/agents.js';
import { buildProjectRuleEntries } from '../shared/project-rules.js';
import {
  scanCustomAgents, userAgentsDir, safeAgentId, serializeCustomAgent,
  isBuiltinRole,
  invalidateAgentCache, MAX_AGENT_FILE_BYTES,
} from '../tools/custom-agents.js';
import {
  queryArtifacts,
  getArtifactMessageContent,
  getMessageWindow,
  getMessageLast,
} from '../session-db.js';
import { readState as readCoreOverlayState, describeDisabledCores } from '../bootstrap/overlay.js';
import { recentLogLines } from '../shared/logger.js';
import { isBoolean, isFiniteNumber, isNonEmptyString, isString, isValidPathList, validateAutomationParams, validateMainLocalParams, validateWorkerParams } from '../shared/ipc-validation.js';
import { mergePermissionsIntoConfig } from '../shared/permissions-config.js';
import { CHANNELS } from './channels.js';
import type { DesktopStateAccess } from '../main/desktop-state.js';

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico', '.avif']);
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
};

async function imageDataUrl(path: string): Promise<string | undefined> {
  try {
    const st = await stat(path);
    if (st.size > 2 * 1024 * 1024) return undefined;
    const mime = IMAGE_MIME[extname(path).toLowerCase()];
    if (!mime) return undefined;
    return `data:${mime};base64,${(await readFile(path)).toString('base64')}`;
  } catch {
    return undefined;
  }
}

/**
 * Extensions that must never be handed to the OS default handler. The file
 * browser's "open" actions are for looking at project files, not for
 * launching programs: a renderer-side injection could otherwise turn a
 * single click into arbitrary code execution.
 */
const DANGEROUS_OPEN_EXT = new Set([
  '.exe', '.bat', '.cmd', '.com', '.pif', '.scr', '.msi', '.msix', '.appx',
  '.ps1', '.psm1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.hta',
  '.lnk', '.url', '.reg', '.cpl', '.scf', '.jar',
  '.sh', '.bash', '.zsh', '.run', '.bin', '.desktop', '.command',
]);

/** `~/.nexus` (or `NEXUS_CONFIG_DIR` when set). */
function nexusRoot(): string {
  return process.env.NEXUS_CONFIG_DIR || join(homedir(), '.nexus');
}

/** Case-aware "is `child` equal to or below `parent`?" (both canonical). */
function isWithin(child: string, parent: string): boolean {
  const win = process.platform === 'win32';
  const c = win ? normalize(child).toLowerCase() : normalize(child);
  const p = win ? normalize(parent).toLowerCase() : normalize(parent);
  if (c === p) return true;
  const prefix = p.endsWith(sep) ? p : p + sep;
  return c.startsWith(prefix);
}

/** Spawn a detached GUI app; resolves false when the binary is missing so the
 *  caller can fall back to the OS default handler. */
function spawnDetached(command: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
      child.once('error', () => resolve(false));
      child.once('spawn', () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

/** macOS →default text editor; Linux →$VISUAL/$EDITOR, else xdg-open.
 *  Returns false when no suitable launcher exists, or on Windows so the caller
 *  uses the OS association via shell.openPath: `notepad.exe` is an app
 *  execution alias there and spawning it from Electron never surfaces a window
 *  (the promise still resolves, so it cannot be detected as a failure). */
async function openInTextEditor(path: string): Promise<boolean> {
  if (process.platform === 'win32') return false;
  if (process.platform === 'darwin') return spawnDetached('open', ['-t', path]);
  const editor = process.env.VISUAL || process.env.EDITOR;
  if (editor) {
    const parts = editor.split(/\s+/).filter(Boolean);
    if (parts.length > 0 && (await spawnDetached(parts[0], [...parts.slice(1), path]))) return true;
  }
  return spawnDetached('xdg-open', [path]);
}

/** Mutable app bindings injected by src/main/index.ts (worker is a `let` ref). */
export interface IpcContext extends DesktopStateAccess {
  worker: WorkerHost | null;
  sessionWorkers: SessionWorkers;
  resourceMon: ResourceMonitor;
  updater: Updater;
  /** Current full-init readiness promise (re-read at each request). */
  fullReady: () => Promise<void>;
  /** Current phase-1 (Agent-constructed) readiness promise. */
  earlyReady: () => Promise<void>;
  earlyMethods: ReadonlySet<string>;
  /** Main window (may be null) —used to parent modal dialogs. */
  getBrowserWindow: () => BrowserWindow | null;
  openConfigWindow: () => Promise<void>;
  configPort: () => number | undefined;
  /** Last project dir the user opened (canonical candidate for path containment). */
  loadSavedCwd: () => string | undefined;
  saveSavedCwd: (cwd: string) => void;
  applyResourceConfig: (monitor: ResourceMonitor) => void;
  countOpenTabs: () => number;
  log: (msg: string) => void;
  rateLimitRegistry: RateLimitRegistry;
  /** Optional core overlay update manager (null when disabled). */
  coreUpdater: CoreUpdateManager | null;
  /** Absolute path to the overlay root dir (e.g. <userData>/overlay). */
  coreOverlayRoot: () => string;
  /** Version of nexus-coder the worker is running (overlay or bundled). */
  getCoreVersion: () => string;
  /** Signal the main process to restart the core worker with updated overlay state. */
  restartCoreWorker: () => void;
  /** Send an event to the renderer process (for state change pushes). */
  sendEvent: (channel: string, payload: unknown) => void;
  /**
   * Optional: notify the preview subsystem that the session/project cwd
   * changed so its allowed-roots cache stays current (prevents 403s after a
   * project switch). No-op when the preview protocol is not registered.
   */
  notifyCwdChanged?: (cwd: string) => void;
  /** pdf-qa native package install status (installed + source). */
  pdfQaStatus: () => { installed: boolean; source?: 'vendored' | 'npm' };
  /** Install the pdf-qa native package (offline-first, no restart). */
  installPdfQa: () => Promise<{ ok: boolean; source: 'vendored' | 'npm'; error?: string }>;
  /**
   * Every desktop-deployable native extension package with its live status.
   * Superset of `pdfQaStatus` —the renderer's Native Packages section renders
   * one card per entry from this, so the desktop is a full CLI-free deploy
   * surface (doc-extract / office-write via core, pdf-qa desktop-owned).
   */
  listNativePackages: () => NativePackageInfo[];
  /**
   * Install a deployable native package by name (idempotent). CATALOG packages
   * (`doc-extract` / `office-write`) route through the core `NativeManager`;
   * `pdf-qa` uses the desktop offline installer.
   */
  installNativePackage: (name: string) => Promise<NativePackageInstallResult>;
  /** MCP catalog (core NativeManager CATALOG, type mcp) with live install status. */
  listMcpCatalog: () => Promise<McpCatalogEntry[]>;
  /** Plugins/skills across registered marketplaces, with install specs. */
  listMarketplacePlugins: () => Promise<MarketplacePluginEntry[]>;
  /**
   * One-click install by spec: a CATALOG name or `name@marketplace`. On a
   * successful MCP catalog install the mcp-hub is hot-reloaded so the new
   * server connects without a restart.
   */
  installNativeSpec: (
    spec: string,
    params?: Record<string, string>,
  ) => Promise<NativeInstallResult>;
  /** Registered marketplaces (auto-registered defaults + user-added). */
  listMarketplaces: () => Promise<RegisteredMarketplaceEntry[]>;
  /** Register a new marketplace (owner/repo shorthand or git URL). */
  addMarketplace: (source: string) => Promise<NativeInstallResult>;
}

/**
 * The core's `includeAcpSessions` switch lives in ~/.nexus/config.json and can
 * be flipped from the config web UI. Read it in the main process on every list
 * call —like `getLanguage` —so the sidebar picks the change up without a
 * worker reload or an app restart. An explicit IPC param always wins.
 */
async function readIncludeAcpSessions(): Promise<boolean> {
  try {
    const raw = await readFile(join(homedir(), '.nexus', 'config.json'), 'utf-8');
    const cfg = JSON.parse(raw) as { includeAcpSessions?: unknown };
    return cfg.includeAcpSessions === true;
  } catch {
    return false;
  }
}

/**
 * Coerce `nexus:listSessions` params for the direct DB read. Runs the same
 * spec the worker would (`validateWorkerParams`) so an invalid payload produces
 * the identical error message, then clamps the numeric pagination fields so a
 * hostile/huge value can't turn into an unbounded query.
 */
function normalizeListSessionsParams(params?: Record<string, unknown>): {
  limit?: number;
  offset?: number;
  excludeMock?: boolean;
  excludeEmpty?: boolean;
  search?: string;
  includeAcp?: boolean;
} {
  const err = validateWorkerParams('listSessions', params);
  if (err) throw new Error(`invalid request: ${err}`);
  const rawLimit = params?.limit;
  const rawOffset = params?.offset;
  const rawSearch = params?.search;
  const limit = isFiniteNumber(rawLimit) ? Math.max(0, Math.min(100000, Math.floor(rawLimit))) : undefined;
  const offset = isFiniteNumber(rawOffset) ? Math.max(0, Math.min(100000000, Math.floor(rawOffset))) : undefined;
  const search = isString(rawSearch) && rawSearch ? rawSearch.slice(0, 200) : undefined;
  const includeAcp = typeof params?.includeAcp === 'boolean' ? params.includeAcp : undefined;
  return {
    limit,
    offset,
    excludeMock: params?.excludeMock === true,
    excludeEmpty: params?.excludeEmpty === true,
    search,
    includeAcp,
  };
}

export function registerIpc(ctx: IpcContext): void {
  const { sessionWorkers, resourceMon, updater, coreUpdater, log, rateLimitRegistry } = ctx;
  /** How long a call may wait for a replacement core process to come up. */
  const WORKER_WAIT_MS = 12_000;
  /** Reads are safe to retry on the replacement; mutations are not (a chat that
   *  reached the dying process must not be sent twice). */
  const retryableOnRestart = (method: string): boolean => method.startsWith('get');
  const diedError = (err: unknown): boolean =>
    /worker (exited|stopped)|not running|worker is not running/i.test(
      err instanceof Error ? err.message : String(err),
    );
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  const call = (method: string) => async (event: unknown, params?: Record<string, unknown>) => {
    if (!isTrustedSender(event)) {
      throw new Error('untrusted sender');
    }
    if (method === 'resolvePermission') log(`invoke resolvePermission params=${JSON.stringify(params)}`);
    // Read ctx.worker at call time, never destructure it: restartWorker()
    // replaces the host object, and a captured reference would route every
    // post-restart IPC to the stopped process (the tab pane then hangs blank).
    //
    // A core hot-restart also leaves a short window where `ctx.worker` still
    // points at the dying host (restartWorker runs on the supervisor's tick)
    // or at null. Instead of failing the call (which aborted the renderer boot
    // on its very first `getStatus`), wait for the replacement to become live.
    const deadline = Date.now() + WORKER_WAIT_MS;
    for (;;) {
      await (ctx.earlyMethods.has(method) ? ctx.earlyReady() : ctx.fullReady());
      const host = ctx.worker;
      if (host && host.alive) {
        try {
          return await host.request(method, params);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // The host died while this call was in flight (crash / overlay swap).
          // Retry reads once the replacement is up; surface anything else.
          if (diedError(err) && retryableOnRestart(method) && Date.now() < deadline) {
            log(`invoke ${method} retry: worker replaced mid-call (${msg})`);
            await sleep(300);
            continue;
          }
          log(`invoke ${method} error: ${msg}`);
          throw err;
        }
      }
      if (Date.now() >= deadline) {
        log(`invoke ${method} error: core worker is not running`);
        throw new Error('core worker is not running');
      }
      await sleep(200);
    }
  };
  // Session-scoped variant: route to the tab's own worker when that session has
  // one open; otherwise fall back to the global worker (back-compat path).
  const callForSession = (method: string, sessionParam = 'sessionId') =>
    async (event: unknown, params?: Record<string, unknown>) => {
      if (!isTrustedSender(event)) {
        throw new Error('untrusted sender');
      }
      const sid = params && typeof params[sessionParam] === 'string' ? params[sessionParam] : '';
      // isLive (not has): a tab row whose process died in a failed core restart
      // must fall back to the global worker rather than hang on a dead host.
      if (sid && sessionWorkers.isLive(sid)) {
        try {
          return await sessionWorkers.request(sid, method, params);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Session worker died mid-call (core restart, failed re-bind): reads
          // fall back to the global worker, which serves the same session store.
          if (diedError(err) && retryableOnRestart(method)) {
            log(`session invoke ${method} fallback to global: ${msg}`);
            return call(method)(event, params);
          }
          log(`session invoke ${method} error: ${msg}`);
          throw err;
        }
      }
      return call(method)(event, params);
    };

  /**
   * Only the main window's top-level frame may use the file-system IPC. This
   * blocks calls from iframes/child windows (and anything else that is not the
   * trusted renderer), which is the first half of the H3 hardening; the
   * path/extension checks below are the second half.
   */
  const isTrustedSender = (event: unknown): boolean => {
    const win = ctx.getBrowserWindow();
    if (!win || win.isDestroyed()) return false;
    const frame = (event as Electron.IpcMainInvokeEvent | undefined)?.senderFrame;
    return !!frame && frame === win.webContents.mainFrame;
  };

  /**
   * Canonical roots a renderer may touch: project dirs the user actually
   * opened (last saved cwd + every open tab), the shared `~/.nexus` data dir,
   * the OS temp dir, and the process working directory (the fallback project
   * dir for sessions opened without one).
   */
  const allowedRoots = async (): Promise<string[]> => {
    const candidates = [
      ctx.loadSavedCwd(),
      ...sessionWorkers.cwds(),
      nexusRoot(),
      tmpdir(),
      process.cwd(),
    ].filter((p): p is string => !!p);
    const out: string[] = [];
    for (const p of candidates) {
      try {
        out.push(await realpath(p));
      } catch {
        /* root is missing: ignore it */
      }
    }
    return out;
  };

  /**
   * Resolve an open/edit request to a canonical path that is safe to hand to the
   * OS. `trustedArtifact` (artifact page only): skip the project-root containment
   * check —a file that landed in "My Artifacts" is already on disk and user-
   * visible, so its directory need not be an allowed root. The executable
   * blacklist still applies.
   */
  const resolveOpenable = async (
    raw: unknown,
    trustedArtifact = false,
  ): Promise<{ ok: true; path: string } | { ok: false; error: string }> => {
    if (!isNonEmptyString(raw) || raw.length > 4096 || !isAbsolute(raw)) {
      return { ok: false, error: 'invalid path' };
    }
    let real: string;
    try {
      real = await realpath(raw);
    } catch {
      return { ok: false, error: 'invalid path' };
    }
    const ext = extname(real).toLowerCase();
    if (DANGEROUS_OPEN_EXT.has(ext)) {
      return { ok: false, error: `refusing to open executable file (${ext})` };
    }
    if (!trustedArtifact) {
      const roots = await allowedRoots();
      if (!roots.some((allowed) => isWithin(real, allowed))) {
        return { ok: false, error: 'path outside allowed roots' };
      }
    }
    return { ok: true, path: real };
  };

  ipcMain.handle(CHANNELS.chat, callForSession('chat'));
  // Steer is the mid-turn counterpart of chat: it must reach the worker even
  // while that worker's chat() is still running (that is the whole point), and
  // must never throw when the turn happens to have ended first —the renderer
  // keeps the message queued in that case.
  ipcMain.handle(CHANNELS.steer, async (_e, params?: Record<string, unknown>) => {
    try {
      return await callForSession('steer')(_e, params);
    } catch {
      return false;
    }
  });
  ipcMain.handle(CHANNELS.restore, callForSession('restore'));
  ipcMain.handle(CHANNELS.sideChat, call('sideChat'));
  ipcMain.handle(CHANNELS.regenerate, callForSession('regenerate'));
  ipcMain.handle(CHANNELS.withdraw, callForSession('withdraw'));
  ipcMain.handle(CHANNELS.abort, async (_e, params?: Record<string, unknown>) => {
    // Abort is bound to whichever tab is actively streaming; route to the
    // specific session if told which one, else abort all session workers + the
    // global worker (idempotent).
    const sid = params && typeof params.sessionId === 'string' ? params.sessionId : '';
    if (sid && sessionWorkers.isLive(sid)) {
      await sessionWorkers.request(sid, 'abort', params);
      await sessionWorkers.refreshState(sid);
      return;
    }
    for (const openId of sessionWorkers.tabs().map((t) => t.sessionId)) {
      try {
        await sessionWorkers.request(openId, 'abort', params);
      } catch {}
    }
    await call('abort')(_e, params);
  });
  ipcMain.handle(CHANNELS.startSession, call('startSession'));
  // Session list: read straight from the core session DB in the main process
  // instead of routing through the worker. Going through the worker made the
  // sidebar wait on the phase-1 earlyInit gate (a cold worker spends ~4s on its
  // module graph + Agent construction) and on whatever that worker already had
  // queued —a cold getSessionStats scan measured at 854ms of added latency.
  // The rows come from the same SQL the core runs (ACP filter, ordering,
  // pagination, mock/empty/search filters pushed down); when the DB cannot be
  // read (fresh install before the first session, schema drift) we fall back to
  // the worker path below. The ACP filter follows the shared core config switch
  // (`includeAcpSessions`) so the desktop sidebar matches `agent session list`.
  ipcMain.handle(CHANNELS.listSessions, async (_e, params?: Record<string, unknown>) => {
    const opts = normalizeListSessionsParams(params);
    if (opts.includeAcp === undefined) opts.includeAcp = await readIncludeAcpSessions();
    try {
      const { listSessions } = await import('../session-db.js');
      const direct = listSessions(opts);
      if (direct) return direct;
      log('listSessions: direct DB read unavailable, falling back to worker');
    } catch (err) {
      log(`listSessions: direct DB read failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return call('listSessions')(_e, { ...(params ?? {}), includeAcp: opts.includeAcp });
  });
  // P0: history restore used to queue behind the global worker's single event
  // loop (and its earlyInit gate), so opening a tab while other tabs were busy
  // made the transcript pane blank long after the chip appeared. The windowed
  // SQL here is identical to AgentService.getMessages() and reads through the
  // main process's long-lived connection; fall back to the worker only when the
  // DB is unavailable (fresh install / schema drift).
  ipcMain.handle(CHANNELS.getMessages, async (_e, params?: Record<string, unknown>) => {
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : '';
    if (sessionId) {
      try {
        if (typeof params?.last === 'number') {
          return getMessageLast(sessionId, params.last);
        }
        const limit = typeof params?.limit === 'number' ? params.limit : 500;
        const offset = typeof params?.offset === 'number' ? params.offset : 0;
        return getMessageWindow(sessionId, offset, limit);
      } catch (err) {
        log(`getMessages: direct DB read failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return call('getMessages')(_e, params);
  });
  ipcMain.handle(CHANNELS.getSlashLog, call('getSlashLog'));
  ipcMain.handle(CHANNELS.getSlashLogPath, call('getSlashLogPath'));
  ipcMain.handle(CHANNELS.deleteSession, call('deleteSession'));
  ipcMain.handle(CHANNELS.renameSession, call('renameSession'));
  ipcMain.handle(CHANNELS.renameProject, call('renameProject'));
  ipcMain.handle(CHANNELS.getConfig, call('getConfig'));
  ipcMain.handle(CHANNELS.getProviders, call('getProviders'));
  ipcMain.handle(CHANNELS.getStatus, callForSession('getStatus'));
  ipcMain.handle(CHANNELS.getPermissions, call('getPermissions'));
  // Read language straight from config.json instead of routing through the
  // worker: getLanguage is only used to pick the UI language, and the worker is
  // gated behind fullReady (init can take 10-20s). Waiting would leave the
  // static (zh-CN) HTML on screen until core init finishes, flashing Chinese
  // before switching to the configured language.
  ipcMain.handle(CHANNELS.getLanguage, async (): Promise<string> => {
    try {
      const cfgPath = join(homedir(), '.nexus', 'config.json');
      await access(cfgPath);
      const raw = await readFile(cfgPath, 'utf-8');
      const cfg = JSON.parse(raw) as { language?: string };
      return typeof cfg.language === 'string' ? cfg.language : 'en';
    } catch {
      return 'en';
    }
  });
  // Persist the UI language chosen from the toolbar selector. The path is the
  // fixed ~/.nexus/config.json (never renderer-supplied); the renderer sends
  // only a validated language token, which we normalise to the two known values.
  ipcMain.handle(CHANNELS.setLanguage, async (event, params: unknown): Promise<{ ok: boolean; error?: string }> => {
    if (!isTrustedSender(event)) return { ok: false, error: 'untrusted sender' };
    const p = (params && typeof params === 'object' ? params : {}) as { language?: unknown };
    const vErr = validateMainLocalParams('setLanguage', p);
    if (vErr) return { ok: false, error: vErr };
    const language = p.language === 'en' ? 'en' : 'zh-CN';
    try {
      const dir = join(homedir(), '.nexus');
      await mkdir(dir, { recursive: true });
      const cfgPath = join(dir, 'config.json');
      let cfg: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(await readFile(cfgPath, 'utf-8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          cfg = parsed as Record<string, unknown>;
        }
      } catch { /* missing / malformed config —start from an empty object */ }
      cfg.language = language;
      await writeFile(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf-8');
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle(CHANNELS.reloadConfig, async (event, params?: Record<string, unknown>) => {
    const res = await call('reloadConfig')(event, params);
    // Session workers each hold their own ConfigManager/core i18n state; reload
    // them too so language/permission changes take effect everywhere.
    try { await ctx.sessionWorkers.reloadAll(); } catch { /* session workers */ }
    return res;
  });
  // Read the core intent-recognition toggles straight from config.json instead of
  // routing through the worker: the renderer needs them early (to decide whether
  // to steer/roll back an in-flight turn and whether to show the rollback
  // button) and the worker is gated behind fullReady.
  ipcMain.handle(CHANNELS.getIntentRecognition, async (): Promise<{ intentRecognition: boolean; intentRollback: boolean }> => {
    try {
      const cfgPath = join(homedir(), '.nexus', 'config.json');
      await access(cfgPath);
      const raw = await readFile(cfgPath, 'utf-8');
      const cfg = JSON.parse(raw) as {
        contextWindow?: { intentRecognition?: boolean; intentRollback?: boolean };
      };
      return {
        intentRecognition: cfg.contextWindow?.intentRecognition ?? true,
        intentRollback: cfg.contextWindow?.intentRollback ?? false,
      };
    } catch {
      return { intentRecognition: true, intentRollback: false };
    }
  });
  // Read `orchestration.enabled` (NexusGo spec-first mode) straight from
  // config.json: the slash menu needs it early to offer /spec and /base the
  // same way the core registry gates them in /manual and dispatch. The worker
  // is gated behind fullReady, so do not route this through it.
  ipcMain.handle(CHANNELS.getOrchestrationEnabled, async (): Promise<boolean> => {
    try {
      const cfgPath = join(nexusRoot(), 'config.json');
      await access(cfgPath);
      const raw = await readFile(cfgPath, 'utf-8');
      const cfg = JSON.parse(raw) as { orchestration?: { enabled?: unknown } };
      return cfg.orchestration?.enabled === true;
    } catch {
      return false;
    }
  });
  ipcMain.handle(CHANNELS.getSpeechVisionConfig, call('getSpeechVisionConfig'));
  // Voice transcription is routed to the worker (not handled in main): main
  // stays free of any core STT import and only forwards the request.
  ipcMain.handle(CHANNELS.voiceTranscribe, call('voiceTranscribe'));
  ipcMain.handle(CHANNELS.setActiveSpeechProvider, call('setActiveSpeechProvider'));
  ipcMain.handle(CHANNELS.setActiveTtsProvider, call('setActiveTtsProvider'));
  ipcMain.handle(CHANNELS.setActiveVisionProvider, call('setActiveVisionProvider'));
  ipcMain.handle(CHANNELS.saveSpeechProvider, call('saveSpeechProvider'));
  ipcMain.handle(CHANNELS.saveVisionProvider, call('saveVisionProvider'));
  ipcMain.handle(CHANNELS.getSessionStats, call('getSessionStats'));
  ipcMain.handle(CHANNELS.switchProvider, async (_e, params?: Record<string, unknown>) => {
    const sid = params && typeof params.sessionId === 'string' ? params.sessionId : '';
    const name = params && typeof params.name === 'string' ? params.name : '';
    if (sid && sessionWorkers.has(sid)) {
      // Per-session override: never writes the shared global config.json.
      if (!name) return;
      try {
        await sessionWorkers.request(sid, 'setProviderOverride', { name });
        await sessionWorkers.refreshState(sid);
      } catch (err) {
        // Surface the failure to the renderer so it can re-sync the selects to
        // the provider that actually took effect. Re-throw a FRESH Error: the
        // original, structured-clone'd back through the worker IPC, loses its
        // message and surfaces as 'Unable to authenticate data'.
        const e = err instanceof Error ? err : new Error(String(err));
        const msg = e.message;
        log(`switchProvider(${sid}, ${name}) error: ${msg}`);
        // The worker side carries the original stack (errorStack) —log it so
        // generic-looking messages (e.g. crypto GCM auth failures) can be
        // traced to the exact call site.
        if (e.stack && e.stack !== msg) log(`switchProvider(${sid}, ${name}) stack:\n${e.stack}`);
        throw new Error(msg);
      }
      return;
    }
    await call('switchProvider')(_e, params);
  });
  ipcMain.handle(CHANNELS.switchModel, async (_e, params?: Record<string, unknown>) => {
    const sid = params && typeof params.sessionId === 'string' ? params.sessionId : '';
    const modelId = params && typeof params.modelId === 'string' ? params.modelId : '';
    if (sid && sessionWorkers.has(sid)) {
      // Per-session override: never writes the shared global config.json.
      // Guard against an empty modelId —the worker throws 'Model id must not
      // be empty' and that Error, when structured-clone'd back through the
      // IPC boundary, surfaces as 'Unable to authenticate data'.
      if (!modelId) return;
      const res = await sessionWorkers.request(sid, 'setModelOverride', { modelId });
      await sessionWorkers.refreshState(sid);
      return res;
    }
    return call('switchModel')(_e, params);
  });
  ipcMain.handle(CHANNELS.getModels, callForSession('getModels'));
  ipcMain.handle(CHANNELS.setDepthOverride, callForSession('setDepthOverride'));
  ipcMain.handle(CHANNELS.getActiveDepth, callForSession('getActiveDepth'));
  ipcMain.handle(CHANNELS.setPermissionsOverride, callForSession('setPermissionsOverride'));
  ipcMain.handle(CHANNELS.getActiveMode, callForSession('getActiveMode'));
  ipcMain.handle(CHANNELS.saveProvider, call('saveProvider'));
  ipcMain.handle(CHANNELS.setCwd, async (_e, params) => {
    // When a session tab is active, route setCwd to that tab's worker so the
    // agent's process.cwd() matches the opened project dir (not just the shared
    // global worker used by the sidebar). Fall back to the global worker.
    const res = await callForSession('setCwd')(_e, params);
    const cwd = (res as { cwd?: unknown } | undefined)?.cwd;
    if (typeof cwd === 'string' && cwd) {
      ctx.saveSavedCwd(cwd);
      // Keep the preview allowed-roots cache in sync with the new project dir.
      ctx.notifyCwdChanged?.(cwd);
    }
    return res;
  });
  ipcMain.handle(CHANNELS.getDefaultProjectDir, call('getDefaultProjectDir'));
  ipcMain.handle(CHANNELS.getSessionMetadata, call('getSessionMetadata'));
  ipcMain.handle(CHANNELS.setSessionMetadata, call('setSessionMetadata'));
  ipcMain.handle(CHANNELS.respondPermission, callForSession('resolvePermission'));
  ipcMain.handle(CHANNELS.setMcpEnabled, call('setMcpEnabled'));
  ipcMain.handle(CHANNELS.getMcpStatus, call('getMcpStatus'));
  ipcMain.handle(CHANNELS.getMcpServers, call('getMcpServers'));
  ipcMain.handle(CHANNELS.setMcpServer, call('setMcpServer'));

  // Desktop-only startup setting (persisted to ~/.nexus/desktop.json). Takes
  // effect on the next launch —the value is read by startWorker().
  ipcMain.handle(CHANNELS.getDeferMcp, (): boolean => ctx.getDeferMcp());
  ipcMain.handle(CHANNELS.setDeferMcp, (_e, enabled: unknown): { ok: boolean } => {
    if (!isBoolean(enabled)) return { ok: false };
    ctx.setDeferMcp(enabled);
    return { ok: true };
  });

  // PDF visual QA feature switch (desktop.json; default ON). The .pdf
  // render_inspect path checks this in the main process on every call.
  ipcMain.handle(CHANNELS.getRenderPdfQa, (): boolean => ctx.getRenderPdfQa());
  ipcMain.handle(CHANNELS.setRenderPdfQa, (_e, enabled: unknown): { ok: boolean } => {
    if (!isBoolean(enabled)) return { ok: false };
    ctx.setRenderPdfQa(enabled);
    return { ok: true };
  });

  // Native packages (pdf-qa): status + desktop-owned install (offline-first).
  ipcMain.handle(CHANNELS.pdfQaStatus, () => ctx.pdfQaStatus());
  ipcMain.handle(CHANNELS.installPdfQa, () => ctx.installPdfQa());

  // Generic native-packages surface: list every deployable extension capability
  // with live status, and install any of them. The Settings "Native Packages"
  // section renders one card per entry —making the desktop a complete,
  // CLI-free deploy surface for the core's extension packages (doc-extract /
  // office-write) plus the desktop-owned pdf-qa.
  ipcMain.handle(CHANNELS.listNativePackages, (): NativePackageInfo[] => ctx.listNativePackages());
  ipcMain.handle(
    CHANNELS.installNativePackage,
    (_e, name: unknown): Promise<NativePackageInstallResult> => {
      if (typeof name !== 'string' || name.length === 0) {
        return Promise.resolve({ ok: false, error: 'package name must be a non-empty string' });
      }
      return ctx.installNativePackage(name);
    },
  );

  // Native install surface: one-click MCP catalog install + marketplace
  // skills/plugins (`name@marketplace`), delegated to the core NativeManager.
  ipcMain.handle(CHANNELS.listMcpCatalog, (): Promise<McpCatalogEntry[]> => ctx.listMcpCatalog());
  ipcMain.handle(
    CHANNELS.listMarketplacePlugins,
    (): Promise<MarketplacePluginEntry[]> => ctx.listMarketplacePlugins(),
  );
  ipcMain.handle(
    CHANNELS.installNativeSpec,
    (_e, spec: unknown, params: unknown): Promise<NativeInstallResult> => {
      if (typeof spec !== 'string' || !spec.trim()) {
        return Promise.resolve({ ok: false, error: 'install spec must be a non-empty string' });
      }
      const cleanParams =
        params && typeof params === 'object' && !Array.isArray(params)
          ? (Object.fromEntries(
              Object.entries(params as Record<string, unknown>)
                .filter(([, v]) => typeof v === 'string')
                .map(([k, v]) => [k, v as string]),
            ) as Record<string, string>)
          : undefined;
      return ctx.installNativeSpec(spec, cleanParams);
    },
  );
  ipcMain.handle(
    CHANNELS.listMarketplaces,
    (): Promise<RegisteredMarketplaceEntry[]> => ctx.listMarketplaces(),
  );
  ipcMain.handle(
    CHANNELS.addMarketplace,
    (_e, source: unknown): Promise<NativeInstallResult> => {
      if (typeof source !== 'string' || !source.trim()) {
        return Promise.resolve({ ok: false, error: 'marketplace source must be a non-empty string' });
      }
      return ctx.addMarketplace(source);
    },
  );

  // E3: pinned sessions + minimize-to-tray, persisted to desktop.json.
  ipcMain.handle(CHANNELS.getPinned, (): string[] => ctx.getPinnedIds());
  ipcMain.handle(CHANNELS.setPinned, (_e, ids: unknown): { ok: boolean } => {
    if (!isValidPathList(ids)) return { ok: false };
    ctx.setPinnedIds(ids);
    return { ok: true };
  });
  ipcMain.handle(CHANNELS.getMinimizeToTray, (): boolean => ctx.getMinimizeToTray());
  ipcMain.handle(CHANNELS.setMinimizeToTray, (_e, enabled: unknown): { ok: boolean } => {
    if (!isBoolean(enabled)) return { ok: false };
    ctx.setMinimizeToTray(enabled);
    return { ok: true };
  });
  ipcMain.handle(CHANNELS.getRestoreSessionOnLaunch, (): boolean => ctx.getRestoreSessionOnLaunch());
  ipcMain.handle(CHANNELS.setRestoreSessionOnLaunch, (_e, enabled: unknown): { ok: boolean } => {
    if (!isBoolean(enabled)) return { ok: false };
    ctx.setRestoreSessionOnLaunch(enabled);
    return { ok: true };
  });
  ipcMain.handle(CHANNELS.getLastOpenTabs, (): string[] => ctx.getLastOpenTabs());
  ipcMain.handle(CHANNELS.setLastOpenTabs, (_e, ids: unknown): { ok: boolean } => {
    if (!Array.isArray(ids)) return { ok: false };
    ctx.setLastOpenTabs(ids as string[]);
    return { ok: true };
  });

  // Appearance: input textarea row count.
  ipcMain.handle(CHANNELS.getInputRows, (): number => ctx.getInputRows());
  ipcMain.handle(CHANNELS.setInputRows, (_e, rows: unknown): { ok: boolean } => {
    if (!isFiniteNumber(rows)) return { ok: false };
    ctx.setInputRows(rows);
    return { ok: true };
  });

  // Appearance: sidebar width max ratio (fraction of viewport width).
  ipcMain.handle(CHANNELS.getSidebarWidthMaxRatio, (): number => ctx.getSidebarWidthMaxRatio());
  ipcMain.handle(CHANNELS.setSidebarWidthMaxRatio, (_e, ratio: unknown): { ok: boolean } => {
    if (!isFiniteNumber(ratio)) return { ok: false };
    ctx.setSidebarWidthMaxRatio(ratio);
    return { ok: true };
  });

  // Appearance: initial left/right sidebar widths (desktop.json). The store
  // clamps to the safe fallback range; only finite numbers cross this channel.
  ipcMain.handle(CHANNELS.getSidebarWidths, (): { left: number | null; right: number | null } =>
    ctx.getSidebarWidths());
  ipcMain.handle(CHANNELS.setSidebarWidths, (_e, widths: unknown): { ok: boolean } => {
    if (!widths || typeof widths !== 'object' || Array.isArray(widths)) return { ok: false };
    const { left, right } = widths as { left?: unknown; right?: unknown };
    if (left === undefined && right === undefined) return { ok: false };
    if (left !== undefined && !isFiniteNumber(left)) return { ok: false };
    if (right !== undefined && !isFiniteNumber(right)) return { ok: false };
    ctx.setSidebarWidths({
      ...(left !== undefined ? { left: left as number } : {}),
      ...(right !== undefined ? { right: right as number } : {}),
    });
    return { ok: true };
  });

  // Appearance: lower-left workbench panel height share (desktop.json). The
  // store clamps to 50–100%; only finite percentages cross this channel.
  ipcMain.handle(CHANNELS.getWorkbenchShare, (): number => ctx.getWorkbenchShare());
  ipcMain.handle(CHANNELS.setWorkbenchShare, (_e, pct: unknown): { ok: boolean } => {
    if (!isFiniteNumber(pct)) return { ok: false };
    ctx.setWorkbenchShare(pct);
    return { ok: true };
  });

  // E4: read recent log lines for the in-app viewer.
  ipcMain.handle(CHANNELS.readRecentLogs, (_e, maxLines: unknown): string[] => {
    const n = isFiniteNumber(maxLines) ? Math.max(1, Math.floor(maxLines)) : 200;
    return recentLogLines(n);
  });

  // User-level (global) rules: expose the path + reset-to-default. The file is
  // created on first run by ensureGlobalRules() (also called from AgentService
  // init); here we make sure it exists before revealing so the user never hits
  // a missing file. Applies to every session (see service.ts preLlmCall).
  ipcMain.handle(CHANNELS.getGlobalRulesPath, async (): Promise<{ ok: boolean; path: string }> => {
    ensureGlobalRules();
    return { ok: true, path: globalRulesPath() };
  });
  ipcMain.handle(CHANNELS.resetGlobalRules, (): { ok: boolean; path: string; backup?: string } => {
    return resetGlobalRules();
  });

  // Beta update channel: when true, the app's update discovery also probes the
  // newest GitHub prerelease so stable installs can move to a same-baseline
  // beta build in-app (Settings →App Updates toggle, persisted in desktop.json).
  ipcMain.handle(CHANNELS.getAllowBetaUpdates, (): boolean => ctx.getAllowBetaUpdates());
  ipcMain.handle(CHANNELS.setAllowBetaUpdates, (_e, enabled: unknown): { ok: boolean } => {
    if (!isBoolean(enabled)) return { ok: false };
    ctx.setAllowBetaUpdates(enabled);
    return { ok: true };
  });

  // H2: permission-card timeout (desktop.json `permissionTimeoutMs`). Takes
  // effect on the NEXT card (the worker mtime-caches the value), no restart.
  ipcMain.handle(CHANNELS.getPermissionTimeoutMs, (): number => ctx.getPermissionTimeoutMs());
  ipcMain.handle(CHANNELS.setPermissionTimeoutMs, (_e, ms: unknown): { ok: boolean } => {
    if (!isFiniteNumber(ms)) return { ok: false };
    ctx.setPermissionTimeoutMs(ms);
    return { ok: true };
  });

  // Resource / session governance (desktop.json + live resource watchdog).
  ipcMain.handle(CHANNELS.getMaxTabs, (): number => ctx.getMaxTabs());
  ipcMain.handle(CHANNELS.setMaxTabs, (_e, n: unknown): { ok: boolean } => {
    if (!isFiniteNumber(n)) return { ok: false };
    ctx.setMaxTabs(n);
    resourceMon.setAtMax(ctx.countOpenTabs() >= ctx.getMaxTabs());
    return { ok: true };
  });
  ipcMain.handle(CHANNELS.getMemThreshold, (): number => ctx.getMemThresholdPct());
  ipcMain.handle(CHANNELS.setMemThreshold, (_e, n: unknown): { ok: boolean } => {
    if (!isFiniteNumber(n)) return { ok: false };
    ctx.setMemThresholdPct(n);
    ctx.applyResourceConfig(resourceMon);
    return { ok: true };
  });
  ipcMain.handle(CHANNELS.getCpuThreshold, (): number => ctx.getCpuThresholdPct());
  ipcMain.handle(CHANNELS.setCpuThreshold, (_e, n: unknown): { ok: boolean } => {
    if (!isFiniteNumber(n)) return { ok: false };
    ctx.setCpuThresholdPct(n);
    ctx.applyResourceConfig(resourceMon);
    return { ok: true };
  });
  ipcMain.handle(CHANNELS.getMonitorEnabled, (): boolean => ctx.getMonitorEnabled());
  ipcMain.handle(CHANNELS.setMonitorEnabled, (_e, enabled: unknown): { ok: boolean } => {
    if (!isBoolean(enabled)) return { ok: false };
    ctx.setMonitorEnabled(enabled);
    ctx.applyResourceConfig(resourceMon);
    return { ok: true };
  });
  ipcMain.handle(CHANNELS.getLazyWorker, (): boolean => ctx.getLazyWorker());
  ipcMain.handle(CHANNELS.setLazyWorker, (_e, enabled: unknown): { ok: boolean } => {
    if (!isBoolean(enabled)) return { ok: false };
    ctx.setLazyWorker(enabled);
    return { ok: true };
  });
  ipcMain.handle(CHANNELS.getPanelIdleMs, (): number => ctx.getPanelIdleMs());
  ipcMain.handle(CHANNELS.setPanelIdleMs, (_e, ms: unknown): { ok: boolean } => {
    if (!isFiniteNumber(ms)) return { ok: false };
    ctx.setPanelIdleMs(ms);
    return { ok: true };
  });
  // Editing & clipboard: Linux-style select-to-copy / right-click paste. The
  // renderer applies the value live, so no restart is needed.
  ipcMain.handle(CHANNELS.getLinuxClipboard, (): boolean => ctx.getLinuxClipboard());
  ipcMain.handle(CHANNELS.setLinuxClipboard, (_e, enabled: unknown): { ok: boolean } => {
    if (!isBoolean(enabled)) return { ok: false };
    ctx.setLinuxClipboard(enabled);
    return { ok: true };
  });
  ipcMain.handle(CHANNELS.getReduceEffects, (): boolean => ctx.getReduceEffects());
  ipcMain.handle(CHANNELS.setReduceEffects, (_e, enabled: unknown): { ok: boolean } => {
    if (!isBoolean(enabled)) return { ok: false };
    ctx.setReduceEffects(enabled);
    return { ok: true };
  });
  ipcMain.handle(CHANNELS.getResourceState, (): ResourceState => resourceMon.getState());

  // Spend mode: per-provider billing tier (token/coding/free) + global default.
  // Persists to desktop.json; the /billing worker writes the same file, so the
  // main cache above is mtime-aware and both stay consistent.
  ipcMain.handle(CHANNELS.getSpendMode, () => ctx.getSpendMode());
  ipcMain.handle(CHANNELS.setSpendModeDefault, (_e, mode: unknown): { ok: boolean } => {
    if (typeof mode !== 'string') return { ok: false };
    ctx.setSpendModeDefault(mode);
    return { ok: true };
  });
  // LLM stall-warn threshold (desktop.json `runContinuity.stallWarnMs`, ms).
  // Merged by the main store so the /billing worker's keys survive; the worker
  // applies it mtime-cached on the next runTurn. `null` clears it (120 s default).
  ipcMain.handle(CHANNELS.getStallWarnMs, (): number | null => ctx.getStallWarnMs());
  ipcMain.handle(CHANNELS.setStallWarnMs, (_e, ms: unknown): { ok: boolean } => {
    if (ms !== null && (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0)) return { ok: false };
    ctx.setStallWarnMs(ms === null ? null : Math.round(ms));
    return { ok: true };
  });
  // LLM stall re-remind cadence (desktop.json `runContinuity.stallRemindMs`).
  // Same merge/apply semantics as stallWarnMs; `null` clears it (180 s default).
  ipcMain.handle(CHANNELS.getStallRemindMs, (): number | null => ctx.getStallRemindMs());
  ipcMain.handle(CHANNELS.setStallRemindMs, (_e, ms: unknown): { ok: boolean } => {
    if (ms !== null && (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0)) return { ok: false };
    ctx.setStallRemindMs(ms === null ? null : Math.round(ms));
    return { ok: true };
  });
  // Model egress proxy (desktop.json `proxy`): the settings page persists the
  // default proxy URL + the per-provider selection; each worker's fetch
  // wrapper picks it up mtime-cached on the next request of a selected
  // provider (no worker restart, no RPC fanout).
  ipcMain.handle(
    CHANNELS.getProxy,
    (): { url: string; providers: Record<string, string | true> } => ctx.getProxy(),
  );
  ipcMain.handle(CHANNELS.setProxy, (_e, p: unknown): { ok: boolean } => {
    if (p !== null && p !== undefined && typeof p !== 'object') return { ok: false };
    const r = (p ?? {}) as { url?: unknown; providers?: unknown };
    const url = typeof r.url === 'string' ? r.url.slice(0, 512) : '';
    const providers: Record<string, string | true> = {};
    if (r.providers && typeof r.providers === 'object' && !Array.isArray(r.providers)) {
      for (const [name, val] of Object.entries(r.providers as Record<string, unknown>)) {
        if (val === true) providers[name.slice(0, 128)] = true;
        else if (typeof val === 'string' && val) providers[name.slice(0, 128)] = val.slice(0, 512);
      }
    }
    ctx.setProxy({ url, providers });
    return { ok: true };
  });
  ipcMain.handle(
    CHANNELS.setProviderSpendMode,
    (_e, p: { provider?: unknown; host?: unknown; mode?: unknown }): { ok: boolean } => {
      if (typeof p?.provider !== 'string' || !p.provider) return { ok: false };
      const host = typeof p?.host === 'string' ? p.host : '';
      const mode = typeof p?.mode === 'string' && p.mode ? p.mode : null;
      ctx.setProviderSpendMode(p.provider, host, mode);
      return { ok: true };
    },
  );
  // Unattended-coding relaxation floors: desktop.json `spendMode.relax`.
  // The settings page persists the values; the worker (src/agent/desktop-config.ts)
  // reads them mtime-cached so a write takes effect on the NEXT runTurn.
  // Invalid / missing / non-numeric / non-positive values are rejected (no
  // write) so a user can never silently lower the safety floor.
  ipcMain.handle(
    CHANNELS.getSpendModeRelax,
    (): { ok: boolean; relax?: { turns?: number; subAgentTurns?: number } } => {
      const cur = ctx.getSpendMode();
      return { ok: true, relax: cur.relax };
    },
  );
  ipcMain.handle(
    CHANNELS.setSpendModeRelax,
    (_e, p: { turns?: unknown; subAgentTurns?: unknown }): { ok: boolean } => {
      const patch: { turns?: number; subAgentTurns?: number } = {};
      if (p?.turns !== undefined) {
        if (typeof p.turns !== 'number' || !Number.isFinite(p.turns) || p.turns <= 0) return { ok: false };
        patch.turns = Math.round(p.turns);
      }
      if (p?.subAgentTurns !== undefined) {
        if (typeof p.subAgentTurns !== 'number' || !Number.isFinite(p.subAgentTurns) || p.subAgentTurns <= 0) return { ok: false };
        patch.subAgentTurns = Math.round(p.subAgentTurns);
      }
      if (!patch.turns && !patch.subAgentTurns) return { ok: false };
      ctx.setSpendModeRelax(patch);
      return { ok: true };
    },
  );
  // Idle-thinking override (desktop.json `spendMode`): per-tier thresholds
  // (0 = that tier off) + master off-switch. Persisted by the settings page;
  // the worker applies it in getSpendContext mtime-cached, so a write takes
  // effect on the NEXT turn with no worker restart.
  ipcMain.handle(
    CHANNELS.getIdleThinkingConfig,
    (): { ok: boolean; perTier: Partial<Record<string, number>>; enabled: boolean } => {
      return {
        ok: true,
        perTier: ctx.getIdleThinkingPerTier(),
        enabled: ctx.getIdleWarningEnabled(),
      };
    },
  );
  ipcMain.handle(
    CHANNELS.setIdleThinkingPerTier,
    (_e, p: { mode?: unknown; tokens?: unknown }): { ok: boolean } => {
      if (typeof p?.mode !== 'string' || !p.mode) return { ok: false };
      const tokens = p.tokens; // number or null (clear the tier override)
      if (tokens !== null && tokens !== undefined) {
        if (
          typeof tokens !== 'number' ||
          !Number.isFinite(tokens) ||
          tokens < 0 ||
          tokens > MAX_IDLE_THINKING
        ) {
          return { ok: false };
        }
      }
      ctx.setIdleThinkingPerTier(p.mode, tokens === undefined ? null : (tokens as number));
      return { ok: true };
    },
  );
  ipcMain.handle(
    CHANNELS.setIdleWarningEnabled,
    (_e, enabled: unknown): { ok: boolean } => {
      if (typeof enabled !== 'boolean') return { ok: false };
      ctx.setIdleWarningEnabled(enabled);
      return { ok: true };
    },
  );

  // ── Multi-tab: per-session worker lifecycle ──
  // openSession binds (and optionally spawns) a worker to a concrete session.
  // It honors the tab ceiling —when resourceMon reports overload OR the open
  // tab count already equals maxTabs, no new process is spawned.
  ipcMain.handle(
    CHANNELS.openSession,
    async (_e, params: { sessionId?: unknown; cwd?: unknown }): Promise<{ ok: boolean; tab?: OpenTabInfo; reason?: string }> => {
      const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : '';
      if (!sessionId) return { ok: false, reason: 'invalid session' };
      if (sessionWorkers.isLive(sessionId)) {
        return { ok: true, tab: sessionWorkers.get(sessionId) };
      }
      // A session the user already deleted (or one that was never persisted)
      // has no `sessions` row. Core's startSession would treat the unknown id
      // as "create fresh", handing back a brand-new session id —the renderer
      // tab would then point at the wrong, empty conversation. Refuse up front
      // and let the UI tell the user the session is gone.
      {
        let gone = false;
        try {
          const { sessionExists } = await import('../session-db.js');
          gone = !sessionExists(sessionId);
        } catch {
          gone = false; // unreadable DB: do not block a real reopen
        }
        if (gone) return { ok: false, reason: 'session-gone' };
      }
      if (ctx.countOpenTabs() >= ctx.getMaxTabs()) {
        return { ok: false, reason: 'max-tabs' };
      }
      const stateInfo = resourceMon.getState();
      if (stateInfo.status === 'overloaded') {
        return { ok: false, reason: 'overloaded' };
      }
      const cwd = typeof params?.cwd === 'string' && params.cwd ? params.cwd : undefined;
      try {
        const tab = await sessionWorkers.open(sessionId, cwd ? { cwd } : undefined);
        return { ok: true, tab };
      } catch (err) {
        log(`openSession(${sessionId}) failed: ${err instanceof Error ? err.message : String(err)}`);
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
  );
  // Desktop /new: create a brand-new session in a fresh worker, optionally
  // carrying the parent session's project memory forward (see openNew()).
  // Shares the same tab ceiling / overload guards as openSession.
  ipcMain.handle(
    CHANNELS.openNewSession,
    async (_e, params: { cwd?: unknown; prevSessionId?: unknown; explicitInherit?: unknown }): Promise<{ ok: boolean; sessionId?: string; tab?: OpenTabInfo; reason?: string }> => {
      if (ctx.countOpenTabs() >= ctx.getMaxTabs()) {
        return { ok: false, reason: 'max-tabs' };
      }
      const stateInfo = resourceMon.getState();
      if (stateInfo.status === 'overloaded') {
        return { ok: false, reason: 'overloaded' };
      }
      const cwd = typeof params?.cwd === 'string' && params.cwd ? params.cwd : undefined;
      const prevSessionId = typeof params?.prevSessionId === 'string' && params.prevSessionId ? params.prevSessionId : undefined;
      const explicitInherit = params?.explicitInherit === true;
      try {
        const tab = await sessionWorkers.openNew({ cwd, prevSessionId, explicitInherit });
        return { ok: true, sessionId: tab.sessionId, tab };
      } catch (err) {
        log(`openNewSession failed: ${err instanceof Error ? err.message : String(err)}`);
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
  );
  ipcMain.handle(CHANNELS.closeSession, (_e, params: { sessionId?: unknown }): { ok: boolean } => {
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : '';
    if (!sessionId) return { ok: false };
    sessionWorkers.close(sessionId);
    return { ok: true };
  });
  ipcMain.handle(CHANNELS.getOpenTabs, (): OpenTabInfo[] => sessionWorkers.tabs());
  // Phase 3 crash recovery: route to the tab's own worker. The renderer's
  // Resume button is fire-and-forget (a run can take hours), so the handler
  // returns as soon as the worker accepted the resume.
  ipcMain.handle(CHANNELS.resumeRun, async (_e, params: { sessionId?: unknown }): Promise<{ ok: boolean; reason?: string }> => {
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : '';
    if (!sessionId || !sessionWorkers.isLive(sessionId)) {
      return { ok: false, reason: 'session not open' };
    }
    try {
      return await sessionWorkers.request<{ ok: boolean; reason?: string }>(sessionId, 'resumeRun');
    } catch (err) {
      log(`resumeRun(${sessionId}) failed: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  });
  ipcMain.handle(CHANNELS.discardRunRecovery, (_e, params: { sessionId?: unknown }): { ok: boolean } => {
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : '';
    if (!sessionId || !sessionWorkers.isLive(sessionId)) return { ok: false };
    // The record is a file owned by the worker's config dir; the worker method
    // is the single writer, so route through it rather than deleting here.
    try {
      const res = sessionWorkers.request<{ ok: boolean }>(sessionId, 'discardRunRecovery');
      void res.catch(() => {});
      return { ok: true };
    } catch {
      return { ok: false };
    }
  });
  // The stall banner's "retry now": routed like resumeRun (the stall state
  // lives in the owning session worker's AgentService). The worker returns as
  // soon as the retry is scheduled — the continuation run keeps going in the
  // background and reports itself through the normal event stream.
  ipcMain.handle(
    CHANNELS.retryStalledRun,
    (_e, params: { sessionId?: unknown }): Promise<{ ok: boolean; reason?: string }> => {
      const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : '';
      if (sessionId && sessionWorkers.isLive(sessionId)) {
        try {
          return sessionWorkers.request<{ ok: boolean; reason?: string }>(sessionId, 'retryStalledRun');
        } catch (err) {
          log(`retryStalledRun(${sessionId}) failed: ${err instanceof Error ? err.message : String(err)}`);
          return Promise.resolve({ ok: false, reason: err instanceof Error ? err.message : String(err) });
        }
      }
      // Not a live tab (stall on the global worker's session): fall back to
      // the global worker — its service returns 'no-stalled-run'/'busy' when
      // the state does not match, so a mismatched route is harmless.
      return call('retryStalledRun')(_e, params) as Promise<{ ok: boolean; reason?: string }>;
    },
  );
  // Per-session provider/model/status reads for the active tab's override UI.
  ipcMain.handle(CHANNELS.getTabStatus, async (_e, params: { sessionId?: unknown }) => {
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : '';
    const tab = sessionId ? sessionWorkers.get(sessionId) : undefined;
    return tab ?? null;
  });

  ipcMain.handle(CHANNELS.openFolder, async (): Promise<{ canceled: boolean; path?: string }> => {
    const result = await dialog.showOpenDialog(ctx.getBrowserWindow()!, {
      properties: ['openDirectory', 'createDirectory'],
      title: 'Open project folder',
    });
    if (result.canceled || result.filePaths.length === 0) return { canceled: true };
    return { canceled: false, path: result.filePaths[0] };
  });

  ipcMain.handle(CHANNELS.openFile, async (): Promise<{ canceled: boolean; paths: string[] }> => {
    const result = await dialog.showOpenDialog(ctx.getBrowserWindow()!, {
      properties: ['openFile', 'multiSelections'],
      title: 'Add attachments',
    });
    if (result.canceled || result.filePaths.length === 0) return { canceled: true, paths: [] };
    return { canceled: false, paths: result.filePaths };
  });

  ipcMain.handle(CHANNELS.revealFile, (event, path: unknown): { ok: boolean } => {
    if (!isTrustedSender(event)) return { ok: false };
    if (isNonEmptyString(path)) shell.showItemInFolder(path);
    return { ok: true };
  });

  // ── one-time attachment RAG ───────────────────────────────────────────────
  // Deliberately independent of the common `+` attach flow: these files are
  // extracted into the session's transient RAG store and are never spliced
  // into the prompt as `@path` text.
  ipcMain.handle(CHANNELS.ragIngest, callForSession('ragIngest'));
  ipcMain.handle(CHANNELS.ragRemove, callForSession('ragRemove'));
  ipcMain.handle(CHANNELS.ragClear, callForSession('ragClear'));
  ipcMain.handle(CHANNELS.ragStatus, callForSession('ragStatus'));
  ipcMain.handle(CHANNELS.ragCapabilities, call('ragCapabilities'));

  // Standalone picker for the RAG store —its own dialog and its own extension
  // filters, so it shares nothing with the `+` attach flow. Filters come from
  // the worker: `supported` is what the extractors can actually read, the
  // `unsupported` group (pdf/office) stays selectable because an installed
  // extractor package registers them at runtime, and picking one now says so
  // instead of failing after the fact.
  ipcMain.handle(CHANNELS.ragPickFile, async (): Promise<{ canceled: boolean; paths: string[] }> => {
    let groups: { supported: string[]; unsupported: string[]; packageFor: Record<string, string> } = {
      supported: [],
      unsupported: [],
      packageFor: {},
    };
    try {
      const caps = (await call('ragCapabilities')({} as unknown)) as {
        supported?: string[];
        unsupported?: string[];
        packageFor?: Record<string, string>;
      };
      groups = {
        supported: caps?.supported ?? [],
        unsupported: caps?.unsupported ?? [],
        packageFor: caps?.packageFor ?? {},
      };
    } catch {
      // Fall back to an unfiltered dialog rather than blocking the user.
    }
    const filters: Electron.FileFilter[] = [];
    if (groups.supported.length) {
      filters.push({ name: 'Supported', extensions: groups.supported });
    }
    if (groups.unsupported.length) {
      // Naming the provider turns a dead-end group into "here is what to
      // install" —only when they all come from the same package.
      const providers = [...new Set(groups.unsupported.map((e) => groups.packageFor[e]).filter(Boolean))];
      const suffix = providers.length === 1 ? ` · ${providers[0]}` : '';
      filters.push({ name: `Needs extractor${suffix}`, extensions: groups.unsupported });
    }
    filters.push({ name: 'All files', extensions: ['*.*'] });
    const result = await dialog.showOpenDialog(ctx.getBrowserWindow()!, {
      properties: ['openFile', 'multiSelections'],
      title: 'Add RAG attachment',
      filters,
    });
    if (result.canceled || result.filePaths.length === 0) return { canceled: true, paths: [] };
    return { canceled: false, paths: result.filePaths };
  });

  // Right-panel file browser: list one directory level with entry types/sizes.
  // The root must be one of the project dirs the user actually opened; `path`
  // is resolved with realpath first so symlinks/junctions cannot escape it.
  const MAX_LIST_ENTRIES = 2000;
  ipcMain.handle(
    CHANNELS.listDirectory,
    async (event, params: { root?: unknown; path?: unknown }): Promise<{ ok: boolean; entries?: Array<{ name: string; type: 'file' | 'directory'; size: number }>; truncated?: boolean; error?: string }> => {
      if (!isTrustedSender(event)) return { ok: false, error: 'untrusted sender' };
      const root = typeof params?.root === 'string' ? params.root : '';
      const path = typeof params?.path === 'string' ? params.path : '';
      if (!root || !path || path.length > 4096 || root.length > 4096) return { ok: false, error: 'invalid path' };
      let rootReal: string;
      let pathReal: string;
      try {
        [rootReal, pathReal] = await Promise.all([realpath(root), realpath(path)]);
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
      const roots = await allowedRoots();
      if (!roots.some((allowed) => isWithin(rootReal, allowed))) {
        return { ok: false, error: 'path outside project root' };
      }
      if (!isWithin(pathReal, rootReal)) return { ok: false, error: 'path outside project root' };
      let dirents: import('node:fs').Dirent[];
      try {
        dirents = await readdir(pathReal, { withFileTypes: true });
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
      const entries: Array<{ name: string; type: 'file' | 'directory'; size: number }> = [];
      let truncated = false;
      for (const d of dirents) {
        if (entries.length >= MAX_LIST_ENTRIES) {
          truncated = true;
          break;
        }
        if (d.isSymbolicLink()) continue;
        let size = 0;
        if (d.isFile()) {
          try {
            size = (await stat(join(pathReal, d.name))).size;
          } catch { /* size 0 on stat failure */ }
        }
        entries.push({ name: d.name, type: d.isDirectory() ? 'directory' : 'file', size });
      }
      entries.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      return { ok: true, entries, truncated };
    },
  );

  // Open a file with the OS default application (right-panel file browser).
  // `trustedArtifact` (artifacts page only): a file already listed in "My
  // Artifacts" may live outside the project roots —skip the containment check
  // (the executable blacklist still applies).
  ipcMain.handle(
    CHANNELS.openExternalFile,
    async (
      event,
      path: unknown,
      trustedArtifact?: boolean,
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedSender(event)) return { ok: false, error: 'untrusted sender' };
      const resolved = await resolveOpenable(path, trustedArtifact === true);
      if (!resolved.ok) return resolved;
      try {
        const st = await stat(resolved.path);
        if (!st.isFile()) return { ok: false, error: 'not a file' };
        const err = await shell.openPath(resolved.path);
        return err ? { ok: false, error: err } : { ok: true };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  // Open a file in a text editor (right-panel file browser "Open in editor").
  // On Windows the OS association (via shell.openPath) is used because that is
  // the only reliable way to surface the editor; elsewhere a dedicated editor
  // is spawned with a fallback to the OS default application.
  ipcMain.handle(CHANNELS.openExternalUrl, async (event, url: unknown): Promise<{ ok: boolean; error?: string }> => {
    if (!isTrustedSender(event)) return { ok: false, error: 'untrusted sender' };
    if (typeof url !== 'string' || url.length > 4096) return { ok: false, error: 'invalid url' };
    let parsed: URL;
    try { parsed = new URL(url); } catch { return { ok: false, error: 'invalid url' }; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'mailto:') {
      return { ok: false, error: 'unsupported protocol' };
    }
    try {
      await shell.openExternal(parsed.toString());
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle(CHANNELS.openInEditor, async (event, path: unknown): Promise<{ ok: boolean; error?: string }> => {
    if (!isTrustedSender(event)) return { ok: false, error: 'untrusted sender' };
    const resolved = await resolveOpenable(path);
    if (!resolved.ok) return resolved;
    try {
      const st = await stat(resolved.path);
      if (!st.isFile()) return { ok: false, error: 'not a file' };
      if (await openInTextEditor(resolved.path)) return { ok: true };
      const err = await shell.openPath(resolved.path);
      return err ? { ok: false, error: err } : { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // T1-2: metadata for the `@Rule` mention source. Reuses the T1-1 scanner
  // (`resolveConstitutionFiles`) so the candidate list is exactly the set of
  // files the desktop injects —no PROJECT.md / knowledge (those are context
  // data, not selectable rules) and no CLAUDE.md candidate. Only metadata is
  // returned; rule BODIES still come from [Project Constitution] or an @path
  // attachment, never twice. Every resolved path is realpath-checked against
  // the authorized root so a symlinked rules directory cannot escape it.
  ipcMain.handle(CHANNELS.listProjectRules, async (event, params: unknown): Promise<{
    ok: boolean;
    files: Array<{ name: string; path: string; size: number }>;
    reason: 'ok' | 'not-found' | 'unauthorized' | 'invalid';
    error?: string;
  }> => {
    const empty = (reason: 'not-found' | 'unauthorized' | 'invalid', error?: string) =>
      ({ ok: false, files: [] as Array<{ name: string; path: string; size: number }>, reason, error });
    if (!isTrustedSender(event)) return empty('unauthorized', 'untrusted sender');
    const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
    const vErr = validateMainLocalParams('listProjectRules', p);
    if (vErr) return empty('invalid', vErr);

    let rootReal: string;
    try {
      rootReal = await realpath(p.cwd as string);
    } catch (e) {
      return empty('invalid', e instanceof Error ? e.message : String(e));
    }
    if (!(await allowedRoots()).some((allowed) => isWithin(rootReal, allowed))) {
      return empty('unauthorized', 'path outside project root');
    }

    try {
      const paths = await resolveConstitutionFiles(rootReal);
      // Keep the scanner's deterministic order: map (ordered) then filter,
      // never push from inside a concurrent callback.
      const checked = await Promise.all(paths.map(async (file) => {
        try {
          const real = await realpath(file);
          if (!isWithin(real, rootReal)) return null; // symlink escaping the project
          return { file, size: (await stat(real)).size } as const;
        } catch {
          return null; // vanished / unreadable —skip this rule, keep the rest
        }
      }));
      const verified = checked.filter((x): x is { file: string; size: number } => x !== null).map((x) => x.file);
      const sizes = new Map(checked.filter((x) => x !== null).map((x) => [x.file, x.size]));
      const files = buildProjectRuleEntries(rootReal, verified, sizes);
      return { ok: true, files, reason: files.length > 0 ? 'ok' : 'not-found' };
    } catch (e) {
      return empty('invalid', e instanceof Error ? e.message : String(e));
    }
  });

  // T2-1: file-based custom Agent roles. Same trust + containment rules as
  // listProjectRules; the renderer only supplies a cwd, never a file path.
  ipcMain.handle(CHANNELS.listCustomAgents, async (event, params: unknown): Promise<{
    ok: boolean;
    agents: Array<{
      id: string; name: string; description: string; tools?: string[];
      systemPrompt: string; source: 'user' | 'project'; path: string; error?: string;
    }>;
    reason: 'ok' | 'too-many' | 'invalid';
    error?: string;
  }> => {
    const empty = (reason: 'invalid', error?: string) =>
      ({ ok: false, agents: [] as Array<never>, reason, error });
    if (!isTrustedSender(event)) return empty('invalid', 'untrusted sender');
    const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
    const vErr = validateMainLocalParams('listCustomAgents', p);
    if (vErr) return empty('invalid', vErr);
    let rootReal: string;
    try {
      rootReal = await realpath(p.cwd as string);
    } catch (e) {
      return empty('invalid', e instanceof Error ? e.message : String(e));
    }
    if (!(await allowedRoots()).some((allowed) => isWithin(rootReal, allowed))) {
      return empty('invalid', 'path outside allowed roots');
    }
    try {
      return await scanCustomAgents({
        userDir: userAgentsDir(),
        projectDir: paths.projectAgentsDir(rootReal),
        ...(p.refresh === true ? { cache: false } : {}),
      });
    } catch (e) {
      return empty('invalid', e instanceof Error ? e.message : String(e));
    }
  });

  /**
   * Resolve the canonical agents directory for a scope. The renderer supplies
   * only a validated id + scope (+ cwd for project scope); every path is built
   * main-side, realpath-checked and confined to an allowed root, so a symlink
   * or `..` id can never write outside ~/.nexus/agents or <cwd>/.nexus/agents.
   */
  const resolveAgentTarget = async (
    scope: 'user' | 'project', cwd: string, id: string,
  ): Promise<{ dirReal: string; file: string } | { error: string }> => {
    const safeId = safeAgentId(id);
    if (!safeId) return { error: 'invalid role id' };
    let dir: string;
    if (scope === 'user') {
      dir = userAgentsDir();
    } else {
      let rootReal: string;
      try {
        rootReal = await realpath(cwd);
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
      }
      if (!(await allowedRoots()).some((allowed) => isWithin(rootReal, allowed))) {
        return { error: 'path outside allowed roots' };
      }
      dir = paths.projectAgentsDir(rootReal);
    }
    try {
      await mkdir(dir, { recursive: true });
      const dirReal = await realpath(dir);
      // The resolved directory itself must still be inside an allowed root —      // this is what catches a symlinked `agents` dir pointing elsewhere.
      if (!(await allowedRoots()).some((allowed) => isWithin(dirReal, allowed))) {
        return { error: 'path outside allowed roots' };
      }
      return { dirReal, file: join(dirReal, `${safeId}.md`) };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  };

  /** Write a role file from the editor's structured spec (no renderer paths). */
  ipcMain.handle(CHANNELS.saveCustomAgent, async (event, params: unknown): Promise<{
    ok: boolean; path?: string; error?: string; code?: string;
  }> => {
    if (!isTrustedSender(event)) return { ok: false, code: 'untrusted', error: 'untrusted sender' };
    const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
    const vErr = validateMainLocalParams('saveCustomAgent', p);
    if (vErr) return { ok: false, code: 'invalid', error: vErr };
    // Built-in preset ids may only be WRITTEN when the file does not exist yet
    // (install / re-install after a manual out-of-app deletion). Overwriting an
    // existing file would clobber in-place edits; the UI routes those through
    // "save as copy" under a new id instead.
    if (isBuiltinRole(p.id as string)) {
      let exists = false;
      try { exists = (await lstat(join(userAgentsDir(), `${p.id as string}.md`))).isFile(); } catch { /* absent */ }
      if (exists) {
        return {
          ok: false, code: 'protected',
          error: 'built-in role: use "save as copy" under a new id to modify it',
        };
      }
    }
    const target = await resolveAgentTarget(p.scope as 'user' | 'project', p.cwd as string, p.id as string);
    if ('error' in target) return { ok: false, code: 'invalid', error: target.error };

    const tools = String(p.tools ?? '').split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
    const content = serializeCustomAgent({
      name: String(p.name ?? ''), description: String(p.description ?? ''),
      tools, systemPrompt: String(p.systemPrompt ?? ''),
    });
    if (Buffer.byteLength(content, 'utf8') > MAX_AGENT_FILE_BYTES) {
      return { ok: false, code: 'too_large', error: 'role exceeds size limit' };
    }
    try {
      // Refuse a symlink at the target so writes cannot escape via a planted link.
      try {
        const st = await lstat(target.file);
        if (st.isSymbolicLink()) return { ok: false, code: 'invalid', error: 'refusing symlink target' };
      } catch { /* absent is fine */ }
      await writeFile(target.file, content, 'utf8');
      invalidateAgentCache();
      return { ok: true, path: target.file };
    } catch (e) {
      return { ok: false, code: 'write_failed', error: e instanceof Error ? e.message : String(e) };
    }
  });

  /** Delete a role file by validated id + scope. */
  ipcMain.handle(CHANNELS.deleteCustomAgent, async (event, params: unknown): Promise<{
    ok: boolean; error?: string; code?: string;
  }> => {
    if (!isTrustedSender(event)) return { ok: false, code: 'untrusted', error: 'untrusted sender' };
    const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
    const vErr = validateMainLocalParams('deleteCustomAgent', p);
    if (vErr) return { ok: false, code: 'invalid', error: vErr };
    // Built-in preset roles cannot be deleted —only disabled for a session
    // (clear the active role) or copied to a new id and modified there.
    if (isBuiltinRole(p.id as string)) {
      return { ok: false, code: 'protected', error: 'built-in role: deletion is not allowed' };
    }
    const target = await resolveAgentTarget(p.scope as 'user' | 'project', p.cwd as string, p.id as string);
    if ('error' in target) return { ok: false, code: 'invalid', error: target.error };
    try {
      const st = await lstat(target.file);
      if (!st.isFile() || st.isSymbolicLink()) return { ok: false, code: 'not_found', error: 'role not found' };
      await unlink(target.file);
      invalidateAgentCache();
      return { ok: true };
    } catch (e) {
      return { ok: false, code: 'delete_failed', error: e instanceof Error ? e.message : String(e) };
    }
  });

  // Update only the `permissions` subtree of ~/.nexus/config.json (T1-4).
  // Whitelist merge keeps every other top-level key intact, and we refuse to
  // write while the config Web UI is open so the two editors cannot clobber
  // each other's changes. After writing, reload every worker so the new policy
  // is visible on the next tool call.
  ipcMain.handle(CHANNELS.updatePermissionsConfig, async (event, params: unknown): Promise<{
    ok: boolean; error?: string; code?: 'untrusted' | 'config_web_open' | 'invalid' | 'write_failed';
  }> => {
    if (!isTrustedSender(event)) return { ok: false, code: 'untrusted', error: 'untrusted sender' };
    if (ctx.configPort() !== undefined) {
      return { ok: false, code: 'config_web_open', error: 'config-web-open' };
    }
    const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
    const vErr = validateMainLocalParams('updatePermissionsConfig', p);
    if (vErr) return { ok: false, code: 'invalid', error: vErr };

    const cfgPath = join(homedir(), '.nexus', 'config.json');
    try {
      const raw = await readFile(cfgPath, 'utf8');
      const cfg = JSON.parse(raw) as Record<string, unknown>;
      const merged = mergePermissionsIntoConfig(cfg, p);
      if (!merged.ok || !merged.config) {
        return { ok: false, code: 'invalid', error: merged.error ?? 'invalid permissions' };
      }
      await writeFile(cfgPath, JSON.stringify(merged.config, null, 2) + '\n', 'utf8');
    } catch (e) {
      return { ok: false, code: 'write_failed', error: e instanceof Error ? e.message : String(e) };
    }

    // Best-effort reload: a failure here must not undo the persisted write.
    try { await call('reloadConfig')(event, {}); } catch { /* global worker */ }
    try { await ctx.sessionWorkers.reloadAll(); } catch { /* session workers */ }
    return { ok: true };
  });

  // Git working-tree status for the right-panel file browser badges. Entry
  // paths are absolute (forward slashes); git-internal resolves the repo root
  // from 	oot itself, so a path outside any repo just returns isRepo:false.
  ipcMain.handle(CHANNELS.getGitStatus, async (event, root: unknown): Promise<RepoStatusResult> => {
    if (!isTrustedSender(event)) return { ok: false, isRepo: false, error: 'untrusted sender' };
    if (!isNonEmptyString(root) || root.length > 4096) return { ok: false, isRepo: false, error: 'invalid path' };
    try {
      return await getRepoGitStatus(root);
    } catch (e) {
      return { ok: false, isRepo: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  /**
   * T2-2 / T2-3 shared guard: canonicalize a renderer-supplied cwd, require it
   * to sit inside an authorized root, and resolve it to a real git repo root
   * (also authorized). The renderer can never pass an arbitrary git argument —   * only a directory it already has access to.
   */
  const resolveAuthorizedRepo = async (raw: unknown): Promise<{ ok: true; root: string } | { ok: false; error: string }> => {
    if (!isNonEmptyString(raw) || raw.length > 4096) return { ok: false, error: 'invalid path' };
    let real: string;
    try { real = await realpath(raw); } catch { return { ok: false, error: 'path not found' }; }
    const roots = await allowedRoots();
    if (!roots.some((a) => isWithin(real, a))) return { ok: false, error: 'path outside allowed roots' };
    const found = await findRepoRoot(real);
    if (!found) return { ok: false, error: 'not a git repository' };
    let rootReal: string;
    try { rootReal = await realpath(found); } catch { rootReal = found; }
    if (!roots.some((a) => isWithin(rootReal, a))) return { ok: false, error: 'repo outside allowed roots' };
    return { ok: true, root: rootReal };
  };

  // T2-2: controlled `git diff` text for the diff tab. 200 KB cap (AC-5).
  ipcMain.handle(CHANNELS.gitDiff, async (event, params: unknown): Promise<{
    ok: boolean; text: string; truncated: boolean; root?: string; error?: string;
  }> => {
    const fail = (error: string) => ({ ok: false, text: '', truncated: false, error });
    if (!isTrustedSender(event)) return fail('untrusted sender');
    const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
    const vErr = validateMainLocalParams('gitDiff', p);
    if (vErr) return fail(vErr);
    const repo = await resolveAuthorizedRepo(p.cwd);
    if (!repo.ok) return fail(repo.error);
    try {
      const diff = await getRepoDiff(repo.root, p.staged === true, 200 * 1024);
      return { ...diff, root: repo.root };
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  });

  // T2-3: controlled git worktree lifecycle. Every path is derived from the
  // authorized repo root + a strictly validated name; the renderer never
  // supplies git flags or a free-form target path.
  ipcMain.handle(CHANNELS.worktreeCreate, async (event, params: unknown): Promise<{
    ok: boolean; path?: string; branch?: string;
    code?: 'untrusted' | 'invalid' | 'exists' | 'failed'; error?: string;
  }> => {
    const fail = (code: 'untrusted' | 'invalid' | 'exists' | 'failed', error: string) => ({ ok: false, code, error });
    if (!isTrustedSender(event)) return fail('untrusted', 'untrusted sender');
    const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
    const vErr = validateMainLocalParams('worktreeCreate', p);
    if (vErr) return fail('invalid', vErr);
    const name = sanitizeWorktreeName(p.name);
    if (!name) return fail('invalid', 'invalid worktree name');
    const branch = p.branch !== undefined ? sanitizeWorktreeName(p.branch) : name;
    if (!branch) return fail('invalid', 'invalid branch name');
    const repo = await resolveAuthorizedRepo(p.cwd);
    if (!repo.ok) return fail('invalid', repo.error);
    const wtRoot = worktreeRootFor(repo.root, nexusRoot());
    const target = join(wtRoot, name);
    if (!isWithin(target, wtRoot)) return fail('invalid', 'path outside worktree root');
    try {
      if (await access(target).then(() => true).catch(() => false)) return fail('exists', 'worktree already exists');
      if (await branchExists(repo.root, branch)) return fail('exists', 'branch already exists');
      await mkdir(wtRoot, { recursive: true });
      const added = await addWorktree(repo.root, target, branch);
      if (!added.ok) return fail('failed', added.error ?? 'worktree add failed');
      // Re-check containment on the created path so a symlink cannot escape.
      const [createdReal, rootReal] = await Promise.all([realpath(target), realpath(wtRoot)]);
      if (!isWithin(createdReal, rootReal)) return fail('failed', 'worktree escaped its root');
      return { ok: true, path: createdReal, branch };
    } catch (e) {
      return fail('failed', e instanceof Error ? e.message : String(e));
    }
  });

  ipcMain.handle(CHANNELS.worktreeList, async (event, params: unknown): Promise<{
    ok: boolean; worktrees: Array<{ path: string; head: string; branch: string | null; bare: boolean; detached: boolean }>;
    error?: string;
  }> => {
    const fail = (error: string) => ({ ok: false, worktrees: [], error });
    if (!isTrustedSender(event)) return fail('untrusted sender');
    const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
    const vErr = validateMainLocalParams('worktreeList', p);
    if (vErr) return fail(vErr);
    const repo = await resolveAuthorizedRepo(p.cwd);
    if (!repo.ok) return fail(repo.error);
    return listWorktrees(repo.root);
  });

  ipcMain.handle(CHANNELS.worktreeRemove, async (event, params: unknown): Promise<{
    ok: boolean; code?: 'untrusted' | 'invalid' | 'in-use' | 'failed'; error?: string;
  }> => {
    const fail = (code: 'untrusted' | 'invalid' | 'in-use' | 'failed', error: string) => ({ ok: false, code, error });
    if (!isTrustedSender(event)) return fail('untrusted', 'untrusted sender');
    const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
    const vErr = validateMainLocalParams('worktreeRemove', p);
    if (vErr) return fail('invalid', vErr);
    const name = sanitizeWorktreeName(p.name);
    if (!name) return fail('invalid', 'invalid worktree name');
    const repo = await resolveAuthorizedRepo(p.cwd);
    if (!repo.ok) return fail('invalid', repo.error);
    const wtRoot = worktreeRootFor(repo.root, nexusRoot());
    const target = join(wtRoot, name);
    if (!isWithin(target, wtRoot)) return fail('invalid', 'path outside worktree root');
    // AC-5: never remove a worktree that is still open in a tab.
    if (sessionWorkers.cwds().some((cwd) => isWithin(cwd, target))) {
      return fail('in-use', 'worktree is open in a tab');
    }
    try {
      const [real, rootReal] = await Promise.all([realpath(target), realpath(wtRoot)]);
      if (!isWithin(real, rootReal)) return fail('invalid', 'worktree escaped its root');
      const removed = await removeWorktree(repo.root, real);
      if (!removed.ok) return fail('failed', removed.error ?? 'worktree remove failed');
      return { ok: true };
    } catch (e) {
      return fail('invalid', e instanceof Error ? e.message : String(e));
    }
  });

  // T2-4: cross-session artifact index. All filters are validated against the
  // shared spec and bound as SQL parameters in session-db; the renderer never
  // supplies SQL or a file path.
  ipcMain.handle(CHANNELS.listArtifacts, async (event, params: unknown): Promise<{
    ok: boolean;
    items: Array<{ id: number; sessionId: string; sessionName: string; type: string; title: string; createdAt: number; preview: string }>;
    error?: string;
  }> => {
    const empty = (error?: string) => ({ ok: false, items: [] as Array<never>, error });
    if (!isTrustedSender(event)) return empty('untrusted sender');
    const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
    const vErr = validateMainLocalParams('listArtifacts', p);
    if (vErr) return empty(vErr);
    try {
      const result = queryArtifacts({
        limit: p.limit as number | undefined,
        sessionId: p.sessionId as string | undefined,
        type: p.type as string | undefined,
        sinceMs: p.sinceMs as number | undefined,
      });
      if (!result) return empty('session DB unavailable');
      return { ok: true, items: result.items };
    } catch (e) {
      return empty(e instanceof Error ? e.message : String(e));
    }
  });

  // T2-4: full envelope for one artifact (by source message id), used for
  // export and for opening the source session.
  ipcMain.handle(CHANNELS.getArtifact, async (event, params: unknown): Promise<{
    ok: boolean;
    content?: string;
    error?: string;
  }> => {
    if (!isTrustedSender(event)) return { ok: false, error: 'untrusted sender' };
    const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
    const vErr = validateMainLocalParams('getArtifact', p);
    if (vErr) return { ok: false, error: vErr };
    try {
      const content = getArtifactMessageContent(p.messageId as number);
      return content ? { ok: true, content } : { ok: false, error: 'artifact not found' };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // Write user-facing export bytes (chart PNG base64 / CSV text) to a
  // user-picked location via a save dialog. The renderer encodes the payload,
  // so the fs stays opaque to it and the target dir is user-chosen.
  ipcMain.handle(
    CHANNELS.saveArtifact,
    async (_e, params: unknown): Promise<{ ok: boolean; path?: string; error?: string }> => {
      const p = params as { defaultName?: unknown; data?: unknown; encoding?: unknown } | null;
      if (!p || typeof p.data !== 'string') return { ok: false, error: 'Missing data' };
      const defaultName =
        typeof p.defaultName === 'string' && p.defaultName
          ? p.defaultName.replace(/[\\/:*?"<>|]/g, '_').slice(0, 200)
          : 'artifact';
      const encoding = p.encoding === 'text' ? 'text' : 'base64';
      const result = await dialog.showSaveDialog(ctx.getBrowserWindow()!, {
        title: encoding === 'text' ? 'Export text' : 'Export artifact',
        defaultPath: join(homedir(), defaultName),
      });
      if (result.canceled || !result.filePath) return { ok: false };
      try {
        const buffer =
          encoding === 'text' ? Buffer.from(p.data, 'utf8') : Buffer.from(p.data, 'base64');
        writeFileSync(result.filePath, buffer);
        return { ok: true, path: result.filePath };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  // Copy a real file to a user-picked destination (the inline preview card's
  // Download button). Unlike saveArtifact the payload is a source path: the main
  // process does the copy so the bytes never cross the bridge.
  ipcMain.handle(
    CHANNELS.copyFileTo,
    async (_e, params: unknown): Promise<{ ok: boolean; path?: string; error?: string }> => {
      const p = params as { src?: unknown } | null;
      const src = typeof p?.src === 'string' ? p.src : '';
      if (!src) return { ok: false, error: 'Missing source path' };
      const result = await dialog.showSaveDialog(ctx.getBrowserWindow()!, {
        title: 'Copy file',
        defaultPath: src,
      });
      if (result.canceled || !result.filePath) return { ok: false };
      if (result.filePath === src) return { ok: true, path: src };
      try {
        copyFileSync(src, result.filePath);
        return { ok: true, path: result.filePath };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  );

  // Attachment metadata + inline image preview (≤ MiB) so the UI can render
  // chips with size and thumbnails without exposing the fs to the renderer.
  ipcMain.handle(
    CHANNELS.getFileInfos,
    async (event, paths: unknown): Promise<Array<{ path: string; name: string; size: number; isImage: boolean; preview?: string }>> => {
      if (!isTrustedSender(event)) return [];
      if (!isValidPathList(paths)) return [];
      const out: Array<{ path: string; name: string; size: number; isImage: boolean; preview?: string }> = [];
      for (const p of paths) {
        try {
          // Attachment refs may be project-relative; join onto the active
          // project dir so size / thumbnail stat works (and the returned path
          // is absolute for the renderer's later preview / reveal calls).
          const abs = await resolvePreviewPath(p);
          const st = await stat(abs);
          const ext = extname(abs).toLowerCase();
          const isImage = IMAGE_EXT.has(ext);
          out.push({
            path: abs,
            name: basename(abs),
            size: st.size,
            isImage,
            preview: isImage ? await imageDataUrl(abs) : undefined,
          });
        } catch {}
      }
      return out;
    },
  );

  // Load a local image as a data URL for markdown rendering (hydrateImages).
  ipcMain.handle(CHANNELS.readImagePreview, async (event, path: unknown): Promise<string | undefined> => {
    if (!isTrustedSender(event)) return undefined;
    if (!isString(path) || path.length === 0 || path.length > 4096) return undefined;
    // Markdown image refs are often project-relative (bare filename); join onto
    // the active project dir before stat'ing so chat-referenced images render.
    const target = await resolvePreviewPath(path);
    return imageDataUrl(target);
  });

  // Paste image from system clipboard (consistent with coder-core ALT+V behavior).
  // Stores to TEMP directory (auto-cleaned by OS) and returns path + preview.
  ipcMain.handle(CHANNELS.pasteImage, async (): Promise<{ path: string; preview: string } | null> => {
    const image = clipboard.readImage();
    if (image.isEmpty()) return null;
    try {
      const buffer = image.toPNG();
      const dir = mkdtempSync(join(tmpdir(), 'nexus-image-'));
      const filePath = join(dir, 'clipboard.png');
      writeFileSync(filePath, buffer);
      const preview = `data:image/png;base64,${buffer.toString('base64')}`;
      return { path: filePath, preview };
    } catch {
      return null;
    }
  });

  // Write a transcript selection to the system clipboard. Used by the
  // Linux-style select-to-copy / middle-click path, which may not run inside a
  // user-activation window that `navigator.clipboard` demands.
  ipcMain.handle(CHANNELS.writeClipboard, (_e, params: { text?: unknown }): { ok: boolean } => {
    const text = typeof params?.text === 'string' ? params.text : '';
    if (!text) return { ok: false };
    clipboard.writeText(text);
    return { ok: true };
  });

  // Linux-style right-click paste in the composer. Replay the native paste
  // command in the focused element so the renderer's `paste` handler still
  // turns clipboard images/files into attachments (same path as Ctrl+V).
  ipcMain.handle(CHANNELS.pasteClipboard, (): { ok: boolean } => {
    const win = ctx.getBrowserWindow();
    if (!win || win.isDestroyed()) return { ok: false };
    win.webContents.paste();
    return { ok: true };
  });

  ipcMain.handle(CHANNELS.openConfigWeb, async (): Promise<{ ok: boolean; port?: number; error?: string }> => {
    try {
      await ctx.openConfigWindow();
      return { ok: true, port: ctx.configPort() };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // ── Opt-in updates (option 1: manual check → manual download → manual install) ──
  ipcMain.handle(CHANNELS.getUpdateState, () => updater.getState());
  ipcMain.handle(CHANNELS.getCurrentVersion, () => Updater.currentVersion());
  ipcMain.handle(CHANNELS.checkForUpdate, () => updater.check());
  ipcMain.handle(CHANNELS.downloadUpdate, () => updater.download());
  ipcMain.handle(CHANNELS.installUpdate, () => {
    updater.install();
  });

  // ── Core overlay updates (phase 2) ──
  const readOverlayState = () => {
    try {
      const root = ctx.coreOverlayRoot();
      const state = readCoreOverlayState(root);
      let lastRollback: string | null = null;
      try {
        const lines = recentLogLines(120);
        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i];
          if (line.includes('reverted to base copy') || line.includes('disabled by rollback') || (line.includes('overlay') && line.includes('disabled'))) {
            lastRollback = line.slice(0, 500);
            break;
          }
        }
      } catch { /* no log yet */ }
      return { ...state, overlayRoot: root, activeCoreVersion: ctx.getCoreVersion(), disabledDetails: describeDisabledCores(root, state), lastRollback };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err), activeCoreVersion: ctx.getCoreVersion() };
    }
  };
  ipcMain.handle(CHANNELS.getCoreOverlayState, () => readOverlayState());
  if (coreUpdater) {
    coreUpdater.onState = (state) => ctx.sendEvent(CHANNELS.coreUpdateState, state);
    const overlayRoot = ctx.coreOverlayRoot;
    ipcMain.handle(CHANNELS.getCoreUpdateState, () => coreUpdater.getState());
    ipcMain.handle(CHANNELS.getCoreVersion, () => ctx.getCoreVersion());
    ipcMain.handle(CHANNELS.checkCoreUpdate, async () => {
      // check() returns a bare CheckResult ({available, latest, staged, active})
      // with no status/error fields; the renderer renders the manager's rich
      // state, so returning it raw made every outcome (available /
      // not-available / incompatible / error) surface as an empty status line.
      await coreUpdater.check(overlayRoot());
      return coreUpdater.getState();
    });
    ipcMain.handle(CHANNELS.downloadCoreUpdate, () => coreUpdater.download(overlayRoot()));
    ipcMain.handle(CHANNELS.activateCoreUpdate, async () => {
      const result = await coreUpdater.activate(overlayRoot());
      ctx.sendEvent(CHANNELS.log, { level: 'info', message: `Core overlay ${result.active ?? 'base'} activated; scheduling worker restart` });
      ctx.restartCoreWorker();
      return result;
    });
    ipcMain.handle(CHANNELS.cancelCoreDownload, () => coreUpdater.cancelDownload(overlayRoot()));
  }

  // Cross-session rate-limit status (aggregated from all open session workers).
  ipcMain.handle(CHANNELS.getRateLimitStatus, (): { providers: Array<{ family: string; providerName: string; baseUrl: string; rpm: number; recentRequests: number; backoffMs: number; status: string }> } => {
    return { providers: rateLimitRegistry.getAggregated() };
  });

  // Model blacklist: persisted via desktop-state (desktop.json `modelBlacklist`
  // section, migrated from the former model-blacklist.json).
  ipcMain.handle(CHANNELS.blacklistRead, async (): Promise<Record<string, Record<string, string>>> => {
    try {
      return ctx.getModelBlacklist();
    } catch { return {}; }
  });
  ipcMain.handle(CHANNELS.blacklistWrite, (_e, data: Record<string, Record<string, string>>): void => {
    try {
      if (data && typeof data === 'object' && !Array.isArray(data)) ctx.setModelBlacklist(data);
    } catch {}
  });

  // ── Core bg_ shell jobs (worker-local JobManager) ------------------------------
  // Routed to the owning session's worker so list/kill/tail/remove hit the same
  // process that launched the job (JobManager is a per-worker singleton).
  ipcMain.handle(CHANNELS.coreBgList, callForSession('coreBgList'));
  ipcMain.handle(CHANNELS.coreBgKill, callForSession('coreBgKill'));
  ipcMain.handle(CHANNELS.coreBgTail, callForSession('coreBgTail'));
  ipcMain.handle(CHANNELS.coreBgRemove, callForSession('coreBgRemove'));

  // ── T6 automation control plane (main-process-owned; no worker round-trip).
  // Field validation via the single-source spec map; negative tests target
  // validateAutomationParams directly.
  const autoValidate = (method: string, params?: Record<string, unknown>): void => {
    const err = validateAutomationParams(method, params);
    if (err) throw new Error(`invalid request: ${err}`);
  };
  ipcMain.handle(CHANNELS.automationList, async (): Promise<{ ok: boolean; automations?: unknown[]; error?: string }> => {
    autoValidate('automationList');
    const automations = await automationList();
    return { ok: true, automations };
  });
  ipcMain.handle(CHANNELS.automationUpsert, async (
    _e,
    params?: Record<string, unknown>,
  ): Promise<{ ok: boolean; id?: string; error?: string }> => {
    autoValidate('automationUpsert', params);
    return automationUpsert(
      (params ?? {}) as {
        id?: string;
        name?: string;
        enabled?: boolean;
        schedule?: unknown;
        prompt?: string;
        cwd?: string;
        profile?: string;
        provider?: string;
        model?: string;
        missPolicy?: string;
      },
    );
  });
  ipcMain.handle(CHANNELS.automationDelete, async (
    _e,
    params?: Record<string, unknown>,
  ): Promise<{ ok: boolean; error?: string }> => {
    autoValidate('automationDelete', params);
    const id = typeof params?.id === 'string' ? params.id : '';
    return automationDelete(id);
  });
  ipcMain.handle(CHANNELS.automationRunNow, async (
    _e,
    params?: Record<string, unknown>,
  ): Promise<{ ok: boolean; runId?: string; reason?: string; error?: string }> => {
    autoValidate('automationRunNow', params);
    const id = typeof params?.id === 'string' ? params.id : '';
    return automationRunNow(id);
  });
  ipcMain.handle(CHANNELS.automationRuns, async (
    _e,
    params?: Record<string, unknown>,
  ): Promise<{ ok: boolean; runs?: unknown[]; error?: string }> => {
    autoValidate('automationRuns', params);
    const result = await automationRuns(
      params && Object.keys(params).length > 0
        ? (params as { id?: string; limit?: number })
        : undefined,
    );
    return result;
  });
}
