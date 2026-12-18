/**
 * PR3 viewer for .pptx — renders the main-process-parsed slide model on the
 * doc-canvas: one slide at a time with ←/→ paging (buttons + arrow keys),
 * KPI row: total slides / current page.
 *
 * Three slide renderings, best-first:
 *   1. high-fidelity library stage — when the main process shipped pptx2html
 *      `slideHtml` (full OOXML render: masters, theme inheritance, charts,
 *      SmartArt, media inlined as data URIs), the per-slide px box is scaled
 *      into the responsive stage with container-query units.
 *   2. hand-parsed positioned stage — placed shapes (a:xfrm geometry), rich
 *      runs, shape styling, per-slide background. The legacy fallback when the
 *      library path was capped/failed.
 *   3. legacy title + bullets + thumbnail list — slides without any placed
 *      content.
 *
 * Office "high-fidelity" toggle (D path): when a local PowerPoint / WPS
 * provider exists (`officeHd`), a pager button exports the deck to a PDF via
 * COM automation and swaps the slide view for the built-in PDF renderer.
 */

import type { PreviewState, ViewerHandle } from '../core.js';
import { fetchPreview } from '../core.js';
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
} from '../../../shared/preview-docs.js';
import { docShell, loadDocument } from './doc-shell.js';
import { t } from '../../i18n.js';

/** pt → cqw conversion at the slide's EMU width (1 in = 914400 EMU = 72 pt:
 *  fontPt pt is fontPt/(W/914400·72) of the slide width = ×100 cqw). */
const cqwPerPtAt = (slideWEmu: number): number => (100 * 914400) / (72 * slideWEmu);

/** Wrap a typeface name in CSS double quotes (font names may contain
 *  spaces). */
function cssFontFamily(face: string): string {
  return `'${face}'`;
}

/** Resolve a color that may be an srgb `#RRGGBB` or a theme scheme-color
 *  name (`dk1`, `accent1`, …) against the deck's PptxTheme. `undefined`
 *  when unresolvable. */
function resolveColor(c: string | undefined, theme: PptxTheme | undefined): string | undefined {
  if (!c) return undefined;
  if (c.startsWith('#')) return c;
  return theme?.colors[c];
}

/** Apply run-level rich text styling (font, pt size in cqw, flags, color). */
function applyRunStyle(span: HTMLElement, run: PptxRun, theme: PptxTheme | undefined): void {
  if (run.font) span.style.fontFamily = cssFontFamily(run.font);
  if (run.szPt && run.szPt > 0) {
    // Per-run size in cqw: sz × the stage's pt→cqw factor (set on the stage
    // as --doc-pptx-cqw-per-pt; falls back to 16:9 default when absent).
    span.style.fontSize = `calc(${run.szPt} * var(--doc-pptx-cqw-per-pt, 0.10417) * 1cqw)`;
  }
  if (run.bold) span.style.fontWeight = 'bold';
  if (run.italic) span.style.fontStyle = 'italic';
  if (run.underline) span.style.textDecorationLine = 'underline';
  if (run.strike) span.style.textDecorationLine = 'line-through';
  const color = resolveColor(run.color, theme);
  if (color) span.style.color = color;
}

/** Render one rich paragraph: alignment / line spacing / bullet glyph +
 *  styled runs. */
function richParaEl(para: PptxParagraph, theme: PptxTheme | undefined): HTMLElement {
  const p = document.createElement('p');
  if (para.align) {
    p.style.textAlign =
      para.align === 'ctr' ? 'center'
      : para.align === 'r' ? 'right'
      : para.align === 'just' ? 'justify'
      : 'left';
  }
  if (para.lineSpacingPct && para.lineSpacingPct > 0) {
    p.style.lineHeight = String(para.lineSpacingPct / 100);
  }
  if (para.bulletChar) {
    p.dataset.bullet = para.bulletChar;
    if (para.bulletIndent && para.bulletIndent > 0) {
      p.style.paddingLeft = `${Math.min(0.5, para.bulletIndent) * 100}%`;
    }
  }
  for (const run of para.runs) {
    const span = document.createElement('span');
    span.className = 'doc-pptx-run';
    span.textContent = run.text;
    applyRunStyle(span, run, theme);
    p.appendChild(span);
  }
  return p;
}

