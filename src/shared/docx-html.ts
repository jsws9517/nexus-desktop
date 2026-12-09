/**
 * Paged docx QA preview — the deterministic HTML that `render_inspect`
 * measures for .docx files.
 *
 * `docxPreviewHtml` turns the normalized block model (`preview-docs.ts`)
 * into a paged A4/Letter document: one `.docx__page` div per page (explicit
 * `startPage` blocks break the flow), page box + margins from the document's
 * `w:sectPr`. Each page is a fixed-size, `overflow: hidden` box, so content
 * that would run past the printable page shows up as `content-out-of-bounds`
 * under the design-lint `docx` pack — the verdict is about the real
 * deliverable, not a re-interpretation of it.
 *
 * Pure string build — no I/O, no Electron — testable under `node --test`
 * against `dist/`, same contract as `slides.ts` `buildSlidesHtml`.
 */

import { DOCX_DEFAULT_PAGE, type DocxBlock, type DocxPageBox } from './preview-docs.js';

/** The per-page element the metrics collector measures. */
export const DOCX_PAGE_SELECTOR = '.docx__page';

/** Escape the four HTML specials in user text (document content, not markup). */
const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function headingHtml(block: DocxBlock): string {
  const level = Math.min(6, Math.max(1, block.level ?? 1));
  return `<h${level} data-docx-level="${level}">${esc(block.text ?? '')}</h${level}>`;
}

function paragraphHtml(block: DocxBlock): string {
  // white-space: pre-line renders the '\n' / '\t' the parser joined with.
  return `<p>${esc(block.text ?? '')}</p>`;
}

function tableHtml(block: DocxBlock): string {
  const rows = block.rows ?? [];
  const head = rows.length > 0 ? `<tr>${rows[0].map((c) => `<th>${esc(c)}</th>`).join('')}</tr>` : '';
  const body = rows
    .slice(1)
    .map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`)
    .join('\n');
  return `<table data-docx-table>\n${head}\n${body}\n</table>`;
}

export interface DocxPreview {
  /** Full standalone document, one `.docx__page` div per page. */
  html: string;
  /** Page geometry the offscreen window should size to (CSS px). */
  width: number;
  height: number;
  /** Number of `.docx__page` divs. */
  pages: number;
  /** Per-page inner HTML (tests + callers that want the split directly). */
  pageHtml: string[];
}

export interface DocxPreviewOptions {
  /** Document title (goes in <title>). */
  title?: string;
  /** Page geometry; defaults to the Letter box when the docx had no sectPr. */
  page?: DocxPageBox;
}

/**
 * Build the paged QA document. `blocks` carry the content; `page` carries
 * the section geometry. The first block and every `startPage` block open a
 * new `.docx__page`; all other blocks flow into the current page.
 */
export function docxPreviewHtml(blocks: DocxBlock[], opts: DocxPreviewOptions = {}): DocxPreview {
  const page: DocxPageBox = opts.page ?? DOCX_DEFAULT_PAGE;
  const pagePages: string[][] = [[]];
  for (const block of blocks) {
    if (block.startPage && pagePages[pagePages.length - 1].length > 0) {
      pagePages.push([]);
    }
    const html =
      block.type === 'heading'
        ? headingHtml(block)
        : block.type === 'table'
          ? tableHtml(block)
          : paragraphHtml(block);
    pagePages[pagePages.length - 1].push(html);
  }

  const width = page.width;
  const height = page.height;
  const padT = page.marginTop;
  const padR = page.marginRight;
  const padB = page.marginBottom;
  const padL = page.marginLeft;
  const title = esc(opts.title ?? 'docx preview');

  const pageDivs = pagePages
    .map(
      (inner, i) =>
        `  <div class="docx__page" data-docx-page="${i + 1}" style="width:${width}px;height:${height}px;padding:${padT}px ${padR}px ${padB}px ${padL}px;box-sizing:border-box;overflow:hidden;background:#ffffff;">\n` +
        inner.join('\n') +
        '\n  </div>',
    )
    .join('\n');

  const html = [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8" />',
    `<title>${title}</title>`,
    '<style>',
    '  * { box-sizing: border-box; }',
    '  body { margin: 0; background: #e8e8e8; font-family: Georgia, "Times New Roman", "SimSun", serif; font-size: 16px; line-height: 1.5; color: #111; }',
    '  .docx__page { margin: 0 auto 12px; }',
    '  .docx__page > * { margin: 0 0 8px; white-space: pre-line; }',
    '  .docx__page h1 { font-size: 28px; font-weight: bold; margin: 0 0 12px; }',
    '  .docx__page h2 { font-size: 24px; font-weight: bold; margin: 0 0 10px; }',
    '  .docx__page h3 { font-size: 20px; font-weight: bold; margin: 0 0 8px; }',
    '  .docx__page h4 { font-size: 18px; font-weight: bold; margin: 0 0 8px; }',
    '  .docx__page h5 { font-size: 16px; font-weight: bold; margin: 0 0 6px; }',
    '  .docx__page h6 { font-size: 15px; font-weight: bold; margin: 0 0 6px; }',
    '  .docx__page table { border-collapse: collapse; width: 100%; margin: 0 0 12px; }',
    '  .docx__page th, .docx__page td { border: 1px solid #888; padding: 4px 8px; text-align: left; }',
    '  .docx__page th { font-weight: bold; background: #f2f2f2; }',
    '</style>',
    '</head>',
    '<body>',
    '  <div class="docx-page-flow">',
    pageDivs,
    '  </div>',
    '</body>',
    '</html>',
  ].join('\n');

  return {
    html,
    width,
    height,
    pages: pagePages.length,
    pageHtml: pagePages.map((p) => p.join('\n')),
  };
}
