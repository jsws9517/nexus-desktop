/**
 * PR3 document preview — normalized document models for docx / xlsx / pptx.
 *
 * Parsing happens in the MAIN process (src/main/preview-docs.ts) because the
 * renderer is CSP-restricted; the renderer receives one of these plain,
 * structured-clone-friendly models over the `nexus:previewDocument` IPC and
 * lays it out with the doc-canvas system (static/styles.css).
 *
 * Everything in here is serializable: no functions, no Date, no undefined —
 * so the model can cross the IPC boundary intact.
 */

import type { PreviewKind } from './preview.js';

// ── docx ────────────────────────────────────────────────────────────────────

export interface DocxBlock {
  type: 'heading' | 'paragraph' | 'table';
  /** Heading level 1..6 (type 'heading' only). */
  level?: number;
  /** Heading/paragraph text (type 'table' only carries `rows`). */
  text?: string;
  /** Table cells, row-major. Nested tables are flattened into their cell text. */
  rows?: string[][];
  /**
   * The block starts a new document page (`w:pageBreakBefore` or an
   * explicit `w:br w:type="page"` immediately before it). Paged renderers
   * (the .docx__page QA preview) honor it; plain viewers may ignore it.
   */
  startPage?: boolean;
}

/** Page geometry in CSS px at 96 dpi (OOXML twips ÷ 15). */
export interface DocxPageBox {
  width: number;
  height: number;
  marginTop: number;
  marginRight: number;
  marginBottom: number;
  marginLeft: number;
}

/** Word's Letter default (12240×15840 twips, 1" margins = 96 px). */
export const DOCX_DEFAULT_PAGE: DocxPageBox = {
  width: 816,
  height: 1056,
  marginTop: 96,
  marginRight: 96,
  marginBottom: 96,
  marginLeft: 96,
};

export interface DocxDoc {
  kind: 'docx';
  name: string;
  /** First heading, when present (used as the doc-canvas title). */
  title?: string;
  blocks: DocxBlock[];
  /**
   * Page size + margins from the last `w:sectPr` (Letter defaults when
   * absent). Drives the .docx__page paged preview and its QA viewport.
   */
  page?: DocxPageBox;
}

// ── xlsx ────────────────────────────────────────────────────────────────────

export interface XlsxSheet {
  name: string;
  /** Row-major cells, capped at MAX_XLSX_ROWS / MAX_XLSX_COLS. Numbers stay
   *  numbers (right-aligned by the viewer); everything else is display text. */
  rows: (string | number)[][];
  /** True when the sheet was truncated to the caps. */
  truncated?: boolean;
}

export interface XlsxDoc {
  kind: 'xlsx';
  name: string;
  sheets: XlsxSheet[];
}

// ── pptx ────────────────────────────────────────────────────────────────────

/** One rich text run of a shape paragraph (`a:r`). All fields except
 *  `text` are optional and only present when the OOXML sets them. */
export interface PptxRun {
  text: string;
  /** Typeface name from `a:latin/@typeface` (or the defRPr fallback). */
  font?: string;
  /** Font size in pt (`a:rPr/@sz` ÷ 100). */
  szPt?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  /** Text color: `#RRGGBB` (srgbClr) or a scheme-color name
   *  (`dk1`/`lt1`/`accent1`/…, resolved against the deck's PptxTheme). */
  color?: string;
}

/** One paragraph of a shape text body (`a:p`) with alignment / bullet info. */
export interface PptxParagraph {
  /** Rich runs in document order. */
  runs: PptxRun[];
  /** Plain text of the paragraph (runs joined) — for viewers that ignore
   *  rich formatting. */
  text: string;
  /** `a:pPr/@algn`: "l" | "ctr" | "r" | "just". */
  align?: string;
  /** Line spacing in percent (`a:lnSpc/a:spcPct/@val` ÷ 1000). */
  lineSpacingPct?: number;
  /** Bullet character (`a:buChar/@char`); empty when the paragraph has
   *  `a:buNone`. */
  bulletChar?: string;
  /** Bullet indent in fractions of the shape width (`a:pPr/@marL` ÷ shape
   *  cx) — the viewer offsets the bullet glyph. */
  bulletIndent?: number;
}

