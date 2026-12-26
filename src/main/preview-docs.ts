/**
 * PR3 document preview — main-process parsing for docx / xlsx / pptx.
 *
 * The renderer is CSP-restricted, so the binary OOXML work happens here:
 *   - docx: jszip → word/document.xml, hand-rolled OOXML walk
 *     (w:pStyle / w:outlineLvl headings, w:p paragraphs, w:tbl tables)
 *   - xlsx: exceljs (sheet list + cells, 500-row cap)
 *   - pptx: jszip → ppt/slides/slideN.xml a:t text + ppt/media thumbnails
 *
 * The parser functions here are PURE (no Electron import at module top) so
 * they are directly testable under node --test; only
 * `installPreviewDocumentHandlers()` touches Electron/IPC, and it does so via
 * dynamic imports so the pure surface stays import-safe.
 *
 * Cache: an LRU keyed on `path+mtime+size` (see DocCache) — a file touch
 * changes the key, so stale models never surface.
 */

import JSZip from 'jszip';
import ExcelJS from 'exceljs';
import { readFile, stat, realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import { classify, exceedsPreviewCap, formatBytes, MAX_PREVIEW_BYTES, type PreviewKind } from '../shared/preview.js';
import {
  type DocxBlock,
  type DocxDoc,
  type DocxPageBox,
  type ParsedDocument,
  type PptxDoc,
  type PptxParagraph,
  type PptxRun,
  type PptxShape,
  type PptxShapeStyle,
  type PptxSlide,
  type PptxTheme,
  type XlsxDoc,
  type XlsxSheet,
  DOCX_DEFAULT_PAGE,
  isDocKind,
  MAX_PPTX_IMAGE_BYTES,
  MAX_PPTX_IMAGE_BUDGET_BYTES,
  MAX_PPTX_LIB_HTML_BYTES,
  MAX_PPTX_SHAPES,
  MAX_PPTX_SLIDES,
  MAX_XLSX_COLS,
  MAX_XLSX_ROWS,
  MAX_XLSX_SHEETS,
  PPTX_DEFAULT_SLIDE_H,
  PPTX_DEFAULT_SLIDE_W,
} from '../shared/preview-docs.js';
import { logger } from '../shared/logger.js';
import { detectOfficeHd, exportPptxToPdf, type OfficeHdInfo } from './office-pdf.js';

// ── XML helpers ─────────────────────────────────────────────────────────────

/** Unescape the entities that appear in OOXML text nodes. */
function unescapeXml(s: string): string {
  return s.replace(/&(#\d+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);/g, (m, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X'
        ? parseInt(code.slice(2), 16)
        : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n >= 0 ? String.fromCodePoint(n) : m;
    }
    const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
    return named[code] ?? m;
  });
}

/**
 * Segments of one paragraph between explicit page breaks
 * (`<w:br w:type="page"/>`): text runs joined with '\t' (tab) / '\n'
 * (line break), flushed per segment. A paragraph with two page breaks
 * yields three segments; only the later ones start a new page.
 */
function paragraphPageSegments(p: string): string[] {
  const segs: string[] = [];
  let cur = '';
  for (const m of p.matchAll(
    /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>|<w:cr\s*\/>|<w:br[^>]*\sw:type="page"[^>]*\/>/g,
  )) {
    if (/<w:br[^>]*\sw:type="page"/.test(m[0])) {
      segs.push(cur);
      cur = '';
    } else if (m[0].includes(':tab')) cur += '\t';
    else if (m[0].includes(':br') || m[0].includes(':cr')) cur += '\n';
    else cur += unescapeXml(m[1] ?? '');
  }
  segs.push(cur);
  return segs;
}

/** Concatenate the visible text of one `<w:p>` paragraph: `w:t` runs plus
 *  `w:tab` (→ '\t') and `w:br`/`w:cr` (→ '\n'). Tag-name checks run before
 *  the `w:t` branch — `<w:tab/>` starts with the same `<w:t` prefix. */
function paragraphText(p: string): string {
  return paragraphPageSegments(p)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n') // a page break is not three blank lines
    .trim();
}

/** True when the paragraph's pPr sets `w:pageBreakBefore` (no `w:val`
 *  attribute, or a truthy one — `w:val="0"`/`"false"` opts out). */
function pageBreakBefore(p: string): boolean {
  const m = /<w:pageBreakBefore(?:\s[^>]*)?\/>/.exec(p);
  if (!m) return false;
  const val = /w:val="([^"]*)"/.exec(m[0])?.[1];
  return val === undefined || (val !== '0' && val !== 'false');
}

/**
 * Heading level for a paragraph, or null.
 * 1) explicit `w:outlineLvl` (locale-proof, 0-based → level = val+1)
 * 2) `w:pStyle` val — the en-US built-in ids "Heading1".."Heading6" (what
 *    python-docx / pandoc / Word itself emit), bare single digits "1".."6",
 *    or localized style ids with a trailing digit ("Überschrift2", "标题2"…).
 */
function headingLevel(p: string): number | null {
  const ol = /<w:outlineLvl\s+w:val="(\d+)"/.exec(p);
  if (ol) {
    const lvl = Number(ol[1]) + 1;
    if (lvl >= 1 && lvl <= 6) return lvl;
  }
  const ps = /<w:pStyle\s+w:val="([^"]+)"/.exec(p);
  if (ps) {
    const v = ps[1];
    const bare = /^([1-6])$/.exec(v);
    if (bare) return Number(bare[1]);
    const m = /([1-6])$/.exec(v);
    if (m && /heading|title|titre|titolo|berschrift|标题|見出し|заголов/i.test(v)) return Number(m[1]);
  }
  return null;
}

/**
 * Nesting-aware scan: find the top-level `<w:tbl>` blocks of the document
 * body (i.e. not inside another table) as full subtrees, in document order.
 * A single pass over open/close tags with a depth counter — unlike a lazy
 * regex, which would pair the outer open with the inner close.
 */
