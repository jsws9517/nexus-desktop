/**
 * Design lint — the deterministic QA rules for render perception.
 *
 * A pure rule engine over `RenderMetricsSnapshot` (DOM metrics, no pixels)
 * and over `PdfPageGeometry` (pdfjs text geometry, no pixels). No DOM, no
 * canvas, no Electron: the whole module runs under `node --test` against
 * `dist/`. The rules are intentionally conservative and deterministic —
 * they are the machine half of a visual acceptance gate; vision models are
 * auxiliary only and never the primary verdict.
 *
 * Rule packs:
 *   page  — HTML/SVG pages: overflow, contrast, tiny fonts, failed media
 *   slide — fixed-canvas slides (PPT HTML decks): out-of-bounds, overlap,
 *           missing title, plus the page rules at tighter thresholds
 *   chart — data-viz containers: empty render output, clipped legends
 *   docx  — paged documents (docx-preview render): per-page overflow,
 *           margin encroachment, empty pages
 *   pdf   — PDF text geometry (pdfjs-dist, main process): text running off
 *           the page, tiny text, empty pages
 *
 * Every finding carries a stable `id` (rule), severity, the offending
 * `selector`/`bbox` when one exists, a human `message`, and an actionable
 * `hint`. Callers (render tools, the visual acceptance gate) never invent
 * rules; they pick a pack and read the findings.
 */

import type { ElementMetric, PageMetric, RenderMetricsSnapshot, ViewportSpec } from './render-metrics.js';
import { contrastRatio, parseRgba, type Rgba } from './render-metrics.js';

export type RulesPack = 'page' | 'slide' | 'chart' | 'docx' | 'pdf';
export type FindingSeverity = 'error' | 'warning' | 'info';

export interface Finding {
  /** Stable rule id (`page-overflow-x`, `slide-overlap`, …). */
  id: string;
  severity: FindingSeverity;
  /** Offending element address (collector `selector`), when the rule is element-scoped. */
  selector?: string;
  /** Viewport-relative box of the offending region, when the rule is region-scoped. */
  bbox?: { x: number; y: number; w: number; h: number };
  page?: number;
  message: string;
  hint: string;
}

export interface LintOptions {
  pack?: RulesPack;
  /** Fixed content box (slide canvas / print page). Numbers in CSS px. */
  contentBox?: { width: number; height: number };
  /** Minimum readable font size (px). */
  minFontPx?: number;
  /** WCAG contrast floor for normal text. */
  contrastMin?: number;
  /** WCAG contrast floor for large text (>= largeFontPx). */
  contrastMinLarge?: number;
  largeFontPx?: number;
  /** Tolerance (px) before a document-level overflow counts. */
  overflowTolerancePx?: number;
}

/** Per-pack defaults — every pack is a real, tuned rule set, not a stub. */
export const PACK_DEFAULTS: Record<RulesPack, Required<Omit<LintOptions, 'pack' | 'contentBox'>>> = {
  page: { minFontPx: 12, contrastMin: 4.5, contrastMinLarge: 3.0, largeFontPx: 24, overflowTolerancePx: 2 },
  slide: { minFontPx: 14, contrastMin: 4.5, contrastMinLarge: 3.0, largeFontPx: 24, overflowTolerancePx: 1 },
  chart: { minFontPx: 10, contrastMin: 4.5, contrastMinLarge: 3.0, largeFontPx: 18, overflowTolerancePx: 1 },
  docx: { minFontPx: 9, contrastMin: 4.5, contrastMinLarge: 3.0, largeFontPx: 18, overflowTolerancePx: 2 },
  pdf: { minFontPx: 8, contrastMin: 4.0, contrastMinLarge: 3.0, largeFontPx: 14, overflowTolerancePx: 2 },
};

/**
 * Pick the rule pack for a content kind. `explicit` wins (a caller that says
 * "treat this HTML as a slide deck" gets the slide rules).
 */
export function pickRulesPack(kind?: string, explicit?: string): RulesPack {
  if (explicit && (PACK_DEFAULTS as Record<string, unknown>)[explicit]) {
    return explicit as RulesPack;
  }
  switch (kind) {
    case 'slide':
    case 'pptx':
    case 'ppt':
      return 'slide';
    case 'chart':
      return 'chart';
    case 'docx':
      return 'docx';
    case 'pdf':
      return 'pdf';
    default:
      return 'page';
  }
}

export interface LintReport {
  pack: RulesPack;
  findings: Finding[];
  counts: { errors: number; warnings: number; infos: number };
}

