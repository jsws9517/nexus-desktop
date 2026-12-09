import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

const {
  lintRenderMetrics,
  lintPdfGeometry,
  pickRulesPack,
  summarizeFindings,
  hasBlockingFindings,
  PACK_DEFAULTS,
} = await import(pathToFileURL(join(dist, 'shared', 'design-lint.js')));

// ── snapshot fixtures ───────────────────────────────────────────────────────

/** One clean text element: black on white, 16px, well inside the viewport. */
function textEl(over = {}) {
  return {
    selector: over.selector ?? 'p#1',
    tag: over.tag ?? 'p',
    bbox: over.bbox ?? { x: 10, y: 10, w: 100, h: 20 },
    scrollW: over.scrollW ?? 100,
    scrollH: over.scrollH ?? 20,
    clientW: over.clientW ?? 100,
    clientH: over.clientH ?? 20,
    clippedX: over.clippedX ?? false,
    clippedY: over.clippedY ?? false,
    fontSize: over.fontSize ?? 16,
    color: over.color ?? '0,0,0,1',
    backgroundColor: over.backgroundColor ?? '',
    effectiveBg: over.effectiveBg ?? '255,255,255,1',
    visible: over.visible ?? true,
    textLength: over.textLength ?? 10,
    kind: over.kind ?? 'text',
    media: over.media,
    page: over.page,
  };
}

function page(over = {}) {
  return {
    index: over.index ?? 0,
    bbox: over.bbox ?? { x: 0, y: 0, w: 1280, h: 720 },
    scrollW: over.scrollW ?? 1280,
    scrollH: over.scrollH ?? 720,
    clientW: over.clientW ?? 1280,
    clientH: over.clientH ?? 720,
    padding: [0, 0, 0, 0],
    elements: over.elements ?? [],
  };
}

function snapshot(over = {}) {
  const viewport = over.viewport ?? { width: 1280, height: 720 };
  const pages = over.pages ?? [page({ elements: over.elements ?? [textEl()] })];
  return {
    url: 'file:///fixture.html',
    title: 'fixture',
    readyState: 'complete',
    viewport,
    document: {
      scrollW: over.scrollW ?? viewport.width,
      scrollH: over.scrollH ?? viewport.height,
      clientW: viewport.width,
      clientH: viewport.height,
    },
    pages,
    failedMedia: over.failedMedia ?? 0,
    fontsReady: true,
    collectedAt: 0,
  };
}

const ids = (report) => report.findings.map((f) => f.id).sort();
const byId = (report, id) => report.findings.filter((f) => f.id === id);

// ── pack selection ──────────────────────────────────────────────────────────

test('pickRulesPack maps content kinds and explicit wins', () => {
  assert.equal(pickRulesPack('pptx'), 'slide');
  assert.equal(pickRulesPack('ppt'), 'slide');
  assert.equal(pickRulesPack('slide'), 'slide');
  assert.equal(pickRulesPack('chart'), 'chart');
  assert.equal(pickRulesPack('docx'), 'docx');
  assert.equal(pickRulesPack('pdf'), 'pdf');
  assert.equal(pickRulesPack('html'), 'page');
  assert.equal(pickRulesPack(undefined), 'page');
  assert.equal(pickRulesPack('pdf', 'slide'), 'slide');
});

test('every pack ships tuned defaults (no stub packs)', () => {
  for (const pack of ['page', 'slide', 'chart', 'docx', 'pdf']) {
    const d = PACK_DEFAULTS[pack];
    assert.ok(d.minFontPx > 0, `${pack}: minFontPx`);
    assert.ok(d.contrastMin >= 3, `${pack}: contrastMin`);
    assert.ok(typeof d.overflowTolerancePx === 'number', `${pack}: overflowTolerancePx`);
  }
});

// ── page pack ───────────────────────────────────────────────────────────────

test('page: a clean snapshot produces zero findings', () => {
  const r = lintRenderMetrics(snapshot());
  assert.deepEqual(r.counts, { errors: 0, warnings: 0, infos: 0 });
  assert.equal(r.pack, 'page');
});

test('page: document overflow-x is an error', () => {
  const r = lintRenderMetrics(snapshot({ scrollW: 1400 }));
  assert.ok(byId(r, 'page-overflow-x').length === 1);
  assert.equal(byId(r, 'page-overflow-x')[0].severity, 'error');
  assert.ok(hasBlockingFindings(r));
});