function topLevelTables(xml: string): Array<{ start: number; end: number; xml: string }> {
  const out: Array<{ start: number; end: number; xml: string }> = [];
  let depth = 0;
  let openStart = -1;
  for (const m of xml.matchAll(/<w:tbl(?:\s[^>]*)?>|<\/w:tbl>/g)) {
    const idx = m.index ?? 0;
    if (m[0].startsWith('</')) {
      if (depth > 0) {
        depth--;
        if (depth === 0) out.push({ start: openStart, end: idx + m[0].length, xml: xml.slice(openStart, idx + m[0].length) });
      }
    } else {
      if (depth === 0) openStart = idx;
      depth++;
    }
  }
  return out;
}

/**
 * Extract one table's rows (row-major strings) from its complete subtree.
 * When the subtree contains a nested `<w:tbl`, the plan's fallback applies:
 * the whole table is emitted as a single raw-text cell. Row/cell regexes
 * only run on flat tables, so they can never mis-match across nesting.
 */
function extractTable(subtree: string): string[][] {
  const nestedOpens = (subtree.match(/<w:tbl[\s>]/g) ?? []).length;
  if (nestedOpens >= 2) {
    // 1 = this table's own open tag; ≥2 means a nested table is present.
    // Plan fallback: the whole nested structure becomes a single raw-text
    // cell — one entry per inner paragraph, newline-joined.
    const paras = [...subtree.matchAll(/<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g)]
      .map((pm) => paragraphText(pm[1] ?? '').trim())
      .filter((t) => t.length > 0);
    return [[paras.join('\n')]];
  }
  const rows: string[][] = [];
  for (const rowM of subtree.matchAll(/<w:tr(?:\s[^>]*)?>([\s\S]*?)<\/w:tr>/g)) {
    const cells: string[] = [];
    for (const cellM of rowM[1].matchAll(/<w:tc(?:\s[^>]*)?>([\s\S]*?)<\/w:tc>/g)) {
      const paras = [...cellM[1].matchAll(/<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g)]
        .map((pm) => paragraphText(pm[1]).trim())
        .filter((t) => t.length > 0);
      cells.push(paras.join('\n'));
    }
    if (cells.length) rows.push(cells);
  }
  return rows;
}

/** Emit heading/paragraph blocks for the plain-paragraph segments of the body.
 *  Explicit in-paragraph page breaks split the paragraph into consecutive
 *  blocks (later ones carry `startPage`); `w:pageBreakBefore` marks the block
 *  itself. */
function emitParagraphs(seg: string, blocks: DocxBlock[]): void {
  for (const m of seg.matchAll(/<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g)) {
    const inner = m[1] ?? '';
    const pageBreakFirst = pageBreakBefore(inner);
    const lvl = headingLevel(inner);
    const parts = paragraphPageSegments(inner);
    for (let i = 0; i < parts.length; i++) {
      const text = parts[i].trim();
      if (!text) continue;
      const startPage = pageBreakFirst && i === 0 ? true : i > 0;
      if (i === 0 && lvl) blocks.push({ type: 'heading', level: lvl, text, ...(startPage ? { startPage } : {}) });
      else blocks.push({ type: 'paragraph', text, ...(startPage ? { startPage } : {}) });
    }
  }
}

/** Walk the document body in order, interleaving paragraphs and tables. */
function parseDocxBody(xml: string): DocxBlock[] {
  const blocks: DocxBlock[] = [];
  const spans = topLevelTables(xml);
  let cursor = 0;
  for (const span of spans) {
    emitParagraphs(xml.slice(cursor, span.start), blocks);
    const rows = extractTable(span.xml);
    if (rows.length) blocks.push({ type: 'table', rows });
    cursor = span.end;
  }
  emitParagraphs(xml.slice(cursor), blocks);
  return blocks;
}

/**
 * Page geometry from the LAST body-level `w:sectPr`: `w:pgSz`/`w:pgMar` in
 * twips → CSS px at 96 dpi (twips ÷ 15). A paged preview has ONE page box,
 * so mixed per-section sizes are not modeled — the final section wins (the
 * common case: uniform Letter/A4 throughout). Letter + 1" margins are the
 * Word defaults when section properties are absent.
 */
function sectPrPage(xml: string): DocxPageBox {
  const page = { ...DOCX_DEFAULT_PAGE };
  // Last sectPr = the document's closing section properties; earlier ones
  // close sections mid-document and are not modeled by the flat block list.
  const sect = [...xml.matchAll(/<w:sectPr[\s>][\s\S]*?<\/w:sectPr>|<w:sectPr\b[^>]*\/>/g)].pop();
  const s = sect?.[0];
  if (!s) return page;
  const num = (re: RegExp): number | null => {
    const v = re.exec(s)?.[1];
    return v && Number.isFinite(Number(v)) ? Number(v) : null;
  };
  const w = num(/<w:pgSz\b[^>]*\bw="(-?\d+)"/);
  const h = num(/<w:pgSz\b[^>]*\bh="(-?\d+)"/);
  if (w && w > 0) page.width = Math.round(w / 15);
  if (h && h > 0) page.height = Math.round(h / 15);
  const mt = num(/<w:pgMar\b[^>]*\btop="(\d+)"/);
  const mr = num(/<w:pgMar\b[^>]*\bright="(\d+)"/);
  const mb = num(/<w:pgMar\b[^>]*\bbottom="(\d+)"/);
  const ml = num(/<w:pgMar\b[^>]*\bleft="(\d+)"/);
  if (mt != null) page.marginTop = Math.round(mt / 15);
  if (mr != null) page.marginRight = Math.round(mr / 15);
  if (mb != null) page.marginBottom = Math.round(mb / 15);
  if (ml != null) page.marginLeft = Math.round(ml / 15);
  return page;
}

/** Parse a .docx (OOXML zip) into the normalized block model. */
export async function parseDocx(buf: Buffer, name: string): Promise<DocxDoc> {
  const zip = await JSZip.loadAsync(buf);
  const doc = zip.file('word/document.xml');
  if (!doc) throw new Error('not a docx: missing word/document.xml');
  const xml = await doc.async('string');
  const blocks = parseDocxBody(xml);
  const title = blocks.find((b) => b.type === 'heading')?.text;
  return { kind: 'docx', name, title: title || undefined, blocks, page: sectPrPage(xml) };
}