const WHITE: Rgba = [255, 255, 255, 1];

/** `'error' → 'errors'` — the counts records key by the plural. */
function plural(sev: FindingSeverity): 'errors' | 'warnings' | 'infos' {
  return sev === 'error' ? 'errors' : sev === 'warning' ? 'warnings' : 'infos';
}

function bgOf(el: ElementMetric): Rgba {
  const raw = el.effectiveBg || el.backgroundColor;
  return parseRgba(raw) ?? WHITE;
}

function fgOf(el: ElementMetric): Rgba | null {
  return parseRgba(el.color);
}

/** Element-level text rules shared by every DOM-backed pack. */
function lintElements(
  page: PageMetric,
  opt: LintOptions,
  pack: RulesPack,
  findings: Finding[],
  contentBox: { width: number; height: number } | null,
): void {
  const conf = PACK_DEFAULTS[pack];
  const minFont = opt.minFontPx ?? conf.minFontPx;
  const contrastMin = opt.contrastMin ?? conf.contrastMin;
  const contrastMinLarge = opt.contrastMinLarge ?? conf.contrastMinLarge;
  const largeFont = opt.largeFontPx ?? conf.largeFontPx;
  const contrastSeverity: FindingSeverity = pack === 'pdf' ? 'warning' : 'error';
  let contrastFindings = 0;

  for (const el of page.elements) {
    if (!el.visible) continue;
    const isText = el.kind === 'text' && el.textLength > 0;

    // Clipped text/boxes: the container hides its own content.
    if (el.clippedX && el.kind !== 'other') {
      findings.push({
        id: 'text-overflow',
        severity: 'error',
        selector: el.selector,
        bbox: el.bbox,
        page: page.index,
        message: `${el.selector} clips its content horizontally (${el.scrollW}px content in ${el.clientW}px box)`,
        hint: 'Widen the box, shorten the text, or lower its font size; clipping means content is silently lost.',
      });
    }
    if (el.clippedY && el.kind !== 'other' && pack !== 'docx') {
      // Vertical clip inside a single-page document is a real overflow; in a
      // paged document the page break IS the container, so only horizontal
      // clipping + out-of-bounds below are meaningful per page.
      findings.push({
        id: 'text-overflow',
        severity: 'error',
        selector: el.selector,
        bbox: el.bbox,
        page: page.index,
        message: `${el.selector} clips its content vertically (${el.scrollH}px content in ${el.clientH}px box)`,
        hint: 'The block is taller than its container; let it grow or reflow the content.',
      });
    }

    if (isText) {
      // Contrast (only text that carries content).
      if (contrastFindings < 20) {
        const fg = fgOf(el);
        if (fg) {
          const ratio = contrastRatio(fg, bgOf(el));
          const threshold = el.fontSize >= largeFont ? contrastMinLarge : contrastMin;
          if (ratio < threshold) {
            contrastFindings += 1;
            findings.push({
              id: 'low-contrast',
              severity: contrastSeverity,
              selector: el.selector,
              bbox: el.bbox,
              page: page.index,
              message: `${el.selector} contrast ${ratio.toFixed(2)} is below the ${threshold.toFixed(2)} floor`,
              hint: 'Raise the text/background contrast (darker text on light, lighter text on dark) until the ratio clears the floor.',
            });
          }
        }
      }
      // Tiny text.
      if (el.fontSize > 0 && el.fontSize < minFont) {
        findings.push({
          id: 'tiny-font',
          severity: 'warning',
          selector: el.selector,
          bbox: el.bbox,
          page: page.index,
          message: `${el.selector} renders at ${el.fontSize}px, below the ${minFont}px minimum for this pack`,
          hint: 'Bump the font size or drop the detail into a smaller, secondary tier.',
        });
      }
    }

    // Out-of-bounds against the fixed content box (slides + paged docs).
    if (contentBox && (isText || el.kind === 'image' || el.kind === 'chart')) {
      const rel = {
        x: el.bbox.x - page.bbox.x,
        y: el.bbox.y - page.bbox.y,
        w: el.bbox.w,
        h: el.bbox.h,
      };
      const beyondRight = rel.x + rel.w > contentBox.width + 0.5;
      const beyondBottom = rel.y + rel.h > contentBox.height + 0.5;
      if (beyondRight || beyondBottom) {
        findings.push({
          id: 'content-out-of-bounds',
          severity: 'error',
          selector: el.selector,
          bbox: rel,
          page: page.index,
          message: `${el.selector} extends past the ${contentBox.width}×${contentBox.height} content box${beyondRight ? ' on the right' : ''}${beyondBottom ? ' at the bottom' : ''}`,
          hint: 'Pull the element back inside the canvas or shrink its content; anything past the edge is cut off when printed/exported.',
        });
      }
    }
  }
}

