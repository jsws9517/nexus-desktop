import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

const { pdfjsPagesToGeometry, normalizePdfjsItem, pdfjsFontScale } =
  await import(pathToFileURL(join(dist, 'shared', 'pdf-geometry.js')));
const { lintPdfGeometry } = await import(pathToFileURL(join(dist, 'shared', 'design-lint.js')));

function byId(r, id) {
  return r.findings.filter((f) => f.id === id);
}

// ── pure normalization ──────────────────────────────────────────────────────

test('pdfjsFontScale: upright text, rotated text, and degenerate', () => {
  assert.equal(pdfjsFontScale({ str: '', transform: [16, 0, 0, 16, 0, 0], width: 1, height: 1 }), 16);
  // 45° rotation: [cos, sin, -sin, cos] * s  → both basis vectors are s*1
  assert.ok(Math.abs(pdfjsFontScale({ str: '', transform: [8, 8, -8, 8, 0, 0], width: 1, height: 1 }) - 8 * Math.SQRT2) < 1e-9);
  assert.equal(pdfjsFontScale({ str: '', transform: [], width: 1, height: 1 }), 1); // no transform → 1
});

test('normalizePdfjsItem flips the bottom-up baseline to a top-down origin', () => {
  // Upright 16pt at bottom-up (x=60, baselineY=700). pdfjs reports width/height
  // in PAGE (device) pt, not text space: a 16pt item is ~16pt tall, ~90pt wide.
  // The font scale is NOT re-applied (that would inflate the box ~16×).
  const it = normalizePdfjsItem(842, {
    str: 'hello', transform: [16, 0, 0, 16, 60, 700], width: 90, height: 16,
  });
  assert.equal(it.x, 60);
  assert.equal(it.size, 16);
  assert.equal(it.w, 90); // device pt, used directly
  assert.equal(it.h, 16); // device pt, used directly
  assert.equal(it.y, 842 - 700 - 16); // top-left, top-down
});

test('pdfjsPagesToGeometry drops empty/whitespace items', () => {
  const geo = pdfjsPagesToGeometry([
    {
      index: 0, width: 595, height: 842,
      items: [
        { str: '  ', transform: [12, 0, 0, 12, 10, 800], width: 1, height: 1 }, // whitespace → dropped
        { str: 'real', transform: [16, 0, 0, 16, 10, 800], width: 2, height: 1 }, // kept
      ],
    },
  ]);
  assert.equal(geo.length, 1);
  assert.equal(geo[0].items.length, 1);
  assert.equal(geo[0].items[0].text, 'real');
});

// ── end-to-end through lintPdfGeometry ─────────────────────────────────────

test('a bottom-off-page item is an error on that page', () => {
  const r = lintPdfGeometry(pdfjsPagesToGeometry([
    {
      index: 0, width: 595, height: 842,
      items: [
        { str: 'runs off the bottom', transform: [12, 0, 0, 12, 30, -20], width: 4, height: 1 },
      ],
    },
  ]));
  const f = byId(r, 'pdf-text-outside-page');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'error');
  assert.equal(f[0].page, 0);
});

test('tiny text (below the 8pt floor) is a warning, once per page', () => {
  const r = lintPdfGeometry(pdfjsPagesToGeometry([
    {
      index: 1, width: 595, height: 842,
      items: [
        { str: 'tiny footnote a', transform: [6, 0, 0, 6, 40, 700], width: 6, height: 1 },
        { str: 'tiny footnote b', transform: [6, 0, 0, 6, 40, 680], width: 6, height: 1 },
      ],
    },
  ]));
  const f = byId(r, 'pdf-tiny-font');
  assert.equal(f.length, 1); // capped to the first occurrence
  assert.equal(f[0].page, 1);
  assert.equal(f[0].severity, 'warning');
});

test('an all-empty page is a warning, not an error', () => {
  const r = lintPdfGeometry(pdfjsPagesToGeometry([
    { index: 2, width: 595, height: 842, items: [{ str: '', transform: [12, 0, 0, 12, 0, 0], width: 0, height: 0 }] },
  ]));
  assert.equal(byId(r, 'pdf-empty-page').length, 1);
  assert.equal(byId(r, 'pdf-empty-page')[0].page, 2);
  assert.equal(byId(r, 'pdf-empty-page')[0].severity, 'warning');
});

test('a clean page (within box, readable size) produces no findings', () => {
  const r = lintPdfGeometry(pdfjsPagesToGeometry([
    {
      index: 0, width: 595, height: 842,
      items: [{ str: 'a tidy line', transform: [14, 0, 0, 14, 80, 700], width: 8, height: 1 }],
    },
  ]));
  assert.equal(r.findings.length, 0, JSON.stringify(r.findings));
});