// ── xlsx ────────────────────────────────────────────────────────────────────

/** Normalize one exceljs cell to `string | number` (numbers stay numbers so
 *  the viewer can right-align them; everything else normalizes to display
 *  text: rich/text cells → their text, formulas → results, errors → the
 *  error code, dates → ISO strings). */
function normalizeXlsxCell(cell: unknown): string | number {
  const v: unknown = (cell as { value?: unknown } | null)?.value ?? null;
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? v : '';
  if (typeof v === 'boolean' || typeof v === 'string') return String(v);
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') {
    const o = v as { text?: unknown; richText?: Array<{ text?: string }>; result?: unknown; error?: unknown };
    if (typeof o.text === 'string') return o.text;
    if (Array.isArray(o.richText)) return o.richText.map((t) => (t && typeof t.text === 'string' ? t.text : '')).join('');
    if (typeof o.result === 'number') return o.result;
    if (typeof o.error === 'string') return o.error;
    const text = (cell as { text?: unknown }).text;
    return typeof text === 'string' ? text : String(v);
  }
  return String(v);
}

/** Parse a .xlsx via exceljs: sheets + capped cells. */
export async function parseXlsx(buf: Buffer, name: string): Promise<XlsxDoc> {
  const wb = new ExcelJS.Workbook();
  await (wb.xlsx as unknown as { load(data: Buffer): Promise<void> }).load(buf);
  const sheets: XlsxSheet[] = [];
  const sheetCount = Math.min(wb.worksheets.length, MAX_XLSX_SHEETS);
  // Global cell budget keeps a pathological 32×500×200 workbook from
  // materialising a million cells over IPC.
  let cellBudget = 150_000;
  for (let i = 0; i < sheetCount; i++) {
    const ws = wb.worksheets[i];
    const rows: (string | number)[][] = [];
    let truncated = false;
    const rowCount = Math.min(ws.rowCount || 0, MAX_XLSX_ROWS);
    const colCount = Math.min(ws.columnCount || 0, MAX_XLSX_COLS);
    if ((ws.rowCount || 0) > MAX_XLSX_ROWS || (ws.columnCount || 0) > MAX_XLSX_COLS) truncated = true;
    outer: for (let r = 1; r <= rowCount; r++) {
      const row = ws.getRow(r);
      const cells: (string | number)[] = [];
      for (let c = 1; c <= colCount; c++) {
        if (cellBudget-- <= 0) { truncated = true; break outer; }
        cells.push(normalizeXlsxCell(row.getCell(c)));
      }
      rows.push(cells);
    }
    // Drop trailing fully-empty rows (keeps the viewer's DOM lean).
    while (rows.length && rows[rows.length - 1].every((c) => c === '')) rows.pop();
    if (rows.length) sheets.push({ name: ws.name, rows, truncated });
  }
  return { kind: 'xlsx', name, sheets };
}

// ── pptx ────────────────────────────────────────────────────────────────────

function slideNumber(name: string): number {
  const m = /slide(\d+)\.xml$/.exec(name);
  return m ? Number(m[1]) : 0;
}

/** All `a:t` text runs of a slide, document order (title shape first when
 *  present — it is emitted first in the XML by convention). */
function slideTexts(slideXml: string): string[] {
  const out: string[] = [];
  for (const m of slideXml.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)) {
    const t = unescapeXml(m[1]).trim();
    if (t) out.push(t);
  }
  return out;
}

const PPTX_IMAGE_EXT: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff',
  '.emf': 'image/x-emf', '.wmf': 'image/x-wmf', '.svg': 'image/svg+xml',
};

/** First embedded image of a slide (via its rels), base64-embedded when it
 *  fits the payload cap; EMF/WMF vector formats are not inlined. */
async function slideImage(zip: JSZip, slideName: string): Promise<{ image?: string; imageMime?: string }> {
  const relsName = `ppt/slides/_rels/${basename(slideName)}.rels`;
  const rels = zip.file(relsName);
  if (!rels) return {};
  const relsXml = await rels.async('string');
  const m = /Target="(\.\.\/media\/[^"]+)"/.exec(relsXml);
  if (!m) return {};
  let target = m[1];
  try { target = decodeURIComponent(target); } catch { /* keep raw */ }
  const mediaName = `ppt/${target.replace(/^\.\.\//, '')}`;
  const ext = mediaName.slice(mediaName.lastIndexOf('.')).toLowerCase();
  const mime = PPTX_IMAGE_EXT[ext];
  if (!mime || mime.startsWith('image/x-')) return {}; // skip non-inlineable vectors
  const media = zip.file(mediaName);
  if (!media) return {};
  const b64 = await media.async('base64');
  if (b64.length * 0.75 > MAX_PPTX_IMAGE_BYTES) return {};
  return { image: `data:${mime};base64,${b64}`, imageMime: mime };
}

// ── enhanced layout: rels map, slide size, placed shapes ────────────────────

/** Id → decoded Target map of a slide's .rels entries (all relationship
 *  types; callers filter by target shape). */
function relsMap(relsXml: string | null | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!relsXml) return out;
  for (const m of relsXml.matchAll(/<Relationship\s+([^>]*?)\/?>/g)) {
    const attrs = m[1];
    const id = /Id="([^"]+)"/.exec(attrs)?.[1];
    const target = /Target="([^"]+)"/.exec(attrs)?.[1];
    if (!id || !target) continue;
    let decoded = target;
    try { decoded = decodeURIComponent(target); } catch { /* keep raw */ }
    out.set(id, decoded);
  }
  return out;
}

/** `p:sldSz` (EMU) from presentation.xml; 16:9 defaults when absent. */
function slideSize(presentationXml: string | null | undefined): { w: number; h: number } {
  const tag = presentationXml ? /<p:sldSz[^>]*>/.exec(presentationXml)?.[0] : undefined;
  const pick = (attr: string): number | null =>
    tag ? Number(new RegExp(`${attr}="(-?\\d+)"`).exec(tag)?.[1] ?? Number.NaN) : null;
  const w = pick('cx'); const h = pick('cy');
  return {
    w: Number.isFinite(w) ? w! : PPTX_DEFAULT_SLIDE_W,
    h: Number.isFinite(h) ? h! : PPTX_DEFAULT_SLIDE_H,
  };
}

