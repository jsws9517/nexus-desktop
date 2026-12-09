/**
 * Deterministic render metrics — the measurement half of the perception
 * subsystem.
 *
 * Two independent surfaces live in this module:
 *
 *   1. `buildCollectorScript()` — a self-contained page script (stringified
 *      JS, no closures over the host) that the offscreen render window runs
 *      via `executeJavaScript`. It walks the DOM and emits a
 *      `RenderMetricsSnapshot`: element boxes, overflow flags, computed
 *      colors, media load state, font state. Everything a deterministic lint
 *      (src/shared/design-lint.ts) needs, with zero pixel reads.
 *
 *   2. Pure pixel/hash helpers (`aHashFromRgba`, `aHashDistance`,
 *      `contentFingerprint`, `renderCacheKey`) that run in the main process
 *      over the offscreen window's PNG capture. They are plain functions over
 *      typed arrays — no Electron, no DOM, no canvas — so they stay
 *      unit-testable under `node --test` against `dist/`.
 *
 * The collector script is intentionally a STRING, not a template closure:
 * `executeJavaScript` serializes it across the renderer boundary, and any
 * host reference (imports, helpers) would throw in the sandboxed page.
 */

// ── Snapshot types (collector output ↔ lint input) ───────────────────────

export interface ViewportSpec {
  width: number;
  height: number;
}

export interface BBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type ElementKind = 'text' | 'image' | 'media' | 'chart' | 'other';

export interface ElementMetric {
  /** Stable address: `[data-role|x]`, `#id`, or `tag[:nth-of-type(n)]`. */
  selector: string;
  tag: string;
  /** `data-role`/`data-testid` value when present (the primary anchor). */
  role?: string;
  /** Viewport-relative box, rounded to 0.1 CSS px. */
  bbox: BBox;
  scrollW: number;
  scrollH: number;
  clientW: number;
  clientH: number;
  /** Computed overflow in x/y is auto|scroll|hidden — clipping is on. */
  clippedX: boolean;
  clippedY: boolean;
  fontSize: number;
  /** Computed colors, `r,g,b,a` quadruples as strings (a = 0..1, 2dp). */
  color: string;
  backgroundColor: string;
  /** Nearest non-transparent ancestor background, or '' (document default). */
  effectiveBg: string;
  visible: boolean;
  /** Length of the element's own (direct or own-tag) text content. */
  textLength: number;
  kind: ElementKind;
  media?: {
    complete?: boolean;
    naturalW?: number;
    naturalH?: number;
    error?: boolean;
  };
  /** Page index for multi-page documents (docx / paged HTML decks). */
  page?: number;
}

export interface PageMetric {
  index: number;
  bbox: BBox;
  scrollW: number;
  scrollH: number;
  clientW: number;
  clientH: number;
  /** Content padding box (numbers, CSS px) — docx page margins live here. */
  padding: [number, number, number, number];
  elements: ElementMetric[];
}

export interface RenderMetricsSnapshot {
  url: string;
  title: string;
  readyState: string;
  viewport: ViewportSpec;
  document: {
    scrollW: number;
    scrollH: number;
    clientW: number;
    clientH: number;
  };
  /** Single-page documents carry one entry; docx-style docs carry one per page. */
  pages: PageMetric[];
  failedMedia: number;
  /** `document.fonts.status === 'loaded'` (true when the API is absent). */
  fontsReady: boolean;
  collectedAt: number;
}

export interface CollectorOptions {
  /** CSS selector for per-page elements (docx: `.docx__page`). Default `body`. */
  pageSelector?: string;
  /** Element cap per page (payload bound). */
  maxElementsPerPage?: number;
  /** The viewport the host sized the offscreen window to (echoed verbatim). */
  viewport?: ViewportSpec;
  /**
   * Interactive drill-down: a selector that restricts the measurement to a
   * single element subtree (one slide of a deck, one section of a page).
   * Every match becomes one "page" of the snapshot, replacing `pageSelector`
   * when present. A no-match focus falls back to `pageSelector`/`body`.
   */
  focusSelector?: string;
}

// ── Collector script (stringified, executed in the offscreen page) ────────

/**
 * The collector function body. `buildCollectorScript` wraps it in an IIFE with
 * the options JSON-inlined, so the emitted code is fully self-contained —
 * `executeJavaScript` ships only that one string into the (sandboxed,
 * isolated) render page, and no host identifier can leak in.
 */