/** Shape-level styling extracted from `p:spPr` / `a:xfrm` / `a:bodyPr`.
 *  Present on text / image / table shapes when the parser found any of
 *  the corresponding OOXML elements. */
export interface PptxShapeStyle {
  /** Preset geometry id (`a:prstGeom/@prst`): "rect", "roundRect",
   *  "ellipse", … */
  presetGeom?: string;
  /** Rotation in 60000ths of a degree (`a:xfrm/@rot`); 0 / absent = none. */
  rot?: number;
  /** Solid shape fill: `#RRGGBB` or a scheme-color name. */
  fill?: string;
  /** Gradient stops first→last (`a:gradFill/a:gsLst`), positions 0..100
   *  (percent of the gradient axis). */
  gradStops?: Array<{ pos: number; color: string }>;
  /** Stroke color (`a:ln` solid fill). */
  strokeColor?: string;
  /** Stroke width in pt (`a:ln/@w` ÷ 12700). */
  strokeWpt?: number;
  /** Drop shadow (`a:effectLst/a:outerShdw`). */
  shadow?: { blurPt: number; distPt: number; color: string };
  /** Text wrap mode (`a:bodyPr/@wrap`): "square" | "none". */
  wrap?: string;
  /** Text vertical anchor (`a:bodyPr/@anchor`): "t" | "ctr" | "b". */
  anchor?: string;
  /** Image crop in percent of the SOURCE (`a:srcRect` ÷ 1000): the
   *  renderer keeps the middle (100-l-r) × (100-t-b) region. */
  crop?: { l: number; t: number; r: number; b: number };
  /** Per-cell fill colors of a table shape (row-major, '' = no fill). */
  cellFills?: string[][];
}

/** One placed shape on a slide (lightweight layout engine, PR3+).
 *  Coordinates are slide fractions (0 = left/top edge, 1 = right/bottom of
 *  the slide area), so the renderer can position with % regardless of the
 *  rendered canvas size. */
export interface PptxShape {
  x: number;
  y: number;
  w: number;
  h: number;
  kind: 'text' | 'image' | 'table';
  /** Text shapes: paragraph strings in document order (runs joined). */
  paragraphs?: string[];
  /** Text shapes: rich paragraphs (runs + alignment / bullets). Absent
   *  when no run-level formatting exists — `paragraphs` is the fallback. */
  paras?: PptxParagraph[];
  /** First run/defRPr font size in pt (0 = unknown → viewer default). */
  fontPt?: number;
  /** Image shapes: data URL when under the payload cap. */
  image?: string;
  imageMime?: string;
  /** Table shapes: row-major cell text. */
  rows?: string[][];
  /** Shape-level styling (fill / stroke / geometry / rotation …). */
  style?: PptxShapeStyle;
}

export interface PptxSlide {
  /** 1-based slide number. */
  index: number;
  /** First non-empty text run on the slide (the title shape when present). */
  title: string;
  /** All text runs (`a:t`) in document order, title first. */
  bullets: string[];
  /** Base64 data URL of the slide's first embedded image (ppt/media), when a
   *  rels-mapped image exists and is under MAX_PPTX_IMAGE_BYTES. */
  image?: string;
  imageMime?: string;
  /** Placed shapes (text boxes / pictures / tables with their a:xfrm
   *  geometry). Absent when the slide has no placeable content — the
   *  viewer then falls back to the legacy title + bullets + image layout. */
  shapes?: PptxShape[];
  /** Slide-level `p:bg` background image (data URL), when present. */
  background?: string;
  backgroundMime?: string;
  /** Slide-level `p:bg` solid/gradient fill, when the background is a
   *  color (not an image): `#RRGGBB` or scheme name. */
  bgFill?: string;
}