/** Inline an image referenced by a rels Id (`../media/…` only, cap + shared
 *  byte budget). Vector formats and over-cap media are skipped. */
async function mediaDataUrl(
  zip: JSZip,
  rels: Map<string, string>,
  rid: string | undefined,
  budget: { left: number },
): Promise<{ url?: string; mime?: string }> {
  if (!rid) return {};
  const target = rels.get(rid);
  if (!target || !target.startsWith('../media/')) return {};
  const mediaName = `ppt/${target.replace('../media/', 'media/')}`;
  const ext = mediaName.slice(mediaName.lastIndexOf('.')).toLowerCase();
  const mime = PPTX_IMAGE_EXT[ext];
  if (!mime || mime.startsWith('image/x-')) return {}; // skip non-inlineable vectors
  const media = zip.file(mediaName);
  if (!media) return {};
  const b64 = await media.async('base64');
  const rawBytes = b64.length * 0.75;
  if (rawBytes > MAX_PPTX_IMAGE_BYTES || rawBytes > budget.left) return {};
  budget.left -= rawBytes;
  return { url: `data:${mime};base64,${b64}`, mime };
}

/** The shape's own `a:xfrm` (first off/ext pair in the block; group shapes
 *  are not walked, so child transforms never leak in). */
function xfrmGeometry(block: string): { x: number; y: number; cx: number; cy: number } | null {
  const off = /<a:off[^>]*\/?>/.exec(block)?.[0];
  const ext = /<a:ext[^>]*\/?>/.exec(block)?.[0];
  const num = (tag: string | undefined, attr: string): number | null => {
    if (!tag) return null;
    const m = new RegExp(`${attr}="(-?\\d+)"`).exec(tag);
    return m ? Number(m[1]) : null;
  };
  const x = num(off, 'x'); const y = num(off, 'y');
  const cx = num(ext, 'cx'); const cy = num(ext, 'cy');
  if (x == null || y == null || cx == null || cy == null) return null;
  return { x, y, cx, cy };
}

/** `a:solidFill` (or a fragment of one) → `#RRGGBB`, a sysClr fallback, or
 *  a scheme-color name. `undefined` when no usable color is present. */
function solidFillColor(fillXml: string | undefined): string | undefined {
  if (!fillXml) return undefined;
  const srgb = /<a:srgbClr val="([0-9a-fA-F]{6})"/.exec(fillXml)?.[1];
  if (srgb) return `#${srgb.toUpperCase()}`;
  const sys = /<a:sysClr val="[^"]+" lastClr="([0-9a-fA-F]{6})"/.exec(fillXml)?.[1];
  if (sys) return `#${sys.toUpperCase()}`;
  const scheme = /<a:schemeClr val="([a-zA-Z0-9]+)"/.exec(fillXml)?.[1];
  if (scheme) return scheme === 'tx1' ? 'dk1' : scheme === 'tx2' ? 'lt1' : scheme;
  return undefined;
}

/** One run's `a:rPr` (opening tag + body) → run-level formatting: size,
 *  flags, color, latin typeface (falling back to the shape's defRPr /
 *  endParaRPr font when the run does not set one). */
function parseRunFormat(run: string, fallbackFont: string | undefined): Omit<PptxRun, 'text'> {
  const m = /<a:rPr\b[^>]*>/.exec(run);
  const attrs = m?.[0] ?? '';
  const body = m ? run.slice(m.index + m[0].length).split('</a:rPr>')[0] : '';
  const attr = (name: string): string | undefined =>
    new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1];
  const out: Omit<PptxRun, 'text'> = {};
  const sz = attr('sz');
  if (sz && Number(sz) > 0) out.szPt = Math.round(Number(sz) / 10) / 10;
  const b = attr('b');
  if (b !== undefined && b !== '0') out.bold = true;
  const i = attr('i');
  if (i !== undefined && i !== '0') out.italic = true;
  const u = attr('u');
  if (u && u !== 'none') out.underline = true;
  const strike = attr('strike');
  if (strike && strike !== 'noStrike') out.strike = true;
  const color = solidFillColor(
    /<a:solidFill>[\s\S]*?<\/a:solidFill>|<a:solidFill\/>/.exec(body)?.[0],
  );
  if (color) out.color = color;
  const font = /<a:latin typeface="([^"]+)"/.exec(body)?.[1] ?? fallbackFont;
  if (font) out.font = font;
  return out;
}

/** Paragraphs of a shape text body (`a:txBody`). `paragraphs` is the
 *  legacy plain-text list; `paras` (rich runs + alignment / bullets) is
 *  only emitted when the XML actually carries that information. */
