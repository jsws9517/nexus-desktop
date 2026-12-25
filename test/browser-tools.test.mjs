import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

const electronStub = [
  'const ipcHandles = new Map();',
  'const ipcListeners = new Map();',
  'export const __ipc = { handles: ipcHandles, listeners: ipcListeners };',
  'export const app = { getPath: () => "", on: () => {} };',
  'export const ipcMain = {',
  '  handle: (ch, fn) => { ipcHandles.set(ch, fn); },',
  '  on: (ch, fn) => {',
  '    if (!ipcListeners.has(ch)) ipcListeners.set(ch, []);',
  '    ipcListeners.get(ch).push(fn);',
  '  },',
  '};',
  'export const protocol = { registerSchemesAsPrivileged: () => {}, handle: () => {} };',
  'export class BrowserWindow { constructor() {} isDestroyed() { return true; } }',
  'export const shell = { openExternal: async () => {} };',
  'export const session = { fromPartition: () => ({ setPermissionRequestHandler: () => {}, webRequest: { onBeforeRequest: () => {} } }) };',
  'export const nativeImage = {',
  '  createFromBuffer(buf) {',
  '    const hook = globalThis.__nativeImageCreateFromBuffer;',
  '    if (hook) return hook(buf);',
  '    return { toPNG: () => Buffer.alloc(0), isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }), toBitmap: () => Buffer.alloc(0) };',
  '  },',
  '  createFromBitmap(bitmap, opts) {',
  '    const hook = globalThis.__nativeImageCreateFromBitmap;',
  '    if (hook) return hook(bitmap, opts);',
  '    return { toPNG: () => Buffer.alloc(0), isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) };',
  '  },',
  '};',
  'export const utilityProcess = { fork: () => { throw new Error("no fork"); } };',
  'export class WebContentsView {',
  '  constructor() {',
  '    const wc = {',
  '      _destroyed: false, _zoom: 1, sent: [], listeners: new Map(), focused: false,',
  '      url: "about:blank", title: "",',
  '      setZoomFactor(z) { this._zoom = z; },',
  '      getZoomFactor() { return this._zoom; },',
  '      setWindowOpenHandler() {},',
  '      on(ev, fn) { if (!this.listeners.has(ev)) this.listeners.set(ev, []); this.listeners.get(ev).push(fn); },',
  '      focus() { this.focused = true; },',
  '      isDestroyed() { return this._destroyed; },',
  '      close() { this._destroyed = true; },',
  '      getURL() { return this.url; },',
  '      getTitle() { return this.title; },',
  '      navigationHistory: { canGoBack: () => false, canGoForward: () => false, goBack() {}, goForward() {} },',
  '      async loadURL(u) { this.url = u; },',
  '      reload() {},',
  '      executeJavaScript(expr) {',
  '        if (globalThis.__webviewEval) return Promise.resolve(globalThis.__webviewEval(expr, this));',
  '        return Promise.resolve(null);',
  '      },',
  '      sendInputEvent(ev) { this.sent.push(ev); },',
  '      session: {},',
  '    };',
  '    this.webContents = wc;',
  '    globalThis.__lastWebContentsView = this;',
  '  }',
  '  setBounds(b) { this.bounds = b; }',
  '  setVisible(v) { this.visible = v; }',
  '}',
].join('\n');

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: 'electron-stub:', shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'electron-stub:') {
      return { format: 'module', shortCircuit: true, source: electronStub };
    }
    return nextLoad(url, context);
  },
});

const { __ipc } = await import('electron');
const { CHANNELS } = await import(pathToFileURL(join(dist, 'ipc', 'channels.js')));
const { mcpHub } = await import(pathToFileURL(join(dist, 'main', 'mcp-hub.js')));
const {
  BROWSER_TOOL_DEFS,
  callBrowserTool,
  normalizeOpenTarget,
  normalizeHttpUrl,
  normalizeLocalPath,
} = await import(pathToFileURL(join(dist, 'main', 'browser-tools.js')));
const {
  sanitizeTabSnapshots,
  setBrowserTabSnapshotsForTest,
  resetBrowserBridgeForTest,
  installBrowserBridge,
  sendNativeWindowInput,
  cancelPendingBrowserRequests,
  requestBrowserRenderer,
} = await import(pathToFileURL(join(dist, 'main', 'browser-bridge.js')));
const { normalizeWaitOptions, describeCoveredBy, classifyLocateVerdict, runSelectorWait } = await import(
  pathToFileURL(join(dist, 'shared', 'browser-inspect.js'))
);
const { classifyPreviewOpenError } = await import(
  pathToFileURL(join(dist, 'shared', 'preview.js'))
);

function fakeBridgeWindow(onSend) {
  const mainFrame = {};
  const sent = [];
  const wc = {
    mainFrame,
    getZoomFactor: () => 1,
    sendInputEvent: () => {},
    // Fake capturePage for the window-capture path (browser_screenshot local tabs).
    capturePage: () =>
      Promise.resolve({
        isEmpty: () => false,
        toPNG: () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]),
        getSize: () => ({ width: 800, height: 600 }),
      }),
    send: (channel, payload) => {
      sent.push({ channel, payload });
      if (onSend) onSend(channel, payload, mainFrame);
    },
  };
  const win = { isDestroyed: () => false, webContents: wc };
  return { win, mainFrame, sent, wc };
}

function emitRendererResponse(mainFrame, id, result) {
  const listeners = __ipc.listeners.get(CHANNELS.browserResponse) || [];
  for (const fn of listeners) fn({ senderFrame: mainFrame }, { id, result });
}

