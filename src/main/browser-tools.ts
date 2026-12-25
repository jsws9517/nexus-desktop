/**
 * In-process `browser` MCP tool family — the agent-facing surface of the
 * desktop Browser panel (right sidebar).
 *
 * Tools:
 *   browser_tabs     list the open Browser tabs (active tab marked)
 *   browser_open     open a local HTML file or http(s) URL in the Browser panel
 *   browser_inspect  read the active/selected tab's title, URL, readyState,
 *                    body text/HTML, scroll state and computed CSS
 *   browser_click    click an element (native trusted mouse on external pages
 *                    and visible local tabs; JS click fallback)
 *   browser_hover    move the mouse over an element (CSS :hover on external
 *                    pages / visible local tabs; synthetic events fallback)
 *   browser_scroll   scroll the page or an element into view
 *   browser_screenshot capture a PNG of a tab (external WebContentsView or the
 *                    app-window panel region for local iframes) saved to an
 *                    auto-authorized temp dir for vision models
 *
 * External http(s) tabs are inspected/clicked in their WebContentsView
 * (src/main/webview-manager.ts). Local HTML tabs are opaque-origin sandboxed
 * iframes, so they run the same DOM helper injected by the preview protocol
 * and are queried through the renderer bridge (src/main/browser-bridge.ts).
 *
 * Address/URL vs local-path routing is shared with the renderer address bar
 * via src/shared/browser-url.ts so the two sides never drift apart.
 */

import {
  normalizeClickSpec,
  normalizeHoverSpec,
  normalizeInspectSpec,
  normalizeScrollSpec,
  normalizeWaitOptions,
  runSelectorWait,
  type LocateSample,
  type BrowserClickSpec,
  type BrowserHoverSpec,
  type BrowserInspectSpec,
  type BrowserScrollSpec,
  type BrowserWaitOptions,
} from '../shared/browser-inspect.js';
import {
  isHtmlPath,
  normalizeAddress,
  normalizeHttpUrl,
  normalizeLocalPath,
} from '../shared/browser-url.js';
import {
  findBrowserTab,
  getBrowserTabSnapshots,
  requestBrowserRenderer,
  sendNativeWindowInput,
  updateBrowserTabSnapshots,
  captureWindowRegion,
  type BrowserTabSnapshot,
} from './browser-bridge.js';
import { tmpdir } from 'node:os';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { stitchVerticalPngs } from './png-stitch.js';

export { isHtmlPath, normalizeHttpUrl, normalizeLocalPath } from '../shared/browser-url.js';

export type BrowserToolResult = { content: string; isError: boolean };

export const BROWSER_TOOLS = new Set([
  'browser_tabs',
  'browser_open',
  'browser_inspect',
  'browser_click',
  'browser_hover',
  'browser_scroll',
  'browser_screenshot',
]);

export interface BrowserToolDef {
  name: string;
  description: string;
  inputSchema: unknown;
  server: string;
}

const TAB_ID_DESC =
  'Optional Browser panel tab id from browser_tabs. Omit to target the currently active tab.';

const WAIT_DESC = {
  waitForSelector: {
    type: 'string',
    description:
      'Optional CSS selector to wait for (until an element matches it, is visible and — for click/hover — not covered) before acting. Omit to act immediately. Bounded by timeoutMs.',
  },
  timeoutMs: {
    type: 'number',
    description: 'Upper bound in milliseconds for waitForSelector (100-30000, default 5000).',
  },
};

