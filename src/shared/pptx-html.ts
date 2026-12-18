/**
 * Paged pptx QA preview — the deterministic HTML that `render_inspect`
 * measures for `.pptx` files.
 *
 * `pptxPreviewHtml` turns the normalized slide model (`preview-docs.ts`) into
 * fixed-size slide boxes (960px wide; height follows the deck's real aspect
 * ratio), one per slide, with every placed shape absolutely positioned at its
 * `a:xfrm` geometry. The offscreen renderer runs the `slide` design-lint pack
 * over each slide, so out-of-bounds shapes, overlapping text boxes, tiny
 * fonts, missing titles, and blank slides surface as structured findings —
 * the same visual-acceptance loop slides.write already gets for HTML decks.
 *
 * The preview mirrors the in-app doc-canvas viewer: rich run formatting,
 * shape fill/stroke/shadow/rotation/geometry, slide backgrounds and the deck
 * theme's color scheme are all applied so the measured layout approximates
 * what the user sees in the file-preview panel.
 *
 * Pure string build (no I/O, no Electron) so it is testable under `node --test`
 * against `dist/`, mirroring `docx-html.ts`.
 */

import {
  PPTX_DEFAULT_SLIDE_H,
  PPTX_DEFAULT_SLIDE_W,
  type PptxDoc,
  type PptxParagraph,
  type PptxRun,
  type PptxShape,
  type PptxShapeStyle,
  type PptxSlide,
  type PptxTheme,
} from './preview-docs.js';

/** The per-slide element the metrics collector measures. */
export const PPTX_PAGE_SELECTOR = '.pptx__slide';

/** Fixed preview width in CSS px (height derives from the deck aspect ratio). */
export const PPTX_VIEW_WIDTH = 960;

/** Escape the four HTML specials in user text (document content, not markup). */
const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** CSS-safe typeface name (quoted — font names may contain spaces). */
const cssFont = (face: string): string => `'${face}'`;

/** Resolve `#RRGGBB` or a theme scheme-color name against PptxTheme. */
function resolveColor(c: string | undefined, theme: PptxTheme | undefined): string | undefined {
  if (!c) return undefined;
  if (c.startsWith('#')) return c;
  return theme?.colors[c];
}

/** Inline styles of one rich run. */
function runStyle(run: PptxRun, pxPerPt: number, theme: PptxTheme | undefined): string {
  const out: string[] = [];
  if (run.font) out.push(`font-family:${cssFont(run.font)},"Microsoft YaHei","Segoe UI",sans-serif`);
  if (run.szPt && run.szPt > 0) out.push(`font-size:${Math.max(1, run.szPt * pxPerPt).toFixed(2)}px`);
  if (run.bold) out.push('font-weight:bold');
  if (run.italic) out.push('font-style:italic');
  if (run.underline) out.push('text-decoration:underline');
  if (run.strike) out.push('text-decoration:line-through');
  const color = resolveColor(run.color, theme);
  if (color) out.push(`color:${color}`);
  return out.join(';');
}

/** Inline styles of the shape-level styling block (fill/stroke/shadow/…). */
function shapeStyleCss(style: PptxShapeStyle | undefined, theme: PptxTheme | undefined): string {
  const out: string[] = [];
  if (!style) return out.join(';');
  const grad = style.gradStops?.length
    ? `linear-gradient(to right, ${style.gradStops
        .map((g) => {
          const c = resolveColor(g.color, theme);
          return c ? `${c} ${g.pos}%` : '';
        })
        .filter(Boolean)
        .join(', ')})`
    : undefined;
  if (grad && grad.includes('#')) out.push(`background-image:${grad}`);
  else {
    const fill = resolveColor(style.fill, theme);
    if (fill) out.push(`background-color:${fill}`);
  }
  if (style.strokeColor || (style.strokeWpt && style.strokeWpt > 0)) {
    const w = style.strokeWpt && style.strokeWpt > 0 ? `${style.strokeWpt}pt` : '1px';
    out.push(`border:${w} solid ${resolveColor(style.strokeColor, theme) ?? '#808080'}`);
  }
  if (style.shadow) {
    const c = resolveColor(style.shadow.color, theme) ?? '#000000';
    out.push(`box-shadow:0 ${style.shadow.distPt || 0}pt ${style.shadow.blurPt || 0}pt ${c}`);
  }
  if (style.rot) out.push(`transform:rotate(${style.rot / 60000}deg)`);
  if (style.presetGeom === 'roundRect') out.push('border-radius:16%');
  else if (style.presetGeom === 'ellipse') out.push('border-radius:50%');
  if (style.anchor === 't') out.push('justify-content:flex-start');
  else if (style.anchor === 'b') out.push('justify-content:flex-end');
  if (style.wrap === 'none') out.push('white-space:nowrap');
  return out.join(';');
}