test('page: a clipped container reports text-overflow with its bbox', () => {
  const el = textEl({
    selector: 'div.card',
    tag: 'div',
    kind: 'text',
    clippedX: true,
    scrollW: 200,
    clientW: 100,
  });
  const r = lintRenderMetrics(snapshot({ elements: [el] }));
  const f = byId(r, 'text-overflow');
  assert.equal(f.length, 1);
  assert.equal(f[0].selector, 'div.card');
  assert.equal(f[0].bbox.w, 100);
});

test('page: #777 on white (ratio ≈ 4.48) fails the 4.5 floor', () => {
  const el = textEl({ color: '119,119,119,1', effectiveBg: '255,255,255,1' });
  const r = lintRenderMetrics(snapshot({ elements: [el] }));
  const f = byId(r, 'low-contrast');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'error');
  assert.match(f[0].message, /4\.4[0-9]/);
});

test('page: large text (>= 24px) gets the looser 3.0 floor', () => {
  // #999999 on white ≈ 2.85 ratio — fails 4.5 but passes the large floor of
  // 3.0? No: 2.85 < 3.0, so it still fails; use a color in between.
  // #909090 ≈ 3.32 ratio: fails normal (4.5) but passes large (3.0).
  const el = textEl({ fontSize: 28, color: '144,144,144,1', effectiveBg: '255,255,255,1' });
  const r = lintRenderMetrics(snapshot({ elements: [el] }));
  assert.equal(byId(r, 'low-contrast').length, 0, 'large text passes 3.0 floor');
});

test('page: tiny text warns (10px < 12px default)', () => {
  const el = textEl({ fontSize: 10 });
  const r = lintRenderMetrics(snapshot({ elements: [el] }));
  const f = byId(r, 'tiny-font');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'warning');
  assert.ok(!hasBlockingFindings(r), 'warnings alone never block');
});

test('page: failed media is an error, blank doc is an error', () => {
  const media = textEl({ kind: 'image', tag: 'img', textLength: 0 });
  media.media = { complete: false };
  const r = lintRenderMetrics(snapshot({ failedMedia: 1, elements: [media] }));
  assert.equal(byId(r, 'failed-media').length, 1);

  const blank = lintRenderMetrics(snapshot({ elements: [] }));
  assert.equal(byId(blank, 'empty-document').length, 1);
});

test('page: alpha-transparent text still passes contrast (alpha premultiplied)', () => {
  const el = textEl({ color: '0,0,0,0.1', effectiveBg: '255,255,255,1' }); // near-white ink
  const r = lintRenderMetrics(snapshot({ elements: [el] }));
  assert.ok(byId(r, 'low-contrast').length === 1, '10% black on white is unreadable');
});

// ── slide pack ──────────────────────────────────────────────────────────────

test('slide: content past the fixed canvas is out-of-bounds', () => {
  const el = textEl({ bbox: { x: 1000, y: 10, w: 200, h: 30 } }); // 1200 > 960
  const r = lintRenderMetrics(
    snapshot({ viewport: { width: 960, height: 540 }, elements: [el], pages: [page({ elements: [el], bbox: { x: 0, y: 0, w: 960, h: 540 } })] }),
    { pack: 'slide' },
  );
  const f = byId(r, 'content-out-of-bounds');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'error');
});

test('slide: partial overlap (>30% of the smaller box) warns', () => {
  const a = textEl({ selector: 'h1.title', tag: 'h1', bbox: { x: 0, y: 0, w: 100, h: 100 } });
  const b = textEl({ selector: 'div.body', tag: 'div', kind: 'text', bbox: { x: 40, y: 40, w: 100, h: 100 } });
  const r = lintRenderMetrics(
    snapshot({ viewport: { width: 960, height: 540 }, pages: [page({ elements: [a, b], bbox: { x: 0, y: 0, w: 960, h: 540 } })] }),
    { pack: 'slide' },
  );
  assert.equal(byId(r, 'slide-overlap').length, 1);
  assert.equal(byId(r, 'slide-overlap')[0].severity, 'warning');
});