const COLLECTOR_BODY = `
(function __NEXUS_COLLECT__(opts) {
  opts = opts || {};
  const pageSelector = opts.pageSelector || 'body';
  const focusSelector = opts.focusSelector || '';
  const maxPer = opts.maxElementsPerPage || 300;
  const now = Date.now();

  const docEl = document.documentElement;
  const body = document.body;

  const documentM = {
    scrollW: docEl.scrollWidth || 0,
    scrollH: docEl.scrollHeight || 0,
    clientW: docEl.clientWidth || 0,
    clientH: docEl.clientHeight || 0,
  };

  // Color helpers (computed styles are rgb()/rgba()/hex/transparent strings).
  function parseColor(v) {
    if (typeof v !== 'string') return null;
    let m = /^rgba?\\(([^)]+)\\)$/.exec(v.trim());
    if (m) {
      const p = m[1].split(',').map((s) => s.trim());
      const r = parseFloat(p[0]);
      const g = parseFloat(p[1]);
      const b = parseFloat(p[2]);
      if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
      const a = p.length > 3 ? parseFloat(p[3]) : 1;
      return [r, g, b, Number.isNaN(a) ? 1 : a];
    }
    m = /^#([0-9a-f]{3,8})$/i.exec(v.trim());
    if (m) {
      let h = m[1];
      if (h.length === 3 || h.length === 4) {
        h = [...h].map((c) => c + c).join('');
      }
      const r = parseInt(h.slice(0, 2), 16);
      const g = parseInt(h.slice(2, 4), 16);
      const b = parseInt(h.slice(4, 6), 16);
      const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
      if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
      return [r, g, b, a];
    }
    return null;
  }
  function colorStr(v) {
    const c = parseColor(v);
    if (!c) return '';
    return c[0] + ',' + c[1] + ',' + c[2] + ',' + String(Math.round(c[3] * 100) / 100);
  }
  function effectiveBg(el) {
    let node = el;
    while (node) {
      const c = parseColor(getComputedStyle(node).backgroundColor);
      if (c && c[3] > 0) return c[0] + ',' + c[1] + ',' + c[2] + ',' + String(Math.round(c[3] * 100) / 100);
      node = node.parentElement;
    }
    return '';
  }

  const TEXT_TAGS = {
    h1: 1, h2: 1, h3: 1, h4: 1, h5: 1, h6: 1,
    p: 1, li: 1, a: 1, label: 1, td: 1, th: 1,
    dt: 1, dd: 1, blockquote: 1, pre: 1, code: 1,
    figcaption: 1, summary: 1, button: 1, option: 1,
  };
  const CHART_CLASS = /(^|[\\s_-])(chart|echarts|echart|plotly|apexchart|canvas|vega)([\\s_-]|$)/i;

  function addr(el) {
    const tag = el.tagName.toLowerCase();
    const roleAttr = el.getAttribute('data-role') || el.getAttribute('data-testid');
    if (roleAttr) {
      const attr = el.getAttribute('data-role') ? 'data-role' : 'data-testid';
      return tag + '[' + attr + '="' + roleAttr + '"]';
    }
    if (el.id) return tag + '#' + el.id;
    const parent = el.parentElement;
    if (parent) {
      const sibs = Array.prototype.filter.call(parent.children, (c) => c.tagName === el.tagName);
      if (sibs.length > 1) {
        return tag + ':nth-of-type(' + (sibs.indexOf(el) + 1) + ')';
      }
    }
    return tag;
  }

  const allSelector = 'h1,h2,h3,h4,h5,h6,p,li,span,a,label,td,th,dt,dd,blockquote,pre,code,figcaption,summary,button,img,video,audio,canvas,svg,section,article,header,footer,div,table,form,ul,ol,nav,main,figure';
  let failedMedia = 0;

  // Focus wins: a no-match focusSelector yields an empty list, which the
  // existing guard below degrades to [body] — the host still measures
  // something deterministic, and the cache key carries the focus string so a
  // stale full-deck snapshot never masquerades as the focus one.
  const pageEls = focusSelector
    ? Array.from(document.querySelectorAll(focusSelector))
    : (pageSelector && pageSelector !== 'body'
      ? Array.from(document.querySelectorAll(pageSelector))
      : [body]);
  const pages = [];

  (pageEls.length ? pageEls : [body]).forEach((pageEl, index) => {
    if (!pageEl) return;
    const pRect = pageEl.getBoundingClientRect();
    const pStyle = getComputedStyle(pageEl);
    const num = (s) => {
      const v = parseFloat(s);
      return Number.isNaN(v) ? 0 : v;
    };
    const pageM = {
      index: index,
      bbox: {
        x: Math.round(pRect.left * 10) / 10,
        y: Math.round(pRect.top * 10) / 10,
        w: Math.round(pRect.width * 10) / 10,
        h: Math.round(pRect.height * 10) / 10,
      },
      scrollW: pageEl.scrollWidth || 0,
      scrollH: pageEl.scrollHeight || 0,
      clientW: pageEl.clientWidth || 0,
      clientH: pageEl.clientHeight || 0,
      padding: [num(pStyle.paddingLeft), num(pStyle.paddingTop), num(pStyle.paddingRight), num(pStyle.paddingBottom)],
      elements: [],
    };

    const seenEls = new Set();
    const elements = pageM.elements;
    for (const el of Array.from(pageEl.querySelectorAll(allSelector))) {
      if (elements.length >= maxPer) break;
      if (seenEls.has(el) || el === pageEl) continue;
      seenEls.add(el);
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const opacity = parseFloat(style.opacity || '1');
      if (opacity === 0) continue;
      const rect = el.getBoundingClientRect();

      const tag = el.tagName.toLowerCase();
      const cls = typeof el.className === 'string' ? el.className : (el.className && el.className.baseVal) || '';
      let kind = 'other';
      let directText = '';
      let media;
      if (tag === 'img') {
        kind = 'image';
        media = { complete: !!el.complete, naturalW: el.naturalWidth || 0, naturalH: el.naturalHeight || 0 };
        // Count failures BEFORE the zero-area skip: a broken img usually has no
        // intrinsic size, so it would otherwise be invisible to the QA gate.
        if (el.complete && el.naturalWidth === 0) failedMedia += 1;
      } else if (tag === 'video' || tag === 'audio') {
        kind = 'media';
        const hasErr = !!(el.error && el.error.code);
        media = { error: hasErr };
        if (hasErr) failedMedia += 1;
      } else if (tag === 'canvas' || tag === 'svg' || el.hasAttribute('data-chart') || CHART_CLASS.test(cls)) {
        kind = 'chart';
      } else if (TEXT_TAGS[tag]) {
        kind = 'text';
      } else {
        for (const n of el.childNodes) {
          if (n.nodeType === 3) directText += n.nodeValue || '';
        }
        kind = directText.trim() ? 'text' : 'other';
      }

      // Zero-area elements carry no layout signal — except the media failure
      // counted above, which is why this check lives after the kind branch.
      if (rect.width === 0 && rect.height === 0) continue;

      let textLength = 0;
      if (kind === 'text') {
        // A div/cell carrying its own text node is text too — measuring 0
        // there used to hide out-of-bounds/contrast rules on wrapper blocks.
        textLength = directText.trim()
          ? directText.trim().length
          : (el.textContent || '').trim().length;
      }

      const scrollX = el.scrollWidth - el.clientWidth > 1;
      const scrollY = el.scrollHeight - el.clientHeight > 1;
      const ovx = style.overflowX || style.overflow;
      const ovy = style.overflowY || style.overflow;
      const clipX = scrollX && (ovx === 'hidden' || ovx === 'auto' || ovx === 'scroll');
      const clipY = scrollY && (ovy === 'hidden' || ovy === 'auto' || ovy === 'scroll');

      const m = {
        selector: addr(el),
        tag: tag,
        role: el.getAttribute('data-role') || el.getAttribute('data-testid') || undefined,
        bbox: {
          x: Math.round(rect.left * 10) / 10,
          y: Math.round(rect.top * 10) / 10,
          w: Math.round(rect.width * 10) / 10,
          h: Math.round(rect.height * 10) / 10,
        },
        scrollW: el.scrollWidth || 0,
        scrollH: el.scrollHeight || 0,
        clientW: el.clientWidth || 0,
        clientH: el.clientHeight || 0,
        clippedX: clipX,
        clippedY: clipY,
        fontSize: parseFloat(style.fontSize) || 0,
        color: colorStr(style.color),
        backgroundColor: colorStr(style.backgroundColor),
        effectiveBg: effectiveBg(el),
        visible: opacity > 0,
        textLength: textLength,
        kind: kind,
      };
      if (media !== undefined) m.media = media;
      m.page = index;
      elements.push(m);
    }
    pages.push(pageM);
  });

  return {
    url: location.href,
    title: document.title || '',
    readyState: document.readyState,
    viewport: opts.viewport || { width: window.innerWidth, height: window.innerHeight },
    document: documentM,
    pages: pages,
    failedMedia: failedMedia,
    fontsReady: document.fonts ? document.fonts.status === 'loaded' : true,
    collectedAt: now,
  };
}
`;