/** Slide-pack extra: overlapping content boxes. */
function lintSlideOverlap(page: PageMetric, findings: Finding[]): void {
  const boxes = page.elements
    .filter((el) => el.visible && (el.kind === 'text' || el.kind === 'image' || el.kind === 'chart'))
    .filter((el) => el.bbox.w > 4 && el.bbox.h > 4)
    .slice(0, 120);
  let reported = 0;
  for (let i = 0; i < boxes.length && reported < 8; i += 1) {
    for (let j = i + 1; j < boxes.length && reported < 8; j += 1) {
      const a = boxes[i]!;
      const b = boxes[j]!;
      const ix = Math.max(0, Math.min(a.bbox.x + a.bbox.w, b.bbox.x + b.bbox.w) - Math.max(a.bbox.x, b.bbox.x));
      const iy = Math.max(0, Math.min(a.bbox.y + a.bbox.h, b.bbox.y + b.bbox.h) - Math.max(a.bbox.y, b.bbox.y));
      const inter = ix * iy;
      if (inter <= 0) continue;
      const aArea = a.bbox.w * a.bbox.h;
      const bArea = b.bbox.w * b.bbox.h;
      // Substantial overlap: > 30% of the smaller box, but NOT near-total
      // containment (≥ 95% of the smaller box reads as nested parent/child,
      // which bbox-only data cannot distinguish from a real stack — nesting
      // is skipped, partial overlaps are reported).
      const minArea = Math.min(aArea, bArea);
      if (inter > 0.3 * minArea && inter < 0.95 * minArea) {
        reported += 1;
        const x = Math.max(a.bbox.x, b.bbox.x);
        const y = Math.max(a.bbox.y, b.bbox.y);
        findings.push({
          id: 'slide-overlap',
          severity: 'warning',
          selector: a.selector,
          bbox: { x, y, w: ix, h: iy },
          page: page.index,
          message: `${a.selector} overlaps ${b.selector} by ${Math.round(inter)}px² (>30% of the smaller box)`,
          hint: 'Slide content should not stack; move one box apart or merge the two elements.',
        });
      }
    }
  }
}

/** Slide-pack extra: a slide without any title-like element. */
function lintSlideTitle(page: PageMetric, findings: Finding[]): void {
  const hasTitle = page.elements.some(
    (el) =>
      el.visible &&
      ((['h1', 'h2', 'h3', 'h4'].includes(el.tag)) ||
        el.role === 'title' ||
        el.role === 'heading' ||
        (el.kind === 'text' && el.fontSize >= 24)),
  );
  if (!hasTitle) {
    findings.push({
      id: 'slide-missing-title',
      severity: 'warning',
      page: page.index,
      message: 'No title-like element found on this slide (h1–h4, [role=title|heading], or >=24px text)',
      hint: 'Give the slide a title: headings anchor the viewer and the deck navigation.',
    });
  }
}

/** Chart-pack extra: chart containers that produced no rendered output. */
function lintCharts(page: PageMetric, findings: Finding[]): void {
  for (const el of page.elements) {
    if (el.kind !== 'chart' || !el.visible) continue;
    const empty = el.bbox.w <= 0 || el.bbox.h <= 0;
    // A chart element with zero area (or an SVG/canvas with no children) means
    // the data layer never painted. The bbox>0 but childless check uses the
    // element's own area as the proxy.
    if (empty) {
      findings.push({
        id: 'chart-empty',
        severity: 'error',
        selector: el.selector,
        bbox: el.bbox,
        page: page.index,
        message: `${el.selector} rendered an empty chart area (0×0 or no drawn content)`,
        hint: 'Check the data binding and the render library init; an empty plot is a bug, not a style.',
      });
    } else if (el.clippedX || el.clippedY) {
      findings.push({
        id: 'chart-legend-truncated',
        severity: 'warning',
        selector: el.selector,
        bbox: el.bbox,
        page: page.index,
        message: `${el.selector} clips its legend/labels (scroll ${el.scrollW}×${el.scrollH} in ${el.clientW}×${el.clientH})`,
        hint: 'Widen the chart container or move the legend outside the clipped box.',
      });
    }
  }
}