/** Deck theme (`ppt/theme/theme1.xml`): color scheme + default fonts.
 *  Absent when the deck ships no theme part. */
export interface PptxTheme {
  /** `a:clrScheme`: name (`dk1`, `lt1`, `dk2`, `lt2`, `accent1`..`6`,
   *  `hlink`, `folHlink`) → `#RRGGBB`. */
  colors: Record<string, string>;
  /** `a:fontScheme/a:majorFont/a:latin/@typeface` (headings). */
  majorFont?: string;
  /** `a:fontScheme/a:minorFont/a:latin/@typeface` (body text). */
  minorFont?: string;
}

export interface PptxDoc {
  kind: 'pptx';
  name: string;
  slides: PptxSlide[];
  /** True when more slides exist than were embedded (payload cap). */
  truncated?: boolean;
  /** Slide size in EMU from `p:sldSz` (defaults to 16:9 when missing). */
  sizeW?: number;
  sizeH?: number;
  /** Deck theme (color scheme + default fonts), when present. */
  theme?: PptxTheme;
  /** High-fidelity slide HTML from the pptx2html library (index-aligned with
   *  `slides`). Present when the main process produced it and the payload is
   *  under the cap; absent when it failed or was over cap — the viewer then
   *  falls back to the hand-parsed `shapes`/`theme` layout. */
  slideHtml?: string[];
  /** Shared CSS that accompanies `slideHtml` (the `pp-*` scoped base rules
   *  plus embedded font faces). Inject once per document in the viewer. */
  slideCss?: string;
  /** Slide box width / height in CSS px at 96 dpi (the px box that
   *  `slideHtml` is laid out in; the viewer scales it into the stage). */
  slideHtmlW?: number;
  slideHtmlH?: number;
  /** A locally installed Office renderer (PowerPoint / WPS Presentation) can
   *  export this deck to PDF for a pixel-accurate "high-fidelity" mode.
   *  Absent when no provider is found. */
  officeHd?: { provider: 'powerpoint' | 'wps'; label: string };
}

// ── union + caps ────────────────────────────────────────────────────────────

export type ParsedDocument = DocxDoc | XlsxDoc | PptxDoc;

/** Which document kinds go through the main-process parser at all. */
export const DOC_KINDS: PreviewKind[] = ['docx', 'xlsx', 'pptx'];

export function isDocKind(kind: PreviewKind): kind is 'docx' | 'xlsx' | 'pptx' {
  return DOC_KINDS.includes(kind);
}

/** xlsx rendering caps — keep the IPC payload and DOM size bounded. */
export const MAX_XLSX_ROWS = 500;
export const MAX_XLSX_COLS = 200;
export const MAX_XLSX_SHEETS = 32;

/** pptx payload caps. */
export const MAX_PPTX_SLIDES = 60;
/** A slide thumbnail is only embedded when under this size (base64 in IPC). */
export const MAX_PPTX_IMAGE_BYTES = 300 * 1024;
/** Placed shapes embedded per slide (beyond this the tail is dropped). */
export const MAX_PPTX_SHAPES = 24;
/**
 * Cap on the pptx2html high-fidelity HTML+CSS payload (bytes, all slides +
 * shared CSS). Above this the viewer falls back to the hand-parsed shapes so
 * a media-heavy deck never balloons the IPC message.
 */
export const MAX_PPTX_LIB_HTML_BYTES = 8 * 1024 * 1024;
/** Document-wide raw-byte budget for NEW shape/background images — keeps
 *  the IPC payload bounded across all 60 slides (legacy per-slide first
 *  image is exempt, as before). */
export const MAX_PPTX_IMAGE_BUDGET_BYTES = 6 * MAX_PPTX_IMAGE_BYTES;
/** 16:9 EMU slide size (the `p:sldSz` default when the element is absent). */
export const PPTX_DEFAULT_SLIDE_W = 12192000;
export const PPTX_DEFAULT_SLIDE_H = 6858000;
