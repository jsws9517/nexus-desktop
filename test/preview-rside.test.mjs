/**
 * PR2 right-sidebar rework tests — headless under happy-dom (no Electron):
 *   - rside-tabs: panel switch, default-Info load (no persistence),
 *     invalid-id fallback
 *   - document dock (文件 tab): LRU eviction ≤8, viewer-node move
 *     stage↔stash, middle-click close, fullscreen overlay + Esc,
 *     fetch-failure tab drop
 *   - browser-tab (浏览器 panel): ≤4 LRU tabs, local iframe sandbox,
 *     external WebContentsView IPC state machine, fallback close, address-bar
 *     navigation, normalizeAddress
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

const win = new Window({ url: 'http://localhost/' });
globalThis.window = win;
globalThis.document = win.document;
if (typeof globalThis.HTMLElement === 'undefined') {
  globalThis.HTMLElement = win.HTMLElement;
}
if (typeof globalThis.localStorage === 'undefined') {
  globalThis.localStorage = win.localStorage;
}

// ── fake IPC slice for the preview kernel (fetchPreview / revokePreview) ──
const revoked = [];
const previewOpenResults = new Map(); // path → result override
const defaultPreviewOpen = (path) => ({
  ok: true,
  token: `tok-${path.replace(/[^a-zA-Z0-9]/g, '')}`,
  url: `nexus-preview://local/tok-${path.replace(/[^a-zA-Z0-9]/g, '')}`,
  kind: path.toLowerCase().endsWith('.html') ? 'html' : 'image',
  mime: path.toLowerCase().endsWith('.html') ? 'text/html' : 'image/png',
  size: 1024,
  name: path.split(/[\\/]/).pop() ?? path,
});
globalThis.window.nexusDesktop = {
  previewOpen: async (path) => previewOpenResults.get(path) ?? defaultPreviewOpen(path),
  previewClose: async (token) => { revoked.push(token); return { ok: true }; },
  previewRead: async () => ({ ok: false, error: 'not in tests' }),
};

const { mountRsideTabs } = await import(pathToFileURL(join(dist, 'renderer', 'rside-tabs.js')));
const { mountDocDock } = await import(pathToFileURL(join(dist, 'renderer', 'preview', 'dock.js')));
const { mountBrowserTabs, normalizeAddress, MAX_BROWSER_TABS } = await import(pathToFileURL(join(dist, 'renderer', 'browser-tab.js')));

after(() => win.close());

const flush = () => new Promise((r) => setTimeout(r, 0));

function el(tag, cls) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  document.body.appendChild(e);
  return e;
}

// ═══════════════════════════ rside-tabs ════════════════════════════

function rsideDom() {
  const nav = el('nav', 'rside-tabs');
  for (const p of ['info', 'files', 'browser', 'sidechat']) {
    const b = document.createElement('button');
    b.className = 'rside-tab' + (p === 'info' ? ' active' : '');
    b.dataset.panel = p;
    if (p === 'info') b.setAttribute('aria-selected', 'true');
    nav.appendChild(b);
  }
  const panels = el('div', 'rside-panels');
  for (const p of ['info', 'files', 'browser', 'sidechat']) {
    const d = document.createElement('div');
    d.className = 'rside-tab-panel' + (p === 'info' ? ' active' : '');
    d.dataset.panel = p;
    if (p !== 'info') d.hidden = true;
    panels.appendChild(d);
  }
  return { nav, panels };
}

test('rside-tabs: mount restores 信息 by default and fires activation', async () => {
  const { nav, panels } = rsideDom();
  const fired = [];
  const handle = mountRsideTabs(nav, panels, { onActivate: (p, prev) => fired.push([p, prev]) });
  assert.equal(handle.get(), 'info');
  assert.deepEqual(fired, [['info', null]]);
  assert.equal(panels.querySelector('[data-panel="info"]').hidden, false);
  assert.equal(panels.querySelector('[data-panel="files"]').hidden, true);
});

test('rside-tabs: clicking a panel swaps active state (choice is not persisted)', async () => {
  const { nav, panels } = rsideDom();
  const handle = mountRsideTabs(nav, panels);
  const filesBtn = nav.querySelector('[data-panel="files"]');
  filesBtn.click();
  assert.equal(handle.get(), 'files');
  assert.equal(panels.querySelector('[data-panel="files"]').hidden, false);
  assert.equal(panels.querySelector('[data-panel="info"]').hidden, true);
  assert.equal(filesBtn.classList.contains('active'), true);
  assert.equal(filesBtn.getAttribute('aria-selected'), 'true');
  assert.equal(win.localStorage.getItem('nexus.right-sidebar.panel'), null, 'panel choice must not persist');
});

test('rside-tabs: a fresh mount loads into 信息 even with a stale persisted panel', async () => {
  win.localStorage.setItem('nexus.right-sidebar.panel', 'browser');
  const { nav, panels } = rsideDom();
  const handle = mountRsideTabs(nav, panels);
  assert.equal(handle.get(), 'info');
  assert.equal(panels.querySelector('[data-panel="info"]').hidden, false);
  assert.equal(panels.querySelector('[data-panel="browser"]').hidden, true);
  // The stale legacy value is cleaned up on mount.
  assert.equal(win.localStorage.getItem('nexus.right-sidebar.panel'), null);
});

test('rside-tabs: invalid set() falls back to 信息; set() of same panel re-fires', async () => {
  const { nav, panels } = rsideDom();
  const fired = [];
  const handle = mountRsideTabs(nav, panels, { onActivate: (p, prev) => fired.push([p, prev]) });
  handle.set('bogus');
  assert.equal(handle.get(), 'info');
  handle.set('info');
  assert.equal(fired.length, 3); // initial + bogus-fallback + same-panel re-fire
});

// ═══════════════════════════ document dock ═════════════════════════

function dockDom() {
  return {
    strip: el('div', 'doc-tab-strip'),
    stage: el('div', 'doc-tab-stage'),
    stash: el('div', 'doc-tab-stash'),
    overlay: el('div', 'preview-overlay hidden'),
  };
}

test('dock: LRU eviction caps the strip at 8 documents', async () => {
  const d = dockDom();
  const dock = mountDocDock({ ...d, getLang: () => 'en' });
  for (let i = 1; i <= 9; i++) {
    assert.equal(await dock.open(`C:/docs/a${i}.png`), true);
  }
  await flush();
  assert.equal(dock.list().length, 8);
  // a1 was evicted first (oldest LRU); a2 is now the head.
  assert.equal(dock.list()[0].path, 'C:/docs/a2.png');
  assert.ok(dock.list().some((t) => t.path === 'C:/docs/a9.png'));
  assert.ok(!dock.list().some((t) => t.path === 'C:/docs/a1.png'));
});

test('dock: viewer nodes move stage↔stash on switch (state preserved)', async () => {
  const d = dockDom();
  const dock = mountDocDock({ ...d, getLang: () => 'en' });
  assert.equal(await dock.open('C:/docs/one.png'), true);
  assert.equal(await dock.open('C:/docs/two.png'), true);
  await flush();
  const one = dock.list().find((t) => t.path === 'C:/docs/one.png');
  const two = dock.list().find((t) => t.path === 'C:/docs/two.png');
  assert.equal(dock.active().id, two.id); // most-recently-opened is active
  assert.equal(d.stage.contains(two.viewer), true);
  assert.equal(d.stash.contains(one.viewer), true);
  // switch back: the SAME node instance moves (no remount)
  const oneBefore = one.viewer;
  const twoBefore = two.viewer;
  // Activate `one` by re-opening (touch + activate).
  assert.equal(await dock.open('C:/docs/one.png'), true);
  assert.equal(dock.active().id, one.id);
  assert.equal(d.stage.contains(oneBefore), true);
  assert.equal(d.stash.contains(twoBefore), true);
  assert.equal(dock.list().find((t) => t.path === 'C:/docs/one.png').viewer, oneBefore);
});

test('dock: middle-click closes a tab', async () => {
  const d = dockDom();
  const dock = mountDocDock({ ...d, getLang: () => 'en' });
  assert.equal(await dock.open('C:/docs/x.png'), true);
  assert.equal(await dock.open('C:/docs/y.png'), true);
  await flush();
  assert.equal(dock.list().length, 2);
  const chip = d.strip.querySelector('.doc-tab[title="C:/docs/x.png"]') ?? d.strip.children[0];
  chip.dispatchEvent(new win.MouseEvent('auxclick', { button: 1, bubbles: true }));
  assert.equal(dock.list().length, 1);
  assert.equal(dock.list()[0].path, 'C:/docs/y.png');
});

test('dock: unsupported paths are rejected (external fallback reachable)', async () => {
  const d = dockDom();
  const dock = mountDocDock({ ...d, getLang: () => 'en' });
  assert.equal(await dock.open('C:/docs/app.exe'), false);
  assert.equal(dock.list().length, 0);
});

test('dock: fetch failure drops the placeholder tab (no zombie tabs)', async () => {
  const d = dockDom();
  previewOpenResults.set('C:/docs/forbidden.png', { ok: false, error: '403 forbidden' });
  const dock = mountDocDock({ ...d, getLang: () => 'en' });
  assert.equal(await dock.open('C:/docs/forbidden.png'), true); // placeholder accepted
  await flush(); // loadRec resolves, sees the error, drops the tab
  assert.equal(dock.list().length, 0);
  previewOpenResults.delete('C:/docs/forbidden.png');
});

test('dock: fullscreen moves the active viewer into the overlay; Esc returns it', async () => {
  const d = dockDom();
  const dock = mountDocDock({ ...d, getLang: () => 'en' });
  assert.equal(await dock.open('C:/docs/full.png'), true);
  await flush();
  const viewer = dock.active().viewer;
  dock.toggleFullscreen();
  assert.ok(d.overlay.classList.contains('visible'));
  assert.ok(d.overlay.querySelector('.preview-overlay-title'));
  assert.ok(d.overlay.querySelector('.preview-overlay-bar'));
  const holder = d.overlay.querySelector('.preview-overlay-stage');
  assert.ok(holder.contains(viewer));
  // Esc on the overlay exits back to the dock stage.
  d.overlay.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.ok(d.overlay.classList.contains('hidden'));
  assert.ok(d.stage.contains(viewer));
});

test('dock: dispose revokes tokens; closeAll removes every viewer', async () => {
  const d = dockDom();
  const dock = mountDocDock({ ...d, getLang: () => 'en' });
  const before = revoked.length; // earlier tests revoke; measure the delta
  assert.equal(await dock.open('C:/docs/rev1.png'), true);
  assert.equal(await dock.open('C:/docs/rev2.png'), true);
  await flush();
  assert.equal(revoked.length, before); // open revokes nothing yet
  dock.closeAll();
  assert.equal(dock.list().length, 0);
  assert.equal(revoked.length, before + 2);
});

// ═══════════════════════════ browser tabs ══════════════════════════

function fakeBrowserIpc() {
  const calls = { open: [], back: [], forward: [], reload: [], close: [], bounds: [] };
  const handlers = [];
  const requestHandlers = [];
  const pendingRequests = new Map();
  let viewSeq = 0;
  let reqSeq = 0;
  const ipc = {
    webviewOpen: async (url, bounds, viewId, hidden) => {
      const id = viewId ?? `webview-${++viewSeq}`;
      const rec = { url, viewId, hidden, returned: null };
      calls.open.push(rec);
      if (url.includes('dead')) return { ok: false, error: 'unsupported scheme — opened in system handler' };
      rec.returned = id;
      return { ok: true, viewId: id };
    },
    webviewBack: async (viewId) => { calls.back.push(viewId); return { ok: true }; },
    webviewForward: async (viewId) => { calls.forward.push(viewId); return { ok: true }; },
    webviewReload: async (viewId) => { calls.reload.push(viewId); return { ok: true }; },
    webviewClose: async (viewId) => { calls.close.push(viewId); return { ok: true }; },
    webviewBounds: async (bounds, hidden) => { calls.bounds.push({ bounds, hidden }); return { ok: true }; },
    onWebviewEvent: (cb) => { handlers.push(cb); },
    browserSyncTabs: async () => ({ ok: true }),
    onBrowserRequest: (cb) => { requestHandlers.push(cb); },
    browserResponse: (id, result) => {
      const resolve = pendingRequests.get(id);
      if (resolve) {
        pendingRequests.delete(id);
        resolve(result);
      }
    },
    request: (op, params) => new Promise((resolve) => {
      const id = ++reqSeq;
      pendingRequests.set(id, resolve);
      for (const h of requestHandlers) h({ id, op, params });
    }),
  };
  ipc.calls = calls;
  ipc.emit = (ev) => { for (const h of handlers) h(ev); };
  return ipc;
}

test('normalizeAddress: url / bare domain / local path / empty rules', () => {
  // Shared normalizer URL-normalizes bare domains (adds the trailing slash).
  assert.deepEqual(normalizeAddress('example.com'), { kind: 'url', target: 'https://example.com/' });
  assert.deepEqual(normalizeAddress('https://x.dev/p'), { kind: 'url', target: 'https://x.dev/p' });
  // host:port paths are a URL, not a local path (regression: shared logic).
  assert.deepEqual(normalizeAddress('localhost:5173/demo'), { kind: 'url', target: 'https://localhost:5173/demo' });
  // Foreign schemes are rejected, never guessed as URLs.
  assert.equal(normalizeAddress('javascript:alert(1)'), null);
  assert.deepEqual(normalizeAddress('C:\\work\\page.html'), { kind: 'local', target: 'C:\\work\\page.html' });
  assert.deepEqual(normalizeAddress('/tmp/a/b.html'), { kind: 'local', target: '/tmp/a/b.html' });
  // file:// URLs resolve to a local path.
  assert.deepEqual(normalizeAddress('file:///C:/work/a.html'), { kind: 'local', target: 'C:/work/a.html' });
  assert.equal(normalizeAddress(''), null);
  assert.equal(normalizeAddress('   '), null);
});

test('browser: external tabs cap at 4 (LRU eviction)', async () => {
  const root = el('div', 'browser-tab-root');
  const ipc = fakeBrowserIpc();
  const bt = mountBrowserTabs({ root, getLang: () => 'en', ipc, notify: () => {} });
  assert.equal(MAX_BROWSER_TABS, 4);
  for (const n of [1, 2, 3, 4, 5]) await bt.openUrl(`https://host${n}.example.com`);
  assert.equal(bt.list().length, 4);
  // URLs are canonicalized (trailing slash) by the shared normalizer.
  assert.ok(bt.list().some((t) => t.url === 'https://host5.example.com/'));
  assert.ok(!bt.list().some((t) => t.url === 'https://host1.example.com/'));
});

test('browser: local file opens as a sandboxed iframe without same-origin', async () => {
  const root = el('div', 'browser-tab-root');
  const ipc = fakeBrowserIpc();
  const bt = mountBrowserTabs({ root, getLang: () => 'en', ipc, notify: () => {} });
  const ok = await bt.openLocalFile('C:\\work\\site.html');
  assert.deepEqual(ok, { ok: true });
  const active = bt.active();
  assert.equal(active.kind, 'local');
  const frame = root.querySelector('.browser-local-frame');
  assert.ok(frame, 'iframe present in DOM');
  // iframe.sandbox is a DOMTokenList at runtime (happy-dom + real DOM) → .contains()
  assert.ok(!frame.sandbox.contains('allow-same-origin'));
  assert.ok(frame.sandbox.contains('allow-scripts'));
});

test('browser: local open failure surfaces a classified preview-open code', async () => {
  const root = el('div', 'browser-tab-root');
  const ipc = fakeBrowserIpc();
  const bt = mountBrowserTabs({ root, getLang: () => 'en', ipc, notify: () => {} });
  // Simulate the main-side previewOpen rejecting the path as outside the roots.
  previewOpenResults.set('C:\\work\\outside.html', { ok: false, error: 'path outside allowed roots' });
  try {
    const res = await ipc.request('open', { kind: 'local', target: 'C:\\work\\outside.html' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'EOUTSIDE_ROOT');
    assert.match(String(res.error), /outside allowed roots/);
    // No tab was created for the rejected path.
    assert.equal(bt.list().length, 0);
  } finally {
    previewOpenResults.delete('C:\\work\\outside.html');
  }
});

test('browser: webviewOpen failure closes the tab and notifies', async () => {
  const root = el('div', 'browser-tab-root');
  const ipc = fakeBrowserIpc();
  const notices = [];
  const bt = mountBrowserTabs({ root, getLang: () => 'en', ipc, notify: (m) => notices.push(m) });
  await bt.openUrl('https://dead.example.com');
  assert.equal(bt.list().length, 0);
  assert.ok(notices.length > 0);
});

test('browser: main-side fallback event closes the tab + toasts', async () => {
  const root = el('div', 'browser-tab-root');
  const ipc = fakeBrowserIpc();
  const notices = [];
  const bt = mountBrowserTabs({ root, getLang: () => 'en', ipc, notify: (m) => notices.push(m) });
  await bt.openUrl('https://flaky.example.com');
  assert.equal(bt.list().length, 1);
  ipc.emit({ viewId: ipc.calls.open[0].returned, type: 'fallback', url: 'https://flaky.example.com', error: 'net::ERR' });
  assert.equal(bt.list().length, 0);
  assert.ok(notices.length > 0);
});

test('browser: back/forward/reload route to the active view id', async () => {
  const root = el('div', 'browser-tab-root');
  const ipc = fakeBrowserIpc();
  const bt = mountBrowserTabs({ root, getLang: () => 'en', ipc, notify: () => {} });
  await bt.openUrl('https://nav.example.com');
  const viewId = ipc.calls.open[0].returned;
  assert.equal(bt.active().viewId, viewId);
  await bt.back();
  await bt.forward();
  bt.reload();
  assert.deepEqual(ipc.calls.back, [viewId]);
  assert.deepEqual(ipc.calls.forward, [viewId]);
  assert.deepEqual(ipc.calls.reload, [viewId]);
});

test('browser: address-bar navigation converts the active local tab in place', async () => {
  const root = el('div', 'browser-tab-root');
  const ipc = fakeBrowserIpc();
  const bt = mountBrowserTabs({ root, getLang: () => 'en', ipc, notify: () => {} });
  await bt.openLocalFile('C:\\work\\page.html');
  assert.equal(bt.active().kind, 'local');
  await bt.navigateActive('https://converted.example.com');
  assert.equal(bt.list().length, 1);
  const active = bt.active();
  assert.equal(active.kind, 'external');
  assert.equal(active.url, 'https://converted.example.com/');
  assert.ok(active.viewId, 'a WebContentsView id was assigned');
});

test('browser: title events rename the tab; hidden panels hide the views', async () => {
  const root = el('div', 'browser-tab-root');
  const ipc = fakeBrowserIpc();
  const bt = mountBrowserTabs({ root, getLang: () => 'en', ipc, notify: () => {} });
  await bt.openUrl('https://title.example.com');
  const viewId = ipc.calls.open[0].returned;
  ipc.emit({ viewId, type: 'title', title: 'My Page' });
  assert.equal(bt.active().name, 'My Page');
  bt.setPanelVisible(false);
  assert.equal(ipc.calls.bounds.at(-1).hidden, true);
  bt.setPanelVisible(true);
  assert.equal(ipc.calls.bounds.at(-1).hidden, false);
});

test('browser: dispose closes every view and removes the DOM', async () => {
  const root = el('div', 'browser-tab-root');
  const ipc = fakeBrowserIpc();
  const bt = mountBrowserTabs({ root, getLang: () => 'en', ipc, notify: () => {} });
  await bt.openUrl('https://gone1.example.com');
  await bt.openUrl('https://gone2.example.com');
  const closesBefore = ipc.calls.close.length;
  bt.dispose();
  assert.equal(ipc.calls.close.length - closesBefore, 2);
  assert.equal(root.querySelector('.browser-tab-strip'), null);
});

test('browser: syncs tab snapshots to main and tags local iframes for inspect', async () => {
  const root = el('div', 'browser-tab-root');
  const base = fakeBrowserIpc();
  const syncs = [];
  const ipc = {
    ...base,
    browserSyncTabs: async (tabs) => { syncs.push(tabs); return { ok: true }; },
  };
  const bt = mountBrowserTabs({ root, getLang: () => 'en', ipc, notify: () => {} });
  await bt.openUrl('https://sync.example.com');
  let last = syncs.at(-1);
  assert.equal(last.length, 1);
  assert.equal(last[0].kind, 'external');
  assert.equal(last[0].active, true);
  assert.ok(last[0].viewId, 'snapshot carries the main-side viewId');

  await bt.openLocalFile('C:\\work\\sync.html');
  const frame = root.querySelector('.browser-local-frame');
  assert.ok(frame.src.includes('nexusInspect=1'), 'local iframe requests the inspect bridge');
  last = syncs.at(-1);
  assert.equal(last.length, 2);
  assert.equal(last.find((t) => t.kind === 'local').active, true);
  bt.dispose();
});

test('browser: reload keeps the inspect bridge and agent open requests surface the panel', async () => {
  const root = el('div', 'browser-tab-root');
  const ipc = fakeBrowserIpc();
  let needPanel = 0;
  const bt = mountBrowserTabs({
    root,
    getLang: () => 'en',
    ipc,
    notify: () => {},
    onNeedPanel: () => { needPanel++; },
  });
  await bt.openLocalFile('C:\\work\\local.html');
  const frame = root.querySelector('.browser-local-frame');
  frame.dispatchEvent(new win.Event('load'));
  bt.reload();
  assert.ok(frame.src.includes('nexusInspect=1'), 'reload keeps the inspect bridge query');
  frame.dispatchEvent(new win.Event('load'));

  const res = await ipc.request('open', {
    kind: 'external',
    target: 'https://agent.example.com/demo',
    timeoutMs: 500,
  });
  assert.equal(needPanel, 1);
  assert.equal(res.ok, true);
  assert.equal(res.data.ready, true);
  assert.equal(res.data.kind, 'external');
  assert.equal(res.data.url, 'https://agent.example.com/demo');
  assert.equal(bt.active().id, res.data.tabId);
  assert.equal(bt.active().url, 'https://agent.example.com/demo');
  assert.equal(ipc.calls.open.at(-1).url, 'https://agent.example.com/demo');
  assert.equal(res.data.tabs.length, 2);
  bt.dispose();
});

test('browser: agent open request for a local HTML file waits for load', async () => {
  const root = el('div', 'browser-tab-root');
  const ipc = fakeBrowserIpc();
  let needPanel = 0;
  const bt = mountBrowserTabs({
    root,
    getLang: () => 'en',
    ipc,
    notify: () => {},
    onNeedPanel: () => { needPanel++; },
  });
  const pending = ipc.request('open', {
    kind: 'local',
    target: 'C:\\work\\agent.html',
    timeoutMs: 500,
  });
  await flush();
  await flush();
  const frame = root.querySelector('.browser-local-frame');
  assert.ok(frame, 'iframe mounted');
  assert.ok(frame.src.includes('nexusInspect=1'));
  frame.dispatchEvent(new win.Event('load'));
  const res = await pending;
  assert.equal(needPanel, 1);
  assert.equal(res.ok, true);
  assert.equal(res.data.kind, 'local');
  assert.equal(res.data.ready, true);
  assert.equal(res.data.url, 'C:\\work\\agent.html');
  assert.equal(bt.active().id, res.data.tabId);
  assert.equal(res.data.tabs.find((t) => t.id === res.data.tabId).active, true);
  bt.dispose();
});

test('browser: local inspect/click/hover/scroll requests use iframe bridge and native point', async () => {
  const root = el('div', 'browser-tab-root');
  const ipc = fakeBrowserIpc();
  const bt = mountBrowserTabs({ root, getLang: () => 'en', ipc, notify: () => {} });
  await bt.openLocalFile('C:\\work\\interactive.html');
  const frame = root.querySelector('.browser-local-frame');
  frame.dispatchEvent(new win.Event('load'));
  const postLog = [];
  const fakeFrameWin = {
    postMessage(msg) {
      postLog.push(msg);
      let result;
      if (msg.op === 'locate') {
        result = { ok: true, data: { ok: true, visible: true, point: { x: 30, y: 40, cssX: 30, cssY: 40 } } };
      } else if (msg.op === 'inspect') {
        result = { ok: true, data: { title: 'T', url: 'nexus-preview://x' } };
      } else {
        result = { ok: true, data: { ok: true, input: 'synthetic-js' } };
      }
      setTimeout(() => {
        win.dispatchEvent(
          new win.MessageEvent('message', {
            data: { __nexusBrowserRpcResult: msg.__nexusBrowserRpc, result },
            source: fakeFrameWin,
          }),
        );
      }, 0);
    },
  };
  Object.defineProperty(frame, 'contentWindow', { value: fakeFrameWin, configurable: true });
  const rectVisible = () => ({
    left: 100, top: 50, width: 400, height: 300, right: 500, bottom: 350, x: 100, y: 50, toJSON() {},
  });
  frame.getBoundingClientRect = rectVisible;
  const origEfp = document.elementFromPoint;
  document.elementFromPoint = () => frame;
  try {
    const tabId = bt.active().id;
    const clicked = await ipc.request('click', {
      tabId,
      spec: { selector: '#tab2', index: 0, waitMs: 0 },
    });
    assert.equal(clicked.ok, true);
    assert.deepEqual(clicked.data.needsNativeInput, { op: 'click', x: 130, y: 90 });
    assert.equal(clicked.data.input, undefined, 'main labels the replay as native-mouse');

    // Non-visible iframe falls back to the in-page DOM click.
    frame.getBoundingClientRect = () => ({
      left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON() {},
    });
    const fallback = await ipc.request('click', {
      tabId,
      spec: { selector: '#tab2', index: 0, waitMs: 0 },
    });
    assert.equal(fallback.ok, true);
    assert.equal(fallback.data.input, 'synthetic-js');
    // The DOM fallback is labelled explicitly — never a silent click.
    assert.match(String(fallback.data.fallbackReason), /hidden or occluded|iframe not visible/i);

    frame.getBoundingClientRect = rectVisible;
    const hovered = await ipc.request('hover', {
      tabId,
      spec: { selector: '#tab2', index: 0, waitMs: 0 },
    });
    assert.deepEqual(hovered.data.needsNativeInput, { op: 'hover', x: 130, y: 90 });

    const scrolled = await ipc.request('scroll', {
      tabId,
      spec: { direction: 'down', amount: 300, waitMs: 0 },
    });
    assert.equal(scrolled.ok, true);
    const inspected = await ipc.request('inspect', { tabId, spec: { selector: 'body' } });
    assert.equal(inspected.ok, true);
    assert.equal(inspected.data.title, 'T');
    assert.ok(postLog.some((m) => m.op === 'locate'));
    // Visible click/hover ask main for a trusted native event instead of
    // synthesizing a DOM event inside the iframe.
    assert.equal(postLog.filter((m) => m.op === 'hover').length, 0);
    assert.ok(postLog.some((m) => m.op === 'click'), 'hidden fallback used DOM click');
    assert.ok(postLog.some((m) => m.op === 'scroll'));
    assert.ok(postLog.some((m) => m.op === 'inspect'));
  } finally {
    document.elementFromPoint = origEfp;
    bt.dispose();
  }
});