export const BROWSER_TOOL_DEFS: BrowserToolDef[] = [
  {
    name: 'browser_tabs',
    description:
      'List the tabs open in the desktop Browser panel (right sidebar), including each tab id, title, URL, kind (local HTML file or external website), and which tab is active. ' +
      'Call this before browser_inspect/browser_click when you need to pick a specific tab; browser_inspect/click/hover/scroll default to the active tab.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    server: 'browser',
  },
  {
    name: 'browser_open',
    description:
      'Open a local HTML file or an http(s) URL in the desktop Browser panel (right sidebar). ' +
      'Switches the right sidebar to the Browser tab, makes the opened page the active tab, and waits for it to finish loading (default up to 10s) so a following browser_inspect sees the rendered page. ' +
      'Use this to open an HTML prototype/file you created or a website you want to inspect, then call browser_inspect / browser_click / browser_scroll to explore it. ' +
      'Local files must be absolute paths (a file:// URL is also accepted) inside a preview-allowed root (e.g. the project working directory or a user-attached folder). ' +
      'If a local file cannot be opened the error carries a `code` saying why: EFILE_NOT_FOUND (file not found), EOUTSIDE_ROOT (outside the preview-allowed roots), EUNSUPPORTED_TYPE (non-previewable type), EUNSAFE_EXT (blocked executable extension), E_TOO_LARGE (exceeds the size cap), or EOPEN_FAILED (other). ' +
      'URLs must be http/https (bare domains like "example.com" are prefixed with https://).',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Absolute path (or file:// URL) of a local HTML file to open in the Browser panel.',
        },
        url: {
          type: 'string',
          description: 'http(s) URL to open in the Browser panel (bare domain allowed, e.g. "example.com").',
        },
        timeoutMs: {
          type: 'number',
          description: 'How long to wait for the page to finish loading, in milliseconds (1000-20000, default 10000).',
        },
      },
    },
    server: 'browser',
  },
  {
    name: 'browser_inspect',
    description:
      'Inspect the live DOM/CSS of a tab in the desktop Browser panel (defaults to the active tab). ' +
      'Returns page title/URL/readyState, viewport size, scroll position, body text, optional body HTML, the computed style summary of <body>, and when `selector` is given, up to maxElements matches with their tag/id/classes/rect, text, computed CSS (layout, colors, typography, flex/grid, borders, overflow, etc.) and optional outerHTML. ' +
      'Use it to see exactly how a rendered page or local HTML prototype looks in the Browser tab and to produce concrete UI/CSS improvement suggestions without guessing. ' +
      'Works for both external websites and local HTML files opened in the Browser tab. ' +
      'Pass waitForSelector to wait for an element to appear before reading.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: TAB_ID_DESC },
        selector: {
          type: 'string',
          description:
            'Optional CSS selector to inspect (e.g. "header", ".hero button", "#app > main"). Omit to get the body summary only.',
        },
        includeHtml: {
          type: 'boolean',
          description: 'Include body innerHTML (and matched elements outerHTML). Default false; truncated by maxChars.',
        },
        includeText: {
          type: 'boolean',
          description: 'Include body visible text. Default true.',
        },
        maxChars: {
          type: 'number',
          description: 'Character cap for body text/HTML per field (500-30000, default 6000).',
        },
        maxElements: {
          type: 'number',
          description: 'Maximum selector matches to describe (1-20, default 5).',
        },
        waitMs: {
          type: 'number',
          description: 'Delay before reading, in milliseconds (0-5000, default 0) to let async rendering settle.',
        },
        ...WAIT_DESC,
      },
    },
    server: 'browser',
  },
  {
    name: 'browser_click',
    description:
      'Click an element matching a CSS selector in the desktop Browser panel tab (defaults to the active tab). ' +
      'Scrolls the element into view, then performs a real trusted mouse click (mouseMove + mouseDown + mouseUp) so SPA handlers, links, toggles and page-internal tabs respond like a human click. ' +
      'For local HTML iframes the renderer attempts the same trusted click through the app window when the iframe is visible, and falls back to a DOM click otherwise. ' +
      'Optionally waits (waitForSelector) for an element before acting, and waits briefly (waitMs, default 250ms) after clicking so handlers/re-renders settle; the result includes the post-action page state (url/title/readyState/scroll). ' +
      'Call browser_inspect afterwards to verify the resulting DOM/CSS.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: TAB_ID_DESC },
        selector: { type: 'string', description: 'CSS selector of the element to click.' },
        index: {
          type: 'number',
          description: 'Zero-based index among selector matches (default 0).',
        },
        waitMs: {
          type: 'number',
          description: 'Delay after clicking before returning, in milliseconds (0-5000, default 250).',
        },
        ...WAIT_DESC,
      },
      required: ['selector'],
    },
    server: 'browser',
  },
  {
    name: 'browser_hover',
    description:
      'Move the mouse over an element matching a CSS selector in the desktop Browser panel tab (defaults to the active tab). ' +
      'External pages and visible local HTML iframes receive a real mouseMove (so CSS :hover styles apply); hidden local tabs fall back to synthetic mouseover/mousemove events. ' +
      'Optionally waits (waitForSelector) before acting and waits briefly (waitMs, default 120ms) afterwards. Use it to inspect hover-revealed menus, tooltips or :hover CSS states with browser_inspect afterwards.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: TAB_ID_DESC },
        selector: { type: 'string', description: 'CSS selector of the element to hover.' },
        index: {
          type: 'number',
          description: 'Zero-based index among selector matches (default 0).',
        },
        waitMs: {
          type: 'number',
          description: 'Delay after hovering before returning, in milliseconds (0-5000, default 120).',
        },
        ...WAIT_DESC,
      },
      required: ['selector'],
    },
    server: 'browser',
  },
  {
    name: 'browser_scroll',
    description:
      'Scroll the page in the desktop Browser panel tab (defaults to the active tab). ' +
      'Provide `selector` to scroll that element into view — and, if it is a scrollable container, scroll its contents by `direction`/`amount` — or omit it and use `direction` ("down"/"up" by `amount` pixels, or "top"/"bottom" for whole-page jumps). ' +
      'Optionally waits (waitForSelector) for an element before scrolling. Returns the resulting scroll position and page state so you can inspect content below the fold.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: TAB_ID_DESC },
        selector: { type: 'string', description: 'Optional CSS selector to scroll into view (overrides direction).' },
        direction: {
          type: 'string',
          enum: ['up', 'down', 'top', 'bottom'],
          description: 'Scroll direction when selector is omitted (default "down").',
        },
        amount: {
          type: 'number',
          description: 'Pixels to scroll for direction up/down (1-20000, default 600).',
        },
        waitMs: {
          type: 'number',
          description: 'Delay after scrolling before returning, in milliseconds (0-5000, default 100).',
        },
        ...WAIT_DESC,
      },
    },
    server: 'browser',
  },
  {
    name: 'browser_screenshot',
    description:
      'Capture a PNG screenshot of a tab in the desktop Browser panel (defaults to the active tab). ' +
      'External website tabs are captured from their WebContentsView; local HTML tabs are captured from the app-window region where the sandboxed iframe renders. ' +
      'By default it captures the currently visible region only; pass fullPage: true to capture the ENTIRE scrollable document — the page is scrolled in viewport steps, each frame is captured, and the frames are stitched into one tall PNG (up to 64 viewport frames; pages that keep overflow in an inner scroll container fall back to a single viewport). ' +
      'The PNG is written to an auto-authorized temp capture dir (nexus-image-*) and the result carries its absolute `path` plus pixel `width`/`height` (and `frames` for full-page captures). ' +
      'Load the image with read_media_file — or reference it as @path — so a vision-capable model can actually see it. ' +
      'Use it to visually verify a page or HTML prototype after browser_open / browser_click / browser_scroll.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: TAB_ID_DESC },
        fullPage: {
          type: 'boolean',
          description:
            'Capture the entire scrollable document, not just the visible viewport. ' +
            'The page is scrolled in viewport steps and the frames are stitched into one tall PNG. ' +
            'Only document-level scrolling is captured; inner scroll containers fall back to a single viewport. ' +
            'Capped at 64 viewport frames.',
        },
        settleMs: {
          type: 'number',
          description:
            'Milliseconds to wait after each full-page scroll step before capturing the frame ' +
            '(lets lazy-loaded content paint). Default 300, clamped to 0-15000. Only used with fullPage.',
        },
      },
    },
    server: 'browser',
  },
];

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Decide whether browser_open opens a local file or an external URL. */
export function normalizeOpenTarget(args: Record<string, unknown>): {
  ok: boolean;
  kind?: 'local' | 'external';
  target?: string;
  error?: string;
} {
  const rawPath =
    typeof args.path === 'string' && args.path.trim()
      ? args.path
      : typeof args.file === 'string' && args.file.trim()
        ? args.file
        : '';
  const rawUrl = typeof args.url === 'string' && args.url.trim() ? args.url : '';
  if (rawPath && rawUrl) return { ok: false, error: 'provide only one of path or url' };
  if (rawPath) {
    const p = normalizeLocalPath(rawPath);
    if (!p) {
      return {
        ok: false,
        error: 'path must be an absolute local file path (or file:// URL) — relative paths are not supported',
      };
    }
    if (!isHtmlPath(p)) {
      return { ok: false, error: 'path must point to an HTML file (.html/.htm/.xhtml)' };
    }
    return { ok: true, kind: 'local', target: p };
  }
  if (rawUrl) {
    const u = normalizeHttpUrl(rawUrl);
    if (!u) return { ok: false, error: 'url must be an http:// or https:// URL (bare domains are allowed)' };
    return { ok: true, kind: 'external', target: u };
  }
  // Convenience alias: `target` auto-detects URL vs local path.
  const rawTarget = typeof args.target === 'string' ? args.target.trim() : '';
  if (!rawTarget) return { ok: false, error: 'path or url is required for browser_open' };
  const addr = normalizeAddress(rawTarget);
  if (addr?.kind === 'url') {
    return { ok: true, kind: 'external', target: addr.target };
  }
  if (addr?.kind === 'local') {
    const p = normalizeLocalPath(addr.target);
    if (p && isHtmlPath(p)) return { ok: true, kind: 'local', target: p };
  }
  return { ok: false, error: 'target must be an http(s) URL or an absolute local HTML file path' };
}