test('mcp-hub injects the browser_* tool family as a builtin server', () => {
  const tools = mcpHub.getTools();
  const names = tools.map((t) => t.name);
  for (const def of BROWSER_TOOL_DEFS) {
    assert.ok(names.includes(def.name), `missing ${def.name}`);
    assert.equal(tools.find((t) => t.name === def.name).server, 'browser');
  }
  assert.equal(BROWSER_TOOL_DEFS.length, 7);
  for (const n of ['browser_tabs', 'browser_open', 'browser_inspect', 'browser_click', 'browser_hover', 'browser_scroll', 'browser_screenshot']) {
    assert.ok(names.includes(n), `missing ${n}`);
  }
  const servers = mcpHub.servers();
  const browser = servers.find((s) => s.name === 'browser');
  assert.ok(browser, 'browser internal server is listed');
  assert.equal(browser.internal, true);
  assert.equal(browser.connected, true);
  assert.equal(browser.toolCount, BROWSER_TOOL_DEFS.length);
});

test('browser bridge sanitizes snapshots and browser_tools report no tabs', async () => {
  resetBrowserBridgeForTest();
  assert.deepEqual(
    sanitizeTabSnapshots([
      { id: 'bt-1', name: 'Page', url: 'https://x', kind: 'external', viewId: 'wv-1', active: true, loading: false },
      { id: '', name: 'bad' },
      null,
    ]).map((t) => t.id),
    ['bt-1'],
  );
  setBrowserTabSnapshotsForTest([]);
  const empty = await callBrowserTool('browser_tabs', {});
  assert.equal(empty.isError, false);
  const parsed = JSON.parse(empty.content);
  assert.equal(parsed.count, 0);
  assert.ok(parsed.note);

  const inspect = await callBrowserTool('browser_inspect', {});
  assert.equal(inspect.isError, true);
  const click = await callBrowserTool('browser_click', {});
  assert.equal(click.isError, true);
  const hover = await callBrowserTool('browser_hover', {});
  assert.equal(hover.isError, true);
  const scroll = await callBrowserTool('browser_scroll', {});
  assert.equal(scroll.isError, true);
});

test('browser_inspect resolves the active external tab and surfaces view errors', async () => {
  resetBrowserBridgeForTest();
  setBrowserTabSnapshotsForTest([
    { id: 'bt-1', name: 'Local', url: 'C:/a.html', kind: 'local', active: false, loading: false },
    { id: 'bt-2', name: 'Site', url: 'https://example.com', kind: 'external', viewId: 'wv-missing', active: true, loading: false },
  ]);
  const tabs = JSON.parse((await callBrowserTool('browser_tabs', {})).content);
  assert.equal(tabs.activeTabId, 'bt-2');
  const res = await callBrowserTool('browser_inspect', { selector: 'body' });
  assert.equal(res.isError, true);
  const body = JSON.parse(res.content);
  assert.equal(body.tab.id, 'bt-2');
  assert.match(body.error, /unknown browser view/);
});

test('browser_open normalizes local HTML paths and http(s) URLs', () => {
  assert.deepEqual(normalizeOpenTarget({ url: 'example.com' }), {
    ok: true,
    kind: 'external',
    target: 'https://example.com/',
  });
  assert.deepEqual(normalizeOpenTarget({ url: 'http://localhost:3000/demo?x=1' }), {
    ok: true,
    kind: 'external',
    target: 'http://localhost:3000/demo?x=1',
  });
  assert.deepEqual(normalizeOpenTarget({ path: 'C:/work/index.html' }), {
    ok: true,
    kind: 'local',
    target: 'C:/work/index.html',
  });
  assert.deepEqual(normalizeOpenTarget({ target: 'C:\\work\\page.htm' }), {
    ok: true,
    kind: 'local',
    target: 'C:\\work\\page.htm',
  });
  assert.deepEqual(normalizeOpenTarget({ target: 'localhost:5173/demo' }), {
    ok: true,
    kind: 'external',
    target: 'https://localhost:5173/demo',
  });
  assert.equal(normalizeHttpUrl('javascript:alert(1)'), null);
  assert.equal(normalizeHttpUrl('file:///C:/a.html'), null);
  assert.equal(normalizeLocalPath('relative/page.html'), null);
  assert.equal(normalizeOpenTarget({ path: 'C:/work/page.txt' }).ok, false);
  assert.equal(normalizeOpenTarget({ path: 'page.html' }).ok, false);
  assert.equal(normalizeOpenTarget({ path: 'C:/a.html', url: 'https://b.example' }).ok, false);
  assert.equal(normalizeOpenTarget({ url: 'not a url' }).ok, false);
  assert.equal(normalizeOpenTarget({}).ok, false);
});

test('browser_open forwards to the renderer bridge and updates tab snapshots', async () => {
  resetBrowserBridgeForTest();
  const openReqs = [];
  const { win, mainFrame } = fakeBridgeWindow((channel, req, frame) => {
    if (channel !== CHANNELS.browserRequest) return;
    openReqs.push(req);
    if (req.op === 'open') {
      const target = req.params.target;
      const tabs = [
        { id: 'bt-7', name: 'Agent Page', url: target, kind: req.params.kind, active: true, loading: false },
      ];
      queueMicrotask(() =>
        emitRendererResponse(frame, req.id, {
          ok: true,
          data: { tabId: 'bt-7', name: 'Agent Page', url: target, kind: req.params.kind, ready: true, tabs },
        }),
      );
    } else if (req.op === 'activate') {
      queueMicrotask(() =>
        emitRendererResponse(frame, req.id, {
          ok: true,
          data: { tabId: req.params.tabId, tabs: [] },
        }),
      );
    }
  });
  installBrowserBridge({ getWin: () => win });

  const missing = await callBrowserTool('browser_open', {});
  assert.equal(missing.isError, true);

  const res = await callBrowserTool('browser_open', { url: 'example.com' });
  assert.equal(res.isError, false);
  const body = JSON.parse(res.content);
  assert.equal(body.ok, true);
  assert.equal(body.ready, true);
  assert.equal(body.tab.id, 'bt-7');
  assert.equal(body.tab.kind, 'external');
  assert.equal(openReqs.at(-1).op, 'open');
  assert.equal(openReqs.at(-1).params.kind, 'external');
  assert.equal(openReqs.at(-1).params.target, 'https://example.com/');

  const tabs = JSON.parse((await callBrowserTool('browser_tabs', {})).content);
  assert.equal(tabs.count, 1);
  assert.equal(tabs.activeTabId, 'bt-7');
  assert.equal(tabs.tabs[0].url, 'https://example.com/');
  assert.equal(mainFrame !== undefined, true);
});