/** Inline styles of one rich paragraph (alignment / line spacing / bullet). */
function paraStyleCss(para: PptxParagraph): string {
  const out: string[] = [];
  if (para.align) {
    out.push(`text-align:${para.align === 'ctr' ? 'center' : para.align === 'r' ? 'right' : para.align === 'just' ? 'justify' : 'left'}`);
  }
  if (para.lineSpacingPct && para.lineSpacingPct > 0) {
    out.push(`line-height:${para.lineSpacingPct / 100}`);
  }
  if (para.bulletChar) {
    out.push(`padding-left:${((para.bulletIndent && para.bulletIndent > 0 ? Math.min(0.5, para.bulletIndent) : 0.07) * 100).toFixed(1)}%`);
  }
  return out.join(';');
}

/** The per-slide bullet glyph CSS hook (mirrors the doc-canvas viewer). */
const BULLET_CSS = `
  .pptx__text p[data-bullet] { position: relative; }
  .pptx__text p[data-bullet]::before { content: attr(data-bullet); position: absolute; left: 0; }`;

/** A positioned box at its a:off/a:ext position (percent of the stage). */
function boxStyle(shape: PptxShape): string {
  const pct = (v: number): string => `${(Math.max(0, Math.min(1.5, v)) * 100).toFixed(3)}%`;
  return (
    `left:${pct(shape.x)};top:${pct(shape.y)};` +
    `width:${pct(shape.w)};height:${pct(shape.h)};`
  );
}

function textShapeHtml(shape: PptxShape, pxPerPt: number, theme: PptxTheme | undefined): string {
  const style = shapeStyleCss(shape.style, theme);
  let paras: string;
  if (shape.paras?.length) {
    paras = shape.paras
      .map((para) => {
        const pStyle = paraStyleCss(para);
        const attrs: string[] = [];
        if (pStyle) attrs.push(`style="${esc(pStyle)}"`);
        if (para.bulletChar) attrs.push(`data-bullet="${esc(para.bulletChar)}"`);
        const runs = para.runs
          .map((run) => {
            const rStyle = runStyle(run, pxPerPt, theme);
            return `<span${rStyle ? ` style="${esc(rStyle)}"` : ''}>${esc(run.text)}</span>`;
          })
          .join('');
        return `<p${attrs.join('')}>${runs}</p>`;
      })
      .join('');
  } else {
    // Legacy plain-text path: the shape's dominant pt via the wrapper font.
    const pt = shape.fontPt && shape.fontPt > 0 ? shape.fontPt : 18;
    paras = (shape.paragraphs ?? [])
      .map((p) => `<p>${esc(p)}</p>`)
      .join('');
    const fontSize = Math.max(1, pt * pxPerPt).toFixed(2);
    // Title-like box: a single-paragraph text shape with a large font is the
    // slide's heading — design-lint's missing-title rule keys on this.
    const role = shape.paragraphs?.length === 1 && pt >= 24 ? ' data-role="title"' : '';
    return (
      `<div class="pptx__shape pptx__text"${role} style="${boxStyle(shape)}${style ? `;${style}` : ''}` +
      `font-size:${fontSize}px;">${paras}</div>`
    );
  }
  const pt = shape.fontPt && shape.fontPt > 0 ? shape.fontPt : 18;
  const role = shape.paras.length === 1 && pt >= 24 ? ' data-role="title"' : '';
  return (
    `<div class="pptx__shape pptx__text"${role} ` +
    `style="${boxStyle(shape)}${style ? `;${style}` : ''}">${paras}</div>`
  );
}