/** Shape-level styling: fill / gradient, stroke, shadow, rotation, preset
 *  geometry, text anchor / wrap. Only the properties the parser emitted
 *  are touched. */
function applyShapeStyle(el: HTMLElement, style: PptxShapeStyle | undefined, theme: PptxTheme | undefined): void {
  if (!style) return;
  const grad = style.gradStops?.length
    ? `linear-gradient(to right, ${style.gradStops
        .map((g) => {
          const c = resolveColor(g.color, theme);
          return c ? `${c} ${g.pos}%` : '';
        })
        .filter(Boolean)
        .join(', ')})`
    : undefined;
  if (grad && grad.includes('#')) el.style.backgroundImage = grad;
  else {
    const fill = resolveColor(style.fill, theme);
    if (fill) el.style.backgroundColor = fill;
  }
  if (style.strokeColor || (style.strokeWpt && style.strokeWpt > 0)) {
    const w = style.strokeWpt && style.strokeWpt > 0 ? `${style.strokeWpt}pt` : '1px';
    el.style.border = `${w} solid ${resolveColor(style.strokeColor, theme) ?? '#808080'}`;
  }
  if (style.shadow) {
    const c = resolveColor(style.shadow.color, theme) ?? '#000000';
    el.style.boxShadow = `0 ${style.shadow.distPt || 0}pt ${style.shadow.blurPt || 0}pt ${c}`;
  }
  if (style.rot) el.style.transform = `rotate(${style.rot / 60000}deg)`;
  if (style.presetGeom === 'roundRect') el.classList.add('doc-pptx-geom-round');
  else if (style.presetGeom === 'ellipse') el.classList.add('doc-pptx-geom-ellipse');
  if (style.anchor === 't') el.style.justifyContent = 'flex-start';
  else if (style.anchor === 'b') el.style.justifyContent = 'flex-end';
  if (style.wrap === 'none') el.style.whiteSpace = 'nowrap';
}

/** A text box at its a:off/a:ext position. Uses the rich `paras` model
 *  when the parser emitted it, else the legacy plain-text path with the
 *  shape's dominant `--doc-pptx-pt` cqw font scaling. */
function textShapeEl(shape: PptxShape, theme: PptxTheme | undefined): HTMLElement {
  const el = document.createElement('div');
  el.className = 'doc-pptx-shape doc-pptx-text';
  el.style.left = `${shape.x * 100}%`;
  el.style.top = `${shape.y * 100}%`;
  el.style.width = `${shape.w * 100}%`;
  el.style.height = `${shape.h * 100}%`;
  if (shape.paras) {
    // Deck default body font, inherited by unstyled runs.
    if (theme?.minorFont) el.style.fontFamily = `${cssFontFamily(theme.minorFont)}, 'Segoe UI', system-ui, sans-serif`;
    for (const para of shape.paras) el.appendChild(richParaEl(para, theme));
  } else {
    const pt = shape.fontPt && shape.fontPt > 0 ? shape.fontPt : 20;
    el.style.setProperty('--doc-pptx-pt', String(pt));
    for (const p of shape.paragraphs ?? []) {
      const para = document.createElement('p');
      para.textContent = p;
      el.appendChild(para);
    }
  }
  applyShapeStyle(el, shape.style, theme);
  return el;
}

/** A picture at its position; over-cap / vector media render as an outlined
 *  placeholder box (the shape's footprint is still visible). */
function imageShapeEl(shape: PptxShape, theme: PptxTheme | undefined): HTMLElement {
  const el = document.createElement('div');
  el.className = 'doc-pptx-shape doc-pptx-img';
  el.style.left = `${shape.x * 100}%`;
  el.style.top = `${shape.y * 100}%`;
  el.style.width = `${shape.w * 100}%`;
  el.style.height = `${shape.h * 100}%`;
  if (shape.image) {
    const img = document.createElement('img');
    img.src = shape.image;
    img.alt = '';
    img.draggable = false;
    // Source crop (a:srcRect): keep the middle (100-l-r)×(100-t-b) region
    // by scaling the image up and shifting it into place.
    const crop = shape.style?.crop;
    if (crop) {
      const vw = Math.max(1, 100 - crop.l - crop.r);
      const vh = Math.max(1, 100 - crop.t - crop.b);
      img.style.position = 'absolute';
      img.style.width = `${10000 / vw}%`;
      img.style.height = `${10000 / vh}%`;
      img.style.left = `${(-100 * crop.l) / vw}%`;
      img.style.top = `${(-100 * crop.t) / vh}%`;
      img.style.objectFit = 'fill';
    }
    el.appendChild(img);
  } else {
    el.classList.add('empty');
  }
  applyShapeStyle(el, shape.style, theme);
  return el;
}

