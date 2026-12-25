import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

// Electron stub: just enough for the urlshot offscreen-window service plus the
// transitive browser-tools import chain (ipcMain handlers, WebContentsView,
// nativeImage). The fake webContents exposes global hooks so each test drives
// page eval / load / capture without a real Chromium.
const electronStub = [
  'class FakeWC {',
  '  constructor() {',
  '    this.url = "about:blank";',
  '    this.destroyed = false;',
  '    this.expressions = [];',
  '    this.listeners = new Map();',
  '  }',
  '  on(ev, fn) { if (!this.listeners.has(ev)) this.listeners.set(ev, []); this.listeners.get(ev).push(fn); return this; }',
  '  setWindowOpenHandler() {}',
  '  loadURL(u) {',
  '    this.url = u;',
  '    const err = globalThis.__urlshotLoadError;',
  '    if (err) return Promise.reject(new Error(err));',
  '    return Promise.resolve();',
  '  }',
  '  executeJavaScript(expr) {',
  '    this.expressions.push(expr);',
  '    if (globalThis.__urlshotEval) return Promise.resolve(globalThis.__urlshotEval(expr, this));',
  '    return Promise.resolve({ ok: true });',
  '  }',
  '  capturePage() {',
  '    const hook = globalThis.__urlshotCapturePage;',
  '    if (hook) return Promise.resolve(hook(this));',
  '    return Promise.resolve({',
  '      isEmpty: () => false,',
  '      toPNG: () => Buffer.from("fakepng"),',
  '      getSize: () => ({ width: 1280, height: 800 }),',
  '    });',
  '  }',
  '}',
  'export class BrowserWindow {',
  '  constructor() {',
  '    this.webContents = new FakeWC();',
  '    if (!globalThis.__urlshotWindows) globalThis.__urlshotWindows = [];',
  '    globalThis.__urlshotWindows.push(this);',
  '  }',
  '  setSize() {}',
  '  isDestroyed() { return this.webContents.destroyed; }',
  '  close() { this.webContents.destroyed = true; }',
  '}',
  'export const app = { getPath: () => "", on: () => {} };',
  'export const ipcMain = { handle: () => {}, on: () => {} };',
  'export const protocol = { registerSchemesAsPrivileged: () => {}, handle: () => {} };',
  'export const shell = { openExternal: async () => {} };',
  'export const session = { fromPartition: () => ({ setPermissionRequestHandler: () => {}, webRequest: { onBeforeRequest: () => {} } }) };',
  'export const nativeImage = {',
  '  createFromBuffer: () => ({ toPNG: () => Buffer.alloc(0), isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }), toBitmap: () => Buffer.alloc(0) }),',
  '  createFromBitmap: () => ({ toPNG: () => Buffer.alloc(0), isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) }),',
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
  '      on(ev, fn) { if (!this.listeners.has(ev)) this.listeners.set(ev, []); this.listeners.get(ev).push(fn); return this; },',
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

globalThis.__urlshotWindows = [];

const { URLSHOT_TOOL_DEFS, URLSHOT_TOOLS, callUrlshotTool, normalizeUrlshotArgs } = await import(
  pathToFileURL(join(dist, 'main', 'url-screenshot.js'))
);
const { mcpHub } = await import(pathToFileURL(join(dist, 'main', 'mcp-hub.js')));

function resetUrlshotWorld() {
  delete globalThis.__urlshotEval;
  delete globalThis.__urlshotLoadError;
  delete globalThis.__urlshotCapturePage;
}

function lastWindow() {
  return globalThis.__urlshotWindows[globalThis.__urlshotWindows.length - 1];
}

// ── defs / hub wiring ──────────────────────────────────────────────────────

test('url_screenshots ships as a hub-injected builtin (server: urlshot)', () => {
  assert.equal(URLSHOT_TOOL_DEFS.length, 1);
  assert.deepEqual([...URLSHOT_TOOLS], ['url_screenshots']);
  const def = URLSHOT_TOOL_DEFS[0];
  assert.equal(def.name, 'url_screenshots');
  assert.equal(def.server, 'urlshot');
  assert.match(def.description, /offscreen/);
  assert.match(def.description, /nexus-image/);

  const tools = mcpHub.getTools();
  const ours = tools.find((t) => t.name === 'url_screenshots');
  assert.ok(ours, 'url_screenshots is in the hub tool pool');
  assert.equal(ours.server, 'urlshot');
  assert.deepEqual(ours.inputSchema, def.inputSchema, 'the injected def keeps its schema');
});

// ── arg normalization ──────────────────────────────────────────────────────

test('normalizeUrlshotArgs clamps viewports, settles and timeouts; caps states', () => {
  const spec = normalizeUrlshotArgs({ url: 'http://localhost:8300' });
  assert.equal(spec.url, 'http://localhost:8300');
  assert.equal(spec.width, 1280);
  assert.equal(spec.height, 800);
  assert.equal(spec.settleMs, 500);
  assert.equal(spec.timeoutMs, 30000);
  assert.deepEqual(spec.states, []);

  const clamped = normalizeUrlshotArgs({
    url: 'localhost:8300/app',
    width: 10,
    height: 99999,
    settleMs: -5,
    timeoutMs: 1,
    states: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
  });
  assert.equal(clamped.width, 200, 'width floors at 200');
  assert.equal(clamped.height, 4000, 'height caps at 4000');
  assert.equal(clamped.settleMs, 0, 'settleMs floors at 0');
  assert.equal(clamped.timeoutMs, 5000, 'timeoutMs floors at 5000');
  assert.throws(
    () => normalizeUrlshotArgs({ url: 'x', states: new Array(25).fill({}) }),
    /cap is 24/,
  );
  const st = normalizeUrlshotArgs({
    url: 'http://a',
    states: [{ id: 't', selector: '.x', action: 'hover', scroll: 'bottom', waitMs: 99999 }],
  }).states[0];
  assert.equal(st.action, 'hover');
  assert.equal(st.scroll, 'bottom');
  assert.equal(st.waitMs, 5000, 'waitMs caps at 5000');
  const bare = normalizeUrlshotArgs({ url: 'localhost:8300' });
  assert.equal(bare.url, 'localhost:8300', 'raw url is kept; normalization happens at load time');
});

test('callUrlshotTool rejects a missing or foreign-scheme url before touching a window', async () => {
  resetUrlshotWorld();
  for (const args of [{}, { url: '   ' }, { url: 'file:///c:/a.html' }, { url: 'ftp://x/' }]) {
    const res = await callUrlshotTool('url_screenshots', args);
    assert.equal(res.isError, true);
    assert.match(JSON.parse(res.content).error, /url/);
  }
  assert.equal(globalThis.__urlshotWindows.length, 0, 'no window is created for a bad request');
  const unknown = await callUrlshotTool('render_inspect', {});
  assert.equal(unknown.isError, true);
  assert.match(unknown.content, /Unknown urlshot tool/);
});

// ── happy path: initial + two interaction states ──────────────────────────

test('url_screenshots captures the initial load plus selector/scroll states', async () => {
  resetUrlshotWorld();
  const res = await mcpHub.callTool('url_screenshots', {
    url: 'http://localhost:8300',
    settleMs: 0,
    timeoutMs: 5000,
    states: [
      { id: 'initial' },
      { id: 'tab-2', selector: '.tabs [data-tab="2"]', waitMs: 0 },
      { id: 'dark-bottom', selector: '#theme-toggle', action: 'click', scroll: 'bottom', waitMs: 0 },
    ],
  });
  assert.equal(res.isError, false, res.content);
  const body = JSON.parse(res.content);
  assert.equal(body.ok, true);
  assert.equal(body.url, 'http://localhost:8300/');
  assert.equal(body.captures.length, 3);
  for (const cap of body.captures) {
    assert.match(cap.path, /nexus-image-[^/\\]+[/\\]browser-.+\.png$/);
    assert.ok(existsSync(cap.path), `capture ${cap.id} written to disk`);
    assert.equal(cap.width, 1280);
    assert.equal(cap.height, 800);
  }
  assert.deepEqual(
    body.captures.map((c) => c.id),
    ['initial', 'tab-2', 'dark-bottom'],
  );
  assert.match(body.note, /read_media_file/);

  const wc = lastWindow().webContents;
  assert.equal(wc.url, 'http://localhost:8300/', 'the offscreen window loaded the normalized URL');
  // Per-state step order: state 1 no step; state 2 click; state 3 scroll THEN click.
  const kindOf = (e) =>
    e.includes('return __nexusClick(spec)')
      ? 'click'
      : e.includes('return __nexusHover(spec)')
        ? 'hover'
        : e.includes('return __nexusScroll(spec)')
          ? 'scroll'
          : 'other';
  assert.deepEqual(
    wc.expressions.map(kindOf),
    ['click', 'scroll', 'click'],
    'interactions run in state order, scroll before the state\'s click',
  );
});

// ── failed interaction still captures (the artifact shows where it stopped) ─

test('a failed selector step is reported on its capture but the capture still happens', async () => {
  resetUrlshotWorld();
  globalThis.__urlshotEval = (expr) =>
    expr.includes('return __nexusClick(spec)') && expr.includes('"#gone"')
      ? { ok: false, error: 'no element matches selector' }
      : { ok: true };
  const res = await callUrlshotTool('url_screenshots', {
    url: 'http://localhost:8300',
    settleMs: 0,
    timeoutMs: 5000,
    states: [{ id: 'missing', selector: '#gone' }],
  });
  const body = JSON.parse(res.content);
  assert.equal(body.ok, true, 'the run itself succeeded');
  const cap = body.captures[0];
  assert.match(cap.error, /no element matches selector/);
  assert.ok(cap.path && existsSync(cap.path), 'the capture of the stopped state is still written');
});

// ── load failure tears the window down and reports an actionable error ─────

test('a refused connection fails the run and destroys the offscreen window', async () => {
  resetUrlshotWorld();
  const before = globalThis.__urlshotWindows.length;
  globalThis.__urlshotLoadError = 'net::ERR_CONNECTION_REFUSED at http://localhost:9999/';
  const res = await callUrlshotTool('url_screenshots', {
    url: 'http://localhost:9999',
    settleMs: 0,
    timeoutMs: 5000,
  });
  assert.equal(res.isError, true);
  assert.match(JSON.parse(res.content).error, /load failed:.*ERR_CONNECTION_REFUSED/);
  assert.equal(lastWindow().webContents.destroyed, true, 'the wedged window is destroyed');

  // The next run recovers with a fresh window.
  delete globalThis.__urlshotLoadError;
  const ok = await callUrlshotTool('url_screenshots', {
    url: 'http://localhost:9999',
    settleMs: 0,
    timeoutMs: 5000,
  });
  assert.equal(JSON.parse(ok.content).ok, true);
  assert.equal(globalThis.__urlshotWindows.length, before + 1, 'a fresh window serves the next run');
  assert.equal(lastWindow().webContents.destroyed, false);
});

// ── empty capture (page not painted yet) is a per-state error, not a crash ─

test('an empty capturePage surfaces on the state entry with a hint', async () => {
  resetUrlshotWorld();
  globalThis.__urlshotCapturePage = () => ({ isEmpty: () => true, toPNG: () => Buffer.alloc(0), getSize: () => ({ width: 0, height: 0 }) });
  const res = await callUrlshotTool('url_screenshots', {
    url: 'http://localhost:8300',
    settleMs: 0,
    timeoutMs: 5000,
    states: [{ id: 'blank' }],
  });
  const body = JSON.parse(res.content);
  assert.equal(body.ok, true);
  assert.match(body.captures[0].error, /empty image/);
  assert.equal(body.captures[0].path, '');
});
