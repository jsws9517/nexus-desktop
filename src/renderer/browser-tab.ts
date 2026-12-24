/**
 * PR2 浏览器 tab — right-sidebar browser panel (≤4 tabs, LRU).
 *
 * Two content kinds coexist:
 *   - LOCAL files (html routed from the 文件 tab / inline cards): streamed
 *     through the `nexus-preview://` token protocol into a sandboxed iframe
 *     (sandbox="allow-scripts allow-popups allow-forms" — deliberately NO
 *     allow-same-origin, so page content can never reach the app DOM).
 *   - EXTERNAL http(s) URLs: rendered by a main-process WebContentsView
 *     attached to the window over this panel's rect (isolated, non-persistent
 *     session partition → no same-origin/cookie leakage with the renderer).
 *     Load failures fall back to the system browser (main side) and the tab
 *     is dropped with a toast.
 *
 * Toolbar: back / forward / reload / address / close-tab. Esc closes the
 * active tab (wired by the host). The progress bar is indeterminate — it is
 * driven by the main process's webviewEvent pushes ('loading'/'loaded');
 * local iframes drive it from their own load events.
 */

import { fetchPreview, revokePreview, type PreviewState } from './preview/core.js';
import { classifyPreviewOpenError, type PreviewOpenCode } from '../shared/preview.js';
import { normalizeAddress } from '../shared/browser-url.js';
import { classifyLocateVerdict } from '../shared/browser-inspect.js';
import { STR } from './i18n.js';

// Re-exported so callers (tests, host) can import the shared address
// normalizer from this module too.
export { normalizeAddress };

export const MAX_BROWSER_TABS = 4;

/** Shape of the IPC slice this module needs (window.nexusDesktop or a fake). */
export interface BrowserTabsIpc {
  webviewOpen(
    url: string,
    bounds: Bounds,
    viewId?: string,
    hidden?: boolean,
  ): Promise<{
    ok: boolean;
    viewId?: string;
    url?: string;
    title?: string;
    canGoBack?: boolean;
    canGoForward?: boolean;
    error?: string;
  }>;
  webviewBack(viewId: string): Promise<{ ok: boolean; error?: string }>;
  webviewForward(viewId: string): Promise<{ ok: boolean; error?: string }>;
  webviewReload(viewId: string): Promise<{ ok: boolean; error?: string }>;
  webviewClose(viewId: string): Promise<{ ok: boolean; error?: string }>;
  webviewBounds(bounds: Bounds, hidden?: boolean): Promise<{ ok: boolean }>;
  onWebviewEvent(cb: (ev: WebviewEvent) => void): void;
  // Optional so older fakes / callers stay source-compatible.
  browserSyncTabs?(tabs: BrowserTabSnapshot[]): Promise<{ ok: boolean; error?: string }>;
  browserResponse?(id: number, result: unknown): void;
  onBrowserRequest?(cb: (req: { id: number; op: string; params?: Record<string, unknown> }) => void): void;
}

export interface BrowserTabSnapshot {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly kind: 'local' | 'external';
  readonly viewId?: string;
  readonly active: boolean;
  readonly loading: boolean;
}

export interface Bounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface WebviewEvent {
  readonly viewId: string;
  readonly type: 'loading' | 'loaded' | 'navigated' | 'title' | 'fallback';
  readonly url?: string;
  readonly title?: string;
  readonly canGoBack?: boolean;
  readonly canGoForward?: boolean;
  readonly error?: string;
}

export interface BrowserTabInfo {
  readonly id: string;
  readonly name: string;
  /** External URL, or the local file path. */
  readonly url: string;
  readonly kind: 'local' | 'external';
  readonly loading: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly viewId?: string;
  close(): void;
}

export interface BrowserTabsOptions {
  /** #browser-tab-root — the module builds its own DOM inside it. */
  readonly root: HTMLElement;
  /** Live UI language for toolbar labels. */
  readonly getLang?: () => string;
  /** IPC slice (defaults to window.nexusDesktop). */
  readonly ipc?: BrowserTabsIpc;
  /** Toast hook for fallback notices. */
  readonly notify?: (message: string) => void;
  /** Fired after the active tab changes (or all tabs close). */
  readonly onActiveChanged?: () => void;
  /** Ask the host to expand the right sidebar and switch to the Browser panel
   *  (used when the agent opens/activates a tab via browser_* tools). */
  readonly onNeedPanel?: () => void;
}

/** Outcome of `openLocalFile`: success, or a classified failure code so the
 *  agent's `browser_open` tool can report "file not found" vs "outside roots". */
