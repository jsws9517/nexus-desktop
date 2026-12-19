import { app, BrowserWindow, dialog, Menu, nativeImage, nativeTheme, Notification, Tray } from 'electron';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WorkerHost } from './worker-host.js';
import { RestartSupervisor } from './restart-supervisor.js';
import { prepareLaunch, markHealthy, disableActiveCore, readState, coreDirFor } from '../bootstrap/overlay.js';
import { protocolMismatch, readCoreDirProtocol } from '../core-overlay/protocol.js';
import { Updater } from './updater.js';
import { CoreUpdateManager } from '../core-overlay/manager.js';
import { ResourceMonitor } from './resource-monitor.js';
import { seedRenderPermissions } from './render-permission-seed.js';
import { SessionWorkers } from './session-workers.js';
import { notifyLlmStall } from './llm-stall-notify.js';
import { RateLimitRegistry } from './rate-limit-registry.js';
import { mcpHub } from './mcp-hub.js';
import {
  startAutomationRunner,
  stopAutomationRunner,
  onAutomationRunCompleted,
  hasEnabledAutomations,
} from './automation-runner.js';
import { createDesktopState } from './desktop-state.js';
import { pdfQaStatus, installPdfQa } from './pdf-qa.js';
import { listNativePackages, installNativePackage } from './native-packages.js';
import { listMcpCatalog, listMarketplacePlugins, listMarketplaces, addMarketplace, installNativeSpec } from './native-install.js';
import { cleanupStaleToolResultSpills } from './cache-cleanup.js';
import { migrateDesktopDirs } from 'nexus-coder/dist/src/config/legacy-dirs.js';
import type { AgentEvent } from '../agent-service.js';
import { logger } from '../shared/logger.js';
import { configureGpuForEnvironment } from './gpu-guard.js';
import { EARLY_METHODS } from '../shared/constants.js';
import { registerIpc } from '../ipc/register.js';
import { CHANNELS } from '../ipc/channels.js';
// Preview protocol must be registered before app.whenReady() so Chromium accepts
// our custom scheme; ctxObj reads the live `win` ref at request time.
import { setPreviewCtx, setPreviewCwd, registerPreviewProtocol, installPreviewHandlers, destroyPreviewContext } from '../main/preview-protocol.js';
import { installPreviewDocumentHandlers, docCache } from '../main/preview-docs.js';
import { installWebviewHandlers, destroyAllWebviews } from '../main/webview-manager.js';

// Windows UTF-8 child stdio contract (same as nexus-core's
// bootstrapProcessEncoding in src/utils/child-env.ts): on Chinese Windows a
// Python child with piped stdio encodes text as GBK and dies on the first
// non-GBK character (emoji鈥?. Set it BEFORE any child spawn; user-set values
// always win.
if (process.platform === 'win32' && process.env.PYTHONIOENCODING === undefined) {
  process.env.PYTHONIOENCODING = 'utf-8';
}

const __dirname = fileURLToPath(new URL('.', import.meta.url));

// Auto-decide GPU hardware acceleration for this environment (VM / no discrete
// GPU / forced switches) and configure `app` accordingly BEFORE
// app.whenReady(). This is the actual fix for the non-fatal Chromium notice
// "ContextResult::kTransientFailure: Failed to send GpuControl.
// CreateCommandBuffer" that Chromium's C++ layer writes straight to fd 2 鈥?// that line bypasses the Node `process.stderr.write` wrapper, so the only way
// to make it stop firing is to stop creating the GPU command buffer
// (software rendering). See gpu-guard.ts for the detection + switches.
configureGpuForEnvironment(app);

function logf(msg: string): void {
  logger.info(msg);
}

// Single-instance lock: regenerate() truncates the session DB directly, so two
// windows on the same data dir must never run concurrently (context + DB would
// desync). A second launch focuses the existing window instead. It MUST NOT
// start the automation runner 鈥?only the primary instance owns it, so the
// lock also guarantees automations are not double-triggered.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // Never exit silently: the installed build (`C:\Program Files\nexus`) and a
  // `npm run start` dev build share this same userData dir, so they contend for
  // ONE single-instance lock. A tray-resident installed instance used to swallow
  // every dev launch with exit code 0 and zero output (logging starts later),
  // which reads as "缂栬瘧鍚庢墦涓嶅紑浜?. Say what happened, and hand focus to the
  // instance that owns the lock (it gets `second-instance`).
  const msg =
    '鍙︿竴涓?nexus-desktop 瀹炰緥鍗犵敤浜嗗悓涓€浠芥暟鎹洰褰曪紝鏈鍚姩宸查€€鍑恒€俓n' +
    'Another nexus-desktop instance already owns this data directory, so this launch exited.\n\n' +
    `鏁版嵁鐩綍 / data dir: ${app.getPath('userData')}\n` +
    '璇峰垏鎹㈠埌宸插湪杩愯鐨勭獥鍙ｏ紱鎴栧厛閫€鍑哄畠锛堝惈鎵樼洏鍥炬爣锛夛紝鍐嶉噸鏂板惎鍔ㄣ€俓n' +
    'Switch to the running window, or quit it first (including the tray icon) and launch again.';
  logger.warn('single-instance lock busy; handing off to the existing instance');
  dialog.showErrorBox('nexus-desktop 宸插湪杩愯 / already running', msg);
  app.quit();
} else {
  app.on('second-instance', () => {
    // Focus the window; do NOT call startAutomationRunner() here 鈥?the primary
    // instance already owns the runner (single-process invariant).
    showMainWindow();
  });
}

let win: BrowserWindow | null = null;
let worker: WorkerHost | null = null;
// Per-session tab workers (true parallelism). The global `worker` above still
// hosts the shared session/providers/config/MCP surface for the sidebar and
// the settings UI; each opened tab runs its own WorkerHost via this registry.
const sessionWorkers = new SessionWorkers();
const rateLimitRegistry = new RateLimitRegistry();
/**
 * M9: owner key under which the GLOBAL worker reports into the aggregator.
 * Each startWorker() gets a FRESH key so the 3s-late exit of a replaced host
 * can only forget ITS OWN pool entries 鈥?with one shared fixed key, the old
 * host's exit would erase the replacement host's fresh reports.
 */