test('browser click/hover/scroll on a local tab requests renderer and replays trusted input', async () => {
  resetBrowserBridgeForTest();
  const sentInputs = [];
  const ops = [];
  const { win, wc } = fakeBridgeWindow((channel, req, frame) => {
    if (channel !== CHANNELS.browserRequest) return;
    ops.push(req.op);
    if (req.op === 'activate') {
      queueMicrotask(() =>
        emitRendererResponse(frame, req.id, {
          ok: true,
          data: {
            tabId: req.params.tabId,
            tabs: [
              { id: 'bt-1', name: 'Local', url: 'C:/a.html', kind: 'local', active: true, loading: false },
            ],
          },
        }),
      );
      return;
    }
    if (req.op === 'click' || req.op === 'hover') {
      queueMicrotask(() =>
        emitRendererResponse(frame, req.id, {
          ok: true,
          data: {
            ok: true,
            matched: 1,
            index: 0,
            visible: true,
            point: { x: 20, y: 30, cssX: 20, cssY: 30 },
            needsNativeInput: { op: req.op, x: 120, y: 220 },
          },
        }),
      );
      return;
    }
    if (req.op === 'scroll') {
      queueMicrotask(() =>
        emitRendererResponse(frame, req.id, {
          ok: true,
          data: { ok: true, mode: 'down', scroll: { y: 600 } },
        }),
      );
      return;
    }
    if (req.op === 'state') {
      queueMicrotask(() =>
        emitRendererResponse(frame, req.id, {
          ok: true,
          data: { url: 'C:/a.html', title: 'Local', readyState: 'complete', scroll: { x: 0, y: 0 } },
        }),
      );
      return;
    }
    if (req.op === 'list') {
      queueMicrotask(() =>
        emitRendererResponse(frame, req.id, {
          ok: true,
          data: { tabs: [{ id: 'bt-1', name: 'Local', url: 'C:/a.html', kind: 'local', active: true, loading: false }] },
        }),
      );
    }
  });
  wc.sendInputEvent = (ev) => sentInputs.push(ev);
  installBrowserBridge({ getWin: () => win });
  setBrowserTabSnapshotsForTest([
    { id: 'bt-1', name: 'Local', url: 'C:/a.html', kind: 'local', active: true, loading: false },
  ]);

  const clicked = await callBrowserTool('browser_click', { selector: '#tab-2', waitMs: 0 });
  assert.equal(clicked.isError, false);
  const clickBody = JSON.parse(clicked.content);
  assert.equal(clickBody.ok, true);
  assert.equal(clickBody.action.input, 'native-mouse');
  assert.deepEqual(clickBody.action.displayPoint, { x: 120, y: 220 });
  // Post-action page state is read back and attached to the result.
  assert.equal(clickBody.action.page.readyState, 'complete');
  assert.equal(clickBody.action.page.url, 'C:/a.html');
  assert.deepEqual(sentInputs.map((e) => e.type), ['mouseMove', 'mouseDown', 'mouseUp']);

  const hovered = await callBrowserTool('browser_hover', { selector: '#tab-2', waitMs: 0 });
  assert.equal(hovered.isError, false);
  const hoverBody = JSON.parse(hovered.content);
  assert.equal(hoverBody.action.input, 'native-mouse-move');
  assert.deepEqual(sentInputs.slice(3).map((e) => e.type), ['mouseMove']);

  const scrolled = await callBrowserTool('browser_scroll', { direction: 'down', amount: 400, waitMs: 0 });
  assert.equal(scrolled.isError, false);
  const scrollBody = JSON.parse(scrolled.content);
  assert.equal(scrollBody.action.mode, 'down');
  assert.ok(ops.includes('click') && ops.includes('hover') && ops.includes('scroll'));
});

test('browser bridge native input scales window coordinates by zoom factor', () => {
  resetBrowserBridgeForTest();
  const sent = [];
  const wc = {
    mainFrame: {},
    getZoomFactor: () => 1.25,
    sendInputEvent: (e) => sent.push(e),
    send: () => {},
  };
  const win = { isDestroyed: () => false, webContents: wc };
  installBrowserBridge({ getWin: () => win });
  const res = sendNativeWindowInput({ op: 'click', x: 100.4, y: 50.2 });
  assert.equal(res.ok, true);
  assert.equal(res.x, 126);
  assert.equal(res.y, 63);
  assert.deepEqual(sent.map((e) => e.type), ['mouseMove', 'mouseDown', 'mouseUp']);
  assert.equal(sent[1].button, 'left');
  assert.equal(sent[1].clickCount, 1);
  assert.equal(sendNativeWindowInput({ op: 'hover', x: NaN, y: 1 }).ok, false);
});