function imageShapeHtml(shape: PptxShape, theme: PptxTheme | undefined): string {
  const style = shapeStyleCss(shape.style, theme);
  let img: string;
  if (shape.image) {
    const crop = shape.style?.crop;
    let imgStyle = '';
    if (crop) {
      const vw = Math.max(1, 100 - crop.l - crop.r);
      const vh = Math.max(1, 100 - crop.t - crop.b);
      imgStyle =
        `position:absolute;width:${(10000 / vw).toFixed(2)}%;height:${(10000 / vh).toFixed(2)}%;` +
        `left:${((-100 * crop.l) / vw).toFixed(2)}%;top:${((-100 * crop.t) / vh).toFixed(2)}%;object-fit:fill;`;
    }
    img = `<img src="${esc(shape.image)}" alt=""${imgStyle ? ` style="${esc(imgStyle)}"` : ''} />`;
  } else {
    img = '';
  }
  const cls = shape.image ? 'pptx__shape pptx__img' : 'pptx__shape pptx__img empty';
  return `<div class="${cls}" style="${boxStyle(shape)}${style ? `;${style}` : ''}">${img}</div>`;
}

function tableShapeHtml(
  shape: PptxShape,
  pxPerPt: number,
  theme: PptxTheme | undefined,
): string {
  const style = shapeStyleCss(shape.style, theme);
  const pt = shape.fontPt && shape.fontPt > 0 ? shape.fontPt : 12;
  const fontPx = Math.max(1, pt * pxPerPt).toFixed(2);
  const fills = shape.style?.cellFills;
  const rows = (shape.rows ?? [])
    .map((row, ri) => {
      const cells = row
        .map((cell, ci) => {
          const fill = fills?.[ri]?.[ci];
          const c = fill ? resolveColor(fill, theme) : undefined;
          return `<td${c ? ` style="background-color:${c}"` : ''}>${esc(cell)}</td>`;
        })
        .join('');
      return `<tr>${cells}</tr>`;
    })
    .join('');
  return (
    `<div class="pptx__shape pptx__table-wrap" style="${boxStyle(shape)}${style ? `;${style}` : ''}` +
    `font-size:${fontPx}px;"><table class="pptx__table">${rows}</table></div>`
  );
}

/** Legacy fallback for slides with no placeable shapes: title + bullets list. */
function legacySlideBody(slide: PptxSlide): string {
  const title = slide.title
    ? `<h1 data-role="title" class="pptx__legacy-title">${esc(slide.title)}</h1>`
    : '';
  const rest = slide.bullets.slice(slide.title ? 1 : 0);
  const list = rest.length
    ? `<ul class="pptx__legacy-bullets">${rest.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>`
    : '';
  const img = slide.image ? `<img class="pptx__legacy-img" src="${esc(slide.image)}" alt="" />` : '';
  return `<div class="pptx__legacy">${img}${title}${list}</div>`;
}

function slideHtml(
  slide: PptxSlide,
  index: number,
  pxPerPt: number,
  theme: PptxTheme | undefined,
): string {
  const shapes = slide.shapes ?? [];
  let stageStyle: string;
  if (slide.background) {
    stageStyle = `background-image:url(${esc(slide.background)});background-size:cover;background-position:center;`;
  } else {
    const fill = resolveColor(slide.bgFill, theme);
    stageStyle = fill ? `background-color:${fill};` : '';
  }
  let body: string;
  if (!shapes.length) {
    body = legacySlideBody(slide);
  } else {
    body = shapes
      .map((s) =>
        s.kind === 'image'
          ? imageShapeHtml(s, theme)
          : s.kind === 'table'
            ? tableShapeHtml(s, pxPerPt, theme)
            : textShapeHtml(s, pxPerPt, theme),
      )
      .join('\n');
  }
  return (
    `<section class="pptx__slide" data-role="slide" data-index="${index}">\n` +
    `<div class="pptx__stage" style="${stageStyle}">\n${body}\n</div>\n</section>`
  );
}