let globalRateOwnerKey = '';
let globalRateOwnerSeq = 0;
// Desktop-only settings store (~/.nexus/desktop.json). Single owner of the
// read/write cache; IPC handlers and the bootstrap share this same instance.
const desktopState = createDesktopState();
// One-time layout migration for installed users: the desktop shell's working
// dirs used to live at the root of the data dir; the path registry now
// namespaces them under desktop/ (desktop/{state,spill,voice,render}). The
// migrator is idempotent and crash-safe (destination wins, failed passes
// retry on next start) 鈥?it must run BEFORE the reaper below, which already
// targets the new location, and before any feature reads desktop/*.
try {
  const mig = migrateDesktopDirs();
  for (const step of mig.moved) logf(`migrated legacy desktop dir: ${step}`);
  for (const step of mig.failed) logf(`desktop dir migration failed, will retry next start: ${step}`);
} catch {
  /* best-effort: a filesystem hiccup must never block app startup */
}
// L3: reap spilled tool-result files older than 7 days (a few statSync calls;
// best-effort 鈥?a failure here must not block the app).
try {
  const removed = cleanupStaleToolResultSpills();
  if (removed > 0) logf(`reaped ${removed} stale spilled tool result(s)`);
} catch {
  /* best-effort */
}
sessionWorkers.rateLimitRegistry = rateLimitRegistry;
rateLimitRegistry.setOnChange((snapshot) => send(CHANNELS.rateLimitUpdate, snapshot));
/**
 * M9 tick: the aggregator only ever heard from workers AFTER an LLM call,
 * so (a) the sidebar's RPM pool froze at the last call's count 鈥?the 60s
 * sliding window keeps decaying inside the worker but nobody re-asked, and
 * (b) after an app restart every pool stayed "鈥? until the first call of
 * each worker's lifetime. Re-asking every live worker for its LIVE status
 * (recomputed at read time) every 5s keeps the pool honest. No-op pushes
 * are suppressed by the registry's equality guard, so an idle app is quiet.
 */
const rateLimitTick = setInterval(() => {
  void (async () => {
    await sessionWorkers.tickRateLimit();
    const host = worker;
    if (host?.alive && globalRateOwnerKey) {
      try {
        const rl = await host.request('getRateLimitStatus') as
          | import('../agent/types.js').RateLimitStatus
          | null
          | undefined;
        if (rl) rateLimitRegistry.report(globalRateOwnerKey, rl);
      } catch {
        /* host mid-restart 鈥?onExit forgets its key; the next tick re-catches it */
      }
    }
  })();
}, 5_000);
const updater = new Updater();
const coreUpdater = new CoreUpdateManager(
  'https://github.com/jsws9517/nexus-desktop/releases/latest/download',
  // Gitee mirrors the desktop release 1:1 by tag but has no `latest/download`
  // alias, so probe the release matching the running desktop version.
  () => [`https://gitee.com/cict_1_0/nexus-desktop/releases/download/v${app.getVersion()}`],
);
// System resource watchdog for the multi-session protection (see resource-monitor.ts).
const resourceMon = new ResourceMonitor({
  intervalMs: 5000,
  log: (msg) => logf(`resource: ${msg}`),
  // Session tabs + the pre-warmed spare (+1 for the main process).
  getWorkerCount: () => sessionWorkers.residentCount + 1,
});
let readyPromise: Promise<void> = Promise.resolve();
// Phase-1 readiness (Agent constructed): read-only session/config IPC can run
// while MCP/skills are still connecting in the background (see startWorker()).
let sessionReadyPromise: Promise<void> = Promise.resolve();
// Resolves true only when `init` actually succeeds (distinct from readyPromise's
// timeout). Used by the crash auto-restart to decide success vs. retry.
let initOkPromise: Promise<boolean> = Promise.resolve(true);

// ---- worker crash auto-restart ----
// The supervisor owns the "expected exit vs. crash" state machine, the
// backoff counter, and the breaker. Key property: a host we stopped
// intentionally (hot restart, overlay rollback, quit) is tagged, so its
// exit 鈥?which arrives seconds later because of the 3 s graceful shutdown 鈥?// is EXPECTED and never schedules another restart. That expectation is what
// used to break: the dying old host's exit looked like a crash, stopped the
// healthy replacement, cascaded into the breaker, and left no worker at
// all (hot restart failed, only a full app restart recovered).
const restartSupervisor = new RestartSupervisor({
  onLog: (level, message) => {
    if (level === 'error') logger.error(message);
    else logger.warn(message);
    send(CHANNELS.log, { level, message });
  },
  onRestart: () => {
    void restartWorker();
  },
});
let isQuitting = false;
let workerStartedAt = 0;