test('webview click/hover use native input events and scroll inspects the page', async () => {
  const {
    installWebviewHandlers,
    clickWebview,
    hoverWebview,
    scrollWebview,
  } = await import(pathToFileURL(join(dist, 'main', 'webview-manager.js')));
  const events = [];
  const fakeWin = {
    isDestroyed: () => false,
    contentView: { addChildView: () => {}, removeChildView: () => {} },
  };
  installWebviewHandlers({ getWin: () => fakeWin, pushEvent: (e) => events.push(e) });
  globalThis.__lastWebContentsView = null;
  const openHandler = __ipc.handles.get(CHANNELS.webviewOpen);
  assert.equal(typeof openHandler, 'function');
  const opened = await openHandler(
    {},
    { url: 'https://example.com', bounds: { x: 0, y: 0, width: 800, height: 600 }, hidden: false },
  );
  assert.equal(opened.ok, true);
  assert.equal(opened.url, 'https://example.com');
  const view = globalThis.__lastWebContentsView;
  assert.ok(view);
  view.webContents._zoom = 1.25;

  globalThis.__webviewEval = async (expr) => {
    if (expr.includes('return __nexusLocate(spec)')) {
      return {
        ok: true,
        matched: 3,
        index: 1,
        visible: true,
        hitTest: { hit: true },
        element: { tag: 'button' },
        point: { x: 40, y: 20, cssX: 40.4, cssY: 20.2, viewport: { width: 800, height: 600 } },
      };
    }
    if (expr.includes('return __nexusScroll(spec)')) return { ok: true, mode: 'down', scroll: { y: 600 } };
    if (expr.includes('return __nexusInspect(spec)')) return { title: 'Example', ok: true };
    return null;
  };
  try {
    const clicked = await clickWebview(opened.viewId, { selector: '.tab', index: 1, waitMs: 0 });
    assert.equal(clicked.ok, true);
    assert.equal(clicked.data.input, 'native-mouse');
    assert.deepEqual(view.webContents.sent.map((e) => e.type), ['mouseMove', 'mouseDown', 'mouseUp']);
    assert.equal(view.webContents.sent[0].x, Math.round(40.4 * 1.25));
    assert.equal(view.webContents.sent[0].y, Math.round(20.2 * 1.25));
    assert.equal(view.webContents.focused, true);

    const hovered = await hoverWebview(opened.viewId, { selector: '.tab', index: 1, waitMs: 0 });
    assert.equal(hovered.ok, true);
    assert.equal(hovered.data.input, 'native-mouse');
    assert.deepEqual(view.webContents.sent.slice(3).map((e) => e.type), ['mouseMove']);

    const scrolled = await scrollWebview(opened.viewId, { direction: 'down', amount: 300, waitMs: 0 });
    assert.equal(scrolled.ok, true);
    assert.equal(scrolled.data.mode, 'down');

    globalThis.__webviewEval = async () => ({
      ok: true,
      matched: 1,
      index: 0,
      visible: true,
      hitTest: { hit: false, coveredBy: { tag: 'div', id: 'overlay' } },
      element: {},
      point: { cssX: 1, cssY: 1 },
    });
    const blocked = await clickWebview(opened.viewId, { selector: '#under', index: 0, waitMs: 0 });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /covered by <div#overlay>/);
  } finally {
    delete globalThis.__webviewEval;
    delete globalThis.__lastWebContentsView;
  }
});

test('normalizeWaitOptions clamps timeoutMs and normalizes waitForSelector', () => {
  assert.equal(normalizeWaitOptions({}).timeoutMs, 5000);
  assert.equal(normalizeWaitOptions({ timeoutMs: 1 }).timeoutMs, 100);
  assert.equal(normalizeWaitOptions({ timeoutMs: 999999 }).timeoutMs, 30000);
  assert.deepEqual(normalizeWaitOptions({ waitForSelector: '  #go  ' }).waitForSelector, '#go');
  assert.equal(normalizeWaitOptions({ waitForSelector: 42 }).waitForSelector, undefined);
});

test('describeCoveredBy formats hit-test coverage consistently', () => {
  assert.equal(describeCoveredBy({ hit: true }), null);
  assert.equal(describeCoveredBy(null), null);
  assert.equal(
    describeCoveredBy({ hit: false, coveredBy: { tag: 'div', id: 'overlay' } }),
    'element is covered by <div#overlay>',
  );
  assert.equal(describeCoveredBy({ hit: false }), 'element is covered by <another element>');
});

test('browser_click waits for a selector before acting and clamps the timeout', async () => {
  resetBrowserBridgeForTest();
  const sentInputs = [];
  let locateCalls = 0;
  const snap = [{ id: 'bt-1', name: 'L', url: 'C:/a.html', kind: 'local', active: true, loading: false }];
  const { win, wc } = fakeBridgeWindow((channel, req, frame) => {
    if (channel !== CHANNELS.browserRequest) return;
    if (req.op === 'activate' || req.op === 'list' || req.op === 'state') {
      queueMicrotask(() =>
        emitRendererResponse(frame, req.id, { ok: true, data: { url: 'C:/a.html', readyState: 'complete', tabs: snap } }),
      );
      return;
    }
    if (req.op === 'locate') {
      locateCalls++;
      const found = locateCalls >= 2;
      queueMicrotask(() =>
        emitRendererResponse(
          frame,
          req.id,
          found
            ? { ok: true, data: { ok: true, visible: true, hitTest: { hit: true }, point: { cssX: 10, cssY: 20 } } }
            : { ok: false, error: 'no element matches selector' },
        ),
      );
      return;
    }
    if (req.op === 'click') {
      queueMicrotask(() =>
        emitRendererResponse(frame, req.id, {
          ok: true,
          data: { ok: true, needsNativeInput: { op: 'click', x: 10, y: 20 } },
        }),
      );
    }
  });
  wc.sendInputEvent = (ev) => sentInputs.push(ev);
  installBrowserBridge({ getWin: () => win });
  setBrowserTabSnapshotsForTest(snap);

  const res = await callBrowserTool('browser_click', { selector: '#go', waitForSelector: '#go', timeoutMs: 2000 });
  assert.equal(res.isError, false);
  const body = JSON.parse(res.content);
  assert.equal(body.ok, true);
  assert.ok(locateCalls >= 2, 'polled the locator until the element appeared');
  assert.equal(body.wait.selector, '#go');
  assert.equal(body.action.input, 'native-mouse');
  assert.deepEqual(sentInputs.map((e) => e.type), ['mouseMove', 'mouseDown', 'mouseUp']);
});

