/**
 * Shared in-page inspection/interaction primitives for the Browser panel's
 * agent tools.
 *
 * The same DOM helper body is used in two places:
 *   - external http(s) tabs: main executes the generated expression via
 *     `WebContentsView.webContents.executeJavaScript`
 *   - local HTML tabs: the preview protocol injects `buildInspectBridgeScript`
 *     into the sandboxed iframe; the renderer talks to it with postMessage
 *
 * Keeping the DOM logic in one string avoids the two paths drifting apart.
 * These builders only ever embed JSON-encoded, normalized parameters — never
 * callers' raw source text.
 */

export interface BrowserInspectSpec {
  selector?: string;
  includeHtml?: boolean;
  includeText?: boolean;
  maxChars?: number;
  maxElements?: number;
  /** Delay before reading (lets async rendering settle). */
  waitMs?: number;
}

export interface BrowserClickSpec {
  selector: string;
  index?: number;
  /** Delay after the click before returning (lets handlers/rendering settle). */
  waitMs?: number;
}

export interface BrowserHoverSpec {
  selector: string;
  index?: number;
  waitMs?: number;
}

export interface BrowserScrollSpec {
  selector?: string;
  direction?: 'up' | 'down' | 'top' | 'bottom';
  amount?: number;
  waitMs?: number;
}

export interface BrowserWaitOptions {
  /** Wait until this selector matches a visible element before acting. */
  waitForSelector?: string;
  /** Upper bound for waitForSelector (and post-action navigation settle). */
  timeoutMs: number;
}

function normalizeWaitMs(raw: unknown, fallback = 0): number {
  return typeof raw === 'number' && Number.isFinite(raw)
    ? Math.max(0, Math.min(5000, Math.round(raw)))
    : fallback;
}

function normalizeSelector(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().slice(0, 1000) : '';
}

function normalizeIndex(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw)
    ? Math.max(0, Math.min(50, Math.round(raw)))
    : 0;
}

export function normalizeInspectSpec(raw: unknown): BrowserInspectSpec {
  const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const selector = normalizeSelector(a.selector);
  const maxChars =
    typeof a.maxChars === 'number' && Number.isFinite(a.maxChars)
      ? Math.max(500, Math.min(30000, Math.round(a.maxChars)))
      : 6000;
  const maxElements =
    typeof a.maxElements === 'number' && Number.isFinite(a.maxElements)
      ? Math.max(1, Math.min(20, Math.round(a.maxElements)))
      : 5;
  return {
    ...(selector ? { selector } : {}),
    includeHtml: a.includeHtml === true,
    includeText: a.includeText !== false,
    maxChars,
    maxElements,
    waitMs: normalizeWaitMs(a.waitMs, 0),
  };
}

export function normalizeClickSpec(raw: unknown): BrowserClickSpec | null {
  const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const selector = normalizeSelector(a.selector);
  if (!selector) return null;
  return {
    selector,
    index: normalizeIndex(a.index),
    waitMs: normalizeWaitMs(a.waitMs, 250),
  };
}

export function normalizeHoverSpec(raw: unknown): BrowserHoverSpec | null {
  const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const selector = normalizeSelector(a.selector);
  if (!selector) return null;
  return {
    selector,
    index: normalizeIndex(a.index),
    waitMs: normalizeWaitMs(a.waitMs, 120),
  };
}

export function normalizeScrollSpec(raw: unknown): BrowserScrollSpec {
  const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const selector = normalizeSelector(a.selector);
  const dirRaw = typeof a.direction === 'string' ? a.direction.trim().toLowerCase() : '';
  const direction: 'up' | 'down' | 'top' | 'bottom' =
    dirRaw === 'up' || dirRaw === 'top' || dirRaw === 'bottom' ? dirRaw : 'down';
  const amount =
    typeof a.amount === 'number' && Number.isFinite(a.amount)
      ? Math.max(1, Math.min(20000, Math.round(a.amount)))
      : 600;
  return {
    ...(selector ? { selector } : {}),
    direction,
    amount,
    waitMs: normalizeWaitMs(a.waitMs, 100),
  };
}

