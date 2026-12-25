/**
 * In-process `urlshot` tool — programmatic multi-state screenshots of a
 * RUNNING web app (a dev server or dashboard at http://localhost:8300, …).
 *
 * `url_screenshots` loads the URL in a headless offscreen BrowserWindow and
 * captures a PNG for a small sequence of page states: the initial load, then
 * any number of selector interactions (click / hover) or scroll positions —
 * "tab A + light theme", "tab B + dark theme", … — without touching the
 * visible Browser panel and without hand-rolled CDP/puppeteer scripts. The
 * CDP detour happened in the res-dash_v2 session precisely because no
 * built-in covered this shape: desktop_capture is physical-screen oriented,
 * and the browser_* family only ever sees the panel's visible viewport.
 *
 * Isolation (the offscreen-window pattern from src/main/render-service.ts,
 * minus its network block — a running app's own API/assets must reach the
 * page):
 *   - in-memory partition `nexus-urlshot` (no persist: prefix → no
 *     persistent cookie/storage sharing with anything else in the app);
 *   - sandbox on, context isolation on, no node integration;
 *   - every permission request refused, popup windows denied,
 *     JS-driven top-frame navigation and webview attach locked;
 *   - one FIFO-serialized window (one capture at a time, no window farm);
 *     destroyed after 60 s idle and on app quit.
 *
 * The tool is read-only by construction (it renders and saves PNGs only), so
 * it is seeded into the permission allowlist for unattended runs like the
 * render tools (src/main/render-permission-seed.ts), and the PNGs land in the
 * auto-authorized `nexus-image-*` temp dirs (src/agent/temp-image-auth.ts)
 * so read_media_file / @path needs no prompt.
 */

import { app, BrowserWindow, session, type WebContents } from 'electron';
import {
  buildClickPageExpression,
  buildHoverPageExpression,
  buildScrollPageExpression,
  normalizeClickSpec,
  normalizeHoverSpec,
} from '../shared/browser-inspect.js';
import { normalizeHttpUrl } from '../shared/browser-url.js';
import { logger } from '../shared/logger.js';
import { saveBrowserScreenshot } from './browser-tools.js';

export type UrlshotToolResult = { content: string; isError: boolean };

export const URLSHOT_TOOLS = new Set(['url_screenshots']);

export interface UrlshotToolDef {
  name: string;
  description: string;
  inputSchema: unknown;
  server: string;
}

export const URLSHOT_TOOL_DEFS: UrlshotToolDef[] = [
  {
    name: 'url_screenshots',
    description:
      'Programmatic multi-state screenshots of a RUNNING web app (a dev server or dashboard, ' +
      'e.g. http://localhost:8300): loads the URL in a headless offscreen window and captures ' +
      'one PNG per page state — the initial load, plus any sequence of selector interactions ' +
      '(click / hover) and/or scroll positions. Each PNG is written to an auto-authorized temp ' +
      'capture dir (nexus-image-*) and the result lists `captures: [{ id, path, width, height }]`; ' +
      'load them with read_media_file (or reference @path) so a vision model can actually see them. ' +
      'Use it for "screenshot every tab / every theme" style matrix captures of a live page — ' +
      'the shape that used to require hand-rolled CDP/puppeteer. Unlike browser_screenshot it does ' +
      'not need the desktop Browser panel to be open, and unlike render_inspect the URL is remote ' +
      '(the running app itself), so its own assets and API calls load normally.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description:
            'The http(s) URL of the running app (e.g. "http://localhost:8300"; bare ' +
            '"localhost:8300" is accepted and gets https://). The server must be reachable.',
        },
        width: {
          type: 'number',
          description: 'Offscreen viewport width in CSS px (default 1280, clamped 200-4000).',
        },
        height: {
          type: 'number',
          description: 'Offscreen viewport height in CSS px (default 800, clamped 200-4000).',
        },
        states: {
          type: 'array',
          description:
            'Ordered state steps (max 24). Each step runs BEFORE its capture: scroll the ' +
            'document to a position and/or interact with one selector, then a PNG of the ' +
            'resulting state is captured. Omit (or pass []) for just the initial-load capture.',
          items: {
            type: 'object',
            properties: {
              id: {
                type: 'string',
                description: 'Label for this capture in the result (defaults to state-<index>).',
              },
              selector: {
                type: 'string',
                description:
                  'CSS selector to interact with (a tab button, a theme toggle, …). ' +
                  'With action=click it is clicked; with action=hover the mouse is moved over it.',
              },
              index: {
                type: 'number',
                description: 'Which element to use when the selector matches several (default 0).',
              },
              action: {
                type: 'string',
                enum: ['click', 'hover'],
                description: 'Interaction for `selector` (default "click" when selector is set).',
              },
              scroll: {
                type: 'string',
                enum: ['top', 'bottom'],
                description: 'Document scroll position to set before the capture.',
              },
              waitMs: {
                type: 'number',
                description:
                  'Milliseconds to let handlers/re-renders settle after the interaction ' +
                  '(default 0, clamped 0-5000).',
              },
            },
          },
        },
        settleMs: {
          type: 'number',
          description:
            'Milliseconds to wait after the page load, before the first capture ' +
            '(lets the app finish its initial render). Default 500, clamped 0-15000.',
        },
        timeoutMs: {
          type: 'number',
          description:
            'Wall-clock budget for the page load. Default 30000, clamped 5000-120000.',
        },
      },
      required: ['url'],
    },
    server: 'urlshot',
  },
];

