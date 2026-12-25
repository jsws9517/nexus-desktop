/**
 * PR2 browser tab — WebContentsView manager (main process).
 *
 * External URLs in the 浏览器 tab render in a `WebContentsView` attached to
 * the app window's content view (positioned over the right-sidebar panel rect,
 * which the renderer syncs via `webviewBounds`). Isolation rules:
 *
 *   - The view's webContents is moved to its OWN non-persistent session
 *     partition, so external content never shares origin/cookies/storage
 *     with the app renderer (no same-origin leakage in either direction).
 *   - In-app window.open is denied; http(s) requests are routed to the
 *     system browser instead.
 *   - Load failures fall back to `shell.openExternal` and the view is
 *     destroyed; the renderer is told via a `fallback` event so it can drop
 *     the tab.
 *
 * Local files never use this manager — they stream through the
 * `nexus-preview://` protocol into a sandboxed iframe in the renderer.
 */

import { WebContentsView, ipcMain, shell, session, type BrowserWindow, type WebContents } from 'electron';
import { CHANNELS } from '../ipc/channels.js';
import { logger } from '../shared/logger.js';
import {
  buildHoverPageExpression,
  buildInspectPageExpression,
  buildLocatePageExpression,
  buildScrollPageExpression,
  buildStatePageExpression,
  classifyLocateVerdict,
  type BrowserClickSpec,
  type BrowserHoverSpec,
  type BrowserInspectSpec,
  type BrowserScrollSpec,
} from '../shared/browser-inspect.js';
import { stitchVerticalPngs } from './png-stitch.js';

