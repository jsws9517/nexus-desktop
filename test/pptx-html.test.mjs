/**
 * pptx paged-preview builder — the deterministic HTML that render_inspect
 * measures for .pptx files.
 *
 * Pure string build (no Electron/DOM), runs under node --test against dist/.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

const { PPTX_PAGE_SELECTOR, PPTX_VIEW_WIDTH, pptxPreviewHtml } = await import(
  pathToFileURL(join(dist, 'shared', 'pptx-html.js'))
);
const { PPTX_DEFAULT_SLIDE_H, PPTX_DEFAULT_SLIDE_W } = await import(
  pathToFileURL(join(dist, 'shared', 'preview-docs.js'))
);

const doc = (slides = [], extra = {}) => ({
  kind: 'pptx',
  name: 'deck.pptx',
  slides,
  sizeW: PPTX_DEFAULT_SLIDE_W,
  sizeH: PPTX_DEFAULT_SLIDE_H,
  ...extra,
});

test('PPTX_PAGE_SELECTOR targets the per-slide element', () => {
  assert.equal(PPTX_PAGE_SELECTOR, '.pptx__slide');
});

test('pptxPreviewHtml builds a standalone deck at the real 16:9 slide size', () => {
  const out = pptxPreviewHtml(doc([
    { index: 1, title: 'Cover', bullets: ['Cover'] },
    { index: 2, title: 'Body', bullets: ['Body'] },
  ]));

  assert.equal(out.pages, 2);
  assert.equal(out.width, PPTX_VIEW_WIDTH);
  assert.equal(out.height, 540);
  assert.equal(out.slideHtml.length, 2);
  assert.match(out.html, /^<!DOCTYPE html>/);
  assert.match(out.html, /<title>deck\.pptx<\/title>/);
  assert.match(out.html, /class="pptx__slide"/);
  assert.equal((out.html.match(/class="pptx__slide"/g) || []).length, 2);
  assert.match(out.html, /data-index="0"/);
  assert.match(out.html, /data-index="1"/);
});

test('pptxPreviewHtml positions text, image, and table shapes by percentage geometry', () => {
  const out = pptxPreviewHtml(doc([{
    index: 1,
    title: 'Title & <stuff>',
    bullets: [],
    shapes: [
      { x: 0.1, y: 0.2, w: 0.5, h: 0.3, kind: 'text', paragraphs: ['Hello <world>'], fontPt: 28 },
      { x: 0.6, y: 0.2, w: 0.3, h: 0.3, kind: 'image', image: 'data:image/png;base64,abc' },
      { x: 0.1, y: 0.6, w: 0.8, h: 0.3, kind: 'table', rows: [['A & B', '1']], fontPt: 12 },
    ],
  }]));

  assert.match(out.html, /left:10\.000%;top:20\.000%;width:50\.000%;height:30\.000%/);
  assert.match(out.html, /Hello &lt;world&gt;/);
  assert.match(out.html, /<img src="data:image\/png;base64,abc"/);
  assert.match(out.html, /<table class="pptx__table">/);
  assert.match(out.html, /A &amp; B/);
});

test('pptxPreviewHtml falls back to a legacy list when a slide has no placed shapes', () => {
  const out = pptxPreviewHtml(doc([
    { index: 1, title: 'Title', bullets: ['Title', 'One', 'Two'] },
  ]));

  assert.match(out.html, /class="pptx__legacy"/);
  assert.match(out.html, /<h1 data-role="title"[^>]*>Title<\/h1>/);
  assert.match(out.html, /<li>One<\/li>/);
  assert.match(out.html, /<li>Two<\/li>/);
});

test('pptxPreviewHtml marks large single-paragraph text boxes as title-like', () => {
  const out = pptxPreviewHtml(doc([{
    index: 1,
    title: '',
    bullets: [],
    shapes: [
      { x: 0.1, y: 0.1, w: 0.8, h: 0.2, kind: 'text', paragraphs: ['Big heading'], fontPt: 32 },
      { x: 0.1, y: 0.4, w: 0.8, h: 0.3, kind: 'text', paragraphs: ['one', 'two'], fontPt: 32 },
    ],
  }]));

  assert.match(out.html, /data-role="title"/);
  // A multi-paragraph text box is not promoted to a slide title, even if its
  // font is large: it is a content block, not a heading.
  const marked = (out.html.match(/data-role="title"/g) || []).length;
  assert.equal(marked, 1);
});

test('pptxPreviewHtml respects a non-16:9 slide aspect ratio', () => {
  const out = pptxPreviewHtml(doc([
    { index: 1, title: 't', bullets: ['t'] },
  ], { sizeW: 2000, sizeH: 1000 }));

  assert.equal(out.width, PPTX_VIEW_WIDTH);
  assert.equal(out.height, 480);
});

test('pptxPreviewHtml applies rich runs, shape styling, crop, cell fills, bgFill and theme', () => {
  const out = pptxPreviewHtml(doc([{
    index: 1,
    title: '',
    bullets: [],
    bgFill: 'accent1',
    shapes: [
      {
        x: 0.1, y: 0.1, w: 0.5, h: 0.2, kind: 'text',
        paras: [{
          runs: [{ text: 'Hi', font: 'Arial', szPt: 36, bold: true, color: '#FF0000' }],
          align: 'ctr',
          bulletChar: '★',
          lineSpacingPct: 150,
        }],
        style: { fill: '#FFCC00', presetGeom: 'roundRect', rot: 5400000, strokeColor: '#000000', strokeWpt: 1.5 },
      },
      {
        x: 0.6, y: 0.1, w: 0.3, h: 0.3, kind: 'image',
        image: 'data:image/png;base64,abc',
        style: { crop: { l: 10, t: 0, r: 10, b: 0 } },
      },
      {
        x: 0.1, y: 0.6, w: 0.5, h: 0.3, kind: 'table',
        rows: [['a', 'b']],
        style: { cellFills: [['#EEEEEE', '']] },
      },
    ],
  }], { theme: { colors: { accent1: '#1F497D' } } }));

  assert.match(out.html, /background-color:#1F497D/, 'bgFill resolved through the theme');
  assert.match(out.html, /background-color:#FFCC00/, 'shape solid fill');
  assert.match(out.html, /border-radius:16%/, 'roundRect geometry');
  assert.match(out.html, /rotate\(90deg\)/, 'rot in degrees');
  assert.match(out.html, /border:1\.5pt solid #000000/, 'stroke width + color');
  assert.match(out.html, /data-bullet="★"/, 'bullet glyph attribute');
  assert.match(out.html, /text-align:center/, 'algn ctr');
  assert.match(out.html, /line-height:1\.5/, 'lineSpacingPct 150');
  assert.match(out.html, /font-weight:bold/, 'bold run');
  assert.match(out.html, /color:#FF0000/, 'run color');
  assert.match(out.html, /font-family:'Arial'/, 'run font (quoted)');
  assert.match(out.html, /width:125\.00%/, 'crop scaling 100/vw');
  assert.match(out.html, /left:-12\.50%/, 'crop offset -l/vw');
  assert.match(out.html, /background-color:#EEEEEE/, 'table cell fill');
});

test('pptxPreviewHtml escapes document content and keeps the deck stable for an empty document', () => {
  const out = pptxPreviewHtml(doc([]));
  assert.equal(out.pages, 0);
  assert.equal(out.slideHtml.length, 0);
  assert.match(out.html, /<title>deck\.pptx<\/title>/);
});