// ── Spec shapes ────────────────────────────────────────────────────────────

export interface UrlScreenshotState {
  id: string;
  selector?: string;
  index?: number;
  action: 'click' | 'hover';
  scroll?: 'top' | 'bottom';
  waitMs: number;
}

export interface UrlScreenshotSpec {
  url: string;
  width: number;
  height: number;
  states: UrlScreenshotState[];
  settleMs: number;
  timeoutMs: number;
}

export interface UrlCapture {
  id: string;
  path: string;
  width: number;
  height: number;
  /** Present when this state's interaction or capture failed (the step is skipped/recorded). */
  error?: string;
}

export interface UrlScreenshotResult {
  ok: boolean;
  error?: string;
  url?: string;
  width?: number;
  height?: number;
  captures?: UrlCapture[];
  durationMs: number;
}

// ── arg → spec coercion (exported for tests) ───────────────────────────────

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 800;
const DEFAULT_SETTLE_MS = 500;
const DEFAULT_LOAD_TIMEOUT_MS = 30_000;
const MAX_STATES = 24;

function clampNum(raw: unknown, min: number, max: number, dflt: number): number {
  return typeof raw === 'number' && Number.isFinite(raw)
    ? Math.max(min, Math.min(max, Math.round(raw)))
    : dflt;
}

/** Normalize + validate raw tool args. Throws on a structurally bad request. */
export function normalizeUrlshotArgs(raw: unknown): UrlScreenshotSpec {
  const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (typeof a.url !== 'string' || !a.url.trim()) {
    throw new Error('url is required (an http(s) URL of the running app, e.g. http://localhost:8300)');
  }
  const statesRaw = Array.isArray(a.states) ? a.states : [];
  if (statesRaw.length > MAX_STATES) {
    throw new Error(`states has ${statesRaw.length} entries; the cap is ${MAX_STATES}`);
  }
  const states: UrlScreenshotState[] = statesRaw.map((s, i) => {
    const o = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>;
    const st: UrlScreenshotState = {
      id: typeof o.id === 'string' && o.id.trim() ? o.id.trim().slice(0, 120) : `state-${i}`,
      action: o.action === 'hover' ? 'hover' : 'click',
      waitMs: clampNum(o.waitMs, 0, 5000, 0),
    };
    if (typeof o.selector === 'string' && o.selector.trim()) st.selector = o.selector.trim().slice(0, 1000);
    if (o.scroll === 'top' || o.scroll === 'bottom') st.scroll = o.scroll;
    if (typeof o.index === 'number' && Number.isFinite(o.index)) st.index = clampNum(o.index, 0, 50, 0);
    if (!st.selector && !st.scroll) {
      // A step with no interaction and no scroll is just "capture the current state"
      // (useful after the previous step's settle) — keep it, nothing to reject.
    }
    return st;
  });
  return {
    url: a.url,
    width: clampNum(a.width, 200, 4000, DEFAULT_WIDTH),
    height: clampNum(a.height, 200, 4000, DEFAULT_HEIGHT),
    states,
    settleMs: clampNum(a.settleMs, 0, 15000, DEFAULT_SETTLE_MS),
    timeoutMs: clampNum(a.timeoutMs, 5000, 120_000, DEFAULT_LOAD_TIMEOUT_MS),
  };
}