test('browser_click waitForSelector times out with a clear reason', async () => {
  resetBrowserBridgeForTest();
  const snap = [{ id: 'bt-1', name: 'L', url: 'C:/a.html', kind: 'local', active: true, loading: false }];
  const { win } = fakeBridgeWindow((channel, req, frame) => {
    if (channel !== CHANNELS.browserRequest) return;
    if (req.op === 'activate' || req.op === 'list' || req.op === 'state') {
      queueMicrotask(() => emitRendererResponse(frame, req.id, { ok: true, data: { url: 'C:/a.html', readyState: 'complete', tabs: snap } }));
      return;
    }
    if (req.op === 'locate') {
      queueMicrotask(() => emitRendererResponse(frame, req.id, { ok: false, error: 'no element matches selector' }));
    }
  });
  installBrowserBridge({ getWin: () => win });
  setBrowserTabSnapshotsForTest(snap);

  const res = await callBrowserTool('browser_click', { selector: '#never', waitForSelector: '#never', timeoutMs: 150 });
  assert.equal(res.isError, true);
  const body = JSON.parse(res.content);
  assert.equal(body.ok, false);
  assert.match(body.error, /timed out/);
  assert.match(body.error, /no element matches selector/);
});

test('browser_click on a covered local element is a hard error, not a silent DOM click', async () => {
  resetBrowserBridgeForTest();
  const snap = [{ id: 'bt-1', name: 'L', url: 'C:/a.html', kind: 'local', active: true, loading: false }];
  const { win } = fakeBridgeWindow((channel, req, frame) => {
    if (channel !== CHANNELS.browserRequest) return;
    if (req.op === 'activate' || req.op === 'list' || req.op === 'state') {
      queueMicrotask(() => emitRendererResponse(frame, req.id, { ok: true, data: { url: 'C:/a.html', readyState: 'complete', tabs: snap } }));
      return;
    }
    if (req.op === 'locate') {
      // Visible but covered by an overlay → waitForSelector (clickable) must keep waiting.
      queueMicrotask(() =>
        emitRendererResponse(frame, req.id, {
          ok: true,
          data: { ok: true, visible: true, hitTest: { hit: false, coveredBy: { tag: 'div', id: 'modal' } }, point: { cssX: 5, cssY: 5 } },
        }),
      );
    }
  });
  installBrowserBridge({ getWin: () => win });
  setBrowserTabSnapshotsForTest(snap);

  const res = await callBrowserTool('browser_click', { selector: '#under', waitForSelector: '#under', timeoutMs: 150 });
  assert.equal(res.isError, true);
  const body = JSON.parse(res.content);
  assert.match(body.error, /covered by <div#modal>/);
});

test('cancelPendingBrowserRequests rejects outstanding requests without waiting for the timer', async () => {
  resetBrowserBridgeForTest();
  const { win } = fakeBridgeWindow(() => {}); // renderer never responds
  installBrowserBridge({ getWin: () => win });
  setBrowserTabSnapshotsForTest([{ id: 'bt-1', name: 'L', url: 'C:/a.html', kind: 'local', active: true, loading: false }]);

  // A 60s request that would hang if not cancelled: cancel it and observe the
  // rejection resolves immediately with the cancel reason.
  const pending = requestBrowserRenderer('inspect', { tabId: 'bt-1' }, 60000);
  cancelPendingBrowserRequests('bridge reset');
  const got = await pending.then(
    () => ({ resolved: true }),
    (e) => ({ rejected: e.message }),
  );
  assert.equal(got.rejected, 'bridge reset');
});

test('classifyLocateVerdict classifies locate samples into not-found/hidden/covered', () => {
  // visible + un-covered → ok
  assert.deepEqual(
    classifyLocateVerdict({ ok: true, data: { visible: true, hitTest: { hit: true } } }),
    { state: 'ok' },
  );
  // not covered matters only when requireClickable (click/hover)
  const covered = { ok: true, data: { visible: true, hitTest: { hit: false, coveredBy: { tag: 'div', id: 'ov' } } } };
  assert.equal(classifyLocateVerdict(covered, { requireClickable: true }).state, 'covered');
  assert.deepEqual(classifyLocateVerdict(covered, { requireClickable: false }), { state: 'ok' });
  // hidden
  assert.deepEqual(classifyLocateVerdict({ ok: true, data: { visible: false } }), { state: 'hidden', reason: 'element is not visible' });
  // retryable not-found keeps the underlying reason
  assert.deepEqual(classifyLocateVerdict({ ok: false, error: 'no element matches selector' }), { state: 'not-found', reason: 'no element matches selector' });
  // hard errors fail fast
  assert.equal(classifyLocateVerdict({ ok: false, error: 'unknown browser view' }).state, 'error');
  assert.equal(classifyLocateVerdict({ ok: false, error: 'invalid selector: bad' }).state, 'error');
});

test('runSelectorWait polls until visible, fails fast on hard errors, and times out', async () => {
  // poll-then-appear: two misses then a hit.
  let calls = 0;
  let t = 0;
  const appear = await runSelectorWait({
    selector: '#go',
    timeoutMs: 1000,
    requireClickable: true,
    probe: async () => {
      calls += 1;
      if (calls < 3) return { ok: false, error: 'no element matches selector' };
      return { ok: true, data: { visible: true, hitTest: { hit: true } } };
    },
    now: () => t,
    sleep: async (ms) => { t += ms; },
  });
  assert.equal(appear.ok, true);
  assert.equal(calls, 3, 'polled until the element appeared');
  assert.equal(appear.verdict.state, 'ok');

  // hard error: a single probe, no polling.
  let hardCalls = 0;
  const hard = await runSelectorWait({
    selector: '#x',
    timeoutMs: 1000,
    probe: async () => { hardCalls += 1; return { ok: false, error: 'invalid selector: bad' }; },
    now: () => 0,
    sleep: async () => {},
  });
  assert.equal(hard.ok, false);
  assert.equal(hardCalls, 1, 'hard error does not poll');
  assert.match(hard.error, /invalid selector/);

  // timeout: several polls, then a clear "timed out" reason.
  let timeoutCalls = 0;
  let t2 = 0;
  const to = await runSelectorWait({
    selector: '#never',
    timeoutMs: 100,
    probe: async () => { timeoutCalls += 1; return { ok: false, error: 'no element matches selector' }; },
    now: () => t2,
    sleep: async (ms) => { t2 += ms; },
  });
  assert.equal(to.ok, false);
  assert.match(to.error, /timed out/);
  assert.match(to.error, /no element matches selector/);
  assert.ok(timeoutCalls > 1, 'polled several times before timing out');
});

test('classifyPreviewOpenError maps preview-open failures to stable codes', () => {
  assert.equal(classifyPreviewOpenError('invalid path'), 'EFILE_NOT_FOUND');
  assert.equal(classifyPreviewOpenError('path outside allowed roots'), 'EOUTSIDE_ROOT');
  assert.equal(classifyPreviewOpenError('path outside the allowed roots'), 'EOUTSIDE_ROOT');
  assert.equal(classifyPreviewOpenError('unsupported type: unsupported'), 'EUNSUPPORTED_TYPE');
  assert.equal(classifyPreviewOpenError('executable not allowed: .exe'), 'EUNSAFE_EXT');
  assert.equal(classifyPreviewOpenError('preview too large: 5 GB exceeds the 128 MB cap'), 'E_TOO_LARGE');
  assert.equal(classifyPreviewOpenError('stat failed'), 'E_STAT_FAILED');
  assert.equal(classifyPreviewOpenError('preview IPC unavailable'), 'EOPEN_FAILED');
  assert.equal(classifyPreviewOpenError(undefined), 'EOPEN_FAILED');
});

test('browser_open local failure carries the classified preview-open code', async () => {
  resetBrowserBridgeForTest();
  const { win } = fakeBridgeWindow((channel, req, frame) => {
    if (channel !== CHANNELS.browserRequest) return;
    if (req.op === 'open') {
      // Simulate the renderer's classified local-open failure.
      queueMicrotask(() =>
        emitRendererResponse(frame, req.id, {
          ok: false,
          code: 'EOUTSIDE_ROOT',
          error: 'path outside allowed roots',
        }),
      );
      return;
    }
  });
  installBrowserBridge({ getWin: () => win });
  setBrowserTabSnapshotsForTest([]);

  const res = await callBrowserTool('browser_open', { path: 'C:/outside/secret.html' });
  assert.equal(res.isError, true);
  const body = JSON.parse(res.content);
  assert.equal(body.ok, false);
  assert.equal(body.code, 'EOUTSIDE_ROOT', 'classified code is surfaced to the agent');
  assert.match(body.error, /outside allowed roots/);
  assert.equal(body.request.kind, 'local');
});

test('browser_screenshot captures a local tab and writes an auto-authorized PNG', async () => {
  resetBrowserBridgeForTest();
  const { win } = fakeBridgeWindow((channel, req, frame) => {
    if (channel !== CHANNELS.browserRequest) return;
    if (req.op === 'activate') {
      // No tab-list payload → the tool keeps the already-set snapshot.
      queueMicrotask(() => emitRendererResponse(frame, req.id, { ok: true }));
      return;
    }
    if (req.op === 'captureRect') {
      queueMicrotask(() =>
        emitRendererResponse(frame, req.id, {
          ok: true,
          data: { x: 100, y: 50, width: 400, height: 300, kind: 'local' },
        }),
      );
      return;
    }
  });
  installBrowserBridge({ getWin: () => win });
  setBrowserTabSnapshotsForTest([
    { id: 'bt-local', name: 'site.html', url: 'C:/work/site.html', kind: 'local', active: true, loading: false },
  ]);

  const res = await callBrowserTool('browser_screenshot', {});
  assert.equal(res.isError, false, res.content);
  const body = JSON.parse(res.content);
  assert.equal(body.ok, true);
  assert.equal(body.source, 'window-capture');
  assert.equal(body.tab.kind, 'local');
  assert.equal(body.tab.id, 'bt-local');
  assert.equal(body.format, 'png');
  assert.equal(body.width, 800);
  assert.equal(body.height, 600);
  // The PNG lands in a temp `nexus-image-*` dir (auto-authorized for read_media_file).
  assert.match(body.path, /nexus-image-[^/\\]+[/\\]browser-.+\.png$/);
  assert.ok(existsSync(body.path), 'the captured PNG is written to disk');
  assert.match(body.note, /read_media_file/);

  // No active tab → a no-tab error, not a crash.
  setBrowserTabSnapshotsForTest([]);
  const noTab = await callBrowserTool('browser_screenshot', {});
  assert.equal(noTab.isError, true);
  assert.match(JSON.parse(noTab.content).error, /Call browser_open|browser_tabs/);
});

// ── full-page capture (scroll + stitch) ───────────────────────────────────

test('stitchVerticalPngs tiles frames vertically and honors the seam overlap', async () => {
  const { stitchVerticalPngs } = await import(pathToFileURL(join(dist, 'main', 'png-stitch.js')));

  // No frames / undecodable frame / mismatched widths are clean errors.
  assert.match((await import(pathToFileURL(join(dist, 'main', 'png-stitch.js')))).stitchVerticalPngs([]).error, /no frames/);

  // The default decoder (stubbed nativeImage → empty image) reports the failure.
  const noDecode = stitchVerticalPngs([Buffer.from('png'), Buffer.from('png')]);
  assert.equal(noDecode.ok, false);
  assert.match(noDecode.error, /could not be decoded/);

  // Injectable decoder: two 4x4 frames, 2px seam overlap → height 4 + 4 - 2 = 6.
  const fakeDecode = () => ({ bitmap: Buffer.alloc(4 * 4 * 4), width: 4, height: 4 });
  const fakeEncode = (bitmap, { width, height }) => ({
    isEmpty: () => false,
    toPNG: () => Buffer.from(`stitched-${width}x${height}`),
    getSize: () => ({ width, height }),
  });
  globalThis.__nativeImageCreateFromBuffer = () => ({
    isEmpty: () => false,
    getSize: () => ({ width: 4, height: 4 }),
    toBitmap: () => Buffer.alloc(4 * 4 * 4),
  });
  globalThis.__nativeImageCreateFromBitmap = fakeEncode;
  try {
    const out = stitchVerticalPngs([Buffer.from('a'), Buffer.from('b')], { overlapPx: 2 });
    assert.equal(out.ok, true);
    assert.equal(out.width, 4);
    assert.equal(out.height, 6, 'non-last frame drops its 2 overlap rows; last keeps all');
    assert.equal(out.frames, 2);
    assert.equal(out.png.toString(), 'stitched-4x6');

    // A zero-overlap stitch contributes every row (4 + 4).
    globalThis.__nativeImageCreateFromBitmap = fakeEncode;
    const tight = stitchVerticalPngs([Buffer.from('a'), Buffer.from('b')], { overlapPx: 0, decode: fakeDecode });
    assert.equal(tight.ok, true);
    assert.equal(tight.height, 8);

    // Mismatched widths are rejected, not silently blended.
    const mismatchedDecode = (buf) => ({
      bitmap: Buffer.alloc(4 * 4 * 4),
      width: buf.toString() === 'a' ? 4 : 3,
      height: 4,
    });
    const mismatch = stitchVerticalPngs([Buffer.from('a'), Buffer.from('b')], { decode: mismatchedDecode });
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.error, /mismatched widths/);
  } finally {
    delete globalThis.__nativeImageCreateFromBuffer;
    delete globalThis.__nativeImageCreateFromBitmap;
  }
});