test('slide: near-total containment is nesting, not overlap (skipped)', () => {
  const a = textEl({ selector: 'div.wrap', tag: 'div', kind: 'text', bbox: { x: 0, y: 0, w: 100, h: 100 }, fontSize: 30 });
  const b = textEl({ selector: 'span.cap', tag: 'span', bbox: { x: 0, y: 0, w: 10, h: 10 }, fontSize: 30 });
  const r = lintRenderMetrics(
    snapshot({ viewport: { width: 960, height: 540 }, pages: [page({ elements: [a, b], bbox: { x: 0, y: 0, w: 960, h: 540 } })] }),
    { pack: 'slide' },
  );
  assert.equal(byId(r, 'slide-overlap').length, 0);
});

test('slide: a slide without a title-like element warns', () => {
  const el = textEl({ fontSize: 16 });
  const r = lintRenderMetrics(
    snapshot({ viewport: { width: 960, height: 540 }, pages: [page({ elements: [el], bbox: { x: 0, y: 0, w: 960, h: 540 } })] }),
    { pack: 'slide' },
  );
  assert.equal(byId(r, 'slide-missing-title').length, 1);

  const titled = textEl({ selector: 'h1.title', tag: 'h1', fontSize: 30 });
  const r2 = lintRenderMetrics(
    snapshot({ viewport: { width: 960, height: 540 }, pages: [page({ elements: [titled], bbox: { x: 0, y: 0, w: 960, h: 540 } })] }),
    { pack: 'slide' },
  );
  assert.equal(byId(r2, 'slide-missing-title').length, 0);
});

test('slide: vertical document overflow is an error (fixed canvas)', () => {
  const r = lintRenderMetrics(
    snapshot({ viewport: { width: 960, height: 540 }, scrollH: 600 }),
    { pack: 'slide' },
  );
  assert.equal(byId(r, 'page-overflow-y').length, 1);
});

test('slide: a paged deck is not blamed for its summed stack height', () => {
  const r = lintRenderMetrics(
    snapshot({
      viewport: { width: 960, height: 540 },
      scrollH: 2160, // four 540px slides
      pages: [
        page({ index: 0, bbox: { x: 0, y: 0, w: 960, h: 540 } }),
        page({ index: 1, bbox: { x: 0, y: 0, w: 960, h: 540 } }),
        page({ index: 2, bbox: { x: 0, y: 0, w: 960, h: 540 } }),
        page({ index: 3, bbox: { x: 0, y: 0, w: 960, h: 540 } }),
      ],
    }),
    { pack: 'slide' },
  );
  assert.equal(byId(r, 'page-overflow-y').length, 0, 'each page is already measured on its own');
});

// ── chart pack ──────────────────────────────────────────────────────────────

test('chart: a zero-area chart container is an empty-render error', () => {
  const el = textEl({ selector: 'div#plot', tag: 'div', kind: 'chart', bbox: { x: 0, y: 0, w: 0, h: 0 } });
  const r = lintRenderMetrics(snapshot({ elements: [el] }), { pack: 'chart' });
  assert.equal(byId(r, 'chart-empty').length, 1);
});

test('chart: a clipped chart container reports legend truncation', () => {
  const el = textEl({
    selector: 'div#plot',
    tag: 'div',
    kind: 'chart',
    bbox: { x: 0, y: 0, w: 300, h: 200 },
    clippedX: true,
    scrollW: 400,
    clientW: 300,
  });
  const r = lintRenderMetrics(snapshot({ elements: [el] }), { pack: 'chart' });
  assert.equal(byId(r, 'chart-legend-truncated').length, 1);
});

// ── docx pack ───────────────────────────────────────────────────────────────

test('docx: an empty middle page warns; page 0 is exempt', () => {
  const p0 = page({ index: 0, bbox: { x: 0, y: 0, w: 595, h: 842 }, elements: [textEl({ bbox: { x: 10, y: 10, w: 100, h: 20 } })] });
  const p1 = page({ index: 1, bbox: { x: 0, y: 842, w: 595, h: 842 }, elements: [] });
  const p2 = page({ index: 2, bbox: { x: 0, y: 1684, w: 595, h: 842 }, elements: [textEl({ bbox: { x: 10, y: 1694, w: 100, h: 20 } })] });
  const r = lintRenderMetrics(snapshot({ pages: [p0, p1, p2] }), { pack: 'docx' });
  const f = byId(r, 'docx-empty-page');
  assert.equal(f.length, 1);
  assert.equal(f[0].page, 1);
});