function shapeRichParas(
  block: string,
  cxEmu: number,
): { paragraphs: string[]; fontPt: number; paras?: PptxParagraph[] } {
  const paragraphs: string[] = [];
  const rich: PptxParagraph[] = [];
  const fallbackFont =
    /<a:defRPr\b[^>]*>[\s\S]*?<a:latin typeface="([^"]+)"/.exec(block)?.[1]
    ?? /<a:endParaRPr\b[^>]*>[\s\S]*?<a:latin typeface="([^"]+)"/.exec(block)?.[1];
  for (const pm of block.matchAll(/<a:p(?:\s[^>]*)?>[\s\S]*?<\/a:p>/g)) {
    const p = pm[0];
    const runs: PptxRun[] = [];
    for (const rm of p.matchAll(/<a:r\b[^>]*>[\s\S]*?<\/a:r>/g)) {
      const text = [...rm[0].matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)]
        .map((tm) => unescapeXml(tm[1] ?? '')).join('');
      if (text) runs.push({ text, ...parseRunFormat(rm[0], fallbackFont) });
    }
    const pText = runs.map((r) => r.text).join('').trim();
    if (!pText) continue;
    paragraphs.push(pText);
    const pprM = /<a:pPr\b[^>]*>/.exec(p);
    const pprAttrs = pprM?.[0] ?? '';
    const pprBody = pprM ? p.slice(pprM.index + pprM[0].length).split('</a:pPr>')[0] : '';
    const align = /\balgn="([a-z]+)"/.exec(pprAttrs)?.[1];
    const lsPct = /<a:lnSpc>[\s\S]*?<a:spcPct val="(\d+)"/.exec(pprBody)?.[1];
    const marL = /\bmarL="(-?\d+)"/.exec(pprAttrs)?.[1];
    const buNone = /<a:buNone\s*\/>/.test(pprBody);
    const buC = buNone ? undefined : /<a:buChar(?:\schar="([^"]*)")?\s*\/>/.exec(pprBody)?.[1];
    const lineSpacingPct = lsPct ? Math.round(Number(lsPct) / 100) / 10 : undefined;
    const bulletChar = buC === undefined ? undefined : buC === '' ? '•' : buC;
    const bulletIndent = marL && cxEmu > 0 ? Number(marL) / cxEmu : undefined;
    const anyRunFormat = runs.some((r) =>
      r.font || r.bold || r.italic || r.underline || r.strike || r.color || r.szPt);
    if (
      anyRunFormat
      || align !== undefined
      || lineSpacingPct !== undefined
      || bulletChar !== undefined
      || bulletIndent !== undefined
    ) {
      rich.push({
        runs,
        text: pText,
        ...(align ? { align } : {}),
        ...(lineSpacingPct !== undefined ? { lineSpacingPct } : {}),
        ...(bulletChar !== undefined ? { bulletChar } : {}),
        ...(bulletIndent !== undefined ? { bulletIndent } : {}),
      });
    }
  }
  const szRaw = /<a:(?:rPr|defRPr|endParaRPr)\b[^>]*\bsz="(\d+)"/.exec(block)?.[1];
  const fontPt = szRaw ? Math.round(Number(szRaw) / 10) / 10 : 0;
  return { paragraphs, fontPt: fontPt || 0, ...(rich.length ? { paras: rich } : {}) };
}

/** Shape-level styling from `p:spPr` / `a:xfrm` / `a:bodyPr` / `a:srcRect`.
 *  `undefined` when the block carries no recognizable styling at all. */
function shapeStyle(block: string): PptxShapeStyle | undefined {
  const s: PptxShapeStyle = {};
  const spPr = /<p:spPr\b[^>]*>[\s\S]*?<\/p:spPr>|<p:spPr\b[^>]*\/>/.exec(block)?.[0];
  if (spPr) {
    const fillTag = /<a:solidFill>[\s\S]*?<\/a:solidFill>|<a:solidFill\/>/.exec(spPr);
    const fill = solidFillColor(fillTag?.[0]);
    if (fill) s.fill = fill;
    const grad = /<a:gradFill(?:\s[^>]*)?>([\s\S]*?)<\/a:gradFill>/.exec(spPr);
    if (grad && !s.fill) {
      const stops: PptxShapeStyle['gradStops'] = [];
      for (const gs of grad[1].matchAll(/<a:gs\b[^>]*>[\s\S]*?<\/a:gs>/g)) {
        const pos = /pos="(\d+)"/.exec(gs[0])?.[1];
        const color = solidFillColor(gs[0]);
        if (pos !== undefined && color) stops.push({ pos: Number(pos) / 1000, color });
      }
      if (stops.length) s.gradStops = stops;
    }
    const ln = /<a:ln\b([^>]*)>[\s\S]*?<\/a:ln>|<a:ln\b([^>]*)\/>/.exec(spPr);
    if (ln && !/<a:noFill\s*\/>/.test(ln[0])) {
      const w = /w="(\d+)"/.exec(ln[1] ?? ln[2] ?? '')?.[1];
      if (w && Number(w) > 0) s.strokeWpt = Math.round((Number(w) / 12700) * 10) / 10;
      s.strokeColor = solidFillColor(
        /<a:solidFill>[\s\S]*?<\/a:solidFill>/.exec(ln[0])?.[0],
      );
    }
    const shdw = /<a:outerShdw\b([^>]*)>([\s\S]*?)<\/a:outerShdw>/.exec(spPr);
    if (shdw) {
      const num = (name: string): number =>
        Number(new RegExp(`${name}="(-?\\d+)"`).exec(shdw[1] ?? '')?.[1] ?? NaN) || 0;
      s.shadow = {
        blurPt: num('blurRad') / 12700,
        distPt: num('dist') / 12700,
        color: solidFillColor(shdw[2]) ?? '#000000',
      };
    }
    const geom = /<a:prstGeom prst="([^"]+)"/.exec(spPr)?.[1];
    if (geom) s.presetGeom = geom;
  }
  const rot = /<a:xfrm\b[^>]*\srot="(-?\d+)"/.exec(block)?.[1];
  if (rot !== undefined && Number(rot) !== 0) s.rot = Number(rot);
  const bodyPr = /<a:bodyPr\b([^>]*)(?:\/>|>([\s\S]*?)<\/a:bodyPr>)/.exec(block);
  if (bodyPr) {
    const wrap = /\bwrap="([a-z]+)"/.exec(bodyPr[1])?.[1];
    const anchor = /\banchor="([a-z]+)"/.exec(bodyPr[1])?.[1];
    if (wrap) s.wrap = wrap;
    if (anchor) s.anchor = anchor;
  }
  const srcRect = /<a:srcRect([^>]*)\/>/.exec(block)?.[1];
  if (srcRect !== undefined) {
    const num = (name: string): number =>
      Number(new RegExp(`\\b${name}="(-?\\d+)"`).exec(srcRect)?.[1] ?? NaN) || 0;
    const l = num('l'); const t = num('t'); const r = num('r'); const b = num('b');
    if (l || t || r || b) s.crop = { l: l / 1000, t: t / 1000, r: r / 1000, b: b / 1000 };
  }
  return Object.keys(s).length ? s : undefined;
}

/** Row-major cell text + optional per-cell solid fill of a graphicFrame
 *  table; null for non-table frames (charts / diagrams). Multi-paragraph
 *  cells join with '\n'. */