/** A table shape: compact grid inside the shape's footprint, with
 *  per-cell fills when the parser emitted `cellFills`. */
function tableShapeEl(shape: PptxShape, theme: PptxTheme | undefined): HTMLElement {
  const el = document.createElement('div');
  el.className = 'doc-pptx-shape doc-pptx-table-wrap';
  el.style.left = `${shape.x * 100}%`;
  el.style.top = `${shape.y * 100}%`;
  el.style.width = `${shape.w * 100}%`;
  el.style.height = `${shape.h * 100}%`;
  const table = document.createElement('table');
  table.className = 'doc-pptx-table';
  const fills = shape.style?.cellFills;
  for (let ri = 0; ri < (shape.rows ?? []).length; ri++) {
    const tr = document.createElement('tr');
    const row = shape.rows?.[ri] ?? [];
    const rowFills = fills?.[ri];
    for (let ci = 0; ci < row.length; ci++) {
      const td = document.createElement('td');
      td.textContent = row[ci];
      const fill = rowFills?.[ci];
      const c = fill ? resolveColor(fill, theme) : undefined;
      if (c) td.style.backgroundColor = c;
      tr.appendChild(td);
    }
    table.appendChild(tr);
  }
  el.appendChild(table);
  applyShapeStyle(el, shape.style, theme);
  return el;
}

/** The positioned slide: real aspect-ratio stage + absolutely-placed shapes.
 *  The aspect comes from `p:sldSz` (doc-level), so a 4:3 deck renders 4:3.
 *  `--doc-pptx-cqw-per-pt` feeds the CSS pt→cqw font scaling. */
function stageEl(
  slide: PptxSlide,
  cqwPerPt: number,
  slideWEmu: number,
  slideHEmu: number,
  theme: PptxTheme | undefined,
): HTMLElement {
  const stage = document.createElement('div');
  stage.className = 'doc-pptx-stage';
  stage.dataset.slide = String(slide.index);
  stage.style.aspectRatio = `${slideWEmu} / ${slideHEmu}`;
  stage.style.setProperty('--doc-pptx-cqw-per-pt', String(cqwPerPt));
  if (slide.background) {
    stage.style.backgroundImage = `url(${slide.background})`;
    stage.classList.add('has-bg');
  } else {
    const fill = resolveColor(slide.bgFill, theme);
    if (fill) {
      stage.style.backgroundColor = fill;
      stage.classList.add('has-bg');
    }
  }
  for (const shape of slide.shapes ?? []) {
    stage.appendChild(
      shape.kind === 'text' ? textShapeEl(shape, theme)
      : shape.kind === 'image' ? imageShapeEl(shape, theme)
      : tableShapeEl(shape, theme),
    );
  }
  return stage;
}

/** The pptx2html high-fidelity stage: the library's px-boxed slide HTML is
 *  scaled into the responsive stage with container-query units.
 *  `--lib-w/--lib-h` are the library's 96 dpi px box; the stage's aspect
 *  ratio matches it, so `scale(100cqw / libW)` fits the box exactly. */
function libStageEl(html: string, w: number, h: number): HTMLElement {
  const stage = document.createElement('div');
  stage.className = 'doc-pptx-stage doc-pptx-stage-lib';
  stage.style.aspectRatio = `${w} / ${h}`;
  const inner = document.createElement('div');
  inner.className = 'doc-pptx-lib';
  inner.style.setProperty('--lib-w', String(w));
  inner.style.setProperty('--lib-h', String(h));
  inner.innerHTML = html;
  stage.appendChild(inner);
  return stage;
}