/**
 * Build the page-side metrics script: the collector IIFE with the options
 * JSON-inlined, so the emitted code is a single self-contained expression the
 * offscreen page evaluates (`executeJavaScript` ships nothing else in).
 */
export function buildCollectorScript(opts: CollectorOptions = {}): string {
  const o: CollectorOptions = {
    pageSelector: opts.pageSelector || 'body',
    maxElementsPerPage: opts.maxElementsPerPage ?? 300,
    viewport: opts.viewport,
    focusSelector: opts.focusSelector,
  };
  return COLLECTOR_BODY + ')(' + JSON.stringify(o) + ');';
}

/**
 * @internal — the raw template (IIFE without the call suffix). Tests use it
 * to assert the script stays self-contained (no host identifiers).
 */
export function collectorTemplateForTest(): string {
  return COLLECTOR_BODY;
}

// ── Color math (WCAG) ──────────────────────────────────────────────────────

export type Rgba = [number, number, number, number];

/** Parse `r,g,b,a` quadruples as emitted by the collector (or `rgba()` strings). */
export function parseRgba(v: string): Rgba | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s) return null;
  if (s[0] === 'r') return parseRgbaCss(s);
  const p = s.split(',').map((x) => parseFloat(x.trim()));
  if (p.length < 3 || p.some((x) => Number.isNaN(x))) return null;
  return [p[0], p[1], p[2], p.length > 3 ? (p[3] ?? 1) : 1];
}