/** Docx-pack extra: a paged document with an empty page. */
function lintDocxEmptyPages(pages: PageMetric[], findings: Finding[]): void {
  for (const page of pages) {
    if (page.index === 0) continue; // page 0 may legitimately be sparse
    const hasContent = page.elements.some((el) => el.visible && el.kind !== 'other');
    if (!hasContent) {
      findings.push({
        id: 'docx-empty-page',
        severity: 'warning',
        page: page.index,
        message: `Page ${page.index + 1} has no visible content`,
        hint: 'Remove the stray page break or fill the page; empty pages read as a broken export.',
      });
    }
  }
}

export interface LintRunOptions extends LintOptions {
  /** Override the content box derived from the snapshot (e.g. a known slide size). */
  contentBox?: { width: number; height: number };
}

/** Run the DOM-metric rules for `snapshot` under the given pack. */
export function lintRenderMetrics(snapshot: RenderMetricsSnapshot, opts?: LintRunOptions): LintReport {
  const pack: RulesPack = opts?.pack ?? pickRulesPack();
  const findings: Finding[] = [];
  const tolerance = opts?.overflowTolerancePx ?? PACK_DEFAULTS[pack].overflowTolerancePx;
  const viewport = snapshot.viewport;
  const doc = snapshot.document;

  // Document-level overflow only makes sense for a single-surface document:
  // a paged snapshot (deck slides, docx pages) is measured page by page, so
  // the summed scroll height of the whole stack is not a layout defect.
  const paged = snapshot.pages.length > 1;
  if (!paged) {
    if (doc.scrollW - doc.clientW > tolerance) {
      findings.push({
        id: 'page-overflow-x',
        severity: 'error',
        message: `Document overflows horizontally (${doc.scrollW}px content in a ${doc.clientW}px viewport)`,
        hint: 'Something is wider than the viewport; find the widest element and constrain it.',
      });
    }
    if ((pack === 'slide' || pack === 'chart') && doc.scrollH - doc.clientH > tolerance) {
      findings.push({
        id: 'page-overflow-y',
        severity: 'error',
        message: `Document overflows vertically (${doc.scrollH}px content in a ${doc.clientH}px viewport)`,
        hint: 'Slide/charts must fit the fixed canvas; reflow the content so it does not scroll.',
      });
    }
  }

  // Content box: explicit > slide-viewport > paged-doc first page.
  let contentBox: { width: number; height: number } | null = opts?.contentBox ?? null;
  if (!contentBox && pack === 'slide') {
    contentBox = { width: viewport.width, height: viewport.height };
  }

  for (const page of snapshot.pages) {
    const pageBox = contentBox ?? (pack === 'docx' ? { width: page.bbox.w, height: page.bbox.h } : null);
    lintElements(page, opts ?? {}, pack, findings, pageBox);
    if (pack === 'slide') {
      lintSlideOverlap(page, findings);
      lintSlideTitle(page, findings);
    }
    if (pack === 'chart') lintCharts(page, findings);
    if (pack === 'docx') lintDocxEmptyPages([page], findings);
  }

  if (snapshot.failedMedia > 0) {
    findings.push({
      id: 'failed-media',
      severity: 'error',
      message: `${snapshot.failedMedia} media element(s) failed to load`,
      hint: 'Broken image/video references render as empty boxes; fix the source paths before shipping.',
    });
  }

  const hasContent = snapshot.pages.some((p) => p.elements.some((el) => el.visible && el.textLength > 0));
  if (!hasContent && snapshot.failedMedia === 0 && snapshot.pages.length > 0) {
    findings.push({
      id: 'empty-document',
      severity: 'error',
      message: 'No visible text or media content found in the rendered document',
      hint: 'The page rendered blank; check the content source, not the styling.',
    });
  }

  return finish(pack, findings);
}

function finish(pack: RulesPack, findings: Finding[]): LintReport {
  const counts = { errors: 0, warnings: 0, infos: 0 };
  for (const f of findings) counts[plural(f.severity)] += 1;
  return { pack, findings, counts };
}

// ── PDF geometry (pdfjs text layer, no pixels) ────────────────────────────

/** One text item as pdfjs reports it, already normalized to user-space px. */
export interface PdfTextItem {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Font size in the same units as the page (pt for PDFs). */
  size: number;
  text: string;
  /** 0xRRGGBB when the content stream carries an explicit color. */
  color?: number;
}

/** A page's text geometry, normalized out of pdfjs before the lint. */
export interface PdfPageGeometry {
  index: number;
  width: number;
  height: number;
  items: PdfTextItem[];
}

/**
 * QA a PDF from its text geometry: text running off the page, unreadably
 * small text, and empty pages. Colors (when present) are contrast-checked
 * against the PDF default (white) at a looser floor — a warning, not an
 * error, because PDF color is often intentional brand styling.
 */
