/**
 * Main <-> renderer state/request bridge for the Browser panel agent tools.
 *
 * The renderer owns the Browser tab list (local iframe tabs and external
 * WebContentsView handles). It pushes a small snapshot on every tab change so
 * main-process tools can answer `browser_tabs` and route external tabs to the
 * WebContentsView manager. Local-tab DOM access (sandboxed opaque-origin
 * iframe) is delegated back to the renderer through a bounded request/response
 * channel.
 */

import { ipcMain, type BrowserWindow } from 'electron';
import { CHANNELS } from '../ipc/channels.js';

export interface BrowserTabSnapshot {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly kind: 'local' | 'external';
  readonly viewId?: string;
  readonly active: boolean;
  readonly loading: boolean;
}

export interface BrowserBridgeRequest {
  readonly id: number;
  readonly op: string;
  readonly params?: Record<string, unknown>;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface BridgeDeps {
  readonly getWin: () => BrowserWindow | null;
}

let deps: BridgeDeps | null = null;
let latestTabs: BrowserTabSnapshot[] = [];
let seq = 0;
const pending = new Map<number, PendingRequest>();

const MAX_TABS = 16;

function str(v: unknown, max = 4096): string {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

export function sanitizeTabSnapshots(input: unknown): BrowserTabSnapshot[] {
  const raw = Array.isArray(input)
    ? input
    : input && typeof input === 'object' && Array.isArray((input as { tabs?: unknown }).tabs)
      ? (input as { tabs: unknown[] }).tabs
      : [];
  const out: BrowserTabSnapshot[] = [];
  for (const item of raw.slice(0, MAX_TABS)) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const id = str(o.id, 64);
    if (!id) continue;
    const kind = o.kind === 'local' ? 'local' : 'external';
    const viewId = str(o.viewId, 64) || undefined;
    out.push({
      id,
      name: str(o.name, 300) || id,
      url: str(o.url),
      kind,
      ...(viewId ? { viewId } : {}),
      active: o.active === true,
      loading: o.loading === true,
    });
  }
  return out;
}

function isTrustedSender(event: unknown): boolean {
  const win = deps?.getWin();
  if (!win || win.isDestroyed()) return false;
  const frame = (event as Electron.IpcMainEvent | undefined)?.senderFrame;
  return !!frame && frame === win.webContents.mainFrame;
}

export function cancelPendingBrowserRequests(reason = 'browser renderer request cancelled'): void {
  const err = new Error(reason);
  for (const [id, p] of pending) {
    clearTimeout(p.timer);
    p.reject(err);
    pending.delete(id);
  }
}

export function installBrowserBridge(d: BridgeDeps): void {
  deps = d;
  latestTabs = [];
  // Reject any requests left over from a previous install (tests / reload).
  cancelPendingBrowserRequests('browser bridge reinitialized');

  ipcMain.handle(CHANNELS.browserSyncTabs, async (event, params: unknown) => {
    if (!isTrustedSender(event)) return { ok: false, error: 'untrusted sender' };
    latestTabs = sanitizeTabSnapshots(params);
    return { ok: true };
  });

  ipcMain.on(CHANNELS.browserResponse, (event, payload: unknown) => {
    if (!isTrustedSender(event)) return;
    if (!payload || typeof payload !== 'object') return;
    const p = payload as { id?: unknown; result?: unknown; error?: unknown };
    const id = typeof p.id === 'number' ? p.id : Number(p.id);
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    if (typeof p.error === 'string' && p.error) entry.reject(new Error(p.error));
    else entry.resolve(p.result);
  });
}

export function getBrowserTabSnapshots(): readonly BrowserTabSnapshot[] {
  return latestTabs;
}

export function findBrowserTab(tabId?: string): BrowserTabSnapshot | null {
  if (tabId) return latestTabs.find((t) => t.id === tabId) ?? null;
  return latestTabs.find((t) => t.active) ?? null;
}

/** Ask the renderer to inspect/act on a local Browser iframe. */
export function requestBrowserRenderer(
  op: string,
  params: Record<string, unknown>,
  timeoutMs = 8000,
): Promise<unknown> {
  const win = deps?.getWin?.() ?? null;
  if (!win || win.isDestroyed()) return Promise.reject(new Error('browser window unavailable'));
  if (pending.size >= 200) {
    return Promise.reject(new Error('too many pending browser renderer requests'));
  }
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`browser renderer request timed out (${op})`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    try {
      win.webContents.send(CHANNELS.browserRequest, { id, op, params } satisfies BrowserBridgeRequest);
    } catch (err) {
      pending.delete(id);
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/** Apply a fresh snapshot returned by the renderer (open/activate responses). */
export function updateBrowserTabSnapshots(tabs: unknown): void {
  latestTabs = sanitizeTabSnapshots(tabs);
}

/**
 * Dispatch a real mouse input event into the app window's webContents. Used
 * for local HTML iframes: the renderer computes the iframe-relative point and
 * returns it, main replays a trusted click/move at the window coordinates so
 * the sandboxed page sees isTrusted=true mouse events and CSS :hover.
 */
export function sendNativeWindowInput(input: {
  op: 'click' | 'hover';
  x: number;
  y: number;
}): { ok: boolean; error?: string; x?: number; y?: number } {
  const win = deps?.getWin?.() ?? null;
  if (!win || win.isDestroyed()) return { ok: false, error: 'browser window unavailable' };
  if (!Number.isFinite(input.x) || !Number.isFinite(input.y)) {
    return { ok: false, error: 'invalid input coordinates' };
  }
  const wc = win.webContents;
  const zoom = typeof wc.getZoomFactor === 'function' ? wc.getZoomFactor() || 1 : 1;
  const x = Math.round(input.x * zoom);
  const y = Math.round(input.y * zoom);
  try {
    wc.sendInputEvent({ type: 'mouseMove', x, y });
    if (input.op === 'click') {
      wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
      wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true, x, y };
}

/**
 * Capture a region of the app window's webContents as a PNG. Used to
 * screenshot local HTML iframe tabs, which render inside the app window
 * (external tabs instead use the WebContentsView capture in webview-manager).
 * The clip is in DIPs; the app's viewport coords equal the window content-view
 * DIPs, and the clip is scaled by the main webContents zoom factor.
 */
export async function captureWindowRegion(
  rect?: { x: number; y: number; width: number; height: number },
): Promise<{ ok: true; png: Buffer; width: number; height: number } | { ok: false; error: string }> {
  const win = deps?.getWin?.() ?? null;
  if (!win || win.isDestroyed()) return { ok: false, error: 'browser window unavailable' };
  const wc = win.webContents;
  const zoom = typeof wc.getZoomFactor === 'function' ? wc.getZoomFactor() || 1 : 1;
  let clip: { x: number; y: number; width: number; height: number } | undefined;
  if (rect && Number.isFinite(rect.width) && Number.isFinite(rect.height) && rect.width > 0 && rect.height > 0) {
    clip = {
      x: Math.max(0, Math.round((Number.isFinite(rect.x) ? rect.x : 0) * zoom)),
      y: Math.max(0, Math.round((Number.isFinite(rect.y) ? rect.y : 0) * zoom)),
      width: Math.round(rect.width * zoom),
      height: Math.round(rect.height * zoom),
    };
  }
  try {
    const img = await wc.capturePage(clip);
    if (img.isEmpty()) return { ok: false, error: 'window capture returned an empty image' };
    const png = img.toPNG();
    const size = img.getSize();
    return { ok: true, png, width: size.width, height: size.height };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Test seam: reset snapshots/pending without installing IPC handlers. */
export function resetBrowserBridgeForTest(): void {
  latestTabs = [];
  cancelPendingBrowserRequests('browser bridge reset');
}
/** Test seam: set snapshots directly. */
export function setBrowserTabSnapshotsForTest(tabs: unknown): void {
  latestTabs = sanitizeTabSnapshots(tabs);
}