export function normalizeWaitOptions(raw: unknown): BrowserWaitOptions {
  const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const selector = normalizeSelector(a.waitForSelector);
  const timeoutRaw =
    typeof a.timeoutMs === 'number' && Number.isFinite(a.timeoutMs) ? a.timeoutMs : 5000;
  return {
    ...(selector ? { waitForSelector: selector } : {}),
    timeoutMs: Math.max(100, Math.min(30000, Math.round(timeoutRaw))),
  };
}

/** Format the locate hit-test failure consistently for external and local tabs. */
export function describeCoveredBy(hitTest: unknown): string | null {
  if (!hitTest || typeof hitTest !== 'object') return null;
  const h = hitTest as { hit?: unknown; coveredBy?: unknown };
  if (h.hit !== false) return null;
  const cover =
    h.coveredBy && typeof h.coveredBy === 'object' ? (h.coveredBy as Record<string, unknown>) : {};
  const tag = typeof cover.tag === 'string' && cover.tag ? cover.tag : 'another element';
  const id = typeof cover.id === 'string' && cover.id ? `#${cover.id}` : '';
  return `element is covered by <${tag}${id}>`;
}

// ── Shared locate classification + reusable wait loop ───────────────────────
//
// A single source of truth for "not found / hidden / covered" so the external
// webview path, the local-iframe path and the agent waitForSelector loop all
// classify a locate sample the same way. `runSelectorWait` is a driver-injected
// poll loop (probe/now/sleep), so it is unit-testable without Electron and is
// reusable by any tool that must wait for an element (inspect, click, hover,
// scroll, …).

/** A single locate sample, shaped by both `locateWebviewRaw` and the local
 *  `locate` bridge op. */
export interface LocateSample {
  ok: boolean;
  data?: Record<string, unknown> & { visible?: unknown; hitTest?: unknown };
  error?: string;
}

export type LocateVerdict =
  | { state: 'ok' }
  | { state: 'hidden'; reason: string }
  | { state: 'covered'; reason: string }
  | { state: 'not-found'; reason: string }
  | { state: 'error'; reason: string };

/** Errors that will never resolve by waiting — bail out of a poll loop. */
function isHardLocateError(err: string): boolean {
  return /invalid selector|no live webview|unknown browser view/i.test(err);
}

/** Classify one locate sample into a verdict. For `requireClickable` (click /
 *  hover) a covered element is a failure, not a success. */
export function classifyLocateVerdict(
  sample: LocateSample,
  opts: { requireClickable?: boolean } = {},
): LocateVerdict {
  if (sample.ok && sample.data) {
    const data = sample.data;
    if (data.visible === false) return { state: 'hidden', reason: 'element is not visible' };
    const covered = opts.requireClickable ? describeCoveredBy(data.hitTest) : null;
    if (covered) return { state: 'covered', reason: covered };
    return { state: 'ok' };
  }
  if (!sample.ok) {
    const err = sample.error || 'locate failed';
    if (isHardLocateError(err)) return { state: 'error', reason: err };
    return { state: 'not-found', reason: err };
  }
  return { state: 'not-found', reason: 'locate returned no data' };
}