test('browser_screenshot fullPage stitches local-tab frames into one tall PNG', async () => {
  resetBrowserBridgeForTest();
  const scrollOps = [];
  const { win } = fakeBridgeWindow((channel, req, frame) => {
    if (channel !== CHANNELS.browserRequest) return;
    if (req.op === 'activate') {
      queueMicrotask(() => emitRendererResponse(frame, req.id, { ok: true }));
      return;
    }
    if (req.op === 'captureRect') {
      queueMicrotask(() =>
        emitRendererResponse(frame, req.id, {
          ok: true,
          data: { x: 100, y: 50, width: 400, height: 300, kind: 'local' },
        }),
      );
      return;
    }
    if (req.op === 'state') {
      queueMicrotask(() =>
        emitRendererResponse(frame, req.id, {
          ok: true,
          data: {
            url: 'C:/work/site.html',
            title: 'site',
            readyState: 'complete',
            scroll: { x: 0, y: 0, scrollHeight: 1200, viewportWidth: 400, viewportHeight: 300, maxY: 900 },
          },
        }),
      );
      return;
    }
    if (req.op === 'scroll') {
      scrollOps.push(req.params.spec);
      queueMicrotask(() => emitRendererResponse(frame, req.id, { ok: true }));
      return;
    }
  });
  installBrowserBridge({ getWin: () => win });
  setBrowserTabSnapshotsForTest([
    { id: 'bt-local', name: 'site.html', url: 'C:/work/site.html', kind: 'local', active: true, loading: false },
  ]);

  // The window-region frames decode as 4x4 bitmaps; the stitched PNG is the
  // re-encoded tall image (height = (300-2) + (300-2) + 300 in device rows,
  // scaled down here to 4px frames → 2 + 2 + 4 = 8).
  globalThis.__nativeImageCreateFromBuffer = () => ({
    isEmpty: () => false,
    getSize: () => ({ width: 4, height: 4 }),
    toBitmap: () => Buffer.alloc(4 * 4 * 4),
  });
  globalThis.__nativeImageCreateFromBitmap = (bitmap, opts) => ({
    isEmpty: () => false,
    toPNG: () => Buffer.from('stitched-fullpage'),
    getSize: () => opts,
  });
  try {
    const res = await callBrowserTool('browser_screenshot', { tabId: 'bt-local', fullPage: true, settleMs: 0 });
    assert.equal(res.isError, false, res.content);
    const body = JSON.parse(res.content);
    assert.equal(body.ok, true);
    assert.equal(body.source, 'window-capture-fullpage');
    assert.equal(body.frames, 3, 'maxY 900 / viewport 300 → 3 viewport frames');
    assert.equal(body.width, 4);
    assert.equal(body.height, 8, 'non-last frames drop 2 overlap rows; last keeps all');
    assert.match(body.path, /nexus-image-[^/\\]+[/\\]browser-.+\.png$/);
    assert.ok(existsSync(body.path));

    // The page was scrolled to top, stepped down twice, then restored.
    assert.deepEqual(scrollOps, [
      { direction: 'top', waitMs: 0 },
      { direction: 'down', amount: 300, waitMs: 0 },
      { direction: 'down', amount: 300, waitMs: 0 },
      { direction: 'top', waitMs: 0 },
    ]);
  } finally {
    delete globalThis.__nativeImageCreateFromBuffer;
    delete globalThis.__nativeImageCreateFromBitmap;
  }
});

