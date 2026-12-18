/**
 * Offscreen render measurement window — the perception core.
 *
 * One sandboxed `BrowserWindow({ offscreen: true })` renders local content in
 * complete isolation from the user-facing preview surface:
 *
 *   - partition `nexus-render` (in-memory, never persisted), sandbox on,
 *     context isolation on, no node integration;
 *   - 断网: all http(s)/ws(s) subresources are cancelled at the session
 *     level, so a page can never phone home or pull a CDN font it did not
 *     ship; local (file:) subresources stay available so multi-file decks
 *     render for real;
 *   - locked navigation: JS-driven top-frame navigations and popup windows
 *     are denied; every permission request is refused;
 *   - deterministic: animations/transitions paused in-page,
 *     `document.fonts.ready` awaited before the metrics collector runs.
 *
 * Requests are serialized through a FIFO queue on the single window
 * (one render at a time, no window farm). Each inspect is bounded by a 10 s
 * timeout (which destroys the window, so a wedged page cannot poison the
 * next render); the window idles out after 60 s of no work and is destroyed
 * on app quit. The measurement itself is pure: the page script comes from
 * `src/shared/render-metrics.ts` and the verdict from
 * `src/shared/design-lint.ts` — this module only drives the window, captures
 * the PNG, and pipes pixels to the aHash helper.
 *
 * Containment reuses the preview subsystem's policy (`isInsideAllowed`), so a
 * render inspection can never read outside the same roots FileBrowser can.
 */