// ── Service (offscreen window, FIFO) ───────────────────────────────────────

const PARTITION = 'nexus-urlshot'; // no persist: prefix → in-memory
const IDLE_DESTROY_MS = 60_000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Race a promise against a wall-clock timeout; the winner decides. */
function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T | { error: string }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<{ error: string }>((resolve) => {
    timer = setTimeout(() => resolve({ error: message }), ms);
    timer.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

interface PageEval {
  ok: boolean;
  error?: string;
}

async function evalIn(wc: WebContents, expression: string): Promise<PageEval> {
  try {
    const out = (await wc.executeJavaScript(expression, true)) as
      | { ok?: unknown; error?: unknown }
      | null;
    if (out && typeof out === 'object' && out.ok === false) {
      return { ok: false, error: typeof out.error === 'string' ? out.error : 'page step failed' };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

class UrlScreenshotServiceImpl {
  private win: BrowserWindow | null = null;
  private hardened = false;
  private idleTimer: NodeJS.Timeout | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  /** FIFO: one multi-state capture at a time on the single window. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  capture(spec: UrlScreenshotSpec): Promise<UrlScreenshotResult> {
    return this.enqueue(() => this.captureInner(spec));
  }

  private async ensureWindow(width: number, height: number): Promise<BrowserWindow> {
    if (this.win && !this.win.isDestroyed()) {
      this.win.setSize(width, height);
      return this.win;
    }
    if (!this.hardened) {
      const ses = session.fromPartition(PARTITION);
      ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      this.hardened = true;
    }
    const win = new BrowserWindow({
      show: false,
      width,
      height,
      backgroundColor: '#ffffff',
      webPreferences: {
        offscreen: true,
        partition: PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    const wc = win.webContents;
    // Lock what the loaded app may do to the window: JS top-frame navigation
    // (location.href / link clicks), popups, and webview attach are denied.
    // HTTP redirects do not fire will-navigate, so dev-server redirects work.
    wc.on('will-navigate', (e) => e.preventDefault());
    wc.on('will-attach-webview', (e) => e.preventDefault());
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('render-process-gone', (_e, details) => {
      logger.warn(`[urlshot] render process gone: ${details.reason}`);
    });
    this.win = win;
    return win;
  }

  private async captureInner(spec: UrlScreenshotSpec): Promise<UrlScreenshotResult> {
    const t0 = Date.now();
    const fail = (error: string): UrlScreenshotResult => ({ ok: false, error, durationMs: Date.now() - t0 });

    const url = normalizeHttpUrl(spec.url);
    if (!url) {
      return fail('url must be an http:// or https:// URL (bare "host:port/path" is accepted); ' +
        'file: and foreign schemes are not');
    }

    let win: BrowserWindow;
    try {
      win = await this.ensureWindow(spec.width, spec.height);
    } catch (e) {
      return fail(`offscreen window unavailable: ${e instanceof Error ? e.message : String(e)}`);
    }
    const wc = win.webContents;

    let load: string | null = null;
    try {
      const raced = await withTimeout(
        wc.loadURL(url).then(() => null as null | { error: string }),
        spec.timeoutMs,
        `page load timed out after ${spec.timeoutMs} ms — is the server running and reachable?`,
      );
      if (raced !== null) load = raced.error;
    } catch (e) {
      load = e instanceof Error ? e.message : String(e);
    }
    if (load) {
      // A failed load may have left the window in a bad state; start clean.
      this.destroyWindow();
      return fail(`load failed: ${load}`);
    }

    if (spec.settleMs > 0) await sleep(spec.settleMs);

    const captures: UrlCapture[] = [];
    for (const st of spec.states) {
      const entry: UrlCapture = { id: st.id, path: '', width: 0, height: 0 };
      // Run this state's steps in order: scroll, then the selector interaction.
      if (st.scroll) {
        const sc = await evalIn(wc, buildScrollPageExpression({ direction: st.scroll, waitMs: 0 }));
        if (!sc.ok) entry.error = sc.error;
      }
      if (st.selector) {
        const normalized =
          st.action === 'hover'
            ? normalizeHoverSpec({ selector: st.selector, index: st.index, waitMs: st.waitMs })
            : normalizeClickSpec({ selector: st.selector, index: st.index, waitMs: st.waitMs });
        if (!normalized) {
          entry.error = `invalid selector "${st.selector}"`;
        } else {
          const expr =
            st.action === 'hover' ? buildHoverPageExpression(normalized) : buildClickPageExpression(normalized);
          const act = await evalIn(wc, expr);
          if (!act.ok) entry.error = act.error;
        }
      }
      // A failed interaction still gets captured below — the PNG shows WHERE
      // the state stopped, which is the useful artifact — and the next state
      // is attempted regardless (states are independent steps, not a pipeline).
      if (!entry.error && st.waitMs > 0) {
        await sleep(st.waitMs);
      }
      try {
        const img = await wc.capturePage();
        if (img.isEmpty()) {
          entry.error = entry.error ? `${entry.error}; capture also failed (empty image)` : 'capture returned an empty image (page not painted yet?)';
        } else {
          entry.path = saveBrowserScreenshot(img.toPNG());
          const size = img.getSize();
          entry.width = size.width;
          entry.height = size.height;
        }
      } catch (e) {
        entry.error = entry.error
          ? `${entry.error}; capture also failed: ${e instanceof Error ? e.message : String(e)}`
          : `capture failed: ${e instanceof Error ? e.message : String(e)}`;
      }
      captures.push(entry);
    }

    this.armIdleDestroy();
    return {
      ok: true,
      url,
      width: spec.width,
      height: spec.height,
      captures,
      durationMs: Date.now() - t0,
    };
  }

  private armIdleDestroy(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.destroyWindow();
    }, IDLE_DESTROY_MS);
    this.idleTimer.unref?.();
  }

  /** Close the offscreen window (idle / load failure / quit). */
  destroyWindow(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.win && !this.win.isDestroyed()) this.win.close();
    this.win = null;
  }

  /** App-quit hook (idempotent; registered at module scope below). */
  shutdown(): void {
    this.destroyWindow();
  }
}

export const urlScreenshotService = new UrlScreenshotServiceImpl();

// Module-scope registration: the mcp-hub import chain pulls this in at boot,
// so the hook arms exactly once per process.
app.on('will-quit', () => urlScreenshotService.shutdown());

// ── model-facing result shaping + dispatch ─────────────────────────────────

function contentFor(r: UrlScreenshotResult): string {
  if (!r.ok) return JSON.stringify({ ok: false, error: r.error });
  return JSON.stringify({
    ok: true,
    url: r.url,
    width: r.width,
    height: r.height,
    captures: r.captures,
    durationMs: r.durationMs,
    note:
      'Each capture was written to an auto-authorized temp dir (nexus-image-*). ' +
      'Load the PNGs with read_media_file — or reference them as @<path> — so a ' +
      'vision-capable model can actually see them.',
  });
}

export async function callUrlshotTool(name: string, args: unknown): Promise<UrlshotToolResult> {
  if (!URLSHOT_TOOLS.has(name)) {
    return { content: `Unknown urlshot tool: ${name}`, isError: true };
  }
  try {
    const spec = normalizeUrlshotArgs(args);
    const r = await urlScreenshotService.capture(spec);
    return { content: contentFor(r), isError: !r.ok };
  } catch (e) {
    return {
      content: JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }),
      isError: true,
    };
  }
}