test('browser_screenshot fullPage falls back to a single viewport when the page does not overflow', async () => {
  resetBrowserBridgeForTest();
  const opsSeen = [];
  const { win } = fakeBridgeWindow((channel, req, frame) => {
    if (channel !== CHANNELS.browserRequest) return;
    opsSeen.push(req.op);
    if (req.op === 'state') {
      queueMicrotask(() =>
        emitRendererResponse(frame, req.id, {
          ok: true,
          data: {
            url: 'C:/work/site.html',
            title: 'site',
            readyState: 'complete',
            // maxY 0 → the viewport IS the whole page.
            scroll: { x: 0, y: 0, scrollHeight: 300, viewportWidth: 400, viewportHeight: 300, maxY: 0 },
          },
        }),
      );
      return;
    }
    queueMicrotask(() => emitRendererResponse(frame, req.id, { ok: true, data: {} }));
  });
  installBrowserBridge({ getWin: () => win });
  setBrowserTabSnapshotsForTest([
    { id: 'bt-flat', name: 'flat.html', url: 'C:/work/flat.html', kind: 'local', active: true, loading: false },
  ]);

  const res = await callBrowserTool('browser_screenshot', { tabId: 'bt-flat', fullPage: true, settleMs: 0 });
  assert.equal(res.isError, false, res.content);
  const body = JSON.parse(res.content);
  assert.equal(body.ok, true);
  assert.equal(body.source, 'window-capture', 'a flat page is captured with the ordinary region path');
  assert.equal(body.frames, undefined);
  assert.ok(!opsSeen.includes('scroll'), 'no scrolling happens on a flat page');
});