export interface PptxPreview {
  /** Full standalone HTML, one `.pptx__slide` section per slide. */
  html: string;
  /** Viewport the offscreen window should size to (CSS px). */
  width: number;
  height: number;
  /** Number of `.pptx__slide` sections. */
  pages: number;
  /** Per-slide inner HTML (tests / callers that want the split directly). */
  slideHtml: string[];
}

/**
 * Build the paged pptx QA document. Slide boxes are fixed to the deck's real
 * aspect ratio (960 × round(960 × h/w)); the slide design-lint pack measures
 * every slide page by page through `PPTX_PAGE_SELECTOR`.
 */
export function pptxPreviewHtml(doc: PptxDoc): PptxPreview {
  const slideW = doc.sizeW && doc.sizeW > 0 ? doc.sizeW : PPTX_DEFAULT_SLIDE_W;
  const slideH = doc.sizeH && doc.sizeH > 0 ? doc.sizeH : PPTX_DEFAULT_SLIDE_H;
  const width = PPTX_VIEW_WIDTH;
  const height = Math.max(1, Math.round((width * slideH) / slideW));
  // 1pt in EMU = 12700; scale a slide-space font pt to preview CSS px.
  const pxPerPt = width / (slideW / 12700);
  const theme = doc.theme;
  const slidesHtml = doc.slides.map((s, i) => slideHtml(s, i, pxPerPt, theme));
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${esc(doc.name || 'pptx preview')}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: ${width}px; height: ${height}px; overflow: hidden; background: #ffffff; }
  .pptx__deck { position: relative; width: ${width}px; height: ${height}px; }
  .pptx__slide { position: absolute; inset: 0; width: ${width}px; height: ${height}px; overflow: hidden; display: none; background: #ffffff; }
  .pptx__slide:first-child { display: block; }
  .pptx__stage { position: absolute; inset: 0; width: 100%; height: 100%; overflow: hidden; background: #ffffff; }
  .pptx__shape { position: absolute; overflow: hidden; }
  .pptx__text { display: flex; flex-direction: column; justify-content: flex-start; color: #1f2937; font-family: "Microsoft YaHei", "Segoe UI", "Noto Sans SC", sans-serif; line-height: 1.25; white-space: pre-wrap; word-break: break-word; }
  .pptx__text p { margin: 0; }
${BULLET_CSS}
  .pptx__img img { width: 100%; height: 100%; object-fit: contain; display: block; }
  .pptx__img.empty { border: 1px dashed #9ca3af; background: #f3f4f6; }
  .pptx__table-wrap { overflow: hidden; }
  .pptx__table { width: 100%; height: 100%; border-collapse: collapse; table-layout: fixed; color: #1f2937; font-family: "Microsoft YaHei", "Segoe UI", "Noto Sans SC", sans-serif; }
  .pptx__table td { border: 1px solid #cbd5e1; padding: 2px 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pptx__legacy { padding: 48px 56px; display: flex; flex-direction: column; gap: 12px; }
  .pptx__legacy-img { max-width: 100%; max-height: 220px; object-fit: contain; align-self: center; }
  .pptx__legacy-title { font-size: 30px; color: #1f3a5f; }
  .pptx__legacy-bullets { padding-left: 24px; font-size: 18px; line-height: 1.5; color: #1f2937; }
</style>
</head>
<body>
<div class="pptx__deck" data-role="slides">
${slidesHtml.join('\n')}
</div>
</body>
</html>`;
  return { html, width, height, pages: slidesHtml.length, slideHtml: slidesHtml };
}