function parseRgbaCss(s: string): Rgba | null {
  const m = /^rgba?\(([^)]+)\)$/.exec(s);
  if (!m) return null;
  const p = m[1].split(',').map((x) => x.trim());
  const r = parseFloat(p[0]);
  const g = parseFloat(p[1]);
  const b = parseFloat(p[2]);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
  const a = p.length > 3 ? parseFloat(p[3]) : 1;
  return [r, g, b, Number.isNaN(a) ? 1 : a];
}

/** WCAG relative luminance of an sRGB triple (0..255 channels). */
export function relativeLuminance(rgb: [number, number, number]): number {
  const c = rgb.map((v) => {
    const x = Math.max(0, Math.min(255, v)) / 255;
    return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

/** WCAG contrast ratio (1..21) between two RGBA colors (alpha premultiplied
 *  against white, the document default). */
export function contrastRatio(fg: Rgba, bg: Rgba): number {
  const mix = (c: Rgba): [number, number, number] => [
    c[0] * c[3] + 255 * (1 - c[3]),
    c[1] * c[3] + 255 * (1 - c[3]),
    c[2] * c[3] + 255 * (1 - c[3]),
  ];
  const l1 = relativeLuminance(mix(fg));
  const l2 = relativeLuminance(mix(bg));
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

// ── Average-hash (aHash) of a screenshot ───────────────────────────────────

const AHASH_GRID = 8;

/**
 * 8×8 average hash over raw RGBA pixels → 64-bit hex string (16 chars).
 * Nearest-block luminance sampling, scale-invariant: a 2×-DPI capture of the
 * same frame hashes identically to a 1× one, which is what makes aHash a
 * usable "did the render change?" fingerprint across machines.
 */
export function aHashFromRgba(rgba: Uint8Array, width: number, height: number): string {
  if (
    !Number.isFinite(width) || !Number.isFinite(height) ||
    width <= 0 || height <= 0 ||
    rgba.length < 4 * width * height
  ) {
    throw new Error('aHashFromRgba: pixel buffer does not match its dimensions');
  }
  const lums: number[] = [];
  const gw = width / AHASH_GRID;
  const gh = height / AHASH_GRID;
  for (let gy = 0; gy < AHASH_GRID; gy += 1) {
    for (let gx = 0; gx < AHASH_GRID; gx += 1) {
      let sum = 0;
      let n = 0;
      const y0 = Math.floor(gy * gh);
      const y1 = Math.max(y0 + 1, Math.floor((gy + 1) * gh));
      const x0 = Math.floor(gx * gw);
      const x1 = Math.max(x0 + 1, Math.floor((gx + 1) * gw));
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          const i = (y * width + x) * 4;
          sum += 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2];
          n += 1;
        }
      }
      lums.push(n ? sum / n : 0);
    }
  }
  const mean = lums.reduce((a, b) => a + b, 0) / lums.length;
  let bits = 0n;
  for (let i = 0; i < AHASH_GRID * AHASH_GRID; i += 1) {
    if ((lums[i] ?? 0) >= mean) bits |= 1n << BigInt(i);
  }
  // 64-bit little-endian bit string → 16 hex chars.
  let hex = '';
  for (let byte = 0; byte < 8; byte += 1) {
    let b = 0;
    for (let bit = 0; bit < 8; bit += 1) {
      if ((bits & (1n << BigInt(byte * 8 + bit))) !== 0n) b |= 1 << bit;
    }
    hex += b.toString(16).padStart(2, '0');
  }
  return hex;
}

/** Hamming distance between two aHash hex strings (0..64). */
export function aHashDistance(a: string, b: string): number {
  if (!/^[0-9a-f]{16}$/.test(a) || !/^[0-9a-f]{16}$/.test(b)) {
    throw new Error('aHashDistance: expected 16-char hex aHash strings');
  }
  const ba = BigInt('0x' + a);
  const bb = BigInt('0x' + b);
  let d = 0;
  let x = ba ^ bb;
  while (x > 0n) {
    if ((x & 1n) !== 0n) d += 1;
    x >>= 1n;
  }
  return d;
}

/**
 * "Same render" threshold: antialiasing jitter on an identical fixture stays
 * within a few cells; a real layout shift (a moved box, reflow) lights up
 * blocks. 8/64 is the documented default.
 */
export const AHASH_SIMILAR_MAX = 8;

export function aHashSimilar(a: string, b: string, maxDistance = AHASH_SIMILAR_MAX): boolean {
  return aHashDistance(a, b) <= maxDistance;
}

// ── Content fingerprint + cache key ────────────────────────────────────────

/** FNV-1a 64-bit over a string → 16 hex chars. Deterministic across
 *  platforms (pure integer arithmetic, no crypto import) — cheap enough for
 *  full file contents, and stable enough to key the render cache. */
export function contentFingerprint(data: string | Uint8Array): string {
  const bytes: number[] =
    typeof data === 'string'
      ? [...data].map((c) => (c.charCodeAt(0) >= 0x100 ? 0xff : c.charCodeAt(0))) // BMP: code→1 byte; non-BMP collapses to 0xff (cache-key only, not integrity)
      : Array.from(data as Uint8Array);
  // FNV-1a 64-bit in BigInt.
  let h = 0xcbf29ce484222325n;
  const PRIME = 0x00000100000001b3n;
  const MASK = 0xffffffffffffffffn;
  for (const b of bytes) {
    h ^= BigInt(b);
    h = (h * PRIME) & MASK;
  }
  let out = '';
  for (let byte = 0; byte < 8; byte += 1) {
    const part = (Number((h >> BigInt(byte * 8)) & 0xffn)).toString(16).padStart(2, '0');
    out = part + out;
  }
  return out;
}

export interface RenderCacheKeySpec {
  /** Fingerprint of the content being rendered (file bytes or HTML source). */
  content: string;
  /** mtime + size so "file unchanged" is a cheap cache-hit precondition. */
  mtime?: number;
  size?: number;
  viewport: ViewportSpec;
  rulesPack: string;
  /** Whether a PNG capture was written (affects what's stored, not the render itself —
   *  but `capture: false` skips the write, so the key must reflect it to avoid
   *  returning a stale path from a `capture: true` entry). */
  capture?: boolean;
  /** Font file paths injected as @font-face rules; different fonts → different layout. */
  fonts?: string[];
  /** Focus selector restricting measurement to an element subtree; different
   *  focus → different snapshot, so it must differ the key. */
  focus?: string;
}

/**
 * Render-cache key: content fingerprint + viewport + rules pack + capture flag
 * + font set. A hit means the exact same bytes rendered at the exact same
 * viewport under the same rules with the same fonts — safe to skip
 * re-rendering entirely.
 */
export function renderCacheKey(spec: RenderCacheKeySpec): string {
  const fontsKey = spec.fonts ? spec.fonts.join(',') : '';
  const base = [
    spec.content,
    spec.mtime !== undefined ? `m${Math.round(spec.mtime)}` : '',
    spec.size !== undefined ? `s${spec.size}` : '',
    `v${spec.viewport.width}x${spec.viewport.height}`,
    `p${spec.rulesPack}`,
    `c${spec.capture ?? true}`,
    `f${fontsKey}`,
    `z${spec.focus ?? ''}`,
  ].join('|');
  return contentFingerprint(base);
}