export interface WebviewBoundsLike {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** main → renderer push payload (see preload onWebviewEvent). */
export interface WebviewEventPayload {
  readonly viewId: string;
  readonly type: 'loading' | 'loaded' | 'navigated' | 'title' | 'fallback';
  readonly url?: string;
  readonly title?: string;
  readonly canGoBack?: boolean;
  readonly canGoForward?: boolean;
  readonly error?: string;
}

interface LiveView {
  viewId: string;
  view: WebContentsView;
  /** Set true once the fallback (external open + destroy) has started so
   *  late `did-fail-load` echoes can't re-trigger it. */
  fallbackArmed: boolean;
  /** wc event listeners wired exactly once per view (the view object is
   *  reused across re-navigation; re-attaching must not re-add them). */
  wired: boolean;
}

const PARTITION = 'nexus-browser'; // non-persistent → no cookie storage leak
let views: Map<string, LiveView> | null = null;
let seq = 0;

function isHttpUrl(u: string): boolean {
  try {
    const p = new URL(u).protocol;
    return p === 'http:' || p === 'https:';
  } catch {
    return false;
  }
}

export interface WebviewManagerDeps {
  readonly getWin: () => BrowserWindow | null;
  readonly pushEvent: (payload: WebviewEventPayload) => void;
}

let deps: WebviewManagerDeps | null = null;

function isTrustedSender(event: unknown): boolean {
  const win = deps?.getWin();
  if (!win || win.isDestroyed()) return false;
  const frame = (event as Electron.IpcMainInvokeEvent | undefined)?.senderFrame;
  return !!frame && frame === win.webContents.mainFrame;
}

let webviewPermissionHardened = false;
function hardenWebviewSession(): void {
  if (webviewPermissionHardened) return;
  webviewPermissionHardened = true;
  try {
    const ses = session.fromPartition(PARTITION);
    ses.setPermissionRequestHandler((_wc, _permission, callback) => {
      callback(false);
    });
  } catch (err) {
    logger.warn('webview session permission hardening failed: ' + ((err as Error).message || String(err)));
  }
}

function store(): Map<string, LiveView> {
  if (!views) views = new Map();
  return views;
}

/** Attach one WebContentsView to the window; wire its lifecycle events. */
function attachView(lv: LiveView, bounds: WebviewBoundsLike, hidden: boolean): void {
  const win = deps?.getWin();
  if (!win || win.isDestroyed()) throw new Error('window unavailable');
  const wc = lv.view.webContents;
  wc.setZoomFactor(1);
  // New windows never open inside the app; hand off to the system browser.
  wc.setWindowOpenHandler(({ url }) => {
    if (isHttpUrl(url)) void shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  wireEvents(lv);
  // Re-attaching a view that is already a child reorders it to the topmost
  // slot; detach first so bounds/visibility always apply to a fresh slot.
  // (removeChildView on a non-child is a documented no-op.)
  win.contentView.removeChildView(lv.view);
  win.contentView.addChildView(lv.view);
  lv.view.setBounds({ x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) });
  lv.view.setVisible(!hidden);
}

/** Wire the WebContents event → renderer pushes. The view object outlives
 *  re-navigation, so this must run exactly once per view (guarded by the
 *  `wired` flag) — re-navigation only re-attaches and re-loads. */
function wireEvents(lv: LiveView): void {
  if (lv.wired) return;
  lv.wired = true;
  const wc = lv.view.webContents;
  const navState = (): { canGoBack: boolean; canGoForward: boolean } => ({
    canGoBack: wc.navigationHistory.canGoBack(),
    canGoForward: wc.navigationHistory.canGoForward(),
  });
  wc.on('did-start-loading', () => {
    deps?.pushEvent({ viewId: lv.viewId, type: 'loading' });
  });
  wc.on('did-stop-loading', () => {
    deps?.pushEvent({ viewId: lv.viewId, type: 'loaded', url: wc.getURL(), ...navState() });
  });
  wc.on('did-navigate', (_e, url) => {
    deps?.pushEvent({ viewId: lv.viewId, type: 'navigated', url, ...navState() });
  });
  wc.on('did-navigate-in-page', (_e, url) => {
    deps?.pushEvent({ viewId: lv.viewId, type: 'navigated', url, ...navState() });
  });
  wc.on('page-title-updated', (_e, title) => {
    deps?.pushEvent({ viewId: lv.viewId, type: 'title', title });
  });
  wc.on('did-fail-load', (_e, code, description, failedUrl, isMainFrame) => {
    // Subframe (iframe) load failures must never trigger a whole-view
    // fallback — only a top-level navigation failure counts.
    if (isMainFrame === false) return;
    // -3 ERR_ABORTED / -2 aborts are cancel noise (navigating away, reloads,
    // tab switches) — never a user-facing failure.
    if (code === -3 || code === -2) return;
    if (lv.fallbackArmed) return;
    lv.fallbackArmed = true;
    logger.warn(`webview load failed (${code} ${description}) — falling back to system browser: ${failedUrl}`);
    const target = isHttpUrl(failedUrl) ? failedUrl : '';
    if (target) void shell.openExternal(target).catch(() => {});
    destroyView(lv.viewId);
    deps?.pushEvent({
      viewId: lv.viewId,
      type: 'fallback',
      url: failedUrl,
      error: `${code} ${description}`.trim(),
    });
  });
}

function destroyView(viewId: string, skipChildRemove = false): void {
  const s = store();
  const lv = s.get(viewId);
  if (!lv) return;
  s.delete(viewId);
  const win = deps?.getWin();
  try {
    if (win && !win.isDestroyed() && !skipChildRemove) win.contentView.removeChildView(lv.view);
  } catch {
    /* window already gone */
  }
  try {
    lv.view.webContents.close();
  } catch {
    /* already destroyed */
  }
}

// ── IPC handlers (registered once at startup) ───────────────────────────

/** Run a fixed, parameterized inspection expression in an external Browser view. */
async function evalInView(
  viewId: string,
  expression: string,
  timeoutMs = 8000,
): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  const lv = store().get(viewId);
  if (!lv || lv.view.webContents.isDestroyed()) return { ok: false, error: 'unknown browser view' };
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const data = await Promise.race([
      lv.view.webContents.executeJavaScript(expression, true),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('page evaluation timed out')), timeoutMs);
      }),
    ]);
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Unwrap page-helper results that carry their own `{ ok, error }` flag. */
function unwrapInner(res: { ok: boolean; data?: unknown; error?: string }): {
  ok: boolean;
  data?: unknown;
  error?: string;
} {
  if (!res.ok) return res;
  const inner = res.data as { ok?: unknown; error?: unknown } | null | undefined;
  if (inner && inner.ok === false) {
    return { ok: false, error: typeof inner.error === 'string' ? inner.error : 'page operation failed' };
  }
  return res;
}