export interface SelectorWaitOptions {
  selector: string;
  /** Upper bound for the poll loop (ms). */
  timeoutMs: number;
  /** Wait until the element is clickable (visible and not covered). */
  requireClickable?: boolean;
  /** Live locator probe: returns one locate sample. */
  probe: (selector: string, index: number, timeoutMs: number) => Promise<LocateSample>;
  /** Inject for deterministic tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface SelectorWaitOutcome {
  ok: boolean;
  verdict: LocateVerdict;
  waitedMs: number;
  error?: string;
}

/** Poll `probe` until the selector is visible (and, for click/hover,
 *  un-covered); bound by `timeoutMs`. Hard errors fail fast. */
export async function runSelectorWait(
  opts: SelectorWaitOptions,
): Promise<SelectorWaitOutcome> {
  const now = opts.now ?? (() => Date.now());
  const sleepFn = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const t0 = now();
  const deadline = t0 + opts.timeoutMs;
  let verdict: LocateVerdict = { state: 'not-found', reason: 'element not found' };
  for (;;) {
    let sample: LocateSample;
    try {
      sample = await opts.probe(opts.selector, 0, Math.max(500, opts.timeoutMs));
    } catch (err) {
      sample = { ok: false, error: String((err as { message?: unknown })?.message ?? err) };
    }
    verdict = classifyLocateVerdict(sample, { requireClickable: opts.requireClickable });
    if (verdict.state === 'ok') return { ok: true, verdict, waitedMs: now() - t0 };
    if (verdict.state === 'error') {
      return { ok: false, verdict, waitedMs: now() - t0, error: verdict.reason };
    }
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await sleepFn(Math.min(80, Math.max(25, remaining)));
  }
  return {
    ok: false,
    verdict,
    waitedMs: now() - t0,
    error: `timed out after ${opts.timeoutMs}ms waiting for selector "${opts.selector}" to be visible (${verdict.reason})`,
  };
}

/**
 * In-page helpers. Kept ES2017-safe (no optional chaining) so a slightly older
 * embedded Chromium still evaluates it.
 */
const PAGE_HELPERS = `
function __nexusTruncate(s, max) {
  s = String(s == null ? '' : s);
  if (s.length <= max) return { text: s, truncated: false };
  return { text: s.slice(0, max), truncated: true };
}
function __nexusStyleProps() {
  return [
    'display', 'position', 'width', 'height', 'top', 'left', 'right', 'bottom',
    'margin', 'padding', 'boxSizing', 'color', 'backgroundColor', 'backgroundImage',
    'border', 'borderRadius', 'boxShadow', 'fontSize', 'fontFamily', 'fontWeight',
    'lineHeight', 'letterSpacing', 'textAlign', 'textDecoration', 'whiteSpace',
    'overflow', 'opacity', 'visibility', 'zIndex', 'flexDirection', 'justifyContent',
    'alignItems', 'gap', 'gridTemplateColumns', 'transform', 'cursor'
  ];
}
function __nexusStyles(el) {
  var cs = window.getComputedStyle(el);
  var out = {};
  var props = __nexusStyleProps();
  for (var i = 0; i < props.length; i++) {
    var p = props[i];
    var v = cs[p];
    if (v !== '' && v != null) out[p] = String(v);
  }
  return out;
}
function __nexusRect(el) {
  var r = el.getBoundingClientRect();
  return {
    x: Math.round(r.left), y: Math.round(r.top),
    width: Math.round(r.width), height: Math.round(r.height)
  };
}
function __nexusScrollIntoView(el) {
  if (!el || typeof el.scrollIntoView !== 'function') return;
  try {
    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); }
    catch (e) { el.scrollIntoView({ block: 'center', inline: 'center' }); }
  } catch (e) {}
}
function __nexusWindowScrollTo(x, y) {
  try { window.scrollTo({ left: x, top: y, behavior: 'instant' }); }
  catch (e) {
    try { window.scrollTo(x, y); } catch (e2) {}
  }
}
function __nexusDescribe(el, includeHtml, maxChars) {
  var classes = [];
  try {
    if (el.classList) classes = Array.prototype.slice.call(el.classList, 0, 12);
  } catch (e) {}
  var text = '';
  try {
    text = (el.innerText != null ? el.innerText : el.textContent) || '';
  } catch (e) {}
  var obj = {
    tag: String(el.tagName || '').toLowerCase(),
    id: el.id ? String(el.id) : undefined,
    classes: classes,
    rect: __nexusRect(el),
    text: __nexusTruncate(String(text).replace(/\\s+/g, ' ').trim(), Math.min(maxChars || 6000, 1200)),
    styles: __nexusStyles(el)
  };
  if (includeHtml) {
    try {
      var oh = __nexusTruncate(el.outerHTML || '', Math.min(maxChars || 6000, 3000));
      obj.html = oh.text;
      obj.htmlTruncated = oh.truncated;
    } catch (e) {}
  }
  return obj;
}
function __nexusScrollInfo() {
  var doc = document.documentElement;
  var body = document.body;
  var scrollHeight = Math.max(doc ? doc.scrollHeight : 0, body ? body.scrollHeight : 0);
  return {
    x: Math.round(window.scrollX || 0),
    y: Math.round(window.scrollY || 0),
    scrollWidth: Math.max(doc ? doc.scrollWidth : 0, body ? body.scrollWidth : 0),
    scrollHeight: scrollHeight,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    maxY: Math.max(0, Math.round(scrollHeight - window.innerHeight))
  };
}
function __nexusState() {
  return {
    url: String(location.href || ''),
    title: String(document.title || ''),
    readyState: String(document.readyState || ''),
    scroll: __nexusScrollInfo()
  };
}
function __nexusInspect(spec) {
  var maxChars = spec.maxChars || 6000;
  var maxElements = spec.maxElements || 5;
  var res = {
    title: String(document.title || ''),
    url: String(location.href || ''),
    readyState: String(document.readyState || ''),
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight,
      scrollWidth: Math.max(document.documentElement ? document.documentElement.scrollWidth : 0, document.body ? document.body.scrollWidth : 0),
      scrollHeight: Math.max(document.documentElement ? document.documentElement.scrollHeight : 0, document.body ? document.body.scrollHeight : 0),
      devicePixelRatio: window.devicePixelRatio || 1
    },
    scroll: __nexusScrollInfo(),
    body: {}
  };
  if (document.body) {
    res.body.style = __nexusStyles(document.body);
    if (spec.includeText !== false) {
      var rawText = '';
      try { rawText = (document.body.innerText != null ? document.body.innerText : document.body.textContent) || ''; } catch (e) {}
      var t = __nexusTruncate(rawText, maxChars);
      res.body.text = t.text;
      res.body.textTruncated = t.truncated;
    }
    if (spec.includeHtml) {
      var h = __nexusTruncate(document.body.innerHTML || '', maxChars);
      res.body.html = h.text;
      res.body.htmlTruncated = h.truncated;
    }
  }
  if (spec.selector) {
    var nodes = [];
    try { nodes = Array.prototype.slice.call(document.querySelectorAll(spec.selector), 0, maxElements); } catch (e) {
      res.selector = { selector: spec.selector, error: String((e && e.message) || e), matched: 0, elements: [] };
      return res;
    }
    var all = [];
    try { all = document.querySelectorAll(spec.selector); } catch (e) {}
    res.selector = {
      selector: spec.selector,
      matched: all.length,
      elements: nodes.map(function (el) { return __nexusDescribe(el, spec.includeHtml === true, maxChars); })
    };
  }
  return res;
}
function __nexusFindNodes(spec) {
  var nodes;
  try { nodes = document.querySelectorAll(spec.selector); } catch (e) {
    return { ok: false, error: 'invalid selector: ' + String((e && e.message) || e) };
  }
  if (!nodes || nodes.length === 0) return { ok: false, error: 'no element matches selector' };
  var idx = Math.min(Math.max(spec.index || 0, 0), nodes.length - 1);
  return { ok: true, matched: nodes.length, index: idx, el: nodes[idx] };
}
function __nexusHitTest(el, px, py) {
  var top = null;
  try { top = document.elementFromPoint(px, py); } catch (e) {}
  if (!top) return { hit: true };
  var hit = top === el ||
    (el && typeof el.contains === 'function' && el.contains(top)) ||
    (top && typeof top.contains === 'function' && top.contains(el));
  if (hit) return { hit: true };
  var classes = [];
  try {
    if (top.classList) classes = Array.prototype.slice.call(top.classList, 0, 4);
  } catch (e) {}
  return {
    hit: false,
    coveredBy: {
      tag: String(top.tagName || '').toLowerCase(),
      id: top.id ? String(top.id) : undefined,
      classes: classes
    }
  };
}
function __nexusLocate(spec) {
  var found = __nexusFindNodes(spec);
  if (found.ok === false) return found;
  var el = found.el;
  __nexusScrollIntoView(el);
  var r;
  try { r = el.getBoundingClientRect(); } catch (e) {
    return { ok: false, error: 'cannot measure element' };
  }
  var cs = null;
  try { cs = window.getComputedStyle(el); } catch (e) {}
  var vw = window.innerWidth || 0;
  var vh = window.innerHeight || 0;
  var inViewport = !!(r && r.width > 0 && r.height > 0 &&
    r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw);
  var visible = inViewport &&
    !(cs && (cs.display === 'none' || cs.visibility === 'hidden'));
  var cx = r ? r.left + r.width / 2 : 0;
  var cy = r ? r.top + r.height / 2 : 0;
  var px = Math.min(Math.max(cx, 0), Math.max(0, vw - 1));
  var py = Math.min(Math.max(cy, 0), Math.max(0, vh - 1));
  var hitTest = visible ? __nexusHitTest(el, px, py) : { hit: true };
  return {
    ok: true,
    matched: found.matched,
    index: found.index,
    visible: visible,
    inViewport: inViewport,
    hitTest: hitTest,
    element: __nexusDescribe(el, false, 600),
    point: {
      x: Math.round(px), y: Math.round(py),
      cssX: px, cssY: py,
      rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
      viewport: { width: vw, height: vh }
    }
  };
}
function __nexusClick(spec) {
  var found = __nexusFindNodes(spec);
  if (found.ok === false) return found;
  var el = found.el;
  __nexusScrollIntoView(el);
  try {
    if (typeof el.click === 'function') el.click();
    else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  } catch (e) {
    return { ok: false, error: 'click failed: ' + String((e && e.message) || e) };
  }
  var info = __nexusDescribe(el, false, 600);
  return { ok: true, matched: found.matched, index: found.index, element: info, input: 'synthetic-js' };
}
function __nexusHover(spec) {
  var found = __nexusFindNodes(spec);
  if (found.ok === false) return found;
  var el = found.el;
  __nexusScrollIntoView(el);
  var r;
  try { r = el.getBoundingClientRect(); } catch (e) { r = { left: 0, top: 0, width: 0, height: 0 }; }
  var cx = r.left + r.width / 2;
  var cy = r.top + r.height / 2;
  try {
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy }));
    el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false, cancelable: true, view: window, clientX: cx, clientY: cy }));
    el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy }));
  } catch (e) {
    return { ok: false, error: 'hover failed: ' + String((e && e.message) || e) };
  }
  return { ok: true, matched: found.matched, index: found.index, element: __nexusDescribe(el, false, 600), input: 'synthetic-js' };
}
function __nexusScroll(spec) {
  var dir = spec.direction || 'down';
  var amount = spec.amount || 600;
  if (spec.selector) {
    var nodes;
    try { nodes = document.querySelectorAll(spec.selector); } catch (e) {
      return { ok: false, error: 'invalid selector: ' + String((e && e.message) || e) };
    }
    if (!nodes || nodes.length === 0) return { ok: false, error: 'no element matches selector' };
    var el = nodes[0];
    __nexusScrollIntoView(el);
    var canScrollY = el.scrollHeight > el.clientHeight + 1;
    var scrolledElement = false;
    if (canScrollY) {
      try {
        if (dir === 'top') el.scrollTop = 0;
        else if (dir === 'bottom') el.scrollTop = el.scrollHeight;
        else if (dir === 'up') el.scrollTop = Math.max(0, el.scrollTop - amount);
        else el.scrollTop = el.scrollTop + amount;
        scrolledElement = true;
      } catch (e) {}
    }
    var out = {
      ok: true,
      mode: 'element',
      scrolledElement: scrolledElement,
      element: __nexusDescribe(el, false, 600),
      scroll: __nexusScrollInfo()
    };
    if (scrolledElement) {
      out.elementScroll = {
        top: Math.round(el.scrollTop),
        maxTop: Math.max(0, Math.round(el.scrollHeight - el.clientHeight)),
        height: Math.round(el.scrollHeight),
        clientHeight: Math.round(el.clientHeight)
      };
    }
    return out;
  }
  try {
    var cur = __nexusScrollInfo();
    if (dir === 'top') __nexusWindowScrollTo(0, 0);
    else if (dir === 'bottom') __nexusWindowScrollTo(0, cur.scrollHeight);
    else if (dir === 'up') __nexusWindowScrollTo(cur.x, Math.max(0, cur.y - amount));
    else __nexusWindowScrollTo(cur.x, cur.y + amount);
  } catch (e) {
    return { ok: false, error: 'scroll failed: ' + String((e && e.message) || e) };
  }
  return { ok: true, mode: dir, scroll: __nexusScrollInfo() };
}
`;

export function buildInspectPageExpression(spec: BrowserInspectSpec = {}): string {
  const normalized = normalizeInspectSpec(spec);
  return `(() => { var spec = ${JSON.stringify(normalized)}; ${PAGE_HELPERS}; return __nexusInspect(spec); })()`;
}

export function buildLocatePageExpression(spec: { selector: string; index?: number }): string {
  const normalized = {
    selector: normalizeSelector(spec.selector),
    index: normalizeIndex(spec.index),
  };
  return `(() => { var spec = ${JSON.stringify(normalized)}; ${PAGE_HELPERS}; return __nexusLocate(spec); })()`;
}

export function buildClickPageExpression(spec: BrowserClickSpec): string {
  const normalized = normalizeClickSpec(spec);
  const safe = normalized ?? { selector: '', index: 0, waitMs: 0 };
  return `(() => { var spec = ${JSON.stringify(safe)}; ${PAGE_HELPERS}; return __nexusClick(spec); })()`;
}

export function buildHoverPageExpression(spec: BrowserHoverSpec): string {
  const normalized = normalizeHoverSpec(spec);
  const safe = normalized ?? { selector: '', index: 0, waitMs: 0 };
  return `(() => { var spec = ${JSON.stringify(safe)}; ${PAGE_HELPERS}; return __nexusHover(spec); })()`;
}

export function buildScrollPageExpression(spec: BrowserScrollSpec = {}): string {
  const normalized = normalizeScrollSpec(spec);
  return `(() => { var spec = ${JSON.stringify(normalized)}; ${PAGE_HELPERS}; return __nexusScroll(spec); })()`;
}

export function buildStatePageExpression(): string {
  return `(() => { ${PAGE_HELPERS}; return __nexusState(); })()`;
}

/**
 * Script injected into local HTML documents served for Browser tabs. It only
 * answers same-window postMessages from its parent frame, and only implements
 * the bounded inspect/locate/click/hover/scroll operations. Every reply is a
 * normalized `{ ok, data?, error? }` envelope.
 */
export function buildInspectBridgeScript(): string {
  return `<script>(function(){${PAGE_HELPERS}
window.addEventListener('message', function(ev){
  var d = ev.data;
  if (!d || !d.__nexusBrowserRpc) return;
  var id = d.__nexusBrowserRpc;
  var params = d.params || {};
  var out;
  try {
    if (d.op === 'inspect') {
      out = { ok: true, data: __nexusInspect(params) };
    } else if (d.op === 'locate') {
      var lr = __nexusLocate(params);
      out = lr.ok === false ? { ok: false, error: lr.error } : { ok: true, data: lr };
    } else if (d.op === 'click') {
      var cr = __nexusClick(params);
      out = cr.ok === false ? { ok: false, error: cr.error } : { ok: true, data: cr };
    } else if (d.op === 'hover') {
      var hr = __nexusHover(params);
      out = hr.ok === false ? { ok: false, error: hr.error } : { ok: true, data: hr };
    } else if (d.op === 'scroll') {
      var sr = __nexusScroll(params);
      out = sr.ok === false ? { ok: false, error: sr.error } : { ok: true, data: sr };
    } else if (d.op === 'state') {
      out = { ok: true, data: __nexusState() };
    } else {
      out = { ok: false, error: 'unknown op: ' + String(d.op) };
    }
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  try {
    if (ev.source && typeof ev.source.postMessage === 'function') {
      ev.source.postMessage({ __nexusBrowserRpcResult: id, result: out }, '*');
    }
  } catch (e) {}
});
})();</script>`;
}

/** Inject the bridge before </body> (or append) for HTML responses. */
export function injectInspectBridge(html: string): string {
  const bridge = buildInspectBridgeScript();
  const idx = html.toLowerCase().lastIndexOf('</body>');
  if (idx >= 0) return html.slice(0, idx) + bridge + html.slice(idx);
  return html + bridge;
}