/** The pre-shapes layout: embedded thumbnail (if any) + title + bullets. */
function legacySlideEl(slide: PptxSlide): HTMLElement {
  const el = document.createElement('div');
  el.className = 'doc-pptx-legacy';
  if (slide.image) {
    const img = document.createElement('img');
    img.className = 'doc-slide-image';
    img.src = slide.image;
    img.alt = slide.title || String(slide.index);
    img.draggable = false;
    el.appendChild(img);
  }
  if (slide.title) {
    const h = document.createElement('div');
    h.className = 'doc-slide-title';
    h.textContent = slide.title;
    el.appendChild(h);
  }
  const rest = slide.bullets.slice(1);
  if (rest.length) {
    const ul = document.createElement('ul');
    ul.className = 'doc-slide-bullets';
    for (const b of rest) {
      const li = document.createElement('li');
      li.textContent = b;
      ul.appendChild(li);
    }
    el.appendChild(ul);
  }
  return el;
}

export function mountPptxViewer(state: PreviewState): ViewerHandle {
  const shell = docShell(state, 'pptx');
  shell.showLoading();

  void loadDocument(state).then(({ doc, error }) => {
    if (!doc || doc.kind !== 'pptx') {
      shell.showError(error ?? t('docUnsupported'));
      return;
    }
    const d = doc as PptxDoc;
    shell.setTitle(d.name || state.name);
    if (!d.slides.length) { shell.showError(t('docNoSlides')); return; }

    const slideW = d.sizeW ?? PPTX_DEFAULT_SLIDE_W;
    const slideH = d.sizeH ?? PPTX_DEFAULT_SLIDE_H;
    const cqwPerPt = cqwPerPtAt(slideW);
    const theme = d.theme;

    let index = 0;
    const total = d.slides.length;

    const pager = document.createElement('div');
    pager.className = 'doc-slide-pager';

    const prev = document.createElement('button');
    prev.type = 'button';
    prev.className = 'doc-slide-btn';
    prev.textContent = '←';
    prev.setAttribute('aria-label', t('docSlidePrev'));
    prev.dataset.i18nTitle = 'docSlidePrev';
    prev.title = t('docSlidePrev');

    const counter = document.createElement('span');
    counter.className = 'doc-slide-counter';

    const next = document.createElement('button');
    next.type = 'button';
    next.className = 'doc-slide-btn';
    next.textContent = '→';
    next.setAttribute('aria-label', t('docSlideNext'));
    next.dataset.i18nTitle = 'docSlideNext';
    next.title = t('docSlideNext');

    pager.append(prev, counter, next);

    const view = document.createElement('div');
    view.className = 'doc-slide';

    // The pptx2html base CSS (pp-* scoped + embedded font faces) — injected
    // once per document, traveling with the container (removed on dispose).
    if (d.slideCss) {
      const styleEl = document.createElement('style');
      styleEl.dataset.pptxLib = '1';
      styleEl.textContent = d.slideCss;
      shell.container.appendChild(styleEl);
    }

    // Which slide rendering to use: the high-fidelity library HTML when the
    // main process shipped it, else the hand-parsed positioned stage, else
    // the legacy list. Resolved per index.
    const slideEl = (i: number): HTMLElement => {
      const slide = d.slides[i];
      if (d.slideHtml && d.slideHtml[i]) {
        return libStageEl(d.slideHtml[i], d.slideHtmlW ?? 960, d.slideHtmlH ?? 720);
      }
      return slide.shapes && slide.shapes.length
        ? stageEl(slide, cqwPerPt, slideW, slideH, theme)
        : legacySlideEl(slide);
    };

    // ── Office "high-fidelity" toggle (D path) ──────────────────────────────
    const hd = d.officeHd;
    let hdMode = false;
    let hdBusy = false;
    let hdNote: HTMLElement | null = null;

    const setNote = (text: string): void => {
      if (hdNote) hdNote.remove();
      hdNote = document.createElement('div');
      hdNote.className = 'doc-note doc-pptx-hd-note';
      hdNote.textContent = text;
      shell.body.appendChild(hdNote);
    };
    const clearNote = (): void => {
      hdNote?.remove();
      hdNote = null;
    };

    // The HD button only exists when a local Office provider can export the
    // deck to PDF; it swaps the slide view for the built-in PDF renderer.
    let hdBtn: HTMLButtonElement | null = null;
    if (hd) {
      hdBtn = document.createElement('button');
      hdBtn.type = 'button';
      hdBtn.className = 'doc-slide-btn doc-pptx-hd-btn';
      hdBtn.textContent = t('docPptxHd');
      hdBtn.dataset.i18nTitle = 'docPptxHd';
      hdBtn.title = t('docPptxHdHint', { provider: hd.label });
      pager.appendChild(hdBtn);
    }

    const render = (): void => {
      if (hdMode) return; // PDF view is managed by the HD toggle
      const slide: PptxSlide = d.slides[index];
      view.replaceChildren();
      view.appendChild(slideEl(index));
      counter.textContent = `${index + 1} / ${total}`;
      prev.disabled = index === 0;
      next.disabled = index === total - 1;
      shell.setKpis([
        ['docKpiSlides', total],
        ['docKpiPage', index + 1],
      ]);
    };

    const go = (dir: 1 | -1): void => {
      if (hdMode) return; // the PDF has its own native paging
      const target = index + dir;
      if (target < 0 || target >= total) return;
      index = target;
      render();
    };
    prev.addEventListener('click', () => go(-1));
    next.addEventListener('click', () => go(1));

    // Enter HD: export via the local Office provider, then preview the PDF.
    const setPager = (enabled: boolean): void => {
      prev.style.display = enabled ? '' : 'none';
      counter.style.display = enabled ? '' : 'none';
      next.style.display = enabled ? '' : 'none';
    };
    const enterHd = async (): Promise<void> => {
      if (!hd || hdBusy || hdMode) return;
      hdBusy = true;
      if (hdBtn) { hdBtn.disabled = true; hdBtn.textContent = t('docPptxHdBusy'); }
      clearNote();
      try {
        const res = await window.nexusDesktop.officePdf(state.path, hd.provider);
        if (!res.ok || !res.pdfPath) {
          setNote(t('docPptxHdFailed', { error: res.error ?? 'unknown' }));
          return;
        }
        const pv = await fetchPreview(res.pdfPath);
        if (!pv || !pv.url) {
          setNote(t('docPptxHdFailed', { error: pv?.error ?? 'preview unavailable' }));
          return;
        }
        const iframe = document.createElement('iframe');
        iframe.className = 'doc-pptx-hd-frame';
        iframe.src = pv.url;
        view.replaceChildren(iframe);
        hdMode = true;
        setPager(false);
        if (hdBtn) {
          hdBtn.textContent = t('docPptxHdBack');
          hdBtn.dataset.i18nTitle = 'docPptxHdBack';
          hdBtn.title = t('docPptxHdBack');
        }
        shell.setKpis([['docKpiSlides', total]]);
      } finally {
        hdBusy = false;
        if (hdBtn && !hdMode) {
          hdBtn.disabled = false;
          hdBtn.textContent = t('docPptxHd');
          hdBtn.dataset.i18nTitle = 'docPptxHd';
          hdBtn.title = t('docPptxHdHint', { provider: hd.label });
        }
      }
    };

    const exitHd = (): void => {
      if (!hdMode) return;
      hdMode = false;
      clearNote();
      setPager(true);
      if (hdBtn) {
        hdBtn.textContent = t('docPptxHd');
        hdBtn.dataset.i18nTitle = 'docPptxHd';
        hdBtn.title = t('docPptxHdHint', { provider: hd?.label ?? '' });
      }
      render();
    };

    hdBtn?.addEventListener('click', () => { hdMode ? exitHd() : void enterHd(); });

    shell.body.append(pager, view);
    shell.body.setAttribute('tabindex', '0'); // ←/→ paging when the view has focus
    shell.body.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); go(1); }
    });

    if (d.truncated) {
      const note = document.createElement('div');
      note.className = 'doc-note';
      note.dataset.i18n = 'docPptxTruncated';
      note.textContent = t('docPptxTruncated');
      shell.body.appendChild(note);
    }

    render();
  });

  return shell.container;
}