export type LocalOpenResult =
  | { ok: true }
  | { ok: false; code: PreviewOpenCode; error: string };

export interface BrowserTabs {
  /** Open a URL (or a local file path) in a new tab. Resolves when attached. */
  openUrl(value: string): Promise<void>;
  /** Open a local file as an html iframe tab. On fetch failure returns
   *  `{ ok: false, code, error }` so the caller (and the agent's browser_open
   *  tool) can distinguish "file not found" from "outside preview roots". */
  openLocalFile(path: string): Promise<LocalOpenResult>;
  /** Navigate the ACTIVE tab to the value (address-bar Enter). */
  navigateActive(value: string): Promise<void>;
  back(): Promise<void>;
  forward(): Promise<void>;
  reload(): void;
  /** Close the active tab. No-op when none. */
  closeActive(): void;
  closeAll(): void;
  active(): BrowserTabInfo | null;
  /** All tabs, least-recently-used first. */
  list(): readonly BrowserTabInfo[];
  /** Panel visibility (rside tab switch / sidebar collapse) — hides the
   *  main-side views when the browser panel is not on screen. */
  setPanelVisible(visible: boolean): void;
  /** Re-sync the main-side view bounds to the panel rect (resize). */
  syncBounds(): void;
  /** Remove DOM + unsubscribe. */
  dispose(): void;
}

// ── internal record ────────────────────────────────────────────────────────

interface BTab {
  id: string;
  name: string;
  url: string;
  kind: 'local' | 'external';
  viewId?: string;
  iframe: HTMLIFrameElement | null;
  state: PreviewState | null;
  loading: boolean;
  /** Local iframe: true once the document finished loading at least once. */
  loaded: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  chip: HTMLElement;
}

function tr(lang: string) {
  return (key: string): string => STR[key]?.[lang as keyof (typeof STR)[string]] ?? STR[key]?.['zh-CN'] ?? key;
}