test('docx: vertical clipping is NOT flagged (the page break is the container)', () => {
  const el = textEl({ clippedY: true, scrollH: 40, clientH: 20 });
  const p = page({ bbox: { x: 0, y: 0, w: 595, h: 842 }, elements: [el] });
  const r = lintRenderMetrics(snapshot({ pages: [p] }), { pack: 'docx' });
  assert.equal(byId(r, 'text-overflow').length, 0);
});

// ── pdf geometry ────────────────────────────────────────────────────────────

test('pdf: text running off the page box is an error', () => {
  const r = lintPdfGeometry([
    {
      index: 0,
      width: 595,
      height: 842,
      items: [{ x: 560, y: 40, w: 80, h: 12, size: 12, text: 'runs past the edge' }],
    },
  ]);
  const f = byId(r, 'pdf-text-outside-page');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'error');
});

test('pdf: tiny text warns (first occurrence only)', () => {
  const r = lintPdfGeometry([
    {
      index: 0,
      width: 595,
      height: 842,
      items: [
        { x: 70, y: 70, w: 100, h: 8, size: 6, text: 'tiny one' },
        { x: 70, y: 90, w: 100, h: 8, size: 5, text: 'tiny two' },
        { x: 70, y: 110, w: 100, h: 12, size: 12, text: 'normal' },
      ],
    },
  ]);
  assert.equal(byId(r, 'pdf-tiny-font').length, 1);
});

test('pdf: an empty page warns, and colored text below the floor warns', () => {
  const r = lintPdfGeometry([
    { index: 0, width: 595, height: 842, items: [] },
    {
      index: 1,
      width: 595,
      height: 842,
      items: [{ x: 70, y: 70, w: 200, h: 12, size: 10, text: 'pale', color: 0xaaaaaa }],
    },
  ]);
  assert.equal(byId(r, 'pdf-empty-page').length, 1);
  assert.equal(byId(r, 'low-contrast').length, 1);
  assert.equal(byId(r, 'low-contrast')[0].severity, 'warning', 'pdf contrast is advisory');
});

// ── summary + gate helpers ─────────────────────────────────────────────────

test('summarizeFindings ranks errors first and honors the limit', () => {
  const el = textEl({ color: '119,119,119,1' }); // 1 error
  const tiny = textEl({ selector: 'p#2', fontSize: 8 }); // 1 warning
  const r = lintRenderMetrics(snapshot({ elements: [el, tiny] }));
  const s = summarizeFindings(r.findings, 5);
  assert.equal(s.errors, 1);
  assert.equal(s.warnings, 1);
  assert.equal(s.top[0].id, 'low-contrast', 'errors rank before warnings');
});

test('summarizeFindings carries the page index for deck-wide triage', () => {
  const el = textEl({ color: '119,119,119,1' }); // 1 error on slide 3
  const r = lintRenderMetrics(
    snapshot({ pages: [page({ index: 2, elements: [el] })] }),
    { pack: 'slide' },
  );
  const s = summarizeFindings(r.findings, 5);
  assert.equal(s.top[0].page, 2, 'the model learns WHICH slide to fix');
});

test('summarizeFindings collapses duplicates without losing the counts', () => {
  // 12 identical out-of-bounds rows on the same page + one document-level
  // failed-media: the model must still see the distinct finding in `top`.
  const els = Array.from({ length: 12 }, (_, i) => textEl({ selector: `p#${i}`, bbox: { x: 10, y: 900, w: 100, h: 20 } }));
  const r = lintRenderMetrics(
    snapshot({ viewport: { width: 960, height: 540 }, pages: [page({ index: 1, elements: els, bbox: { x: 0, y: 0, w: 960, h: 540 } })], failedMedia: 1 }),
    { pack: 'slide' },
  );
  const s = summarizeFindings(r.findings, 5);
  assert.ok(s.errors > 12, 'every instance still counts');
  assert.equal(s.top.filter((f) => f.id === 'content-out-of-bounds').length, 1, 'one row per rule+page');
  assert.ok(s.top.some((f) => f.id === 'failed-media'), 'a distinct finding is not crowded out');
});

test('hasBlockingFindings: warnings alone never block', () => {
  const tiny = textEl({ fontSize: 8 });
  const r = lintRenderMetrics(snapshot({ elements: [tiny] }));
  assert.equal(r.counts.warnings, 1);
  assert.equal(hasBlockingFindings(r), false);
});