function publicTab(t: BrowserTabSnapshot): Record<string, unknown> {
  return {
    id: t.id,
    title: t.name,
    url: t.url,
    kind: t.kind,
    active: t.active,
    loading: t.loading,
  };
}

function noTabResult(tabId?: string): BrowserToolResult {
  const tabs = getBrowserTabSnapshots();
  const note = tabs.length === 0
    ? 'No tabs are open in the Browser panel. Call browser_open with a local HTML path or URL first.'
    : tabId
      ? `No Browser tab with id "${tabId}". Use browser_tabs to list open tabs.`
      : 'No active Browser tab. Call browser_open first or pass tabId from browser_tabs.';
  return {
    content: JSON.stringify({ ok: false, error: note, tabs: tabs.map(publicTab) }),
    isError: true,
  };
}

interface Envelope {
  ok?: boolean;
  data?: unknown;
  error?: string;
  /** Optional machine-usable code (e.g. a PreviewOpenCode for local opens). */
  code?: string;
}

type PanelOp = 'inspect' | 'click' | 'hover' | 'scroll';

type LocateData = Record<string, unknown> & {
  visible?: unknown;
  hitTest?: unknown;
};

async function locateInTab(
  tab: BrowserTabSnapshot,
  selector: string,
  index: number,
  timeoutMs: number,
): Promise<{ ok: boolean; data?: LocateData; error?: string }> {
  if (tab.kind === 'external') {
    if (!tab.viewId) return { ok: false, error: 'Browser tab has no live webview (still opening or closed).' };
    const wv = await import('./webview-manager.js');
    const raw = await wv.locateWebviewRaw(tab.viewId, { selector, index });
    if (!raw.ok) return { ok: false, error: raw.error || 'locate failed' };
    const data = (raw.data && typeof raw.data === 'object' ? raw.data : {}) as LocateData;
    return { ok: true, data };
  }
  try {
    const raw = await requestBrowserRenderer(
      'locate',
      { tabId: tab.id, spec: { selector, index } },
      Math.min(8000, timeoutMs + 2000),
    );
    const res = (raw && typeof raw === 'object' ? raw : {}) as Envelope;
    if (!res.ok) return { ok: false, error: res.error || 'locate failed' };
    const data = (res.data && typeof res.data === 'object' ? res.data : {}) as LocateData;
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: errMsg(err) };
  }
}