test('captureWebviewFullPage stitches external-view frames and reports the fast path', async () => {
  const {
    installWebviewHandlers,
    captureWebviewFullPage,
  } = await import(pathToFileURL(join(dist, 'main', 'webview-manager.js')));
  const fakeWin = {
    isDestroyed: () => false,
    contentView: { addChildView: () => {}, removeChildView: () => {} },
  };
  installWebviewHandlers({ getWin: () => fakeWin, pushEvent: () => {} });
  const openHandler = __ipc.handles.get(CHANNELS.webviewOpen);
  const opened = await openHandler(
    {},
    { url: 'https://example.com', bounds: { x: 0, y: 0, width: 800, height: 600 }, hidden: false },
  );
  assert.equal(opened.ok, true, opened.error);
  const view = globalThis.__lastWebContentsView;
  const frames = ['wv-0', 'wv-1'].map((s) => Buffer.from(s));
  let capCalls = 0;
  view.webContents.capturePage = () =>
    Promise.resolve({
      isEmpty: () => false,
      toPNG: () => frames[capCalls++],
      getSize: () => ({ width: 4, height: 4 }),
    });
  globalThis.__webviewEval = (expr) => {
    if (expr.includes('return __nexusState()')) {
      return {
        url: 'https://example.com/',
        title: 'Example',
        readyState: 'complete',
        // Two viewport-heights of overflow: maxY 1000 / viewportHeight 500 → 2 frames.
        scroll: { x: 0, y: 0, scrollHeight: 1500, viewportWidth: 800, viewportHeight: 500, maxY: 1000 },
      };
    }
    if (expr.includes('return __nexusScroll(spec)')) return { ok: true, mode: 'down' };
    return { ok: true };
  };
  globalThis.__nativeImageCreateFromBuffer = () => ({
    isEmpty: () => false,
    getSize: () => ({ width: 4, height: 4 }),
    toBitmap: () => Buffer.alloc(4 * 4 * 4),
  });
  globalThis.__nativeImageCreateFromBitmap = (bitmap, opts) => ({
    isEmpty: () => false,
    toPNG: () => Buffer.from('stitched-webview'),
    getSize: () => opts,
  });
  try {
    // Zero-overlap tiling: 4 + 4 rows.
    const cap = await captureWebviewFullPage(opened.viewId, { settleMs: 0 });
    assert.equal(cap.ok, true, cap.error);
    assert.equal(cap.single, false, 'two frames → the stitched path');
    assert.equal(cap.frames, 2);
    assert.equal(cap.width, 4);
    assert.equal(cap.height, 8);
    assert.equal(cap.png.toString(), 'stitched-webview');

    // The no-overflow fast path: one capture, no scrolling.
    capCalls = 0; // the fast path captures frames[0] again
    let scrollCalls = 0;
    globalThis.__webviewEval = (expr) => {
      if (expr.includes('return __nexusScroll(spec)')) {
        scrollCalls += 1;
        return { ok: true, mode: 'top' };
      }
      return {
        url: 'https://example.com/',
        title: 'Example',
        readyState: 'complete',
        scroll: { x: 0, y: 0, scrollHeight: 500, viewportWidth: 800, viewportHeight: 500, maxY: 0 },
      };
    };
    const single = await captureWebviewFullPage(opened.viewId, { settleMs: 0 });
    assert.equal(single.ok, true, single.error);
    assert.equal(single.single, true, 'no overflow → the fast path');
    assert.equal(single.frames, 1);
    assert.equal(scrollCalls, 0, 'the fast path never scrolls');
    assert.equal(single.png.toString(), 'wv-0');

    // An over-tall page (more than 64 viewport frames) is a clean error.
    globalThis.__webviewEval = (expr) =>
      expr.includes('return __nexusState()')
        ? {
            url: 'https://example.com/',
            title: 'Example',
            readyState: 'complete',
            scroll: { x: 0, y: 0, scrollHeight: 40000, viewportWidth: 800, viewportHeight: 500, maxY: 39500 },
          }
        : { ok: true, mode: 'top' };
    const tooTall = await captureWebviewFullPage(opened.viewId, { settleMs: 0 });
    assert.equal(tooTall.ok, false);
    assert.match(tooTall.error, /too tall|64/);
  } finally {
    delete globalThis.__webviewEval;
    delete globalThis.__nativeImageCreateFromBuffer;
    delete globalThis.__nativeImageCreateFromBitmap;
    delete globalThis.__lastWebContentsView;
  }
});