function tableCells(block: string): { rows: string[][]; fills?: string[][] } | null {
  if (!block.includes('<a:tbl>')) return null;
  const rows: string[][] = [];
  const fills: string[][] = [];
  let hasFill = false;
  for (const tr of block.matchAll(/<a:tr\b[^>]*>[\s\S]*?<\/a:tr>/g)) {
    const cells: string[] = [];
    const rowFills: string[] = [];
    for (const tc of tr[0].matchAll(/<a:tc\b[^>]*>[\s\S]*?<\/a:tc>/g)) {
      const cellXml = tc[0];
      cells.push(shapeRichParas(cellXml, 0).paragraphs.join('\n'));
      const tcPr = /<a:tcPr\b[^>]*>[\s\S]*?<\/a:tcPr>/.exec(cellXml)?.[0];
      const fill = solidFillColor(
        tcPr ? /<a:solidFill>[\s\S]*?<\/a:solidFill>|<a:solidFill\/>/.exec(tcPr)?.[0] : undefined,
      );
      if (fill) { hasFill = true; rowFills.push(fill); } else rowFills.push('');
    }
    if (cells.length) { rows.push(cells); fills.push(rowFills); }
  }
  if (!rows.length) return null;
  return { rows, ...(hasFill ? { fills } : {}) };
}

/** Deck color scheme + default fonts from `ppt/theme/theme1.xml` (pure;
 *  `undefined` when the theme part is missing or carries no usable data). */
export function parsePptxTheme(xml: string | null | undefined): PptxTheme | undefined {
  if (!xml) return undefined;
  const colors: Record<string, string> = {};
  for (const m of xml.matchAll(
    /<a:(dk1|lt1|dk2|lt2|accent[1-6]|hlink|folHlink)>([\s\S]*?)<\/a:\1>/g,
  )) {
    const c = solidFillColor(m[2]);
    if (c) colors[m[1]] = c;
  }
  const theme: PptxTheme = { colors };
  theme.majorFont = /<a:majorFont>[\s\S]*?<a:latin typeface="([^"]+)"/.exec(xml)?.[1];
  theme.minorFont = /<a:minorFont>[\s\S]*?<a:latin typeface="([^"]+)"/.exec(xml)?.[1];
  if (!Object.keys(colors).length && !theme.majorFont && !theme.minorFont) return undefined;
  return theme;
}

/** Placed shapes of one slide: text boxes (p:sp), pictures (p:pic),
 *  graphic-frame tables. Shapes without an a:xfrm (hand-crafted XML, no
 *  geometry) are skipped — the legacy title/bullets path still covers
 *  their text. */
async function slideShapes(
  slideXml: string,
  rels: Map<string, string>,
  zip: JSZip,
  budget: { left: number },
  size: { w: number; h: number },
): Promise<PptxShape[]> {
  const out: PptxShape[] = [];
  const blocks = slideXml.matchAll(
    /<p:sp\b[\s\S]*?<\/p:sp>|<p:pic\b[\s\S]*?<\/p:pic>|<p:graphicFrame\b[\s\S]*?<\/p:graphicFrame>/g,
  );
  for (const m of blocks) {
    if (out.length >= MAX_PPTX_SHAPES) break;
    const block = m[0];
    const geo = xfrmGeometry(block);
    if (!geo) continue;
    const pos = {
      x: geo.x / size.w,
      y: geo.y / size.h,
      w: geo.cx / size.w,
      h: geo.cy / size.h,
    };
    if (block.startsWith('<p:pic')) {
      const rid = /<a:blip[^>]*\br:embed="([^"]+)"/.exec(block)?.[1]
        ?? /r:embed="([^"]+)"/.exec(block)?.[1];
      const img = await mediaDataUrl(zip, rels, rid, budget);
      const style = shapeStyle(block);
      out.push({
        ...pos,
        kind: 'image',
        image: img.url,
        imageMime: img.mime,
        ...(style ? { style } : {}),
      });
    } else if (block.startsWith('<p:graphicFrame')) {
      const cells = tableCells(block);
      if (!cells) continue;
      const style = shapeStyle(block);
      const st: PptxShapeStyle = { ...(style ?? {}) };
      if (cells.fills) st.cellFills = cells.fills;
      out.push({ ...pos, kind: 'table', rows: cells.rows, ...(Object.keys(st).length ? { style: st } : {}) });
    } else {
      const rich = shapeRichParas(block, geo.cx);
      if (!rich.paragraphs.length) continue;
      const style = shapeStyle(block);
      out.push({
        ...pos,
        kind: 'text',
        paragraphs: rich.paragraphs,
        ...(rich.paras ? { paras: rich.paras } : {}),
        fontPt: rich.fontPt || undefined,
        ...(style ? { style } : {}),
      });
    }
  }
  return out;
}

/** Slide-level `p:bg` — image background (data URL) and/or a solid/gradient
 *  color fill (when the slide sets a colored background). */
async function slideBackground(
  slideXml: string,
  rels: Map<string, string>,
  zip: JSZip,
  budget: { left: number },
): Promise<{ url?: string; mime?: string; fill?: string }> {
  const bg = /<p:bg>[\s\S]*?<\/p:bg>/.exec(slideXml)?.[0];
  if (!bg) return {};
  const img = await mediaDataUrl(zip, rels, /r:embed="([^"]+)"/.exec(bg)?.[1], budget);
  const fill = solidFillColor(
    /<a:solidFill>[\s\S]*?<\/a:solidFill>|<a:gradFill[\s\S]*?<\/a:gradFill>/.exec(bg)?.[0],
  );
  return { ...img, ...(fill ? { fill } : {}) };
}

/** Parse a .pptx (OOXML zip) into the normalized slide model.
 *  `opts.skipLibHtml` skips the pptx2html high-fidelity pass (used by the
 *  render_inspect QA path, which only consumes the hand-parsed model — the
 *  library run and its media inlining would be wasted work there). */