async function restartWorker(): Promise<void> {
  if (restartSupervisor.isAppExiting) return;
  try {
    const old = worker;
    if (old) restartSupervisor.markStopped(old);
    worker?.stop();
  } catch {}
  worker = null;
  startWorker();
  const ok = await initOkPromise;
  if (ok) {
    // NOTE: deliberately no restartAttempts reset here. A worker that inits
    // fast (deferMcp makes init resolve in ~100ms) and dies young would
    // otherwise reset the counter every cycle and crash-loop forever. The
    // reset happens in the supervisor's recordExit, based on lifetime.
    logf('core worker restarted cleanly; restoring sessions');
    send(CHANNELS.workerRestarted, {});
    // Hot-restart every open session worker so each tab re-binds on the new
    // core overlay (the main worker above switched, but tab processes still
    // hold the old module set and the old per-launch encrypt key).
    void sessionWorkers.restartAll().catch((err: unknown) => {
      logger.error(`session worker restart failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  } else {
    // init failed: back off with the exponential schedule. If the overlay has
    // been permanently disabled by settleOverlay, attempts stay high so the
    // next exit also hits the cap quickly instead of looping.
    restartSupervisor.requestCrashRestart();
  }
}

// Full config Web UI (reuses core's src/config/web.ts). Started on demand and
// torn down when its BrowserWindow closes so the port is released.
type ConfigServer = { port: number; close: () => Promise<void> };
let configServer: ConfigServer | null = null;
let configWin: BrowserWindow | null = null;

const CONFIG_WEB_PATH = createRequire(import.meta.url).resolve(
  'nexus-coder/dist/src/config/web.js',
);

/** Best-effort config-language probe (same file register.ts's getLanguage uses). */
function readConfigLanguage(): 'zh-CN' | 'en' {
  try {
    const cfgPath = join(homedir(), '.nexus', 'config.json');
    const raw = readFileSync(cfgPath, 'utf-8');
    const cfg = JSON.parse(raw) as { language?: string };
    return cfg.language === 'zh-CN' ? 'zh-CN' : 'en';
  } catch {
    return 'zh-CN';
  }
}

/**
 * Number of concurrently-open session tabs. In the multi-session design this
 * counts the per-session worker registry; while a single-window/single-worker
 * build is live it reflects that one active worker. Exposed so the resource
 * governor can surface atMax and pause new-tab creation before hitting max.
 */
function countOpenTabs(): number {
  return sessionWorkers.size;
}

function workerPath(): string {
  return join(__dirname, '..', 'agent-worker.js');
}

// ---- E3: system tray (embedded 32x32 glyphs, no file dependency) ----
// The tray is its own surface: the app tile collapses to a ~13px near-black
// square at 16px, so these are tile-free glyphs drawn for the tray slot
// (icon-drafts/tray-*.svg) and tinted for the current taskbar theme. `npm run
// icon` writes both constants below to build/tray-icon.dataurl.txt - re-paste
// them when the mark changes. The packaged app ships only dist/, so reading
// build/ at runtime is not an option.
let tray: Tray | null = null;
const TRAY_ICON_DARK_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAEU0lEQVR4nLxXTWhcVRT+7nvzP5nRJB1oQairSgXXgogkK1eWohC6sCKoFNyoAXEhYsRuRIi6LIoLq1RGKpKVdZPgQnBdsIhdKAgNTdM08z9v5r3T78y8l3mZzrx5maQ9kLx599x7z3e/e8937rPwCExEzDifFTEOKysS6Y8bnCbjQJgxg2w+PB2IIzDOV+Bc1VG+kStkZ1eDV9tymoNzmC6ouX1bZmptudJx8U+1KVfYlh9m4gEAu7sy13Tk9Xpbfk3auF5z8IO2l8s9VmJZmQzqArJFvJpP4Vy7g2MzGZzbbeO8tpdlMFcihFgHuVYKb2eS+LTLtmYbbiGNs9WWfFnImHeDPpMAlIKtFZzgf5f72OIzY/rvA3+YgU8GjTbRuO0WmpzA1NrozKTxzk5D3tPgIpOZ2NLQfVOwlunHsfz3sH8A4OlBI8MaS/rsWCKw6210SeHqdlVeiQOitP9wm6EnShsjGCjt76h/zJ8+KI+QOl24M1lcvtOQZ30QcVLUjHxfGDRETWI8DyaV6vWxCYA7g2w+iV9u7ciTBOEdhU4kxjm4dEmQaMfBDb4+ZdswPM3dfBbHizmsbW/L8/PzphIIDaa0qBW4uZTuAy4RzftMJ0u3pNFCh+3PpPMo+wwYHMKsCAcXp6cQjxdzZrXWQrmQQVJ9VYLIp/Hi8ge4pFsRJzMODED8lXl8Ks2b/+M1ZsPvAQhNT/5+815TPtRDub4uCUxhkYNMn1zPLyZOtYqXWxb+yKZxilvRrTvoFDO4eLcp/81lzfdxhSpsB0mlZLFotrkVZ7ou7qaSsF0XpunAZWZ8u1WVBQ2ukh0WmkkWm7afeCh18lLR/L1DQcpl8RuzxCIYsSwkKFRXtyrynPrJBI8vYjERO49VqJaW+io4WzAb3II3sinYTE9xOnAJZo4g1ioVmWf3jj9sIhMHFpLgwM3OmMvVBj5ieibJgLBwdVjETrGY/XzzJlJ+2VUpP1oAaouLpqtMPJY3F5mS37BYhdPzheNP4DtfnHrhTQQTU0tpUA9WP8MFpue1sEZwK5YqDVn2DO5pJnkRYnVYLZeVFeO161hqOLieIwhSbpierCL4nBxcYLua/VAAKM0qx1oTKg2cYcHaTCeRYHoq5RYL2WlmiS7/oTEAZUC34sSs+bfewVlS3kz2k9tlIfP0gCLWGdjY+zXcWYb8D1hQD47lzJ+1Js4TgG35dwndEvj3i2CukTeirYV9gWXoOewfBaKnEfMFc5VqucxsSJANFSOeRXSJxPOB4C9E34h63wTSO7y9P3vIPxHEbM58wWL1VS89yUQ6gyydOk9PHT8OLWxPigNaXA+bftCMPknlrbA/DgiVbL1F8zZ9MpXASzwL17oGP8LBWtBnr394sKoXA+VzDr5O2Vh0XKw3dvFWqYT6NLce/ajhd8XJQtrcGAs4YvDYz6kpgPRkeVSptsYN0OBRX7VxTXVC2Rt3T4hi4FCXzbh2HwAA///ENLf2AAAABklEQVQDAPYSFjbZ73VFAAAAAElFTkSuQmCC';

const TRAY_ICON_LIGHT_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAACuUlEQVR4nLyXPawNQRTH/2sf8XxFUHiFUJFXqHVC9RoRIRGFJxJEovGR6KjoJD5KISREiISIioqIRq0QNDqvIULkiXf3rv8x52Rn1+zu7P1wkl/m3jM7M/85M3N2NsX/saSuYhGara0+dvAcNSLqBki1QR/Dmwy+UstoAZk2mCbLMJjJBFaQ++SjlstRiURIwBpymDwjb8k99aeIN3lWJnCQHCDrtJxVfxoSYM4T5DaZ0f97yFW4qMSKsFlOabtfWk5V6ksCEk9Ij8yrb4GcJKc7iLD1znQMI6vUlwTkXimDTGi9CbpM9kWKSAK/Q75gBBIURyf3fDLwXbINxczaLGn539iJCbEoiE2SJ2QT3BEdOk80dWCzf6eDiRhZivXkKVnl+cciwDbMdXJWnxVRsim3kofqG5sAi8BquA0oAy5Wn4iYUXEShS45IlpAdVMeIq8qIo6Sc3DRmsCIBZjJDCUav8le8kFFWI64AJfxZH90jkSXoySDfiG7yVcULyyZ/S2yA0WOyBFpXY6Rdf4eLiH1UOQLCf8jsgXdUnYnAYnX+UtyBMVsxS8vMTmea+GWBoiIxCCJxDacZMXzcEtjx3MzeUyWoEhiIxcgZhvuIrmJ8snYTu6gnMprIzHQ0VGz98FxsgEuLywo+8kb8k2fTcYhQMxmKQO+hsuQEh05upfgNqxY7aYc9mWSax/f4Y7nHNykzD+tzw18K44xeyt+grs9zas/Q5HE8i4C8pb/dSIkzLLusygno9D9ovFGBIR3b5sQyxGSkM7ALYVFoae//7kd1d0J+x5ptVGEiCvkGoocMekJKk3GPwXmnNNOlmr5udooUsQpuJvTLvKcPIDLlPbMXwvd2eTj4QbZSV6QY+RnBwG+yUfNRrhbVdCawiqfUz8wGrO0nIUq6hrkXjmMycD9JmVoETFW+wMAAP//aGfWUgAAAAZJREFUAwCNeKmL9hxhaAAAAABJRU5ErkJggg==';

/** Tray image for the current taskbar/menu-bar appearance. */
function trayImage() {
  if (process.platform === 'darwin') {
    // macOS menu-bar icons are template images: the OS recolours them from the
    // alpha channel, so the pure-black glyph is the right source in both modes.
    const img = nativeImage.createFromDataURL(TRAY_ICON_LIGHT_URL);
    img.setTemplateImage(true);
    return img;
  }
  // The taskbar colour on Windows follows the *system* theme, which the user can
  // set independently of the app theme that `shouldUseDarkColors` tracks.
  const darkTaskbar =
    process.platform === 'linux'
      ? nativeTheme.shouldUseDarkColors
      : nativeTheme.shouldUseDarkColorsForSystemIntegratedUI;
  return nativeImage.createFromDataURL(darkTaskbar ? TRAY_ICON_DARK_URL : TRAY_ICON_LIGHT_URL);
}

function showMainWindow(): void {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  } else {
    createWindow();
  }
}

function createTray(): void {
  if (tray) return;
  try {
    tray = new Tray(trayImage());
    tray.setToolTip('Nexus Desktop');
                    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Open Nexus', click: () => showMainWindow() },
        { type: 'separator' },
        {
          label: 'Quit',
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ]),
    );
    tray.on('click', () => showMainWindow());
    // A dark glyph on a light taskbar is invisible, so follow the OS theme. One
    // listener for the process lifetime: createTray() runs at most once.
    nativeTheme.on('updated', () => {
      if (tray && !tray.isDestroyed()) tray.setImage(trayImage());
    });
  } catch (err) {
    logf(`tray init failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function createWindow(): void {
  const saved = desktopState.loadWindowBounds();
  win = new BrowserWindow({
    width: saved?.width ?? 1280,
    height: saved?.height ?? 860,
    x: saved?.x,
    y: saved?.y,
    minWidth: 940,
    minHeight: 600,
    title: 'Nexus Desktop',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1a1b1e' : '#f5f5f7',
    webPreferences: {
      preload: join(__dirname, '..', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      plugins: true,
      v8CacheOptions: 'bypassHeatCheck' as const,
    },
  });

  win.loadFile(join(__dirname, '..', 'static', 'index.html'));
  // Navigation hardening: the window only ever loads the bundled index.html.
  // Block any navigation away from it (the renderer has no legitimate new-doc
  // navigation) and deny all window.open() / target=_blank popups, which would
  // otherwise inherit the privileged preload bridge.
  const mainWin = win;
  mainWin.webContents.on('will-navigate', (event, url) => {
    if (url !== mainWin.webContents.getURL()) {
      event.preventDefault();
      logf(`blocked main-window navigation to ${url}`);
    }
  });
  mainWin.webContents.setWindowOpenHandler(({ url }) => {
    logf(`blocked window.open to ${url}`);
    return { action: 'deny' };
  });
  // Voice input captures the microphone in the renderer. Electron denies media
  // permission requests unless a handler explicitly approves them; this window
  // only ever loads the bundled local page, so grant just `media` and deny the
  // rest (webviews live in isolated sessions and are unaffected).
  mainWin.webContents.session.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === 'media');
  });
  mainWin.webContents.on('console-message', (event) => {
    logf(`renderer[${event.level}]: ${event.message}`);
  });
  win.on('closed', () => {
    destroyAllWebviews();
    win = null;
  });

  // Persist window bounds (debounced) so position/size survive a restart.
  let boundsTimer: ReturnType<typeof setTimeout> | null = null;
  const persistBounds = () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMaximized() || win.isMinimized() || win.isFullScreen()) return;
    desktopState.saveWindowBounds(win.getNormalBounds());
  };
  win.on('resize', () => {
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(persistBounds, 500);
  });
  win.on('move', () => {
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(persistBounds, 500);
  });
}

function send(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, payload);
  }
}

// Coalesce the chatty streaming events (text/thinking) into periodic batches.
// The worker emits one JSON per token; forwarding each across the main鈫抮enderer
// IPC hop dominates the visible stream latency. Non-stream events (tool calls,
// turn_end, session_end, 鈥? still pass through immediately so ordering and
// busy-state transitions stay exact 鈥?a batch is flushed first.
// 16ms 鈮?60 batches/s: snappy first paint with negligible IPC volume.
// Shared by main-agent and sub-agent streaming alike.
const STREAM_BATCH_MS = 16;
let eventBatch: Array<{ type: string } & Record<string, unknown>> = [];
let eventBatchTimer: ReturnType<typeof setTimeout> | null = null;
function flushEventBatch(): void {
  if (eventBatchTimer) {
    clearTimeout(eventBatchTimer);
    eventBatchTimer = null;
  }
  if (eventBatch.length > 0) {
    const batch = eventBatch;
    eventBatch = [];
    send(CHANNELS.events, batch);
  }
}
function forwardEvent(event: { type: string } & Record<string, unknown>): void {
  if (event.type === 'text' || event.type === 'thinking') {
    eventBatch.push(event);
    if (!eventBatchTimer) {
      eventBatchTimer = setTimeout(flushEventBatch, STREAM_BATCH_MS);
    }
  } else {
    flushEventBatch();
    if (event.type === 'llm_stall_warning') notifyLlmStall(event);
    send(CHANNELS.event, event);
  }
}

// ---- per-session tab event streaming ----
// Tab worker events are tagged with their bound sessionId and streamed on their
// own channels (nexus:tabEvent / nexux:tabEvents) so the renderer can route
// them to the owning tab without the global worker's events colliding.
let tabEventBatch: Array<{ sessionId: string; event: AgentEvent }> = [];
let tabEventBatchTimer: ReturnType<typeof setTimeout> | null = null;
function flushTabEventBatch(): void {
  if (tabEventBatchTimer) {
    clearTimeout(tabEventBatchTimer);
    tabEventBatchTimer = null;
  }
  if (tabEventBatch.length > 0) {
    const batch = tabEventBatch;
    tabEventBatch = [];
    send(CHANNELS.tabEvents, batch);
  }
}
function forwardTabEvent(sessionId: string, event: AgentEvent): void {
  if (event.type === 'text' || event.type === 'thinking') {
    tabEventBatch.push({ sessionId, event });
    if (!tabEventBatchTimer) {
      tabEventBatchTimer = setTimeout(flushTabEventBatch, STREAM_BATCH_MS);
    }
  } else {
    flushTabEventBatch();
    if (event.type === 'llm_stall_warning') notifyLlmStall(event, sessionId);
    send(CHANNELS.tabEvent, { sessionId, event });
  }
}

function wireSessionWorkers(): void {
  sessionWorkers.onEvent = forwardTabEvent;
  sessionWorkers.onPermission = (sessionId, req) => {
    send(CHANNELS.permission, { ...req, sessionId });
  };
  sessionWorkers.onLog = (level, message) => {
    // Mirror to disk like the global worker: a session re-bind failure during a
    // core hot-restart used to reach only the renderer, so the on-disk log
    // showed a clean restart even when a tab never came back.
    if (level === 'error' || level === 'stderr') logger.error(`[session] ${message}`);
    else if (level === 'warn') logger.warn(`[session] ${message}`);
    else logf(`[session] ${message}`);
    send(CHANNELS.log, { level, message });
  };
  sessionWorkers.onChange = () => {
    // Any tab open/close/hot-swap re-evaluates whether the tab ceiling is hit.
    resourceMon.setAtMax(countOpenTabs() >= desktopState.getMaxTabs());
    send(CHANNELS.tabsChanged, sessionWorkers.tabs());
  };
}

async function openConfigWindow(): Promise<void> {
  try {
    // Reuse the already-open window.
    if (configWin && !configWin.isDestroyed()) {
      configWin.focus();
      return;
    }
    if (!configServer) {
      const { startWebUi } = await import(pathToFileURL(CONFIG_WEB_PATH).href);
      configServer = await startWebUi();
    }
    configWin = new BrowserWindow({
      width: 1080,
      height: 760,
      title: readConfigLanguage() === 'zh-CN' ? 'Nexus 璁剧疆' : 'Nexus Settings',
      backgroundColor: '#fafafa',
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    const port = configServer!.port;
    void configWin.loadURL(`http://localhost:${port}`);
    // Navigation hardening: the config window only ever loads the localhost
    // config server bound to this process. Block navigation to any other origin
    // and deny popups, which would otherwise inherit the app's IPC surface.
    const configOrigin = `http://localhost:${port}`;
    configWin.webContents.on('will-navigate', (event, url) => {
      if (!url.startsWith(configOrigin)) {
        event.preventDefault();
        console.error(`blocked config-window navigation to ${url}`);
      }
    });
    configWin.webContents.setWindowOpenHandler(({ url }) => {
      console.error(`blocked config-window popup to ${url}`);
      return { action: 'deny' };
    });
    configWin.on('closed', () => {
      configWin = null;
      // Free the port immediately when the settings window is closed.
      const server = configServer;
      configServer = null;
      void server?.close().catch(() => {});
      // The config Web UI may have written to ~/.nexus/config.json (language,
      // providers, etc.). Have the renderer reload core config + re-apply i18n.
      //
      // Every session worker keeps its own long-lived in-memory ConfigManager.
      // If one of them saved a stale copy (e.g. a provider that was just deleted
      // here), it would silently overwrite the shared file and the deleted entry
      // would re-appear in the UI. Reload all session workers FIRST so no stale
      // in-memory provider list is left to clobber disk.
      void sessionWorkers.reloadAll().finally(() => {
        send(CHANNELS.configWindowClosed, {});
      });
    });
  } catch (err) {
    console.error('Failed to open config web UI:', err);
  }
}

/** Overlay root for core hot-upgrades; base copy is used when this dir is empty or disabled. */
function coreOverlayRoot(): string {
  return join(app.getPath('userData'), 'overlay');
}

/**
 * The nexus-coder version the worker is actually running:
 *   - the active overlay version when one is staged, or
 *   - the version bundled inside app.asar (node_modules/nexus-coder).
 */
function currentCoreVersion(): string {
  try {
    const active = readState(coreOverlayRoot()).activeCore;
    if (active) return active;
  } catch {
    /* fall through to the bundled copy */
  }
  try {
    const pkgPath = join(app.getAppPath(), 'node_modules', 'nexus-coder', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function startWorker(): void {
  const overlayDisabled = process.env.NEXUS_DISABLE_CORE_OVERLAY === '1';
  let launch = { version: null as string | null, disabledNow: [] as string[], env: {} as Record<string, string> };
  if (!overlayDisabled) {
    try {
      launch = prepareLaunch(coreOverlayRoot(), app.getAppPath());
    } catch (err) {
      logger.warn(`core overlay disabled: ${(err as Error).message}`);
    }
  }
  // Protocol gate (boot-time): an overlay left active by a previous run must
  // still speak this desktop's protocol. A desktop downgrade (or a core that
  // declares a newer protocol) disables it here, before any worker starts.
  if (launch.version) {
    const coreProto = readCoreDirProtocol(coreDirFor(coreOverlayRoot(), launch.version));
    const mismatch = protocolMismatch(coreProto, launch.version);
    if (mismatch) {
      const msg = `${mismatch}; reverted to base copy`;
      logger.error(msg);
      send(CHANNELS.log, { level: 'error', message: msg });
      try { disableActiveCore(coreOverlayRoot()); } catch {}
      try {
        launch = prepareLaunch(coreOverlayRoot(), app.getAppPath());
      } catch {
        launch = { version: null, disabledNow: [], env: {} };
      }
    }
  }
  // Integrity gate (boot-time): this desktop imports the core through the
  // `desktop-api` facade. The resolve-hook falls back to the base copy for
  // any file the overlay lacks, so an overlay without the facade would
  // silently run the base core 鈥?the overlay dies without an error ever
  // surfacing. (Undeclared-protocol overlays pass the range gate as legacy;
  // this check is what stops them from quietly degrading a protocol-4 app.)
  if (launch.version && !existsSync(join(coreDirFor(coreOverlayRoot(), launch.version), 'dist', 'src', 'desktop-api.js'))) {
    const msg = `core overlay ${launch.version} is missing dist/src/desktop-api.js (the desktop-api facade); reverted to base copy`;
    logger.error(msg);
    send(CHANNELS.log, { level: 'error', message: msg });
    try { disableActiveCore(coreOverlayRoot()); } catch {}
    try {
      launch = prepareLaunch(coreOverlayRoot(), app.getAppPath());
    } catch {
      launch = { version: null, disabledNow: [], env: {} };
    }
  }
  const overlayActive = launch.version !== null;
  // True while the overlay is loaded but not yet proven good. Cleared once the
  // core initializes successfully, or when the overlay is rolled back.
  let overlayPending = overlayActive;
  // Birth of THIS worker process 鈥?the crash-loop breaker measures its
  // lifetime on exit to decide whether the retry budget resets.
  workerStartedAt = Date.now();
  if (overlayActive) {
    logger.info(`core overlay active: ${launch.version}`);
  }
  for (const v of launch.disabledNow) {
    logger.warn(`core overlay ${v} disabled by rollback`);
  }

  /**
   * Settle the overlay exactly once: mark it healthy on success, or disable it
   * on failure so the next boot (and an immediate reload) uses the base copy.
   * Driven by the core's own init result, not by a mere process message 鈥?a
   * broken overlay can answer RPCs while failing to construct the Agent.
   */
  const settleOverlay = (healthy: boolean, reason: string): void => {
    if (!overlayPending) return;
    overlayPending = false;
    if (healthy) {
      try {
        markHealthy(coreOverlayRoot());
      } catch (err) {
        logger.warn(`core overlay markHealthy failed: ${(err as Error).message}`);
      }
      return;
    }
    try {
      const v = disableActiveCore(coreOverlayRoot());
      if (v) {
        const msg = `Core overlay ${v} ${reason}; reverted to base copy`;
        logger.error(msg);
        send(CHANNELS.log, { level: 'error', message: msg });
      } else {
        logger.warn(`core overlay rollback: no active core to disable (${reason})`);
      }
    } catch (err) {
      logger.warn(`core overlay disable failed: ${(err as Error).message}`);
    }
  };

  // Shared ephemeral API-key encryption key for this app instance.
  //
  // The core encrypts in-memory API-key blobs (`mem:`) with a per-process
  // ephemeral key held in the env-key-encrypt.js MODULE INSTANCE. When a core
  // overlay is active the worker can hold TWO instances of that module: the
  // entry's static import graph (the in-entry hook registration is too late
  // for it) resolves to the base copy in node_modules, while runtime dynamic
  // imports resolve to the overlay copy. Each instance generates its own
  // random key, so a `mem:` blob minted by one side (e.g. the overlay
  // config.getProvider -> resolveApiKey) fails GCM auth on the other (base
  // createProvider -> decryptApiKey) and every provider switch dies with
  // "Unsupported state or unable to authenticate data".
  //
  // The core reads `_NEXUS_ENCRYPT_KEY` and uses it as the ephemeral key when
  // present, so pinning a random per-launch value in the launch env makes
  // every module instance in the worker process share one key and keeps the
  // blobs decryptable regardless of which instance minted them. Random per
  // launch, never persisted.
  // Trade-off (documented in the core): the value inherits into processes the
  // worker spawns. Acceptable here 鈥?`mem:` blobs live only in worker memory
  // and are only ever minted/decrypted in-process 鈥?while without it the
  // overlay leaves provider switching completely broken.
  launch.env._NEXUS_ENCRYPT_KEY = randomBytes(32).toString('hex');

  worker = new WorkerHost(workerPath(), launch);
  worker.onEvent = forwardEvent;
  worker.onPermission = (req) => send(CHANNELS.permission, req);
  worker.onLog = (level, message) => {
    // Mirror worker lines into the log FILES. These (worker stderr, crash
    // notices) used to reach only the renderer, which made crash loops
    // invisible in on-disk diagnostics.
    if (level === 'error' || level === 'stderr') logger.error(`[worker] ${message}`);
    else if (level === 'warn') logger.warn(`[worker] ${message}`);
    else logf(`[worker] ${message}`);
    send(CHANNELS.log, { level, message });
  };
  worker.onMcpRequest = (op, params) => mcpHub.handle(op, params);
  // M9: the global worker reports into the SAME aggregator the session tabs
  // do. Without this wiring its `rateLimitReport` messages hit worker-host's
  // OPTIONAL onRateLimitReport hook and were silently dropped, so a session
  // served by the global worker never pushed a sidebar update (and the main
  // process pool for it stayed empty forever).
  globalRateOwnerKey = `global-${++globalRateOwnerSeq}`;
  const rateOwnerKey = globalRateOwnerKey;
  worker.onRateLimitReport = (data: unknown) => {
    const rl = data as import('../agent/types.js').RateLimitStatus | undefined;
    if (rl) rateLimitRegistry.report(rateOwnerKey, rl);
  };
  const host = worker;
  host.onExit = (code) => {
    // M9: this host's pool entries are stale the moment its process is gone 鈥?    // forget them on EVERY exit (expected or crash). A replacement host, if
    // any, already owns a FRESH key and re-reports within one tick, so the
    // 3s-late old-exit can never erase the new host's entries.
    rateLimitRegistry.forget(rateOwnerKey);
    // Expected exit (we stopped this host: hot restart / overlay rollback /
    // quit). The supervisor already skipped crash handling; just note it.
    if (restartSupervisor.recordExit(host, Date.now() - workerStartedAt)) {
      logger.info(`Core worker stopped (code=${code}, intentional)`);
      send(CHANNELS.log, { level: 'info', message: 'Core worker stopped (intentional)' });
      return;
    }
    // recordExit handled the crash side: lifetime-based budget refresh and
    // the backoff schedule (or the breaker). Settle the overlay if THIS
    // worker was still proving it 鈥?a crash before init means the overlay
    // is suspect, and the next startWorker re-reads the cleared state.
    if (overlayPending) {
      settleOverlay(false, 'crashed before initializing');
    }
    logger.warn(`Core worker exited (code=${code}, lifetime=${Math.round((Date.now() - workerStartedAt) / 1000)}s)`);
    send(CHANNELS.log, { level: 'warn', message: `Core worker exited (code=${code})` });
  };
  worker.start();
  // Propagate the same overlay launch params to per-session workers so all
  // core processes load the same nexus-coder version. Unconditional:
  // launch.env always carries at least the shared _NEXUS_ENCRYPT_KEY, and the
  // session workers MUST receive the same key or their `mem:` blobs stay
  // undecryptable against the global worker's.
  // Per-session workers open the same DB the global worker initialized, and
  // resume history into a bounded LLM context (nexus-coder native support).
  // Spread instead of mutating launch.env: that object is shared with the
  // global worker, which must keep full initialization and unbounded resume.
  sessionWorkers.launch = {
    env: { ...launch.env, NEXUS_SESSION_WORKER_LITE: '1' },
  };
  const savedCwd = desktopState.loadSavedCwd();
  const earlyParams = savedCwd ? { cwd: savedCwd } : undefined;
  // Phase 1 (fast): construct the Agent so session list + message reads respond
  // immediately. Phase 2 (slow): MCP/skills. Read-only IPC gates on phase 1,
  // mutations on phase 2 鈥?see EARLY_METHODS above.
  const earlyWorker = worker;
  sessionReadyPromise = Promise.race([
    worker
      .request('earlyInit', earlyParams)
      .then(() => {
        // The Agent constructed from whatever nexus-coder the worker loaded;
        // if that was the overlay, it has now proven itself.
        settleOverlay(true, '');
      })
      .catch((err) => {
        send(CHANNELS.log, { level: 'error', message: `Core early-init failed: ${err.message}` });
        if (overlayPending) {
          // The overlay broke the core's own init. Disable it and reload the
          // worker with the base copy so this session recovers without a manual
          // restart (the next startWorker() re-reads the now-cleared state).
          settleOverlay(false, 'failed to initialize');
          try {
            if (earlyWorker) restartSupervisor.markStopped(earlyWorker);
            earlyWorker?.stop();
          } catch {}
          if (worker === earlyWorker) worker = null;
          setTimeout(() => {
            if (restartSupervisor.isAppExiting) return;
            // A newer worker already owns the slot (e.g. a crash-restart
            // timer ran first): don't pile a second startWorker on top of it.
            if (worker !== null && worker !== earlyWorker) return;
            startWorker();
          }, 500);
        }
      }),
    new Promise<void>((resolve) => {
      setTimeout(() => {
        send(CHANNELS.log, { level: 'warn', message: 'Core early-init timed out; continuing without session reads.' });
        resolve();
      }, 8000);
    }),
  ]);
  // Core init connects MCP/skills and can take 10-20s (or stall on CN-network
  // marketplace/skill fetches). Gate renderer requests on it but NEVER let the
  // gate block the UI forever: resolve on success, on failure, or after a timeout.
  //
  // The rejection reason must survive: init is the step that starts ACP
  // registration (nexus-coder/src/agent.ts calls acp.start inside init), so a
  // swallowed failure here shows up much later as "Agent <id> not found" from
  // acp_route, with nothing in between pointing at the real cause.
  let initError: Error | null = null;
  const init = worker
    .request('init', { deferMcp: desktopState.getDeferMcp(), ...(earlyParams ?? {}) })
    .then(() => true)
    .catch((err: unknown) => {
      initError = err instanceof Error ? err : new Error(String(err));
      logger.error(`Core init rejected: ${initError.message}`);
      return false;
    });
  // Bounded initOkPromise for the auto-restart path (avoids awaiting forever
  // when the core hangs past the gate timeout).
  initOkPromise = Promise.race([
    init,
    new Promise<boolean>((resolve) => {
      setTimeout(() => resolve(false), 25000);
    }),
  ]);
  readyPromise = Promise.race([
    init.then((ok) => {
      if (ok) send(CHANNELS.log, { level: 'info', message: 'Core ready' });
      else {
        send(CHANNELS.log, {
          level: 'error',
          message: `Core init failed: ${initError?.message ?? 'unknown error'}`,
        });
      }
    }),
    new Promise<void>((resolve) => {
      setTimeout(() => {
        send(CHANNELS.log, { level: 'warn', message: 'Core init timed out; continuing without MCP/skills.' });
        resolve();
      }, 20000);
    }),
  ]);
}

if (gotLock) {
  // Preview context reads the live `win` ref at request time; call early so any
  // handler closure captures the right variable. Protocol itself is registered
  // after app.whenReady() 鈥?Electron rejects scheme registration before ready.
  setPreviewCtx({
    getWin: () => win,
    getAllowedRoots: async () => {
      const os = await import('node:os');
      const fs = await import('node:fs/promises');
      const candidates = [
        desktopState.loadSavedCwd(),
        ...sessionWorkers.cwds(),
        process.env.NEXUS_CONFIG_DIR || join(homedir(), '.nexus'),
        os.tmpdir(),
        process.cwd(),
      ].filter((p): p is string => !!p);
      const out: string[] = [];
      for (const p of candidates) {
        try { out.push(await fs.realpath(p)); } catch { /* missing root */ }
      }
      return out;
    },
  });
  // Defense-in-depth: deny unexpected webview attachment / permission escalation.
app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(({ url }) => {
    logf(`blocked window.open from webContents(${contents.id}) to ${url}`);
    return { action: 'deny' };
  });
  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
    logf(`blocked webview attachment from webContents(${contents.id})`);
  });
});

app.whenReady().then(async () => {
    // No default Electron window menu bar on Windows/Linux (settings/config view
    // should not reuse the app's menu styling). On macOS a null menu removes the
    // whole menu bar, which breaks Cmd+Q/Cmd+C/Cmd+V 鈥?so darwin keeps a minimal
    // app + Edit + Window menu with system roles.
    if (process.platform === 'darwin') {
      Menu.setApplicationMenu(
        Menu.buildFromTemplate([
          {
            label: app.name,
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
          {
            label: 'Edit',
            submenu: [
              { role: 'undo' },
              { role: 'redo' },
              { type: 'separator' },
              { role: 'cut' },
              { role: 'copy' },
              { role: 'paste' },
              { role: 'selectAll' },
            ],
          },
          {
            label: 'Window',
            submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'close' }],
          },
        ]),
      );
    } else {
      Menu.setApplicationMenu(null);
    }
    updater.init();
    updater.onState = (state) => send(CHANNELS.updateState, state);
    //
    // Auto-update: silently check for a newer app release shortly after
    // launch and, when found, start downloading it. Errors are swallowed
    // (the user will notice via the settings panel once the download
    // completes). Opt out with `NEXUS_DISABLE_AUTO_UPDATE=1` (e.g. for
    // metered-connection field testing).
    //
    // The 40 s delay lets the app fully start and the tray/worker come up
    // before a network probe begins.
    if (process.env.NEXUS_DISABLE_AUTO_UPDATE !== '1') {
      setTimeout(() => {
        void updater.autoCheck();
      }, 40_000);
    }
    coreUpdater.init();
    // The manager must compare against the core the worker actually runs
    // (active overlay, else the bundled copy), not just overlay state.json --
    // otherwise a base-copy install is always offered an "update" to the core
    // it already ships. `unknown` means the bundled package.json was unreadable;
    // treat that as "no baseline" rather than as a real version.
    coreUpdater.currentVersionProvider = () => {
      const v = currentCoreVersion();
      return v && v !== 'unknown' ? v : undefined;
    };
    // coreOverlayRoot is also used by startWorker for the overlay bootstrap;
    // keep it consistent with the registerIpc call below.
    logger.info(`core version: ${currentCoreVersion()}`);
    createTray();
    // Seed the render tools into the permission allowlist (append-only) BEFORE
    // the first worker's Agent constructor reads config.json 鈥?unattended
    // visual-QA loops must not dead-end on a prompt.
    seedRenderPermissions();
    startWorker();
    wireSessionWorkers();
    // T6 automation control plane: start the in-process runner (tick timer
    // unref'd 鈫?zero-resident invariant). Tray notification + click-to-jump.
    void startAutomationRunner().then((host) => {
      if (!host) return;
      onAutomationRunCompleted((run, aut) => {
        // Fire a system notification; clicking it opens the run's session.
        if (!run.sessionId) return;
        try {
          const n = new Notification({
            title: `Automation: ${aut.name}`,
            body:
              run.status === 'succeeded'
                ? run.summary ?? 'completed'
                : `${run.status}: ${run.error ?? ''}`.trim(),
          });
          n.on('click', () => {
            showMainWindow();
            send(
              CHANNELS.event,
              { type: 'open_session_request', sessionId: run.sessionId } as AgentEvent,
            );
          });
          n.show();
        } catch (err) {
          logger.warn(`automation notification failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
      // Tray contract: when an enabled automation exists, default close-to-tray
      // is ON so the app survives a window-close while runs are scheduled.
      void hasEnabledAutomations().then((has) => {
        if (has && !desktopState.getMinimizeToTray()) {
          desktopState.setMinimizeToTray(true);
          send(CHANNELS.log, {
            level: 'info',
            message: 'close-to-tray enabled automatically: active automations detected',
          });
        }
      });
    });
    // Kick the shared MCP hub (single owner of all MCP server processes).
    void mcpHub.ensureConnected().catch(() => {});
    desktopState.applyResourceConfig(resourceMon);
    resourceMon.onState = (state) => send(CHANNELS.resourceState, state);
    resourceMon.setAtMax(countOpenTabs() >= desktopState.getMaxTabs());
    // Pre-warmed spare worker: a session-unbound process ready to become the next
    // tab (avoids a cold spawn + Agent construction on open). Never attached to a
    // session until bound, so it cannot carry an in-flight turn. Gated on resource
    // health + tab headroom; reused by the open()/close() top-up paths.
    sessionWorkers.canWarm = () =>
      desktopState.getLazyWorker() &&
      resourceMon.getState().status !== 'overloaded' &&
      sessionWorkers.size < desktopState.getMaxTabs();
    resourceMon.start();
    void sessionWorkers.warmSpare();
    registerIpc({
      // Getter, not a snapshot: `worker` is reassigned by restartWorker() on a
      // core hot-update / crash restart. Passing the value here pinned every
      // IPC handler to the ORIGINAL (by then stopped) WorkerHost, so getMessages
      // and chat after an overlay activation awaited a dead process forever and
      // the restored tabs rendered blank until a full app restart.
      get worker() {
        return worker;
      },
      sessionWorkers,
      resourceMon,
      updater,
      fullReady: () => readyPromise,
      earlyReady: () => sessionReadyPromise,
      earlyMethods: EARLY_METHODS,
      getBrowserWindow: () => win,
      openConfigWindow,
      configPort: () => configServer?.port,
      saveSavedCwd: desktopState.saveSavedCwd,
      loadSavedCwd: desktopState.loadSavedCwd,
      applyResourceConfig: desktopState.applyResourceConfig,
      countOpenTabs,
      log: logf,
      getDeferMcp: desktopState.getDeferMcp,
      setDeferMcp: desktopState.setDeferMcp,
      getRenderPdfQa: desktopState.getRenderPdfQa,
      setRenderPdfQa: desktopState.setRenderPdfQa,
      pdfQaStatus,
      installPdfQa,
      listNativePackages,
      installNativePackage,
      listMcpCatalog,
      listMarketplacePlugins,
      listMarketplaces,
      addMarketplace,
      installNativeSpec,
      getPinnedIds: desktopState.getPinnedIds,
      setPinnedIds: desktopState.setPinnedIds,
      getMinimizeToTray: desktopState.getMinimizeToTray,
      setMinimizeToTray: desktopState.setMinimizeToTray,
      getRestoreSessionOnLaunch: desktopState.getRestoreSessionOnLaunch,
      setRestoreSessionOnLaunch: desktopState.setRestoreSessionOnLaunch,
      getLastOpenTabs: desktopState.getLastOpenTabs,
      setLastOpenTabs: desktopState.setLastOpenTabs,
      getInputRows: desktopState.getInputRows,
      setInputRows: desktopState.setInputRows,
      getSidebarWidths: desktopState.getSidebarWidths,
      setSidebarWidths: desktopState.setSidebarWidths,
      getSidebarWidthMaxRatio: desktopState.getSidebarWidthMaxRatio,
      setSidebarWidthMaxRatio: desktopState.setSidebarWidthMaxRatio,
      getWorkbenchShare: desktopState.getWorkbenchShare,
      setWorkbenchShare: desktopState.setWorkbenchShare,
      getMaxTabs: desktopState.getMaxTabs,
      setMaxTabs: desktopState.setMaxTabs,
      getMemThresholdPct: desktopState.getMemThresholdPct,
      setMemThresholdPct: desktopState.setMemThresholdPct,
      getCpuThresholdPct: desktopState.getCpuThresholdPct,
      setCpuThresholdPct: desktopState.setCpuThresholdPct,
      getMonitorEnabled: desktopState.getMonitorEnabled,
      setMonitorEnabled: desktopState.setMonitorEnabled,
      getLazyWorker: desktopState.getLazyWorker,
      setLazyWorker: desktopState.setLazyWorker,
      getPanelIdleMs: desktopState.getPanelIdleMs,
      setPanelIdleMs: desktopState.setPanelIdleMs,
      getLinuxClipboard: desktopState.getLinuxClipboard,
      setLinuxClipboard: desktopState.setLinuxClipboard,
      getReduceEffects: desktopState.getReduceEffects,
      setReduceEffects: desktopState.setReduceEffects,
      getAllowBetaUpdates: desktopState.getAllowBetaUpdates,
      setAllowBetaUpdates: desktopState.setAllowBetaUpdates,
      getPermissionTimeoutMs: desktopState.getPermissionTimeoutMs,
      setPermissionTimeoutMs: desktopState.setPermissionTimeoutMs,
      getModelBlacklist: desktopState.getModelBlacklist,
      setModelBlacklist: desktopState.setModelBlacklist,
      getSpendMode: desktopState.getSpendMode,
      setSpendModeDefault: desktopState.setSpendModeDefault,
      setProviderSpendMode: desktopState.setProviderSpendMode,
      getStallWarnMs: desktopState.getStallWarnMs,
      setStallWarnMs: desktopState.setStallWarnMs,
      getStallRemindMs: desktopState.getStallRemindMs,
      setStallRemindMs: desktopState.setStallRemindMs,
      setSpendModeRelax: desktopState.setSpendModeRelax,
      getIdleThinkingPerTier: desktopState.getIdleThinkingPerTier,
      setIdleThinkingPerTier: desktopState.setIdleThinkingPerTier,
      getIdleWarningEnabled: desktopState.getIdleWarningEnabled,
      setIdleWarningEnabled: desktopState.setIdleWarningEnabled,
      rateLimitRegistry,
       coreUpdater,
       coreOverlayRoot,
       getCoreVersion: currentCoreVersion,
        restartCoreWorker: () => { void restartWorker(); },
        sendEvent: send,
        // Project-dir switches re-sync the preview allowed-roots cache so the
        // custom protocol doesn't 403 on files under the new dir.
        notifyCwdChanged: (cwd: string) => { setPreviewCwd(cwd); },
      });
      // Register AFTER app.whenReady() 鈥?Electron rejects scheme registration
      // before ready. This MUST be awaited before createWindow(): the handler
      // installation is what makes `nexus-preview://` resolvable in the browser
      // process, and the renderer requests transcript images as soon as the
      // first document parses. Racing it left the boot window with
      // net::ERR_UNKNOWN_URL_SCHEME on every inline image (a reload "fixed" it
      // only because by then the protocol was registered).
      await registerPreviewProtocol();
      installPreviewHandlers();
      // PR3 document preview: parse docx/xlsx/pptx in the main process
      // (renderer is CSP-restricted) and serve the normalized model over
      // `nexus:previewDocument`, with a path+mtime+size LRU cache.
      void installPreviewDocumentHandlers();
      // PR2 browser tab: WebContentsView manager for external URLs in the
      // 娴忚鍣?panel. Events (progress/title/fallback) push over the
      // webviewEvent channel; bounds follow the renderer-synced panel rect.
      installWebviewHandlers({
        getWin: () => win,
        pushEvent: (payload) => { send(CHANNELS.webviewEvent, payload); },
      });
      createWindow();

    // Silent startup check for a newer core overlay. Only surfaces availability
    // (never auto-downloads); the renderer turns an 'available' state into a
    // toast + a badge on the settings entry. Delayed so it never competes with
    // first-paint / worker warm-up.
    if (process.env.NEXUS_DISABLE_CORE_UPDATE !== '1') {
      setTimeout(() => {
        void coreUpdater
          .check(coreOverlayRoot())
          .then((r) => {
            if (r.available && r.latest) {
              logger.info(`core update available: ${r.latest.version} (current ${r.active ?? 'bundled'})`);
            }
          })
          .catch((err) => logger.warn(`core update check failed: ${(err as Error).message}`));
      }, 10000);
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('window-all-closed', () => {
  // Minimize-to-tray: keep the app alive when the last window closes.
  if (desktopState.getMinimizeToTray() && !isQuitting) return;
  destroyPreviewContext();
  // PR3 document cache: drop the parsed-model LRU on window close so a
  // re-opened window re-parses against fresh mtime/size keys.
  docCache.clear();
  destroyAllWebviews();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
  restartSupervisor.markAppExiting();
  resourceMon.stop();
  clearInterval(rateLimitTick);
  desktopState.setLastOpenTabs(sessionWorkers.tabs().map((t) => t.sessionId));
  sessionWorkers.closeAll();
  // T6: interrupt any in-flight automation run (mark it 'interrupted', kill its
  // headless worker) and stop the tick loop + close the store before exit.
  // stopAutomationRunner() subsumes interruptRunningRuns() but also releases the
  // DB handle, so a relaunch within the same process gets a fresh connection.
  void stopAutomationRunner().then((_) => {
    logger.info('automation runner stopped on quit');
  });
  try {
    if (worker) restartSupervisor.markStopped(worker);
    worker?.stop();
  } catch {}
});