function basenameOf(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

export function mountBrowserTabs(opts: BrowserTabsOptions): BrowserTabs {
  const root = opts.root;
  const ipc = opts.ipc ?? (typeof window !== 'undefined' ? (window as unknown as { nexusDesktop?: BrowserTabsIpc }).nexusDesktop : undefined);
  const lang = (): string => opts.getLang?.() ?? 'zh-CN';
  const L = (key: string): string => tr(lang())(key);

  // LRU order: index 0 = least recently used.
  let tabs: BTab[] = [];
  let activeId: string | null = null;
  let panelVisible = true;
  let disposed = false;
  let seq = 0;

  // ── DOM scaffold ───────────────────────────────────────────────────────
  const strip = document.createElement('div');
  strip.className = 'browser-tab-strip';
  strip.setAttribute('role', 'tablist');
  strip.setAttribute('data-i18n-aria-label', 'rsideTabBrowser');
  strip.setAttribute('aria-label', L('rsideTabBrowser'));

  const toolbar = document.createElement('div');
  toolbar.className = 'browser-toolbar';
  const btnBack = document.createElement('button');
  btnBack.type = 'button';
  btnBack.className = 'btn ghost icon tiny browser-toolbar-btn';
  btnBack.textContent = '←';
  btnBack.dataset.i18nTitle = 'browserBackLabel';
  btnBack.title = L('browserBackLabel');
  const btnForward = document.createElement('button');
  btnForward.type = 'button';
  btnForward.className = 'btn ghost icon tiny browser-toolbar-btn';
  btnForward.textContent = '→';
  btnForward.dataset.i18nTitle = 'browserForwardLabel';
  btnForward.title = L('browserForwardLabel');
  const btnReload = document.createElement('button');
  btnReload.type = 'button';
  btnReload.className = 'btn ghost icon tiny browser-toolbar-btn';
  btnReload.textContent = '⟳';
  btnReload.dataset.i18nTitle = 'browserReloadLabel';
  btnReload.title = L('browserReloadLabel');
  const btnClose = document.createElement('button');
  btnClose.type = 'button';
  btnClose.className = 'btn ghost icon tiny browser-toolbar-btn';
  btnClose.textContent = '✕';
  btnClose.dataset.i18nTitle = 'browserCloseLabel';
  btnClose.title = L('browserCloseLabel');
  const address = document.createElement('input');
  address.type = 'text';
  address.className = 'browser-address';
  address.spellcheck = false;
  address.autocapitalize = 'off';
  address.dataset.i18nPlaceholder = 'browserAddressPlaceholder';
  address.placeholder = L('browserAddressPlaceholder');

  const progress = document.createElement('div');
  progress.className = 'browser-progress hidden';

  // The stage is the RECT the main-side WebContentsView is positioned over
  // (external tabs); local iframes mount into it directly.
  const stage = document.createElement('div');
  stage.className = 'browser-tab-stage';
  const stash = document.createElement('div');
  stash.className = 'browser-tab-stash';
  stash.setAttribute('aria-hidden', 'true');

  root.append(strip, toolbar, progress, stage, stash);
  toolbar.append(btnBack, btnForward, btnReload, address, btnClose);

  // ── helpers ────────────────────────────────────────────────────────────
  const find = (id: string | null) => (id ? tabs.find((t) => t.id === id) ?? null : null);

  function tabRect(): Bounds {
    const r = stage.getBoundingClientRect();
    // Viewport coords == window-content-view DIPs (the app never scrolls).
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  }

  function snapshotTabs(): BrowserTabSnapshot[] {
    return tabs.map((t) => ({
      id: t.id,
      name: t.name,
      url: t.url,
      kind: t.kind,
      ...(t.viewId ? { viewId: t.viewId } : {}),
      active: t.id === activeId,
      loading: t.loading,
    }));
  }

  function syncTabs(): void {
    if (!ipc?.browserSyncTabs) return;
    void ipc.browserSyncTabs(snapshotTabs()).catch(() => {});
  }

  function renderStrip(): void {
    strip.replaceChildren();
    strip.classList.toggle('hidden', tabs.length === 0);
    for (const t of tabs) {
      t.chip.className = 'browser-tab' + (t.id === activeId ? ' active' : '') + (t.loading ? ' loading' : '');
      t.chip.replaceChildren();
      const label = document.createElement('span');
      label.className = 'browser-tab-name';
      label.textContent = t.name;
      label.title = t.url;
      const kindDot = document.createElement('span');
      kindDot.className = 'browser-tab-kind' + (t.kind === 'local' ? ' local' : '');
      kindDot.textContent = t.kind === 'local' ? '📄' : '🌐';
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'browser-tab-close';
      close.textContent = '✕';
      close.title = L('browserCloseLabel');
      close.addEventListener('click', (e) => { e.stopPropagation(); closeTab(t.id); });
      t.chip.append(kindDot, label, close);
      t.chip.addEventListener('click', () => activate(t.id));
      t.chip.addEventListener('auxclick', (e) => {
        if (e.button === 1) { e.preventDefault(); closeTab(t.id); }
      });
      strip.appendChild(t.chip);
    }
    syncToolbar();
    syncTabs();
  }

  function syncToolbar(): void {
    const a = find(activeId);
    const ext = !!a?.viewId;
    btnBack.disabled = !(a && a.kind === 'external' && a.canGoBack);
    btnForward.disabled = !(a && a.kind === 'external' && a.canGoForward);
    btnReload.disabled = !a;
    btnClose.disabled = !a;
    address.value = a ? (a.kind === 'local' ? a.name : a.url) : '';
    progress.classList.toggle('hidden', !a || !a.loading);
  }

  /** Move nodes: active local iframe → stage; inactive → stash. External
   *  tabs contribute nothing to the DOM (the view paints over the rect). */
  function syncNodes(): void {
    for (const t of tabs) {
      if (!t.iframe) continue;
      if (t.id === activeId && t.iframe.parentElement !== stage) {
        if (t.iframe.parentElement === stash) stash.removeChild(t.iframe);
        else t.iframe.parentElement?.removeChild(t.iframe);
        stage.replaceChildren(t.iframe);
      } else if (t.iframe.parentElement !== stash) {
        stash.appendChild(t.iframe);
      }
    }
    if (!find(activeId)) stage.replaceChildren(externalPlaceholder());
    else if (find(activeId)?.kind === 'external') {
      // The WebContentsView covers the stage; show a neutral backdrop.
      if (!stage.querySelector('.browser-external-holder')) stage.replaceChildren(externalPlaceholder());
    }
    syncBounds();
  }

  function externalPlaceholder(): HTMLElement {
    const d = document.createElement('div');
    d.className = 'browser-external-holder';
    return d;
  }

  function disposeRec(t: BTab): void {
    if (t.iframe) t.iframe.remove();
    if (t.state) revokePreview(t.state.token);
    if (t.viewId && ipc) void ipc.webviewClose(t.viewId).catch(() => {});
  }

  function touch(t: BTab): void {
    const i = tabs.findIndex((x) => x.id === t.id);
    if (i < 0) return;
    tabs.splice(i, 1);
    tabs.push(t);
  }

  function closeTab(id: string): void {
    const i = tabs.findIndex((t) => t.id === id);
    if (i < 0) return;
    const rec = tabs[i];
    disposeRec(rec);
    tabs.splice(i, 1);
    if (activeId === id) {
      activeId = null;
      activeId = tabs.length > 0 ? tabs[tabs.length - 1].id : null;
    }
    renderStrip();
    syncNodes();
    opts.onActiveChanged?.();
  }

  function activate(id: string): void {
    const t = find(id);
    if (!t || t.id === activeId) return;
    touch(t);
    activeId = t.id;
    renderStrip();
    syncNodes();
    opts.onActiveChanged?.();
  }

  function closeActive(): void {
    closeTab(activeId ?? '');
  }

  function closeAll(): void {
    for (const t of [...tabs]) disposeRec(t);
    tabs = [];
    activeId = null;
    renderStrip();
    syncNodes();
    opts.onActiveChanged?.();
  }

  /** New tab, evicting LRU beyond MAX_BROWSER_TABS. */
  function makeTab(partial: Partial<BTab> & { name: string; url: string; kind: 'local' | 'external' }): BTab {
    const t: BTab = {
      id: `bt-${++seq}`,
      name: partial.name,
      url: partial.url,
      kind: partial.kind,
      viewId: partial.viewId,
      iframe: partial.iframe ?? null,
      state: partial.state ?? null,
      loading: true,
      loaded: false,
      canGoBack: false,
      canGoForward: false,
      chip: document.createElement('div'),
    };
    tabs.push(t);
    while (tabs.length > MAX_BROWSER_TABS) {
      const victim = tabs[0];
      if (victim.id === activeId) activeId = null;
      disposeRec(victim);
      tabs.shift();
    }
    return t;
  }

  // ── public actions ─────────────────────────────────────────────────────

  async function openUrl(raw: string): Promise<void> {
    const norm = normalizeAddress(raw);
    if (!norm) return;
    if (norm.kind === 'local') {
      // Local files reuse an already-open tab; otherwise a fresh one.
      await openLocalFile(norm.target);
      return;
    }
    // openUrl = always a NEW external tab (LRU caps the strip at 4); only
    // address-bar navigation reuses the active tab in place.
    await ensureExternalTab(norm.target, false);
  }

  /** Attach an external view to a tab. `inPlace` (address-bar Enter) reuses
   *  the active tab — navigating an active external tab, or converting an
   *  active local tab (iframe/token dropped); otherwise a fresh tab is made. */
  async function ensureExternalTab(url: string, inPlace: boolean): Promise<BTab | null> {
    const a = inPlace ? find(activeId) : null;
    let rec: BTab;
    if (a && a.kind === 'external') {
      // Navigate the active tab in place (address-bar semantics).
      rec = a;
      rec.url = url;
      rec.name = url.replace(/^https?:\/\//, '');
      rec.loading = true;
      touch(rec);
    } else if (a && a.kind === 'local') {
      // Convert the active tab from local → external (drop the iframe/token).
      if (a.iframe) a.iframe.remove();
      if (a.state) revokePreview(a.state.token);
      a.iframe = null;
      a.state = null;
      a.kind = 'external';
      a.url = url;
      a.name = url.replace(/^https?:\/\//, '');
      a.loading = true;
      a.viewId = undefined;
      rec = a;
      touch(rec);
    } else {
      rec = makeTab({ kind: 'external', url, name: url.replace(/^https?:\/\//, '') });
      activeId = rec.id;
    }
    renderStrip();
    syncNodes();
    if (!ipc) {
      rec.loading = false;
      opts.notify?.(L('browserNavFailed'));
      renderStrip();
      return null;
    }
    const res = await ipc.webviewOpen(url, tabRect(), rec.viewId, !panelVisible);
    if (disposed || find(rec.id) !== rec) return null; // tab evicted/closed meanwhile
    if (!res.ok || !res.viewId) {
      // Main side already opened the system browser (fallback event follows
      // for created views; scheme rejects report here). Drop the dead tab.
      closeTab(rec.id);
      opts.notify?.(L('browserOpenedExternally'));
      return null;
    }
    rec.viewId = res.viewId;
    // webviewOpen awaits loadURL, so the page is loaded by the time it
    // resolves. Events fired before the viewId was assigned were missed, so
    // pull the final state from the response instead of waiting for another
    // 'loaded' push (which previously left tabs stuck in loading forever).
    if (typeof res.url === 'string' && res.url) rec.url = res.url;
    if (typeof res.title === 'string' && res.title.trim()) rec.name = res.title.trim();
    if (typeof res.canGoBack === 'boolean') rec.canGoBack = res.canGoBack;
    if (typeof res.canGoForward === 'boolean') rec.canGoForward = res.canGoForward;
    rec.loading = false;
    rec.loaded = true;
    syncTabs();
    if (rec.id === activeId) renderStrip();
    else syncToolbar();
    return rec;
  }

  async function openLocalFile(path: string): Promise<LocalOpenResult> {
    // Reuse an open local tab for the same file.
    const existing = tabs.find((t) => t.kind === 'local' && t.url === path);
    if (existing) {
      activeId = existing.id;
      touch(existing);
      renderStrip();
      syncNodes();
      opts.onActiveChanged?.();
      syncTabs();
      return { ok: true };
    }
    const st = await fetchPreview(path);
    if (disposed) return { ok: false, code: 'EOPEN_FAILED', error: 'browser panel disposed' };
    if (!st || st.error || !st.url) {
      // Caller's two-layer fallback (system app) takes over. Surface a
      // classified code so the agent's browser_open reports the real cause.
      const code = classifyPreviewOpenError(st?.error);
      return { ok: false, code, error: st?.error ?? 'preview unavailable' };
    }
    const iframe = document.createElement('iframe');
    iframe.className = 'browser-local-frame';
    // Ask the preview protocol to inject the read-only inspect bridge so the
    // agent's browser_* tools can read DOM/CSS/click inside this opaque-origin
    // iframe (the sandbox still withholds allow-same-origin).
    const inspectSep = st.url.includes('?') ? '&' : '?';
    iframe.src = st.mime.startsWith('text/html') ? `${st.url}${inspectSep}nexusInspect=1` : st.url;
    // Sandboxed: scripts run, but NO same-origin with the app (opaque origin),
    // no downloads, no plugins. The token protocol stays readable (ACAO *).
    iframe.sandbox = 'allow-scripts allow-popups allow-forms';
    iframe.title = st.name;
    iframe.onload = () => {
      if (find(iframe.dataset.tabId ?? '')?.iframe === iframe) {
        const t = find(iframe.dataset.tabId ?? '');
        if (t) { t.loading = false; t.loaded = true; syncToolbar(); syncTabs(); }
      }
    };
    iframe.dataset.tabId = ''; // set after the tab record exists
    const rec = makeTab({ kind: 'local', url: path, name: basenameOf(path), iframe, state: st });
    iframe.dataset.tabId = rec.id;
    activeId = rec.id;
    renderStrip();
    syncNodes();
    opts.onActiveChanged?.();
    return { ok: true };
  }

  async function navigateActive(value: string): Promise<void> {
    const norm = normalizeAddress(value);
    if (!norm) return;
    if (norm.kind === 'local') {
      await openLocalFile(norm.target);
      return;
    }
    // Address-bar Enter: navigate the active external tab in place, or
    // convert the active local tab; no new tab is created.
    await ensureExternalTab(norm.target, true);
  }

  async function back(): Promise<void> {
    const a = find(activeId);
    if (!a?.viewId || !ipc) return;
    await ipc.webviewBack(a.viewId); // 'navigated' event updates history flags
  }

  async function forward(): Promise<void> {
    const a = find(activeId);
    if (!a?.viewId || !ipc) return;
    await ipc.webviewForward(a.viewId);
  }

  function reload(): void {
    const a = find(activeId);
    if (!a) return;
    if (a.viewId && ipc) {
      void ipc.webviewReload(a.viewId);
      return;
    }
    if (a.iframe && a.state) {
      a.loading = true;
      syncToolbar();
      const inspectSep = a.state.url.includes('?') ? '&' : '?';
      a.iframe.src = a.state.mime.startsWith('text/html')
        ? `${a.state.url}${inspectSep}nexusInspect=1`
        : a.state.url;
    }
  }

  function setPanelVisible(visible: boolean): void {
    panelVisible = visible;
    syncBounds();
  }

  function syncBounds(): void {
    if (!ipc) return;
    const a = find(activeId);
    const hidden = !panelVisible || !(a && a.kind === 'external' && a.viewId);
    void ipc.webviewBounds(tabRect(), hidden).catch(() => {});
  }

  // ── toolbar wiring ────────────────────────────────────────────────────
  btnBack.addEventListener('click', () => { void back(); });
  btnForward.addEventListener('click', () => { void forward(); });
  btnReload.addEventListener('click', () => { reload(); });
  btnClose.addEventListener('click', () => { closeActive(); });
  address.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void navigateActive(address.value);
    }
  });

  // ── resize sync ───────────────────────────────────────────────────────
  // The main-side WebContentsView is positioned over the stage rect; any
  // change to the panel's pixel size (window resize, sidebar width drag,
  // tab strip wrapping) must re-sync the bounds so the view tracks it.
  let resizeObs: ResizeObserver | null = null;
  if (typeof ResizeObserver !== 'undefined') {
    resizeObs = new ResizeObserver(() => {
      if (!disposed) syncBounds();
    });
    resizeObs.observe(root);
  }

  // ── main-side event routing (progress / title / nav state / fallback) ─
  if (ipc?.onWebviewEvent) {
    // The preload subscription has no unsubscribe; we gate on `disposed` so a
    // re-mount simply ignores stale callbacks.
    ipc.onWebviewEvent((ev) => {
      if (disposed) return;
      const rec = tabs.find((t) => t.viewId === ev.viewId);
      if (!rec) return; // view unknown (open raced or tab already closed)
      switch (ev.type) {
        case 'loading':
          rec.loading = true;
          break;
        case 'loaded':
          rec.loading = false;
          rec.url = ev.url ?? rec.url;
          if (typeof ev.canGoBack === 'boolean') rec.canGoBack = ev.canGoBack;
          if (typeof ev.canGoForward === 'boolean') rec.canGoForward = ev.canGoForward;
          break;
        case 'navigated':
          rec.url = ev.url ?? rec.url;
          if (typeof ev.canGoBack === 'boolean') rec.canGoBack = ev.canGoBack;
          if (typeof ev.canGoForward === 'boolean') rec.canGoForward = ev.canGoForward;
          break;
        case 'title':
          if (ev.title && ev.title.trim()) rec.name = ev.title;
          break;
        case 'fallback':
          // Main opened the system browser and destroyed the view.
          closeTab(rec.id);
          opts.notify?.(L('browserOpenedExternally'));
          return;
      }
      syncTabs();
      if (rec.id === activeId) renderStrip();
    });
  }

  // ── agent inspect/click requests for local HTML tabs ───────────────────
  let rpcSeq = 0;
  function postToLocalFrame(
    iframe: HTMLIFrameElement,
    op: string,
    params: unknown,
    timeoutMs = 6000,
  ): Promise<unknown> {
    return new Promise((resolve) => {
      const frameWin = iframe.contentWindow;
      if (!frameWin) {
        resolve({ ok: false, error: 'local iframe not attached' });
        return;
      }
      const id = `rpc-${++rpcSeq}`;
      let settled = false;
      const finish = (value: unknown): void => {
        if (settled) return;
        settled = true;
        window.removeEventListener('message', onMessage);
        window.clearTimeout(timer);
        resolve(value);
      };
      const onMessage = (ev: MessageEvent): void => {
        if (ev.source !== frameWin) return;
        const d = ev.data as { __nexusBrowserRpcResult?: unknown; result?: unknown } | null;
        if (!d || typeof d !== 'object' || d.__nexusBrowserRpcResult !== id) return;
        finish(d.result ?? { ok: false, error: 'empty inspect response' });
      };
      const timeout = Math.max(1000, Math.min(30000, Math.round(timeoutMs)));
      const timer = window.setTimeout(
        () =>
          finish({
            ok: false,
            error: `local page did not respond to "${op}" within ${timeout}ms (still loading, inline scripts blocked, or inspect bridge not injected)`,
          }),
        timeout,
      );
      window.addEventListener('message', onMessage);
      try {
        frameWin.postMessage({ __nexusBrowserRpc: id, op, params }, '*');
      } catch (err) {
        finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  function waitForTabReady(id: string, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const deadline = Date.now() + Math.max(0, timeoutMs);
      const check = (): void => {
        const t = find(id);
        if (!t) return resolve(false);
        if (!t.loading) return resolve(true);
        if (Date.now() >= deadline) return resolve(false);
        window.setTimeout(check, 50);
      };
      check();
    });
  }

  /** Compute the app-window coordinates for a point inside a local iframe, but
   *  only when the iframe is actually visible and hit-testable at that point
   *  (not hidden in the stash or covered by a modal/overlay). */
  function frameOriginPoint(iframe: HTMLIFrameElement, data: Record<string, unknown>): { x: number; y: number } | null {
    let r: DOMRect;
    try {
      r = iframe.getBoundingClientRect();
    } catch {
      return null;
    }
    if (!(r.width > 0 && r.height > 0)) return null;
    const pt = (data.point && typeof data.point === 'object' ? data.point : {}) as Record<string, unknown>;
    const lx = typeof pt.cssX === 'number' ? pt.cssX : typeof pt.x === 'number' ? pt.x : NaN;
    const ly = typeof pt.cssY === 'number' ? pt.cssY : typeof pt.y === 'number' ? pt.y : NaN;
    if (!Number.isFinite(lx) || !Number.isFinite(ly)) return null;
    const x = r.left + lx;
    const y = r.top + ly;
    if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return null;
    let top: Element | null = null;
    try {
      top = document.elementFromPoint(x, y);
    } catch {
      return null;
    }
    if (top !== iframe) return null;
    return { x, y };
  }

  /** Click/hover a local iframe: first try a trusted native mouse event via
   *  the app window (main replays it). When the element is not cleanly
   *  native-clickable (not found, not visible, covered, or the iframe is
   *  hidden/occluded) fall back to the in-page synthetic event and label the
   *  result with `fallbackReason` so the agent never clicks a wrong element
   *  silently. */
  async function localPointerAction(
    rec: BTab,
    op: 'click' | 'hover',
    spec: unknown,
    forceJs: boolean,
  ): Promise<unknown> {
    const iframe = rec.iframe;
    if (!iframe) return { ok: false, error: 'local Browser tab not found' };
    const s = (spec && typeof spec === 'object' ? spec : {}) as Record<string, unknown>;
    const opWait = typeof s.waitMs === 'number' ? s.waitMs : 0;
    const opTimeout = Math.max(2000, Math.round(opWait) + 4000);
    const domFallback = async (reason: string): Promise<unknown> => {
      const fb = (await postToLocalFrame(iframe, op, spec, opTimeout)) as {
        ok?: boolean;
        data?: Record<string, unknown>;
        error?: string;
      };
      const data = fb && fb.data && typeof fb.data === 'object' ? fb.data : {};
      return { ok: fb?.ok ?? false, error: fb?.error, data: { ...data, fallbackReason: reason } };
    };

    if (!forceJs) {
      const loc = (await postToLocalFrame(
        iframe,
        'locate',
        spec,
        Math.max(4000, opTimeout),
      )) as { ok?: boolean; data?: Record<string, unknown>; error?: string } | null;
      const data =
        loc?.data && typeof loc.data === 'object' ? (loc.data as Record<string, unknown>) : undefined;
      const verdict = classifyLocateVerdict(
        { ok: loc?.ok ?? false, data, error: loc?.error },
        { requireClickable: true },
      );
      if (verdict.state === 'ok' && data) {
        const point = frameOriginPoint(iframe, data);
        if (point) {
          return {
            ok: true,
            data: { ...data, needsNativeInput: { op, x: point.x, y: point.y } },
          };
        }
        // Element is visible + un-covered, but the iframe itself is hidden or
        // occluded in the app window, so a trusted native mouse event can't
        // reach it. DOM fallback, clearly labelled.
        return domFallback(
          'iframe not visible to native mouse events (hidden or occluded); using DOM synthetic event',
        );
      }
      // Reached when not cleanly native-clickable: not-found / hidden / covered
      // (or the near-impossible "ok but no data"). Labelled by the shared
      // classifier so the wording matches the external webview path.
      const verdictReason = verdict.state === 'ok' ? 'locate returned no data' : verdict.reason;
      const reason =
        verdict.state === 'covered'
          ? verdictReason
          : verdict.state === 'hidden'
            ? `${verdictReason}; using DOM synthetic event`
            : `locate failed (${verdictReason}); using DOM synthetic event`;
      return domFallback(reason);
    }
    return postToLocalFrame(iframe, op, spec, opTimeout);
  }

  if (ipc?.onBrowserRequest) {
    ipc.onBrowserRequest((req) => {
      if (disposed || !ipc.browserResponse) return;
      void (async () => {
        let result: unknown;
        try {
          const params = req.params ?? {};
          if (req.op === 'open') {
            opts.onNeedPanel?.();
            const kind = params.kind === 'local' ? 'local' : 'external';
            const target = typeof params.target === 'string' ? params.target : '';
            const timeoutMs =
              typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs)
                ? Math.max(500, Math.min(25000, Math.round(params.timeoutMs)))
                : 10000;
            if (!target) {
              result = { ok: false, error: 'missing target' };
            } else if (kind === 'local') {
              const ores = await openLocalFile(target);
              if (!ores.ok) {
                // Classified failure — the agent's browser_open surfaces the
                // code + a concrete reason instead of one generic message.
                result = { ok: false, code: ores.code, error: ores.error };
              } else {
                const rec = find(activeId);
                const ready = rec ? await waitForTabReady(rec.id, timeoutMs) : false;
                syncTabs();
                result = {
                  ok: true,
                  data: {
                    tabId: rec?.id ?? '',
                    name: rec?.name ?? '',
                    url: rec?.url ?? target,
                    kind: 'local',
                    ready,
                    tabs: snapshotTabs(),
                  },
                };
              }
            } else {
              const rec = await ensureExternalTab(target, false);
              if (!rec) {
                result = {
                  ok: false,
                  error: 'failed to open URL in Browser panel (navigation rejected or page failed to load)',
                };
              } else {
                const ready = await waitForTabReady(rec.id, timeoutMs);
                syncTabs();
                result = {
                  ok: true,
                  data: {
                    tabId: rec.id,
                    name: rec.name,
                    url: rec.url,
                    kind: 'external',
                    ready,
                    tabs: snapshotTabs(),
                  },
                };
              }
            }
          } else if (req.op === 'activate') {
            opts.onNeedPanel?.();
            const wantId = typeof params.tabId === 'string' ? params.tabId : activeId;
            const rec = find(wantId);
            if (rec && rec.id !== activeId) activate(rec.id);
            else {
              syncBounds();
              if (rec && rec.id === activeId) {
                // Re-sync after any layout change from onNeedPanel.
                window.requestAnimationFrame(() => {
                  if (!disposed) syncBounds();
                });
              }
            }
            syncTabs();
            result = rec
              ? { ok: true, data: { tabId: rec.id, tabs: snapshotTabs() } }
              : { ok: false, error: 'Browser tab not found' };
          } else if (req.op === 'list') {
            result = { ok: true, data: { tabs: snapshotTabs() } };
          } else {
            const tabId = typeof params.tabId === 'string' ? params.tabId : activeId;
            const rec = find(tabId);
            if (!rec || rec.kind !== 'local' || !rec.iframe) {
              result = { ok: false, error: 'local Browser tab not found' };
            } else if (req.op === 'inspect' || req.op === 'scroll') {
              result = await postToLocalFrame(rec.iframe, req.op, params.spec ?? params);
            } else if (req.op === 'state') {
              result = await postToLocalFrame(rec.iframe, 'state', {}, 4000);
            } else if (req.op === 'click' || req.op === 'hover') {
              result = await localPointerAction(rec, req.op, params.spec ?? params, params.jsFallback === true);
            } else if (req.op === 'captureRect') {
              // Where the local iframe actually renders (CSS px == window DIPs
              // for the app). When the requested tab isn't the visible one
              // (its iframe is stashed → 0 size), fall back to the stage rect
              // so a caller that activated the tab still gets a valid clip.
              const fr = rec.iframe.getBoundingClientRect();
              const src = fr.width > 0 && fr.height > 0 ? fr : stage.getBoundingClientRect();
              result = {
                ok: true,
                data: {
                  x: src.left,
                  y: src.top,
                  width: src.width,
                  height: src.height,
                  kind: 'local',
                },
              };
            } else {
              result = { ok: false, error: `unsupported browser op: ${req.op}` };
            }
          }
        } catch (err) {
          result = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        try {
          ipc.browserResponse!(req.id, result);
        } catch { /* window closing */ }
      })();
    });
  }

  // initial render (no tabs yet)
  renderStrip();
  syncNodes();

  return {
    openUrl,
    openLocalFile,
    navigateActive,
    back,
    forward,
    reload,
    closeActive,
    closeAll,
    active: () => {
      const t = find(activeId);
      if (!t) return null;
      return {
        id: t.id, name: t.name, url: t.url, kind: t.kind,
        loading: t.loading, canGoBack: t.canGoBack, canGoForward: t.canGoForward,
        viewId: t.viewId,
        close: () => closeTab(t.id),
      };
    },
    list: () => tabs.map((t) => ({
      id: t.id, name: t.name, url: t.url, kind: t.kind,
      loading: t.loading, canGoBack: t.canGoBack, canGoForward: t.canGoForward,
      viewId: t.viewId,
      close: () => closeTab(t.id),
    })),
    setPanelVisible,
    syncBounds,
    dispose: () => {
      disposed = true;
      resizeObs?.disconnect();
      resizeObs = null;
      closeAll();
      strip.remove();
      toolbar.remove();
      progress.remove();
      stage.remove();
      stash.remove();
    },
  };
}