export async function parsePptx(
  buf: Buffer,
  name: string,
  opts: { skipLibHtml?: boolean } = {},
): Promise<PptxDoc> {
  const zip = await JSZip.loadAsync(buf);
  const slideNames = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => slideNumber(a) - slideNumber(b));
  if (!slideNames.length) throw new Error('not a pptx: no slides found');
  const size = slideSize(await zip.file('ppt/presentation.xml')?.async('string'));
  const themeName = Object.keys(zip.files).find((n) => /^ppt\/theme\/theme\d+\.xml$/.test(n));
  const theme = themeName ? parsePptxTheme(await zip.file(themeName)!.async('string')) : undefined;
  const budget = { left: MAX_PPTX_IMAGE_BUDGET_BYTES };
  const slides: PptxSlide[] = [];
  const total = slideNames.length;
  const limit = Math.min(total, MAX_PPTX_SLIDES);
  for (let i = 0; i < limit; i++) {
    const xml = await zip.file(slideNames[i])!.async('string');
    const texts = slideTexts(xml);
    const rels = relsMap(
      await zip.file(`ppt/slides/_rels/${basename(slideNames[i])}.rels`)?.async('string'),
    );
    const img = await slideImage(zip, slideNames[i]); // legacy fields, as before
    const shapes = await slideShapes(xml, rels, zip, budget, size);
    const bg = await slideBackground(xml, rels, zip, budget);
    slides.push({
      index: slideNumber(slideNames[i]),
      title: texts[0] ?? '',
      bullets: texts,
      image: img.image,
      imageMime: img.imageMime,
      ...(shapes.length ? { shapes } : {}),
      ...(bg.url ? { background: bg.url, backgroundMime: bg.mime } : {}),
      ...(bg.fill ? { bgFill: bg.fill } : {}),
    });
  }
  const doc: PptxDoc = {
    kind: 'pptx',
    name,
    slides,
    truncated: total > MAX_PPTX_SLIDES || undefined,
    sizeW: size.w,
    sizeH: size.h,
    ...(theme ? { theme } : {}),
  };
  // High-fidelity path (A): render every slide through the pptx2html library
  // and ship the per-slide HTML + shared CSS to the viewer. Best-effort: any
  // parse hiccup or an over-cap payload leaves the fields absent and the
  // viewer falls back to the hand-parsed shapes. Skipped for the QA path
  // (skipLibHtml), which only consumes the hand-parsed model.
  if (!opts.skipLibHtml) await attachPptxLibHtml(doc, buf, limit);
  // High-fidelity path (D): surface a locally installed Office provider so
  // the viewer can offer a pixel-accurate "Office → PDF" toggle. Detection is
  // a cheap fs probe, cached for the process lifetime.
  if (!officeHdCache.hit) officeHdCache = { hit: true, info: await detectOfficeHd() };
  if (officeHdCache.info) doc.officeHd = officeHdCache.info;
  return doc;
}

/** Run the pptx2html library over the raw bytes and, when the payload stays
 *  under the cap, attach its per-slide HTML + shared CSS to the doc.
 *  Best-effort — failures are logged and swallowed so the hand-parsed model
 *  (already on the doc) remains the source of truth. */