export async function inspectWebview(
  viewId: string,
  spec: BrowserInspectSpec = {},
): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  return unwrapInner(await evalInView(viewId, buildInspectPageExpression(spec)));
}

/** Raw locate result: returns the in-page `__nexusLocate` object so callers
 *  (agent waitForSelector loops) can classify "not found" vs "hidden" vs
 *  "covered" without pre-emptive validation. */
export async function locateWebviewRaw(
  viewId: string,
  spec: { selector: string; index?: number },
): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  const lv = store().get(viewId);
  if (!lv || lv.view.webContents.isDestroyed()) return { ok: false, error: 'unknown browser view' };
  return unwrapInner(await evalInView(viewId, buildLocatePageExpression(spec)));
}

/** Read the live page state (url / title / readyState / scroll) of a view. */
export async function stateWebview(
  viewId: string,
): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  return unwrapInner(await evalInView(viewId, buildStatePageExpression()));
}

/** Capture an external Browser view as a PNG (the visible panel region). The
 *  webContents keeps rendering while the view is attached, so a screenshot
 *  works even when the tab is not the one shown in the panel. */
export async function captureWebview(
  viewId: string,
): Promise<{ ok: boolean; png?: Buffer; width?: number; height?: number; error?: string }> {
  const lv = store().get(viewId);
  if (!lv || lv.view.webContents.isDestroyed()) return { ok: false, error: 'unknown browser view' };
  try {
    const img = await lv.view.webContents.capturePage();
    if (img.isEmpty()) {
      return { ok: false, error: 'webview capture returned an empty image (view not painted yet or already destroyed)' };
    }
    const png = img.toPNG();
    const size = img.getSize();
    return { ok: true, png, width: size.width, height: size.height };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Capture an external Browser view as a FULL-PAGE PNG by scrolling the
 * document in viewport-sized steps and stitching the viewport frames
 * (src/main/png-stitch.ts). The page is restored to its original scroll
 * position when done.
 *
 * Semantics:
 *  - only document-level scrolling (window.scrollTo) — pages that keep
 *    overflow in an inner scroll container capture a single viewport;
 *  - `single: true` in the result means the page did not overflow and one
 *    viewport capture was used (the fast path, no scrolling happened);
 *  - scroll positions are exact (window.scrollTo is deterministic), so
 *    frames tile with zero overlap;
 *  - capped at 64 viewport frames to bound memory and latency.
 */
export async function captureWebviewFullPage(
  viewId: string,
  opts: { settleMs?: number } = {},
): Promise<
  | { ok: true; png: Buffer; width: number; height: number; frames: number; single: boolean }
  | { ok: false; error: string }
> {
  const lv = store().get(viewId);
  if (!lv || lv.view.webContents.isDestroyed()) return { ok: false, error: 'unknown browser view' };
  const settleMs = Math.max(0, Math.min(10000, Math.round(opts.settleMs ?? 250)));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const st = await stateWebview(viewId);
  if (!st.ok || !st.data || typeof st.data !== 'object') {
    return { ok: false, error: st.error || 'page state unavailable' };
  }
  const scroll = ((st.data as Record<string, unknown>).scroll ?? {}) as Record<string, unknown>;
  const initialY = Number(scroll.y) || 0;
  const innerH = Number(scroll.viewportHeight);
  const maxY = Number(scroll.maxY);
  if (!Number.isFinite(maxY) || maxY <= 0 || !Number.isFinite(innerH) || innerH <= 0) {
    // No document overflow (or the page scrolled nothing) — one frame.
    const cap = await captureWebview(viewId);
    if (!cap.ok || !cap.png) return { ok: false, error: cap.error || 'webview capture failed' };
    return { ok: true, png: cap.png, width: cap.width ?? 0, height: cap.height ?? 0, frames: 1, single: true };
  }

  const step = Math.min(innerH, maxY);
  const frameCount = Math.ceil(maxY / step);
  if (frameCount > 64) {
    return {
      ok: false,
      error: `page is too tall to capture in full (${frameCount} viewport frames > 64 cap); capture a region instead`,
    };
  }

  const toTop = await scrollWebview(viewId, { direction: 'top', waitMs: 0 });
  if (!toTop.ok) return { ok: false, error: toTop.error || 'could not scroll to top' };

  const frames: Buffer[] = [];
  let curY = 0;
  for (let i = 0; i < frameCount; i++) {
    if (i > 0) {
      const target = Math.min(curY + step, maxY);
      const s = await scrollWebview(viewId, { direction: 'down', amount: target - curY, waitMs: 0 });
      if (!s.ok) {
        void scrollWebview(viewId, { direction: 'top', waitMs: 0 }).catch(() => {});
        return { ok: false, error: s.error || 'full-page scroll failed' };
      }
      curY = target;
      if (settleMs > 0) await sleep(settleMs);
    }
    const cap = await captureWebview(viewId);
    if (!cap.ok || !cap.png) {
      void scrollWebview(viewId, { direction: 'top', waitMs: 0 }).catch(() => {});
      return { ok: false, error: cap.error || 'webview capture failed' };
    }
    frames.push(cap.png);
  }

  // Restore the original scroll position (best-effort; a destroyed view just
  // returns an error that nothing here depends on).
  if (initialY > 0) {
    void scrollWebview(viewId, { direction: 'down', amount: Math.max(0, initialY - curY), waitMs: 0 }).catch(
      () => {},
    );
  }

  const stitched = stitchVerticalPngs(frames);
  if (!stitched.ok) return { ok: false, error: stitched.error };
  return {
    ok: true,
    png: stitched.png,
    width: stitched.width,
    height: stitched.height,
    frames: stitched.frames,
    single: false,
  };
}

async function locateInView(
  viewId: string,
  spec: { selector: string; index?: number },
): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
  const res = await locateWebviewRaw(viewId, spec);
  if (!res.ok) return { ok: false, error: res.error };
  const data = (res.data && typeof res.data === 'object' ? res.data : {}) as Record<string, unknown>;
  // The shared classifier owns the "hidden / covered / not-found" wording so the
  // external webview path and the local-iframe path can never drift apart.
  const verdict = classifyLocateVerdict({ ok: true, data }, { requireClickable: true });
  if (verdict.state === 'ok') return { ok: true, data };
  return { ok: false, error: verdict.reason };
}

function inputPoint(data: Record<string, unknown>): { cssX: number; cssY: number } {
  const pt = (data.point && typeof data.point === 'object' ? data.point : {}) as Record<string, unknown>;
  const cssX = typeof pt.cssX === 'number' ? pt.cssX : typeof pt.x === 'number' ? pt.x : 0;
  const cssY = typeof pt.cssY === 'number' ? pt.cssY : typeof pt.y === 'number' ? pt.y : 0;
  return { cssX, cssY };
}

/** Real trusted mouse click in an external view (sendInputEvent pipeline). */
export async function clickWebview(
  viewId: string,
  spec: BrowserClickSpec,
): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  const lv = store().get(viewId);
  if (!lv || lv.view.webContents.isDestroyed()) return { ok: false, error: 'unknown browser view' };
  const loc = await locateInView(viewId, { selector: spec.selector, index: spec.index });
  if (!loc.ok || !loc.data) return { ok: false, error: loc.error };
  const wc = lv.view.webContents;
  const { cssX, cssY } = inputPoint(loc.data);
  const zoom = typeof wc.getZoomFactor === 'function' ? wc.getZoomFactor() || 1 : 1;
  const x = Math.round(cssX * zoom);
  const y = Math.round(cssY * zoom);
  try { wc.focus(); } catch { /* not focusable in background */ }
  wc.sendInputEvent({ type: 'mouseMove', x, y });
  wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  return { ok: true, data: { ...loc.data, input: 'native-mouse', displayPoint: { x, y } } };
}

