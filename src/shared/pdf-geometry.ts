/**
 * Pure normalization from pdfjs's native text-layer output to the PDF geometry
 * contract that `lintPdfGeometry` (src/shared/design-lint.ts) consumes.
 *
 * The pdfjs call itself lives in the native `pdf-qa` package
 * (`~/.nexus/native/extractors/pdf-qa/index.mjs`), which drives pdfjs and
 * returns *native* per-page text items (transform matrix + text-space
 * width/height + the string). This module owns the matrix → user-space math
 * and empty-item filtering, so the geometry pipeline is deterministic and
 * unit-testable here (against dist/, no real PDF, no native package).
 *
 * Coordinate systems:
 *   - pdfjs: bottom-up user space (PDF), baseline y, text-space width/height.
 *   - geometry: top-down pt, top-left origin — what `lintPdfGeometry` expects
 *     (`item.y + item.h > page.height` ⇒ text collides with the bottom edge).
 */
import type { PdfPageGeometry, PdfTextItem } from './design-lint.js';

/** One pdfjs text item, stripped to the fields we need (native units). */
export interface RawPdfjsItem {
  str: string;
  /** 6-element CTM: [scX, skewY, skewX, scY, tx, ty]; tx/ty are page (device) pt. */
  transform: number[];
  /** Width of the chunk in page (device) pt — already font-scaled. */
  width: number;
  /** Font box height in page (device) pt (≈ the font size). */
  height: number;
  hasEOL?: boolean;
}

/** One pdfjs page, native (bottom-up pt), before normalization. */
export interface RawPdfjsPage {
  index: number;
  /** Page box width in pt. */
  width: number;
  /** Page box height in pt. */
  height: number;
  items: RawPdfjsItem[];
}

/**
 * The effective font scale for an item: the length of the transform's
 * horizontal (x,y) basis vectors. Upright text has transform[0]==transform[3]
 * == the font size; the hypot keeps rotation/skew honest.
 */
export function pdfjsFontScale(item: RawPdfjsItem): number {
  const t = item.transform ?? [1, 0, 0, 1, 0, 0];
  const byAxis = Math.hypot(t[0], t[1]);
  const vAxis = Math.hypot(t[2], t[3]);
  return byAxis || vAxis || 1;
}

/** Map one native pdfjs item to a normalized `PdfTextItem` (top-down pt). */
export function normalizePdfjsItem(pageHeight: number, item: RawPdfjsItem): PdfTextItem {
  const scale = pdfjsFontScale(item);
  const x = item.transform[4] ?? 0;
  const baselineY = item.transform[5] ?? 0;
  // pdfjs reports `width`/`height` already in page (device) pt, NOT text space:
  // a 12pt item reports width≈advance-in-pt, height≈font-size-in-pt. The font
  // scale (the transform's diagonal) must therefore NOT be re-applied — doing
  // so inflates the box ~12× and makes in-box text look out-of-page. (Verified
  // against real pdfjs text-layer output; see the pdf-qa probe.)
  const h = item.height && item.height > 0 ? item.height : scale;
  const w = item.width && item.width > 0 ? item.width : 0;
  // Flip the bottom-up baseline to a top-down top-left origin.
  const y = pageHeight - baselineY - h;
  return { x, y, w, h, size: scale, text: item.str ?? '' };
}

/**
 * Normalize a page of native pdfjs items into the geometry contract:
 * top-down pt, empty/whitespace items dropped (an all-blank page then reports
 * `pdf-empty-page` from the lint, which is the correct signal).
 */
export function pdfjsPagesToGeometry(pages: RawPdfjsPage[]): PdfPageGeometry[] {
  return pages.map((p) => ({
    index: p.index,
    width: p.width,
    height: p.height,
    items: p.items
      .filter((it) => (it.str ?? '').trim().length > 0)
      .map((it) => normalizePdfjsItem(p.height, it)),
  }));
}

/**
 * Normalize native pdfjs items on a single page (helper for callers that
 * already hold one page, e.g. a per-page streaming path).
 */
export function pdfjsPageItemsToGeometry(pageHeight: number, items: RawPdfjsItem[]): PdfTextItem[] {
  return items
    .filter((it) => (it.str ?? '').trim().length > 0)
    .map((it) => normalizePdfjsItem(pageHeight, it));
}