async function attachPptxLibHtml(doc: PptxDoc, buf: Buffer, limit: number): Promise<void> {
  try {
    const lib = await import('pptx2html');
    // Build only the slides we actually keep (0-based, capped to `limit`).
    const idx = Array.from({ length: limit }, (_, i) => i);
    const pres = lib.loadPresentation(buf, { strict: false, slides: idx });
    const { slides: html, css } = lib.renderSlides(pres);
    const payload = css.length + html.reduce((a, s) => a + s.length, 0);
    if (payload > MAX_PPTX_LIB_HTML_BYTES) {
      logger.debug(`preview-docs: pptx2html payload ${payload}B exceeds cap — skipping lib HTML`);
      return;
    }
    doc.slideHtml = html;
    doc.slideCss = css;
    doc.slideHtmlW = pres.width;
    doc.slideHtmlH = pres.height;
  } catch (err) {
    logger.debug(`preview-docs: pptx2html render skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Process-level cache of the Office-provider probe (a couple of fs checks,
 *  run at most once per main process). */
let officeHdCache: { hit: boolean; info?: OfficeHdInfo } = { hit: false };

// ── dispatch ────────────────────────────────────────────────────────────────

/** Parse any supported document kind from raw bytes (null = unsupported). */
export async function parseDocumentModel(buf: Buffer, kind: PreviewKind, name: string): Promise<ParsedDocument | null> {
  if (!isDocKind(kind)) return null;
  if (kind === 'docx') return parseDocx(buf, name);
  if (kind === 'xlsx') return parseXlsx(buf, name);
  return parsePptx(buf, name);
}

/**
 * Artifact-body-first path (plan 3.3): when the office-write tool returns
 * `{path, content}`, the renderer can pass that body along and we build the
 * model straight from it — no OOXML re-parse.
 *
 *  - docx: markdown-lite (leading `#`+ = heading, blank line = new paragraph)
 *  - pptx: `---` (or blank line) separates slides; first line = title
 *  - xlsx: a text body cannot represent a workbook → null (parse the file)
 */
export function docFromArtifactBody(kind: string, name: string, body: string): ParsedDocument | null {
  const text = body.replace(/\r\n/g, '\n');
  if (kind === 'docx') {
    const blocks: DocxBlock[] = [];
    let para: string[] = [];
    const flush = (): void => {
      const t = para.join('\n').trim();
      if (t) blocks.push({ type: 'paragraph', text: t });
      para = [];
    };
    for (const line of text.split('\n')) {
      const h = /^(#{1,6})\s+(.+)$/.exec(line);
      if (h) { flush(); blocks.push({ type: 'heading', level: h[1].length, text: h[2].trim() }); continue; }
      if (!line.trim()) { flush(); continue; }
      para.push(line.replace(/^\s+/, ''));
    }
    flush();
    if (!blocks.length) return null;
    const title = blocks.find((b) => b.type === 'heading')?.text;
    return { kind: 'docx', name, title: title || undefined, blocks };
  }
  if (kind === 'pptx') {
    const slides: PptxSlide[] = [];
    let cur: string[] = [];
    const flush = (): void => {
      if (cur.some((l) => l.trim())) {
        const lines = cur.map((l) => l.trim()).filter(Boolean);
        slides.push({ index: slides.length + 1, title: lines[0], bullets: lines });
      }
      cur = [];
    };
    for (const line of text.split('\n')) {
      if (line.trim() === '---' || !line.trim()) flush();
      else cur.push(line);
    }
    flush();
    if (!slides.length) return null;
    return { kind: 'pptx', name, slides };
  }
  return null; // xlsx — the real workbook must be parsed
}

// ── LRU cache (key = path+mtime+size) ──────────────────────────────────────

export class DocCache {
  private readonly entries = new Map<string, { doc: ParsedDocument }>();
  /** Cache key: the file's identity triple. A touch changes mtime/size →
   *  new key → re-parse; stale entries are simply evicted. */
  static key(path: string, mtimeMs: number, size: number): string {
    return `${path}|${mtimeMs}|${size}`;
  }
  constructor(private readonly max: number = 16) {}
  get(key: string): ParsedDocument | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    this.entries.delete(key);
    this.entries.set(key, e); // refresh LRU position
    return e.doc;
  }
  set(key: string, doc: ParsedDocument): void {
    this.entries.set(key, { doc });
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }
  clear(): void {
    this.entries.clear();
  }
  get size(): number {
    return this.entries.size;
  }
}

/** Process-wide document cache (bounded; cleared on window close). */
export const docCache = new DocCache(16);

// ── IPC handler (dynamic Electron — keeps the pure surface import-safe) ────

export interface PreviewDocumentResult {
  ok: boolean;
  /** 'parse' (fresh), 'cache' (LRU hit) or 'artifact' (body-first, no parse). */
  source?: 'parse' | 'cache' | 'artifact';
  doc?: ParsedDocument;
  error?: string;
}

/**
 * Register `nexus:previewDocument`. Reuses the preview subsystem's allowed-root
 * + size-cap policy so documents can never be read outside the FileBrowser's
 * reach. The optional `body` implements the artifact-body-first shortcut.
 */
export async function installPreviewDocumentHandlers(): Promise<void> {
  const { ipcMain } = await import('electron');
  const { CHANNELS } = await import('../ipc/channels.js');
  const { isInsideAllowed, resolvePreviewPath } = await import('./preview-protocol.js');

  ipcMain.handle(CHANNELS.previewDocument, async (_event, params: unknown): Promise<PreviewDocumentResult> => {
    const p = params as { path?: unknown; body?: unknown } | undefined;
    if (!p || typeof p.path !== 'string' || p.path.length > 4096) {
      return { ok: false, error: 'missing path' };
    }
    // Project-relative input is joined onto the active project dir first.
    const target = await resolvePreviewPath(p.path);
    let real: string;
    try { real = await realpath(target); } catch { return { ok: false, error: 'invalid path' }; }
    const kind = classify(real);
    if (!isDocKind(kind)) return { ok: false, error: `not a document kind: ${kind}` };
    if (!(await isInsideAllowed(real))) return { ok: false, error: 'path outside allowed roots' };

    // Artifact-body-first: skip the OOXML parse entirely when the caller
    // already has the document text (office-write returned {path, content}).
    if (typeof p.body === 'string' && p.body.length > 0) {
      const fromBody = docFromArtifactBody(kind, basename(real), p.body);
      if (fromBody) return { ok: true, doc: fromBody, source: 'artifact' };
    }

    let st: Awaited<ReturnType<typeof stat>>;
    try { st = await stat(real); } catch { return { ok: false, error: 'stat failed' }; }
    if (exceedsPreviewCap(st.size)) {
      return { ok: false, error: `document too large: ${formatBytes(st.size)} exceeds the ${formatBytes(MAX_PREVIEW_BYTES)} cap` };
    }

    const key = DocCache.key(real, st.mtimeMs, st.size);
    const cached = docCache.get(key);
    if (cached) return { ok: true, doc: cached, source: 'cache' };

    let buf: Buffer;
    try { buf = await readFile(real); } catch { return { ok: false, error: 'read failed' }; }
    let doc: ParsedDocument | null;
    try {
      doc = await parseDocumentModel(buf, kind, basename(real));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(`preview-docs: parse failed for ${real}: ${msg}`);
      return { ok: false, error: `parse failed: ${msg}` };
    }
    if (!doc) return { ok: false, error: 'parse failed' };
    docCache.set(key, doc);
    return { ok: true, doc, source: 'parse' };
  });

  // PPTX "high-fidelity" mode: export the deck to a temp PDF through a locally
  // installed Office provider (PowerPoint / WPS COM automation). The renderer
  // feeds the result to the built-in PDF viewer. Containment + size policy
  // mirror the previewDocument handler above.
  ipcMain.handle(CHANNELS.officePdf, async (_event, params: unknown): Promise<{
    ok: boolean; pdfPath?: string; provider?: 'powerpoint' | 'wps'; error?: string;
  }> => {
    const p = params as { path?: unknown; provider?: unknown } | undefined;
    if (!p || typeof p.path !== 'string' || p.path.length > 4096) {
      return { ok: false, error: 'missing path' };
    }
    // Project-relative input is joined onto the active project dir first.
    const target = await resolvePreviewPath(p.path);
    let real: string;
    try { real = await realpath(target); } catch { return { ok: false, error: 'invalid path' }; }
    if (!(await isInsideAllowed(real))) return { ok: false, error: 'path outside allowed roots' };
    let st: Awaited<ReturnType<typeof stat>>;
    try { st = await stat(real); } catch { return { ok: false, error: 'stat failed' }; }
    if (exceedsPreviewCap(st.size)) return { ok: false, error: 'document too large for Office export' };

    const want = p.provider === 'powerpoint' || p.provider === 'wps' ? p.provider : undefined;
    const detected = await detectOfficeHd();
    if (!detected) return { ok: false, error: 'no Office provider found (install PowerPoint or WPS)' };
    const provider = want && want === detected.provider ? want : detected.provider;

    const res = await exportPptxToPdf(real, provider);
    if (!res.ok) return { ok: false, error: res.error ?? 'export failed' };
    return { ok: true, pdfPath: res.pdfPath, provider };
  });
}