/** Poll until `selector` matches a visible (and, for click/hover, un-covered)
 *  element; bound by `timeoutMs`. Delegates to the shared `runSelectorWait`
 *  loop so the "not found / hidden / covered" classification lives in one
 *  place (shared/browser-inspect.ts) and is reusable beyond this tool. */
async function waitForSelectorInTab(
  tab: BrowserTabSnapshot,
  selector: string,
  timeoutMs: number,
  requireClickable: boolean,
): Promise<{ ok: boolean; error?: string; waitedMs: number }> {
  const probe = async (sel: string, idx: number, tms: number): Promise<LocateSample> => {
    const loc = await locateInTab(tab, sel, idx, tms);
    return { ok: loc.ok, data: loc.data, error: loc.error };
  };
  const out = await runSelectorWait({ selector, timeoutMs, requireClickable, probe });
  return { ok: out.ok, error: out.error, waitedMs: out.waitedMs };
}

/** Read the live page state (url/title/readyState/scroll) of a tab. */
async function fetchTabState(tab: BrowserTabSnapshot): Promise<Record<string, unknown> | null> {
  if (tab.kind === 'external') {
    if (!tab.viewId) return null;
    try {
      const wv = await import('./webview-manager.js');
      const res = await wv.stateWebview(tab.viewId);
      return res.ok && res.data && typeof res.data === 'object'
        ? (res.data as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  try {
    const raw = await requestBrowserRenderer('state', { tabId: tab.id }, 2000);
    const res = (raw && typeof raw === 'object' ? raw : {}) as Envelope;
    return res.ok && res.data && typeof res.data === 'object'
      ? (res.data as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** After a click that may navigate, poll state until the new document is
 *  ready (or the settle window elapses). No-op when the URL did not change. */
async function settleNavigation(
  tab: BrowserTabSnapshot,
  beforeUrl: string,
  timeoutMs: number,
): Promise<Record<string, unknown> | null> {
  let state = await fetchTabState(tab);
  if (!state) return state;
  const stateUrl = typeof state.url === 'string' ? state.url : '';
  const navigated = !!beforeUrl && !!stateUrl && stateUrl !== beforeUrl;
  if (!navigated || state.readyState === 'complete') return state;
  const deadline = Date.now() + Math.min(timeoutMs, 5000);
  while (Date.now() < deadline) {
    await sleep(80);
    state = await fetchTabState(tab);
    if (!state) break;
    if (state.readyState === 'complete') break;
  }
  return state;
}

/** Write a captured PNG to a fresh temp capture dir (`nexus-image-*` under
 *  tmpdir). Those dirs are auto-allowed on the read side (guardPath in
 *  src/tools/filesystem.ts, via src/agent/temp-image-auth.ts), so
 *  `read_media_file` loads them back without a path prompt in any
 *  permission mode — the generate→read-back chain works unattended. */
export function saveBrowserScreenshot(png: Buffer): string {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-image-'));
  const path = join(dir, `browser-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}.png`);
  writeFileSync(path, png);
  return path;
}

/** The panel rect where a local iframe tab renders (the clip for region
 *  captures). Undefined when the renderer bridge cannot report it, in which
 *  case the caller captures the whole window instead. */
async function getLocalCaptureRect(
  tab: BrowserTabSnapshot,
): Promise<{ x: number; y: number; width: number; height: number } | undefined> {
  try {
    const raw = await requestBrowserRenderer('captureRect', { tabId: tab.id }, 4000);
    const rd = (raw && typeof raw === 'object' ? raw : {}) as Envelope;
    const data = (rd.data && typeof rd.data === 'object' ? rd.data : {}) as {
      x?: number;
      y?: number;
      width?: number;
      height?: number;
    };
    const w = typeof data.width === 'number' ? data.width : NaN;
    const h = typeof data.height === 'number' ? data.height : NaN;
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return {
        x: typeof data.x === 'number' ? data.x : 0,
        y: typeof data.y === 'number' ? data.y : 0,
        width: w,
        height: h,
      };
    }
  } catch {
    /* renderer bridge unavailable → whole-window capture */
  }
  return undefined;
}

/**
 * Full-page capture for a LOCAL iframe tab: the page reports its document
 * overflow through the renderer's `state` op, the iframe is scrolled in
 * viewport steps through the `scroll` op, each step is clipped out of the
 * app window (same clip as the viewport capture), and the frames are
 * stitched with a 2-device-px seam overlap (the window-region path scales
 * DIPs to device pixels and can round ±1px between frames).
 *
 * `kind: 'viewport'` means "use the ordinary single-viewport capture": no
 * document overflow (the viewport IS the whole page), no usable state, or no
 * panel rect. The 64-frame cap is a hard error.
 */
async function captureLocalFullPage(
  tab: BrowserTabSnapshot,
  settleMs: number,
): Promise<
  | { kind: 'stitched'; png: Buffer; width: number; height: number; frames: number }
  | { kind: 'viewport' }
  | { kind: 'error'; error: string }
> {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  let sd: { y: number; viewportHeight: number; maxY: number };
  try {
    const raw = await requestBrowserRenderer('state', { tabId: tab.id }, 4000);
    const res = (raw && typeof raw === 'object' ? raw : {}) as Envelope;
    const d = (res.data && typeof res.data === 'object' ? res.data : {}) as {
      scroll?: Record<string, unknown>;
    };
    sd = {
      y: Number(d.scroll?.y) || 0,
      viewportHeight: Number(d.scroll?.viewportHeight),
      maxY: Number(d.scroll?.maxY),
    };
  } catch {
    return { kind: 'viewport' };
  }
  if (!Number.isFinite(sd.maxY) || sd.maxY <= 0 || !Number.isFinite(sd.viewportHeight) || sd.viewportHeight <= 0) {
    return { kind: 'viewport' };
  }
  const capRect = await getLocalCaptureRect(tab);
  if (!capRect) return { kind: 'viewport' };

  const step = Math.min(sd.viewportHeight, sd.maxY);
  const frameCount = Math.ceil(sd.maxY / step);
  if (frameCount > 64) {
    return {
      kind: 'error',
      error: `page is too tall to capture in full (${frameCount} viewport frames > 64 cap); capture a region instead`,
    };
  }

  const initialY = sd.y;
  const restoreScroll = async (): Promise<void> => {
    try {
      await requestBrowserRenderer('scroll', { tabId: tab.id, spec: { direction: 'top', waitMs: 0 } }, 4000);
      if (initialY > 0) {
        await requestBrowserRenderer(
          'scroll',
          { tabId: tab.id, spec: { direction: 'down', amount: initialY, waitMs: 0 } },
          4000,
        );
      }
    } catch {
      /* best-effort restore */
    }
  };

  const doScroll = (direction: 'top' | 'down', amount?: number): Promise<unknown> =>
    requestBrowserRenderer(
      'scroll',
      { tabId: tab.id, spec: { direction, ...(amount !== undefined ? { amount } : {}), waitMs: 0 } },
      4000,
    ).catch(() => undefined);

  await doScroll('top');
  const frames: Buffer[] = [];
  let curY = 0;
  for (let i = 0; i < frameCount; i++) {
    if (i > 0) {
      const target = Math.min(curY + step, sd.maxY);
      await doScroll('down', target - curY);
      curY = target;
      if (settleMs > 0) await sleep(settleMs);
    }
    const cap = await captureWindowRegion(capRect);
    if (!cap.ok || !cap.png) {
      await restoreScroll();
      return { kind: 'error', error: cap.ok ? 'window capture failed' : cap.error };
    }
    frames.push(cap.png);
  }
  await restoreScroll();

  const stitched = stitchVerticalPngs(frames, { overlapPx: 2 });
  if (!stitched.ok) return { kind: 'error', error: stitched.error };
  return { kind: 'stitched', png: stitched.png, width: stitched.width, height: stitched.height, frames: frameCount };
}

/** Capture a Browser tab to a PNG on disk. External tabs use the
 *  WebContentsView capture; local iframe tabs are clipped out of the app
 *  window capture at the renderer-reported panel rect. `fullPage` stitches
 *  the whole scrollable document (external: WebContentsView frames; local:
 *  window-region frames) — see captureWebviewFullPage / captureLocalFullPage. */
async function captureTabScreenshot(
  tab: BrowserTabSnapshot,
  opts: { fullPage?: boolean; settleMs?: number } = {},
): Promise<
  | { ok: true; path: string; width: number; height: number; source: string; frames?: number }
  | { ok: false; error: string }
> {
  const settleMs = Math.max(0, Math.min(15000, Math.round(opts.settleMs ?? 300)));
  if (tab.kind === 'external') {
    if (!tab.viewId) {
      return { ok: false, error: 'Browser tab has no live webview (still opening or closed).' };
    }
    const wv = await import('./webview-manager.js');
    if (opts.fullPage) {
      const cap = await wv.captureWebviewFullPage(tab.viewId, { settleMs });
      if (!cap.ok || !cap.png) return { ok: false, error: cap.ok ? 'webview full-page capture failed' : cap.error };
      const path = saveBrowserScreenshot(cap.png);
      return {
        ok: true,
        path,
        width: cap.width,
        height: cap.height,
        source: cap.single ? 'webview' : 'webview-fullpage',
        frames: cap.frames,
      };
    }
    const cap = await wv.captureWebview(tab.viewId);
    if (!cap.ok || !cap.png) return { ok: false, error: cap.error || 'webview capture failed' };
    const path = saveBrowserScreenshot(cap.png);
    return { ok: true, path, width: cap.width ?? 0, height: cap.height ?? 0, source: 'webview' };
  }
  // Local tabs: full-page = scroll the iframe in viewport steps, capture the
  // panel region per step, stitch.
  if (opts.fullPage) {
    const fp = await captureLocalFullPage(tab, settleMs);
    if (fp.kind === 'error') return { ok: false, error: fp.error };
    if (fp.kind === 'stitched') {
      const path = saveBrowserScreenshot(fp.png);
      return {
        ok: true,
        path,
        width: fp.width,
        height: fp.height,
        source: 'window-capture-fullpage',
        frames: fp.frames,
      };
    }
    // 'viewport': no overflow / no usable geometry — fall through to the
    // single-region capture below, which IS the whole page in that case.
  }
  // Local: ask the renderer for the panel/iframe rect, then capture that region
  // of the app window. (External WebContentsViews are hidden while a local tab
  // is active, so the clip lands exactly on the page.)
  const capRect = await getLocalCaptureRect(tab);
  const cap = await captureWindowRegion(capRect);
  if (!cap.ok || !cap.png) {
    return { ok: false, error: cap.ok ? 'window capture failed' : cap.error || 'window capture failed' };
  }
  const path = saveBrowserScreenshot(cap.png);
  return { ok: true, path, width: cap.width, height: cap.height, source: 'window-capture' };
}

async function callInTab(
  args: Record<string, unknown>,
  op: PanelOp,
  spec: BrowserInspectSpec | BrowserClickSpec | BrowserHoverSpec | BrowserScrollSpec,
): Promise<{ result: BrowserToolResult }> {
  const tabId = typeof args.tabId === 'string' && args.tabId.trim() ? args.tabId.trim() : undefined;
  let tab = findBrowserTab(tabId);
  if (!tab) return { result: noTabResult(tabId) };
  const wait: BrowserWaitOptions = normalizeWaitOptions(args);

  // Best-effort: surface the target tab in the Browser panel before acting so
  // the user can watch the interaction and native mouse coordinates are valid.
  try {
    const rawAct = await requestBrowserRenderer('activate', { tabId: tab.id }, 4000);
    const act = (rawAct && typeof rawAct === 'object' ? rawAct : {}) as Envelope;
    const actData = (act.data && typeof act.data === 'object' ? act.data : {}) as { tabs?: unknown };
    if (Array.isArray(actData.tabs)) updateBrowserTabSnapshots(actData.tabs);
  } catch { /* renderer bridge unavailable (headless tests / window closing) */ }
  tab = findBrowserTab(tab.id) ?? tab;

  // Optional wait-for-selector before the action.
  let waitInfo: { selector: string; waitedMs: number } | undefined;
  if (wait.waitForSelector) {
    const requireClickable = op === 'click' || op === 'hover';
    const wr = await waitForSelectorInTab(tab, wait.waitForSelector, wait.timeoutMs, requireClickable);
    if (!wr.ok) {
      return {
        result: {
          content: JSON.stringify({
            ok: false,
            tab: publicTab(tab),
            waitForSelector: wait.waitForSelector,
            error: wr.error,
          }),
          isError: true,
        },
      };
    }
    waitInfo = { selector: wait.waitForSelector, waitedMs: wr.waitedMs };
  }

  let res: Envelope;
  if (tab.kind === 'external') {
    if (!tab.viewId) {
      return {
        result: {
          content: JSON.stringify({ ok: false, error: 'Browser tab has no live webview (still opening or closed).' }),
          isError: true,
        },
      };
    }
    // Lazy import: webview-manager pulls Electron's WebContentsView, which keeps
    // mcp-hub importable in headless tests that only stub ipcMain.
    const wv = await import('./webview-manager.js');
    if (op === 'inspect') res = await wv.inspectWebview(tab.viewId, spec as BrowserInspectSpec);
    else if (op === 'click') res = await wv.clickWebview(tab.viewId, spec as BrowserClickSpec);
    else if (op === 'hover') res = await wv.hoverWebview(tab.viewId, spec as BrowserHoverSpec);
    else res = await wv.scrollWebview(tab.viewId, spec as BrowserScrollSpec);
  } else {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tab.id)) {
      return {
        result: { content: JSON.stringify({ ok: false, error: 'invalid tab id' }), isError: true },
      };
    }
    const opTimeout = (spec as { waitMs?: number }).waitMs ?? 0;
    try {
      const raw = await requestBrowserRenderer(
        op,
        { tabId: tab.id, spec, timeoutMs: opTimeout + 4000 },
        Math.max(8000, opTimeout + 4000),
      );
      res = (raw && typeof raw === 'object' ? raw : { ok: false, error: 'empty renderer response' }) as Envelope;
      // A visible local iframe returns the iframe-relative point and asks main
      // to replay a trusted mouse event on the app window.
      if (res.ok && res.data && typeof res.data === 'object') {
        const d = res.data as Record<string, unknown>;
        const ni = d.needsNativeInput as { op?: unknown; x?: unknown; y?: unknown } | undefined;
        if (ni && typeof ni === 'object') {
          const inputOp = ni.op === 'hover' ? 'hover' : 'click';
          const native = sendNativeWindowInput({ op: inputOp, x: Number(ni.x), y: Number(ni.y) });
          if (!native.ok) {
            res = { ok: false, error: native.error || 'native input failed' };
          } else {
            const rest = { ...d };
            delete rest.needsNativeInput;
            res = {
              ok: true,
              data: {
                ...rest,
                input: inputOp === 'click' ? 'native-mouse' : 'native-mouse-move',
                displayPoint: { x: native.x, y: native.y },
              },
            };
          }
        }
      }
    } catch (err) {
      res = { ok: false, error: errMsg(err) };
    }
  }

  if (!res.ok) {
    return {
      result: {
        content: JSON.stringify({
          ok: false,
          tab: publicTab(tab),
          ...(waitInfo ? { wait: waitInfo } : {}),
          error: res.error || `${op} failed`,
        }),
        isError: true,
      },
    };
  }

  let data = res.data as Record<string, unknown> | undefined;

  // Post-action settle + page state for click / hover / scroll.
  if (op !== 'inspect') {
    const waitMs = (spec as { waitMs?: number }).waitMs ?? 0;
    if (waitMs > 0) await sleep(waitMs);
    const beforeUrl = tab.url;
    const page = await settleNavigation(tab, beforeUrl, wait.timeoutMs);
    data = { ...(data ?? {}), ...(page ? { page } : {}) };
    res = { ok: true, data };
  }

  return {
    result: {
      content: JSON.stringify(
        op === 'inspect'
          ? { ok: true, tab: publicTab(tab), ...(waitInfo ? { wait: waitInfo } : {}), inspection: res.data }
          : { ok: true, tab: publicTab(tab), ...(waitInfo ? { wait: waitInfo } : {}), action: res.data },
      ),
      isError: false,
    },
  };
}

export async function callBrowserTool(name: string, args: unknown): Promise<BrowserToolResult> {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  switch (name) {
    case 'browser_tabs': {
      // Refresh the snapshot from the renderer (best-effort; ignore failures in
      // headless contexts where the bridge has no live window).
      try {
        const raw = await requestBrowserRenderer('list', {}, 500);
        const res = (raw && typeof raw === 'object' ? raw : {}) as Envelope;
        const data = (res.data && typeof res.data === 'object' ? res.data : {}) as { tabs?: unknown };
        if (res.ok && Array.isArray(data.tabs)) updateBrowserTabSnapshots(data.tabs);
      } catch { /* fall back to the last synced snapshot */ }
      const tabs = getBrowserTabSnapshots();
      return {
        content: JSON.stringify({
          ok: true,
          count: tabs.length,
          activeTabId: tabs.find((t) => t.active)?.id ?? null,
          tabs: tabs.map(publicTab),
          ...(tabs.length === 0
            ? { note: 'No Browser panel tabs are open yet. Use browser_open with a local HTML path or URL first.' }
            : {}),
        }),
        isError: false,
      };
    }
    case 'browser_open': {
      const target = normalizeOpenTarget(a);
      if (!target.ok || !target.target || !target.kind) {
        return {
          content: JSON.stringify({ ok: false, error: target.error }),
          isError: true,
        };
      }
      const timeoutRaw = typeof a.timeoutMs === 'number' && Number.isFinite(a.timeoutMs) ? a.timeoutMs : 10000;
      const timeoutMs = Math.max(1000, Math.min(20000, Math.round(timeoutRaw)));
      try {
        const raw = await requestBrowserRenderer(
          'open',
          { kind: target.kind, target: target.target, timeoutMs },
          timeoutMs + 5000,
        );
        const res = (raw && typeof raw === 'object' ? raw : { ok: false, error: 'empty renderer response' }) as Envelope;
        const data = (res.data && typeof res.data === 'object' ? res.data : {}) as Record<string, unknown>;
        if (Array.isArray(data.tabs)) updateBrowserTabSnapshots(data.tabs);
        if (!res.ok) {
          return {
            content: JSON.stringify({
              ok: false,
              ...(typeof res.code === 'string' ? { code: res.code } : {}),
              error: res.error || 'failed to open in the Browser panel',
              request: { kind: target.kind, target: target.target },
            }),
            isError: true,
          };
        }
        const tabId = typeof data.tabId === 'string' ? data.tabId : '';
        const snap: BrowserTabSnapshot =
          getBrowserTabSnapshots().find((t) => t.id === tabId) ?? {
            id: tabId,
            name: typeof data.name === 'string' ? data.name : target.target,
            url: typeof data.url === 'string' ? data.url : target.target,
            kind: target.kind,
            active: true,
            loading: data.ready !== true,
          };
        const ready = data.ready === true;
        return {
          content: JSON.stringify({
            ok: true,
            tab: publicTab(snap),
            ready,
            ...(ready
              ? {}
              : {
                  note:
                    'The tab was opened but did not finish loading within the wait window; call browser_inspect (optionally with waitMs/waitForSelector) or retry browser_open.',
                }),
          }),
          isError: false,
        };
      } catch (err) {
        return {
          content: JSON.stringify({
            ok: false,
            error: errMsg(err),
            request: { kind: target.kind, target: target.target },
          }),
          isError: true,
        };
      }
    }
    case 'browser_inspect': {
      const spec = normalizeInspectSpec(a);
      if (spec.waitMs && spec.waitMs > 0) await sleep(spec.waitMs);
      const { result } = await callInTab(a, 'inspect', spec);
      return result;
    }
    case 'browser_click': {
      const spec = normalizeClickSpec(a);
      if (!spec) {
        return {
          content: JSON.stringify({ ok: false, error: 'selector is required for browser_click' }),
          isError: true,
        };
      }
      const { result } = await callInTab(a, 'click', spec);
      return result;
    }
    case 'browser_hover': {
      const spec = normalizeHoverSpec(a);
      if (!spec) {
        return {
          content: JSON.stringify({ ok: false, error: 'selector is required for browser_hover' }),
          isError: true,
        };
      }
      const { result } = await callInTab(a, 'hover', spec);
      return result;
    }
    case 'browser_scroll': {
      const spec = normalizeScrollSpec(a);
      const { result } = await callInTab(a, 'scroll', spec);
      return result;
    }
    case 'browser_screenshot': {
      const tabId = typeof a.tabId === 'string' && a.tabId.trim() ? a.tabId.trim() : undefined;
      let tab = findBrowserTab(tabId);
      if (!tab) return noTabResult(tabId);
      // Best-effort activation so the target is the visible one (local iframe
      // in the stage / external view brought to front). Ignore failures.
      try {
        const rawAct = await requestBrowserRenderer('activate', { tabId: tab.id }, 4000);
        const act = (rawAct && typeof rawAct === 'object' ? rawAct : {}) as Envelope;
        const actData = (act.data && typeof act.data === 'object' ? act.data : {}) as { tabs?: unknown };
        if (Array.isArray(actData.tabs)) updateBrowserTabSnapshots(actData.tabs);
      } catch { /* headless / window closing */ }
      tab = findBrowserTab(tab.id) ?? tab;
      const fullPage = a.fullPage === true;
      const cap = await captureTabScreenshot(tab, {
        fullPage,
        settleMs: typeof a.settleMs === 'number' ? a.settleMs : undefined,
      });
      if (!cap.ok) {
        return {
          content: JSON.stringify({ ok: false, tab: publicTab(tab), error: cap.error }),
          isError: true,
        };
      }
      return {
        content: JSON.stringify({
          ok: true,
          source: cap.source,
          tab: publicTab(tab),
          path: cap.path,
          format: 'png',
          width: cap.width,
          height: cap.height,
          ...(cap.frames !== undefined ? { frames: cap.frames } : {}),
          note:
            'Screenshot saved to an auto-authorized temp capture dir. ' +
            'Load it with read_media_file (or reference it as @' + cap.path +
            ') so a vision model can actually see the page.',
        }),
        isError: false,
      };
    }
    default:
      return { content: `Unknown browser tool: ${name}`, isError: true };
  }
}