export function lintPdfGeometry(pages: PdfPageGeometry[], opts?: LintOptions): LintReport {
  const pack: RulesPack = 'pdf';
  const conf = PACK_DEFAULTS.pdf;
  const minFont = opts?.minFontPx ?? conf.minFontPx;
  const contrastMin = opts?.contrastMin ?? conf.contrastMin;
  const findings: Finding[] = [];

  for (const page of pages) {
    const empty = page.items.length === 0;
    if (empty) {
      findings.push({
        id: 'pdf-empty-page',
        severity: 'warning',
        page: page.index,
        message: `Page ${page.index + 1} has no extractable text`,
        hint: 'A blank or fully image-based page: confirm it is intentional.',
      });
      continue;
    }
    let tiny = 0;
    let offPage = 0;
    for (const it of page.items) {
      const t = it.text ?? '';
      if (!t.trim()) continue;
      if (it.x < -0.5 || it.y < -0.5 || it.x + it.w > page.width + 0.5 || it.y + it.h > page.height + 0.5) {
        offPage += 1;
        if (offPage <= 4) {
          findings.push({
            id: 'pdf-text-outside-page',
            severity: 'error',
            page: page.index,
            bbox: { x: it.x, y: it.y, w: it.w, h: it.h },
            message: `Page ${page.index + 1}: "${t.slice(0, 40)}" runs off the ${page.width}×${page.height}pt page box`,
            hint: 'The text block collides with the page edge; tighten margins or shrink the block.',
          });
        }
      }
      if (it.size > 0 && it.size < minFont) {
        tiny += 1;
        if (tiny === 1) {
          findings.push({
            id: 'pdf-tiny-font',
            severity: 'warning',
            page: page.index,
            bbox: { x: it.x, y: it.y, w: it.w, h: it.h },
            message: `Page ${page.index + 1} has text below ${minFont}pt (e.g. "${t.slice(0, 24)}" at ${it.size.toFixed(1)}pt)`,
            hint: 'Verify small print is deliberate; footnotes fine, body text too small is not.',
          });
        }
      }
      if (it.color !== undefined) {
        const r = (it.color >> 16) & 0xff;
        const g = (it.color >> 8) & 0xff;
        const b = it.color & 0xff;
        const ratio = contrastRatio([r, g, b, 1], [255, 255, 255, 1]);
        if (ratio < contrastMin && it.size >= 8) {
          findings.push({
            id: 'low-contrast',
            severity: 'warning',
            page: page.index,
            bbox: { x: it.x, y: it.y, w: it.w, h: it.h },
            message: `Page ${page.index + 1}: "${t.slice(0, 30)}" contrast ${ratio.toFixed(2)} is below the ${contrastMin} floor`,
            hint: 'Colored text on white is hard to read; darken it or give it a contrasting background.',
          });
        }
      }
    }
  }

  return finish(pack, findings);
}

// ── Tool-result summary (the shape the render tools hand the model) ───────

export interface FindingsSummary {
  errors: number;
  warnings: number;
  infos: number;
  /** Most important findings first (error > warning > info), with the page. */
  top: Array<Pick<Finding, 'id' | 'severity' | 'selector' | 'message' | 'page'>>;
}

/** Compact model-facing summary: counts + the most important findings first. */
export function summarizeFindings(findings: Finding[], limit = 10): FindingsSummary {
  const rank: Record<FindingSeverity, number> = { error: 0, warning: 1, info: 2 };
  const counts = { errors: 0, warnings: 0, infos: 0 };
  for (const f of findings) counts[plural(f.severity)] += 1;
  // One entry per rule per page: 25 identical out-of-bounds rows must not
  // crowd a distinct finding (e.g. failed media) out of the model's top list.
  const top: FindingsSummary['top'] = [];
  const seen = new Set<string>();
  for (const f of [...findings].sort((a, b) => rank[a.severity] - rank[b.severity])) {
    if (top.length >= limit) break;
    const key = `${f.id}:${f.page ?? '-'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    top.push({ id: f.id, severity: f.severity, selector: f.selector, message: f.message, page: f.page });
  }
  return { errors: counts.errors, warnings: counts.warnings, infos: counts.infos, top };
}

/**
 * "Pass" for a visual acceptance gate: zero error-severity findings.
 * Warnings are reported, never blocking.
 */
export function hasBlockingFindings(report: LintReport): boolean {
  return report.counts.errors > 0;
}

export type { ViewportSpec };