/** Real mouse move in an external view (activates CSS :hover). */
export async function hoverWebview(
  viewId: string,
  spec: BrowserHoverSpec,
): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  const lv = store().get(viewId);
  if (!lv || lv.view.webContents.isDestroyed()) return { ok: false, error: 'unknown browser view' };
  const loc = await locateInView(viewId, { selector: spec.selector, index: spec.index });
  if (!loc.ok || !loc.data) return { ok: false, error: loc.error };
  const wc = lv.view.webContents;
  const { cssX, cssY } = inputPoint(loc.data);
  const zoom = typeof wc.getZoomFactor === 'function' ? wc.getZoomFactor() || 1 : 1;
  const x = Math.round(cssX * zoom);
  const y = Math.round(cssY * zoom);
  wc.sendInputEvent({ type: 'mouseMove', x, y });
  return { ok: true, data: { ...loc.data, input: 'native-mouse', displayPoint: { x, y } } };
}

export async function scrollWebview(
  viewId: string,
  spec: BrowserScrollSpec = {},
): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  return unwrapInner(await evalInView(viewId, buildScrollPageExpression(spec)));
}

export function installWebviewHandlers(d: WebviewManagerDeps): void {
  deps = d;
  views = new Map();

  ipcMain.handle(CHANNELS.webviewOpen, async (_e, params: unknown) => {
    const p = params as { url?: unknown; viewId?: unknown; bounds?: unknown; hidden?: unknown } | undefined;
    if (!p || typeof p.url !== 'string' || p.url.length > 4096) return { ok: false, error: 'missing url' };
    if (!isHttpUrl(p.url)) {
      // Only http(s) webviews are allowed. Do not hand off arbitrary schemes to OS handlers.
      return { ok: false, error: 'unsupported scheme' };
    }
        const win = d.getWin();
    if (!win || win.isDestroyed()) return { ok: false, error: 'window unavailable' };

    // Reuse an existing view (address-bar re-navigation) or create one.
    let lv: LiveView | null = null;
    if (typeof p.viewId === 'string') {
      const existing = store().get(p.viewId);
      if (existing && !existing.view.webContents.isDestroyed()) lv = existing;
    }
    if (!lv) {
      const viewId = `webview-${++seq}`;
      const view = new WebContentsView({
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          // Isolated non-persistent partition: external content never shares
          // origin/cookies/storage with the app renderer.
          session: session.fromPartition(PARTITION),
        },
      });
      lv = { viewId, view, fallbackArmed: false, wired: false };
      store().set(viewId, lv);
    }
    const b = p.bounds as WebviewBoundsLike | undefined;
    const bounds: WebviewBoundsLike =
      b && Number.isFinite(b.x) && Number.isFinite(b.y) && b.width > 0 && b.height > 0
        ? b
        : { x: 0, y: 0, width: 400, height: 400 };
    lv.fallbackArmed = false;
    try {
      // attachView detaches any previous slot itself (no-op when fresh) and
      // wires the event listeners exactly once per view.
      attachView(lv, bounds, p.hidden === true);
      await lv.view.webContents.loadURL(p.url);
    } catch (err) {
      if (lv) {
        // Creation itself failed, or loadURL rejected: clean up the view.
        // `did-fail-load` may have already run the fallback path — dedupe.
        const msg = (err as Error).message || String(err);
        const alreadyFellBack = lv.fallbackArmed;
        destroyView(lv.viewId);
        logger.warn(`webview open failed: ${msg}`);
        if (!alreadyFellBack) {
          try { if (isHttpUrl(p.url)) void shell.openExternal(p.url).catch(() => {}); } catch { /* ignore */ }
          d.pushEvent({ viewId: lv.viewId, type: 'fallback', url: p.url, error: msg });
        }
        return { ok: false, error: msg, viewId: lv.viewId };
      }
      return { ok: false, error: 'attach failed' };
    }
    const wc = lv.view.webContents;
    return {
      ok: true,
      viewId: lv.viewId,
      url: wc.getURL(),
      title: wc.getTitle(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
    };
  });

  ipcMain.handle(CHANNELS.webviewBack, async (_e, params: unknown) => {
    const p = params as { viewId?: unknown } | undefined;
    if (!p || typeof p.viewId !== 'string') return { ok: false, error: 'missing viewId' };
    const lv = store().get(p.viewId);
    if (!lv || lv.view.webContents.isDestroyed()) return { ok: false, error: 'unknown view' };
    if (!lv.view.webContents.navigationHistory.canGoBack()) return { ok: true };
    lv.view.webContents.navigationHistory.goBack();
    return { ok: true };
  });

  ipcMain.handle(CHANNELS.webviewForward, async (_e, params: unknown) => {
    const p = params as { viewId?: unknown } | undefined;
    if (!p || typeof p.viewId !== 'string') return { ok: false, error: 'missing viewId' };
    const lv = store().get(p.viewId);
    if (!lv || lv.view.webContents.isDestroyed()) return { ok: false, error: 'unknown view' };
    if (!lv.view.webContents.navigationHistory.canGoForward()) return { ok: true };
    lv.view.webContents.navigationHistory.goForward();
    return { ok: true };
  });

  ipcMain.handle(CHANNELS.webviewReload, async (_e, params: unknown) => {
    const p = params as { viewId?: unknown } | undefined;
    if (!p || typeof p.viewId !== 'string') return { ok: false, error: 'missing viewId' };
    const lv = store().get(p.viewId);
    if (!lv || lv.view.webContents.isDestroyed()) return { ok: false, error: 'unknown view' };
    lv.fallbackArmed = false;
    lv.view.webContents.reload();
    return { ok: true };
  });

  ipcMain.handle(CHANNELS.webviewClose, async (event, params: unknown) => {
    if (!isTrustedSender(event)) return { ok: false, error: 'untrusted sender' };
    const p = params as { viewId?: unknown } | undefined;
    if (!p || typeof p.viewId !== 'string') return { ok: false, error: 'missing viewId' };
    destroyView(p.viewId);
    return { ok: true };
  });

  ipcMain.handle(CHANNELS.webviewBounds, async (event, params: unknown) => {
    if (!isTrustedSender(event)) return { ok: false, error: 'untrusted sender' };
    const p = params as { bounds?: unknown; hidden?: unknown } | undefined;
    const b = p?.bounds as WebviewBoundsLike | undefined;
    if (b && Number.isFinite(b.x) && Number.isFinite(b.y) && b.width >= 0 && b.height >= 0) {
      for (const lv of store().values()) {
        try {
          lv.view.setBounds({ x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) });
          if (typeof p?.hidden === 'boolean') lv.view.setVisible(!p.hidden);
        } catch {
          /* view mid-destroy */
        }
      }
    }
    return { ok: true };
  });
}

/** Drop every live view (window close / app quit). */
export function destroyAllWebviews(): void {
  if (!views) return;
  for (const id of [...views.keys()]) destroyView(id, true);
  views.clear();
  views = null;
}