import { app, BrowserWindow, session, type WebContents } from 'electron';
import { realpath, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { paths } from 'nexus-coder/dist/src/config/paths.js';
import {
  aHashDistance,
  aHashFromRgba,
  buildCollectorScript,
  renderCacheKey,
  type PageMetric,
  type RenderMetricsSnapshot,
  type ViewportSpec,
} from '../shared/render-metrics.js';
import { PersistentLru } from './render-cache.js';
import {
  hasBlockingFindings,
  lintRenderMetrics,
  lintPdfGeometry,
  pickRulesPack,
  summarizeFindings,
  type Finding,
  type FindingsSummary,
  type LintReport,
  type RulesPack,
} from '../shared/design-lint.js';
import { pdfjsPagesToGeometry } from '../shared/pdf-geometry.js';
import { createDesktopState } from './desktop-state.js';
import { isInsideAllowed } from './preview-protocol.js';
import { logger } from '../shared/logger.js';

// ── Request / result shapes ─────────────────────────────────────────────────

export type RenderSource =
  | { source: 'file'; path: string }
  | { source: 'html'; html: string };

export interface RenderInspectSpec {
  /** Where the content comes from. */
  target: RenderSource;
  /** Content kind — picks the default rule pack when `pack` is not explicit. */
  kind?: string;
  /** Explicit rule pack override (`page`/`slide`/`chart`/`docx`/`pdf`). */
  pack?: string;
  /** Measurement viewport (CSS px). Defaults per kind when omitted. */
  width?: number;
  height?: number;
  /** Per-page element selector (docx previews default to `.docx__page`). Default `body`. */
  pageSelector?: string;
  /** Element cap per page (payload bound). Default 300. */
  maxElements?: number;
  /** Write the capture to disk (`~/.nexus/render/captures/`) and hash it. Default true. */
  capture?: boolean;
  /** Settle time after load, for chart libraries that paint on rAF. Default 400ms. */
  settleMs?: number;
  /**
   * Absolute paths to font files (woff2, ttf, otf, eot). Injected as
   * `@font-face` rules (family = filename sans extension) before the
   * `document.fonts.ready` wait, so the measurement is deterministic across
   * machines regardless of installed system fonts.
   */
  fonts?: string[];
  /**
   * Interactive drill-down: a CSS selector restricting the measurement to a
   * single element subtree (one slide of a deck, one card on a page). When
   * set it replaces `pageSelector`; a no-match focus falls back to
   * `pageSelector`/`body`. Part of the cache key.
   */
  focusSelector?: string;
}

export interface RenderInspectResult {
  ok: boolean;
  error?: string;
  /** Structured machine-readable error code ('needs_package' | 'disabled' …). */
  errorCode?: string;
  /** The DOM metrics snapshot (collector output). Omitted on failure. */
  snapshot?: RenderMetricsSnapshot;
  /** The deterministic lint verdict under the selected pack. */
  report?: LintReport;
  /** Compact counts + top findings, model-facing. */
  summary?: FindingsSummary;
  /** True when error-severity findings exist (the visual gate). */
  blocking?: boolean;
  /** PNG capture on disk, when `capture` was requested (default on). */
  screenshotPath?: string;
  /** 8×8 aHash of the capture (change detector across runs/machines). */
  ahash?: string;
  /** Measured page count (deck slides, docx pages, pdf pages) when known. */
  pages?: number;
  durationMs: number;
}

/** Findings that exist on exactly one side of a compare. */
export interface CompareDiff {
  onlyA: Array<Pick<Finding, 'id' | 'severity' | 'message'>>;
  onlyB: Array<Pick<Finding, 'id' | 'severity' | 'message'>>;
}

export interface RenderCompareResult {
  ok: boolean;
  error?: string;
  a?: RenderInspectResult;
  b?: RenderInspectResult;
  /** Hamming distance between the two captures (0..64); null when no capture. */
  hashDistance?: number | null;
  /** True when the captures are "the same render" (<= threshold). */
  similar?: boolean | null;
  /** Finding ids present on one side only. */
  diff?: CompareDiff;
  durationMs: number;
}

// ── Constants ───────────────────────────────────────────────────────────────

const RENDER_PARTITION = 'nexus-render'; // no persist: prefix → in-memory
const INSPECT_TIMEOUT_MS = 10_000;
const IDLE_DESTROY_MS = 60_000;
const MAX_HTML_INLINE_BYTES = 2 * 1024 * 1024;
/** Per-run page cap for multi-page decks (payload + time bound). */
const MAX_MEASURED_PAGES = 80;
/** Temporary attribute naming the page currently revealed for measurement. */
const PROBE_ATTR = 'data-nexus-render-page';
/** Window key holding the saved inline styles a reveal must restore. */
const REVEAL_STATE = '__nexusRenderReveal';

/** Fixed measurement viewports, per content kind (CSS px). */
const KIND_VIEWPORTS: Record<string, ViewportSpec> = {
  page: { width: 1280, height: 800 },
  slide: { width: 960, height: 540 },
  pptx: { width: 960, height: 540 },
  ppt: { width: 960, height: 540 },
  chart: { width: 960, height: 540 },
  docx: { width: 794, height: 1123 },
  pdf: { width: 794, height: 1123 },
};

/**
 * The measurement viewport for a spec: explicit width/height win, then the
 * target's own geometry (a .docx's sectPr page box), then the kind default.
 */
function viewportFor(spec: RenderInspectSpec, hint?: ViewportSpec): ViewportSpec {
  if (spec.width && spec.height) return { width: spec.width, height: spec.height };
  return hint ?? KIND_VIEWPORTS[spec.kind ?? 'page'] ?? KIND_VIEWPORTS['page'];
}

// Resolved through the shared coder path registry (desktop/render/*) instead
// of a hardcoded homedir() — env overrides (NEXUS_CONFIG_DIR/LLMA_DATA_DIR)
// must land here like every other durable dir.
const CAPTURE_DIR = (): string => paths.renderCaptures();
const INLINE_DIR = (): string => paths.renderInline();
const CACHE_DIR = (): string => paths.renderCache();

interface ResolvedTarget {
  loadPath: string;
  /** Temp copy to unlink afterwards (inline html + docx preview only). */
  tempPath: string | null;
  result: RenderInspectResult;
  /** For file inputs: the stat result (mtimeMs + size) used as the cache key. */
  fileStat?: { mtimeMs: number; size: number };
  /** Cache identity when loadPath is a generated copy (the .docx itself). */
  cacheIdentity?: string;
  /** True when the target was converted to a .docx__page paged preview. */
  docxPreview?: boolean;
  /** True when the target was converted to a paged .pptx__slide QA preview. */
  pptxPreview?: boolean;
  /**
   * PDF geometry mode: the .pdf is measured from its pdfjs text layer, not the
   * offscreen window. 'ready' = installed+enabled, run runPdfGeometry; 'fail'
   * = the result already carries an error (not installed / disabled) and the
   * window and parse must both be skipped.
   */
  geometryMode?: 'ready' | 'fail';
  /** Page-per selector the paged preview is measured with (unless the caller set one). */
  pageSelector?: string;
  /** The page geometry the preview was built at (window size hint). */
  viewport?: ViewportSpec;
}

// ── Service ─────────────────────────────────────────────────────────────────

/** Fresh mtime-aware read of the desktop feature flags on each call site. */
const desktopState = createDesktopState();

class RenderServiceImpl {
  private win: BrowserWindow | null = null;
  private sessionHardened = false;
  private idleTimer: NodeJS.Timeout | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  // ── LRU render cache ────────────────────────────────────────────────────
  // File-backed LRU (~/.nexus/render/cache/<key>.json): the in-memory layer is
  // rehydrated from disk on first use, so identical content + viewport + pack
  // + capture + fonts skip the offscreen render across app restarts, not just
  // across calls. A hit reuses findings/ahash/screenshotPath verbatim.
  private static readonly CACHE_MAX = 32;
  private cache: PersistentLru<Omit<RenderInspectResult, 'durationMs'>> | null = null;

  private getCache(): PersistentLru<Omit<RenderInspectResult, 'durationMs'>> {
    if (!this.cache) {
      this.cache = new PersistentLru<Omit<RenderInspectResult, 'durationMs'>>({
        dir: CACHE_DIR(),
        max: RenderServiceImpl.CACHE_MAX,
        onInvalid: (reason) => logger.warn(`[render-service] ${reason}`),
      });
    }
    return this.cache;
  }

  private computeCacheKey(spec: RenderInspectSpec, target: ResolvedTarget): string {
    const vp = viewportFor(spec, target.viewport);
    const pack = pickRulesPack(spec.kind, spec.pack);
    if (spec.target.source === 'file' && target.fileStat) {
      // The realpath (not just mtime+size) is the content identity: two
      // different files with identical mtime/size must never collide. For
      // generated previews (docx .docx__page copies) the identity is the
      // ORIGINAL file, not the temp copy (whose name changes every run).
      return renderCacheKey({
        content: target.cacheIdentity ?? target.loadPath,
        mtime: target.fileStat.mtimeMs,
        size: target.fileStat.size,
        viewport: vp,
        rulesPack: pack,
        capture: spec.capture !== false,
        fonts: spec.fonts,
        focus: spec.focusSelector,
      });
    }
    const html = spec.target.source === 'html' ? spec.target.html : '';
    return renderCacheKey({
      content: html,
      viewport: vp,
      rulesPack: pack,
      capture: spec.capture !== false,
      fonts: spec.fonts,
      focus: spec.focusSelector,
    });
  }

  private async cacheGet(key: string): Promise<Omit<RenderInspectResult, 'durationMs'> | null> {
    return this.getCache().get(key);
  }

  private cacheSet(key: string, value: Omit<RenderInspectResult, 'durationMs'>): void {
    this.getCache().set(key, value);
  }

  /** Clear the render cache: in-memory entries AND the on-disk entry files. */
  clearRenderCache(): void {
    this.getCache().clear();
  }

  /** Number of in-memory entries (disk rehydrates lazily on first miss). */
  renderCacheSize(): number {
    return this.getCache().size();
  }

  /** FIFO: one inspect at a time; each waits for the previous to finish. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /** Render + measure + lint one target (FIFO-serialized). */
  inspect(spec: RenderInspectSpec): Promise<RenderInspectResult> {
    return this.enqueue(() => this.inspectInner(spec));
  }

  /** Render two targets and diff their verdicts (one FIFO slot, sequential). */
  compare(a: RenderInspectSpec, b: RenderInspectSpec, similarMaxDistance = 8): Promise<RenderCompareResult> {
    return this.enqueue(async () => {
      const t0 = Date.now();
      const ra = await this.inspectInner(a);
      const rb = await this.inspectInner(b);
      if (!ra.ok || !rb.ok) {
        return {
          ok: false,
          error: !ra.ok ? `a: ${ra.error}` : `b: ${rb.error}`,
          a: ra,
          b: rb,
          durationMs: Date.now() - t0,
        };
      }
      const distance = ra.ahash && rb.ahash ? aHashDistance(ra.ahash, rb.ahash) : null;
      return {
        ok: true,
        a: ra,
        b: rb,
        hashDistance: distance,
        similar: distance === null ? null : distance <= similarMaxDistance,
        diff: diffFindings(ra.report?.findings ?? [], rb.report?.findings ?? []),
        durationMs: Date.now() - t0,
      };
    });
  }

  /** One inspection with no FIFO (caller owns serialization). */
  private async inspectInner(spec: RenderInspectSpec): Promise<RenderInspectResult> {
    const t0 = Date.now();
    const fail = (error: string): RenderInspectResult => ({ ok: false, error, durationMs: Date.now() - t0 });
    // Temp copies (inline html, docx preview) are owned here so they are
    // removed on every exit: cache hit, successful render, timeout, or crash.
    let resolved: ResolvedTarget | null = null;
    try {
      resolved = await this.resolveTarget(spec);
      // A .docx / .pptx preview or .pdf geometry target governs its own pack;
      // default the kind so the docx / pptx / pdf rule pack applies unless the
      // caller set one.
      const run: RenderInspectSpec =
        (resolved.docxPreview || resolved.pptxPreview || resolved.geometryMode) && !spec.kind
          ? { ...spec, kind: resolved.geometryMode ? 'pdf' : resolved.pptxPreview ? 'pptx' : 'docx' }
          : spec;
      // LRU cache hit: same content + params already rendered — skip work.
      // For pixels the screenshot from the original render is still valid
      // (captures live in ~/.nexus/render/captures/, not the temp inline dir).
      const key = this.computeCacheKey(run, resolved);
      const cached = await this.cacheGet(key);
      if (cached && cached.ok) {
        return { ...cached, durationMs: Date.now() - t0 };
      }
      // PDF geometry path: measure the pdfjs text layer directly — no offscreen
      // window, no pixels. 'fail' already carries its structured error from
      // resolveTarget; 'ready' parses + lints and caches by file identity.
      if (resolved.geometryMode) {
        if (resolved.geometryMode === 'ready') {
          await this.runPdfGeometry(resolved);
          const out = resolved.result;
          if (out.ok) {
            this.cacheSet(key, {
              ok: out.ok,
              report: out.report,
              summary: out.summary,
              blocking: out.blocking,
              pages: out.pages,
            });
          }
        }
        const out = resolved.result;
        return { ...out, durationMs: Date.now() - t0 };
      }
      const win = await this.ensureWindow(viewportFor(run, resolved.viewport));
      await this.runInspection(win, resolved, run, t0);
      const out = resolved.result;
      if (out.ok) {
        this.cacheSet(key, {
          ok: out.ok,
          report: out.report,
          summary: out.summary,
          blocking: out.blocking,
          screenshotPath: out.screenshotPath,
          ahash: out.ahash,
          snapshot: out.snapshot,
        });
      }
      return { ...out, durationMs: Date.now() - t0 };
    } catch (e) {
      // A wedged or crashed window must not leak into the next render.
      this.destroyWindow();
      return fail(e instanceof Error ? e.message : String(e));
    } finally {
      if (resolved?.tempPath) {
        await import('node:fs/promises')
          .then((fs) => fs.unlink(resolved!.tempPath!))
          .catch(() => {});
      }
      this.armIdleDestroy();
    }
  }

  // ── target resolution ────────────────────────────────────────────────────

  private async resolveTarget(spec: RenderInspectSpec): Promise<ResolvedTarget> {
    const target = spec.target;
    const result: RenderInspectResult = { ok: false, durationMs: 0 };
    if (target.source === 'file') {
      let real: string;
      try {
        real = await realpath(target.path);
      } catch {
        throw new Error(`file not found: ${target.path}`);
      }
      const st = await stat(real).catch(() => null);
      if (!st || !st.isFile()) throw new Error(`not a regular file: ${target.path}`);
      if (!(await isInsideAllowed(real))) {
        throw new Error(`path outside the allowed roots: ${target.path}`);
      }
      const ext = real.toLowerCase().slice(real.lastIndexOf('.'));
      if (ext === '.docx') {
        // Docx QA path: parse the real .docx (the preview pane's OOXML
        // walker), build the paged .docx__page preview, and measure THAT —
        // so the verdict is about the deliverable, not a re-interpretation.
        const fs = await import('node:fs/promises');
        const buf = await fs.readFile(real);
        const { parseDocx } = await import('./preview-docs.js');
        const { docxPreviewHtml, DOCX_PAGE_SELECTOR } = await import('../shared/docx-html.js');
        const { DOCX_DEFAULT_PAGE } = await import('../shared/preview-docs.js');
        const doc = await parseDocx(buf, real);
        const page = doc.page ?? DOCX_DEFAULT_PAGE;
        const preview = docxPreviewHtml(doc.blocks, { title: doc.title, page });
        const dir = INLINE_DIR();
        await fs.mkdir(dir, { recursive: true });
        const tempPath = join(dir, `docx-${Date.now()}-${randomUUID().slice(0, 8)}.html`);
        await fs.writeFile(tempPath, preview.html, 'utf-8');
        return {
          loadPath: tempPath,
          tempPath,
          result,
          fileStat: { mtimeMs: st.mtimeMs, size: st.size },
          cacheIdentity: real,
          docxPreview: true,
          pageSelector: DOCX_PAGE_SELECTOR,
          viewport: { width: page.width, height: page.height },
        };
      }
      if (ext === '.pdf') {
        // PDF visual QA is a mountable native package (pdf-qa). When installed
        // and enabled the .pdf is measured from its pdfjs text layer — no
        // offscreen window, no pixels (runPdfGeometry below). Otherwise return
        // an actionable, structured hint (needs_package / disabled) instead of
        // pretending we ran a visual check.
        const { isPdfQaInstalled } = await import('./pdf-qa.js');
        const installed = isPdfQaInstalled();
        const enabled = desktopState.getRenderPdfQa();
        const target: ResolvedTarget = {
          loadPath: real,
          tempPath: null,
          result,
          fileStat: { mtimeMs: st.mtimeMs, size: st.size },
          cacheIdentity: real,
          geometryMode: installed && enabled ? 'ready' : 'fail',
        };
        if (target.geometryMode === 'fail') {
          result.ok = false;
          result.errorCode = installed ? 'disabled' : 'needs_package';
          result.error = installed
            ? 'PDF visual QA is installed but disabled. Enable it (Settings → Native Packages → PDF QA) to inspect .pdf files.'
            : 'PDF visual QA is not installed. Install it from the desktop (Settings → Native Packages → PDF QA, one-click, no restart) or on the CLI host that ships the pdf-qa package. Then re-run render_inspect on this .pdf.';
        }
        return target;
      }
      if (ext === '.pptx') {
        // Pptx QA path: parse the real .pptx (the preview pane's OOXML
        // walker), build the paged .pptx__slide preview, and measure THAT —
        // so the verdict is about the deliverable, not a re-interpretation.
        const fs = await import('node:fs/promises');
        const buf = await fs.readFile(real);
        const { parsePptx } = await import('./preview-docs.js');
        const { pptxPreviewHtml, PPTX_PAGE_SELECTOR } = await import('../shared/pptx-html.js');
        // skipLibHtml: the QA pass only reads the hand-parsed model (via
        // pptxPreviewHtml below), so the pptx2html library render + media
        // inlining would be wasted work on every inspection.
        const doc = await parsePptx(buf, real, { skipLibHtml: true });
        const preview = pptxPreviewHtml(doc);
        const dir = INLINE_DIR();
        await fs.mkdir(dir, { recursive: true });
        const tempPath = join(dir, `pptx-${Date.now()}-${randomUUID().slice(0, 8)}.html`);
        await fs.writeFile(tempPath, preview.html, 'utf-8');
        return {
          loadPath: tempPath,
          tempPath,
          result,
          fileStat: { mtimeMs: st.mtimeMs, size: st.size },
          cacheIdentity: real,
          pptxPreview: true,
          pageSelector: PPTX_PAGE_SELECTOR,
          viewport: { width: preview.width, height: preview.height },
        };
      }
      if (!['.html', '.htm', '.xhtml'].includes(ext)) {
        throw new Error(
          `only .html/.htm/.xhtml, .docx, .pptx, and .pdf files can be rendered directly (got "${ext}"); ` +
          `pass html content with source=html. For .pdf install the pdf-qa native package ` +
          `(Settings → Native Packages → PDF QA); for other office deliverables QA the ` +
          `inspectable side instead (docx.write / pptx.write / slides.write).`,
        );
      }
      return {
        loadPath: real,
        tempPath: null,
        result,
        fileStat: { mtimeMs: st.mtimeMs, size: st.size },
      };
    }
    // Inline html: render a temp copy so relative assets (when any) resolve
    // against a stable directory, and the window loads a real file:// URL.
    const html = target.html;
    if (typeof html !== 'string' || !html) {
      throw new Error('html source requires a non-empty html string');
    }
    if (Buffer.byteLength(html) > MAX_HTML_INLINE_BYTES) {
      throw new Error(`inline html exceeds ${MAX_HTML_INLINE_BYTES} bytes; write it to a file and use source=file`);
    }
    const fs = await import('node:fs/promises');
    const dir = INLINE_DIR();
    await fs.mkdir(dir, { recursive: true });
    const tempPath = join(dir, `${Date.now()}-${randomUUID().slice(0, 8)}.html`);
    await fs.writeFile(tempPath, html, 'utf-8');
    return { loadPath: tempPath, tempPath, result };
  }

  // ── window management ────────────────────────────────────────────────────

  private async ensureWindow(vp: ViewportSpec): Promise<BrowserWindow> {
    if (this.win && !this.win.isDestroyed()) {
      this.win.setSize(vp.width, vp.height);
      return this.win;
    }
    this.hardenSession();
    const win = new BrowserWindow({
      show: false,
      width: vp.width,
      height: vp.height,
      backgroundColor: '#ffffff',
      webPreferences: {
        // Electron 30+: offscreen rendering moved into webPreferences.
        offscreen: true,
        partition: RENDER_PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    this.lockNavigation(win.webContents);
    win.webContents.on('render-process-gone', (_e, details) => {
      logger.warn(`[render-service] render process gone: ${details.reason}`);
    });
    this.win = win;
    return win;
  }

  /** Refuse every permission (camera/geolocation/notifications/…); block all
   *  remote schemes. One-time per partition. */
  private hardenSession(): void {
    if (this.sessionHardened) return;
    const ses = session.fromPartition(RENDER_PARTITION);
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    // 断网: block every remote scheme; file:/data: stay usable (local decks).
    ses.webRequest.onBeforeRequest(
      { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
      (_details, callback) => callback({ cancel: true }),
    );
    this.sessionHardened = true;
  }

  private lockNavigation(wc: WebContents): void {
    // will-navigate = JS-initiated top-frame navigation (location.href, link
    // clicks). Programmatic loadFile/loadURL bypass it, so our own loads pass.
    wc.on('will-navigate', (e) => e.preventDefault());
    wc.on('will-attach-webview', (e) => e.preventDefault());
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  }

  // ── one inspection ───────────────────────────────────────────────────────

  private async runInspection(
    win: BrowserWindow,
    resolved: ResolvedTarget,
    spec: RenderInspectSpec,
    t0: number,
  ): Promise<void> {
    const wc = win.webContents;
    const work = this.loadAndCollect(wc, resolved, spec);
    const timed = await withTimeout(work, INSPECT_TIMEOUT_MS, 'render inspection timed out (10s)');
    if ('error' in timed) {
      // The timed-out load may have wedged the page; the outer catch destroys
      // the window so the next render starts clean.
      throw new Error(timed.error);
    }
    const { snapshot, captureResult } = timed;
    const pack: RulesPack = pickRulesPack(spec.kind, spec.pack);
    const report = lintRenderMetrics(snapshot, {
      pack,
      contentBox: pack === 'slide' ? viewportFor(spec, resolved.viewport) : undefined,
    });
    const out: RenderInspectResult = resolved.result;
    out.ok = true;
    out.snapshot = snapshot;
    out.report = report;
    out.summary = summarizeFindings(report.findings);
    out.blocking = hasBlockingFindings(report);
    out.screenshotPath = captureResult?.path;
    out.ahash = captureResult?.ahash;
    // The temp copy is unlinked by inspectInner's finally (all exit paths);
    // the capture dir stays (user-visible PNGs).
  }

  /**
   * PDF geometry measurement: parse the pdfjs text layer via the pdf-qa native
   * package and run the deterministic `pdf` rule pack over it. No offscreen
   * window, no pixels — the page box comes from the PDF itself, so width/height
   * and focus in the spec do not apply to this path.
   */
  private async runPdfGeometry(resolved: ResolvedTarget): Promise<void> {
    const out = resolved.result;
    try {
      const { loadPdfQa } = await import('./pdf-qa.js');
      const mod = await loadPdfQa();
      const raw = await mod.extractPdfRaw(resolved.loadPath, { maxPages: MAX_MEASURED_PAGES });
      const geom = pdfjsPagesToGeometry(raw);
      const report = lintPdfGeometry(geom);
      out.ok = true;
      out.report = report;
      out.summary = summarizeFindings(report.findings);
      out.blocking = hasBlockingFindings(report);
      out.pages = geom.length;
    } catch (e) {
      out.ok = false;
      out.error = e instanceof Error ? e.message : String(e);
    }
  }

  private async loadAndCollect(
    wc: WebContents,
    resolved: ResolvedTarget,
    spec: RenderInspectSpec,
  ): Promise<{ snapshot: RenderMetricsSnapshot; captureResult: { path: string; ahash: string } | null }> {
    // loadFile rejects on main-frame load failure (file vanished mid-load,
    // crashed render, …) — no separate did-fail-load listener needed.
    await wc.loadFile(resolved.loadPath);

    // Determinism: freeze motion, wait for webfonts, let chart rAFs paint.
    await wc
      .executeJavaScript(
        `(function () {
          var s = document.createElement('style');
          s.textContent = '*,*::before,*::after{animation-play-state:paused!important;transition:none!important}';
          (document.head || document.documentElement).appendChild(s);
          return true;
        })()`,
        true,
      )
      .catch(() => {});

    // Inject @font-face rules for explicitly requested font files so the
    // measurement is independent of which system fonts are installed.
    // family name = filename sans extension (Inter-Regular.woff2 → "Inter-Regular").
    if (spec.fonts && spec.fonts.length > 0) {
      const rules = spec.fonts
        .map((p) => {
          const base = p.split(/[\\/]/).pop()?.replace(/\.(woff2?|ttf|otf|eot)$/i, '') || 'font';
          // Convert to a file:// URL; Windows drive paths need no special
          // escaping in Chromium's file URL handling (file:///C:/path/file.woff2).
          const url = p.replace(/\\/g, '/').startsWith('/')
            ? `file://${p.replace(/\\/g, '/')}`
            : `file:///${p.replace(/\\/g, '/')}`;
          return `@font-face{font-family:'${base}';src:url('${url}');font-display:swap;}`;
        })
        .join('\n');
      await wc
        .executeJavaScript(
          `(function (css) {
            var s = document.createElement('style');
            s.id = '__render_fonts__';
            s.textContent = css;
            (document.head || document.documentElement).appendChild(s);
            return true;
          })(${JSON.stringify(rules)})`,
          true,
        )
        .catch(() => {});
    }

    // Wait for all @font-face rules to finish (CDN fonts are blocked by the
    // session hardening, so this only resolves when local/base64 fonts load).
    // Check status === 'loaded' to distinguish "all done" from "some failed."
    const fontStatusRaw = await withTimeout(
      wc.executeJavaScript(
        `(function () {
          if (!document.fonts) return Promise.resolve({ status: 'no-api' });
          return document.fonts.ready.then(function () {
            return { status: document.fonts.status || 'ready' };
          });
        })()`,
        true,
      ),
      4_000,
      'font wait timed out (4s)',
    ).catch((e: unknown) => ({ status: String(e).includes('timed out') ? 'timeout' : 'error' }));
    const fontStatusStr: string =
      typeof fontStatusRaw === 'object' && fontStatusRaw !== null && 'status' in fontStatusRaw
        ? String((fontStatusRaw as Record<string, unknown>).status)
        : String(fontStatusRaw);
    if (fontStatusStr === 'timeout' || fontStatusStr === 'error') {
      logger.warn(`[render-service] font wait issue: ${fontStatusStr} — layout may use fallback fonts`);
    }

    const settleMs = spec.settleMs ?? 400;
    if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));

    const viewport = viewportFor(spec, resolved.viewport);
    // Kind "slide" implies the deck contract slides.write emits; default the
    // page selector so an agent that only says kind:"slide" still gets every
    // slide measured. A page with no such elements falls back to body.
    const slidePack = pickRulesPack(spec.kind, spec.pack) === 'slide';
    const pageSelector =
      spec.pageSelector ?? resolved.pageSelector ?? (slidePack ? '[data-role="slide"]' : undefined);

    // Interactive focus: reveal a hidden drill-down target (a slide past the
    // first is `display:none` in a deck), measure it, capture it, then restore
    // — so the PNG actually shows the slide the findings are about.
    if (spec.focusSelector) {
      await this.revealOne(wc, spec.focusSelector).catch(() => false);
      try {
        const snapshot = await this.collectOnce(wc, {
          pageSelector,
          focusSelector: spec.focusSelector,
          maxElements: spec.maxElements,
          viewport,
        });
        const captureResult = spec.capture === false ? null : await this.capture(wc);
        return { snapshot, captureResult };
      } finally {
        await this.restoreReveal(wc);
      }
    }

    // Paged HTML decks stack slides as `display:none` siblings, so a single
    // collector pass only sees the visible one. When more than one page exists
    // and any is hidden, reveal → measure → restore each page and merge: the
    // acceptance gate then covers EVERY slide, not just the first.
    const probe =
      pageSelector && pageSelector !== 'body'
        ? await this.probePages(wc, pageSelector)
        : { count: 0, anyHidden: false };

    const snapshot =
      probe.anyHidden && probe.count > 1
        ? await this.collectPerPage(wc, pageSelector!, {
            maxElements: spec.maxElements,
            viewport,
          })
        : await this.collectOnce(wc, {
            pageSelector,
            maxElements: spec.maxElements,
            viewport,
          });

    const captureResult = spec.capture === false ? null : await this.capture(wc);
    return { snapshot, captureResult };
  }

  // ── measurement internals ────────────────────────────────────────────────

  private async collectOnce(
    wc: WebContents,
    opts: {
      pageSelector?: string;
      focusSelector?: string;
      maxElements?: number;
      viewport: ViewportSpec;
    },
  ): Promise<RenderMetricsSnapshot> {
    return (await wc.executeJavaScript(
      buildCollectorScript({
        pageSelector: opts.pageSelector,
        maxElementsPerPage: opts.maxElements,
        viewport: opts.viewport,
        focusSelector: opts.focusSelector,
      }),
      true,
    )) as RenderMetricsSnapshot;
  }

  private async capture(wc: WebContents): Promise<{ path: string; ahash: string } | null> {
    const img = await wc.capturePage();
    if (img.isEmpty()) return null;
    const png = img.toPNG();
    // toBitmap(): raw RGBA buffer; dimensions come from getSize().
    const bitmap = img.toBitmap();
    const size = img.getSize();
    const fs = await import('node:fs/promises');
    const dir = CAPTURE_DIR();
    await fs.mkdir(dir, { recursive: true });
    const path = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}.png`);
    await fs.writeFile(path, png);
    return { path, ahash: aHashFromRgba(new Uint8Array(bitmap), size.width, size.height) };
  }

  /** Count page elements and whether any is hidden (stacked deck layout). */
  private async probePages(
    wc: WebContents,
    selector: string,
  ): Promise<{ count: number; anyHidden: boolean }> {
    return (await wc.executeJavaScript(
      `(function (sel) {
        var els = Array.prototype.slice.call(document.querySelectorAll(sel));
        for (var i = 0; i < els.length; i += 1) {
          var cs = getComputedStyle(els[i]);
          if (cs.display === 'none' || cs.visibility === 'hidden') return { count: els.length, anyHidden: true };
          var r = els[i].getBoundingClientRect();
          if (r.width === 0 && r.height === 0) return { count: els.length, anyHidden: true };
        }
        return { count: els.length, anyHidden: false };
      })(${JSON.stringify(selector)})`,
      true,
    )) as { count: number; anyHidden: boolean };
  }

  /** Force a hidden element (and hidden ancestors) visible long enough to
   *  measure/capture it, saving the inline styles that must be restored. */
  private async revealOne(wc: WebContents, selector: string): Promise<boolean> {
    return (await wc.executeJavaScript(
      `(function (sel) {
        var state = window[${JSON.stringify(REVEAL_STATE)}] || (window[${JSON.stringify(REVEAL_STATE)}] = []);
        var touched = false;
        function save(node) {
          for (var i = 0; i < state.length; i += 1) if (state[i].el === node) return;
          state.push({ el: node, props: [
            ['display', node.style.getPropertyValue('display'), node.style.getPropertyPriority('display')],
            ['visibility', node.style.getPropertyValue('visibility'), node.style.getPropertyPriority('visibility')]
          ]});
        }
        function reveal(node, isTarget) {
          var cs = getComputedStyle(node);
          if (cs.display === 'none') {
            save(node);
            var d = node.style.display;
            if (!d || d === 'none') d = isTarget ? 'flex' : 'block';
            node.style.setProperty('display', d, 'important');
            touched = true;
          }
          if (cs.visibility === 'hidden') {
            save(node);
            node.style.setProperty('visibility', 'visible', 'important');
            touched = true;
          }
        }
        var targets = document.querySelectorAll(sel);
        for (var t = 0; t < targets.length; t += 1) {
          var el = targets[t];
          reveal(el, true);
          var node = el.parentElement;
          while (node && node !== document.body) { reveal(node, false); node = node.parentElement; }
          if (typeof el.scrollIntoView === 'function') {
            try { el.scrollIntoView({ block: 'start', inline: 'start' }); } catch (e) { el.scrollIntoView(); }
          }
        }
        return touched;
      })(${JSON.stringify(selector)})`,
      true,
    )) as boolean;
  }

  private async restoreReveal(wc: WebContents): Promise<void> {
    await wc
      .executeJavaScript(
        `(function () {
          var state = window[${JSON.stringify(REVEAL_STATE)}] || [];
          for (var i = 0; i < state.length; i += 1) {
            var entry = state[i];
            for (var p = 0; p < entry.props.length; p += 1) {
              var pr = entry.props[p];
              if (pr[1]) entry.el.style.setProperty(pr[0], pr[1], pr[2]);
              else entry.el.style.removeProperty(pr[0]);
            }
          }
          window[${JSON.stringify(REVEAL_STATE)}] = [];
          var marked = document.querySelectorAll('[${PROBE_ATTR}]');
          for (var m = 0; m < marked.length; m += 1) marked[m].removeAttribute('${PROBE_ATTR}');
          // A drill-down may have scrolled the document to the target; put the
          // page back at the top so the next capture is the real cover.
          window.scrollTo(0, 0);
          return true;
        })()`,
        true,
      )
      .catch(() => {});
  }

  /** Measure a stacked deck page by page: mark + reveal one, collect just it,
   *  restore, repeat. Returns one snapshot with every page renumbered. */
  private async collectPerPage(
    wc: WebContents,
    pageSelector: string,
    opts: { maxElements?: number; viewport: ViewportSpec },
  ): Promise<RenderMetricsSnapshot> {
    let base: RenderMetricsSnapshot | null = null;
    const pages: PageMetric[] = [];
    let failedMedia = 0;
    const probed = await this.probePages(wc, pageSelector);
    const count = Math.min(probed.count, MAX_MEASURED_PAGES);
    for (let i = 0; i < count; i += 1) {
      const marked = await this.markPage(wc, pageSelector, i);
      if (!marked) continue;
      await this.revealOne(wc, `[${PROBE_ATTR}="${i}"]`);
      try {
        const snap = await this.collectOnce(wc, {
          maxElements: opts.maxElements,
          viewport: opts.viewport,
          focusSelector: `[${PROBE_ATTR}="${i}"]`,
        });
        base = base ?? snap;
        failedMedia += snap.failedMedia;
        const page = snap.pages[0];
        if (page) {
          page.index = i;
          for (const el of page.elements) el.page = i;
          pages.push(page);
        }
      } finally {
        await this.restoreReveal(wc);
      }
    }
    const seed: RenderMetricsSnapshot =
      base ?? (await this.collectOnce(wc, { viewport: opts.viewport, maxElements: opts.maxElements }));
    return { ...seed, pages: pages.length ? pages : seed.pages, failedMedia };
  }

  /** Mark the i-th page element with the probe attribute so the collector can
   *  target exactly that page. */
  private async markPage(wc: WebContents, selector: string, index: number): Promise<boolean> {
    return (await wc.executeJavaScript(
      `(function (sel, idx, attr) {
        var el = document.querySelectorAll(sel)[idx];
        if (!el) return false;
        el.setAttribute(attr, String(idx));
        return true;
      })(${JSON.stringify(selector)}, ${index}, ${JSON.stringify(PROBE_ATTR)})`,
      true,
    )) as boolean;
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  private armIdleDestroy(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.destroyWindow();
    }, IDLE_DESTROY_MS);
    this.idleTimer.unref?.();
  }

  /** Close the measurement window (idle / resource pressure / quit). */
  destroyWindow(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.win && !this.win.isDestroyed()) this.win.close();
    this.win = null;
  }

  /** App-quit hook (idempotent; registered at module scope below). The disk
   *  cache intentionally survives restarts — its whole point is skipping the
   *  offscreen render across sessions; only in-flight writes are flushed. */
  shutdown(): void {
    if (this.cache) this.cache.flush().catch(() => {});
    this.destroyWindow();
  }
}

export const renderService = new RenderServiceImpl();

// Module-scope registration: the mcp-hub import chain pulls this in at boot,
// so the hook arms exactly once per process.
app.on('will-quit', () => renderService.shutdown());

// ── helpers (exported for the compare tool / tests) ────────────────────────

/** Findings present on exactly one side of a compare. */
export function diffFindings(a: Finding[], b: Finding[]): CompareDiff {
  const key = (f: Finding): string => f.id;
  const inA = new Map<string, Finding>();
  const inB = new Map<string, Finding>();
  for (const f of a) if (!inA.has(key(f))) inA.set(key(f), f);
  for (const f of b) if (!inB.has(key(f))) inB.set(key(f), f);
  const slim = (f: Finding) => ({ id: f.id, severity: f.severity, message: f.message });
  return {
    onlyA: [...inA.values()].filter((f) => !inB.has(key(f))).map(slim),
    onlyB: [...inB.values()].filter((f) => !inA.has(key(f))).map(slim),
  };
}

/** Race a promise against a wall-clock timeout; the winner decides. */
function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T | { error: string }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<{ error: string }>((resolve) => {
    timer = setTimeout(() => resolve({ error: message }), ms);
    timer.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
