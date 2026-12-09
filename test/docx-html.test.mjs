/**
 * docx paged-preview builder — the deterministic HTML that render_inspect
 * measures for .docx files.
 *
 * Pure string build (no Electron/DOM), runs under node --test against dist/.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

const { DOCX_PAGE_SELECTOR, docxPreviewHtml } = await import(
  pathToFileURL(join(dist, 'shared', 'docx-html.js'))
);
const { DOCX_DEFAULT_PAGE } = await import(
  pathToFileURL(join(dist, 'shared', 'preview-docs.js'))
);

test('DOCX_PAGE_SELECTOR targets the per-page element', () => {
  assert.equal(DOCX_PAGE_SELECTOR, '.docx__page');
});

test('docxPreviewHtml builds a standalone paged document with default Letter geometry', () => {
  const out = docxPreviewHtml([
    { type: 'heading', level: 1, text: 'Title' },
    { type: 'paragraph', text: 'Hello & <world>' },
  ], { title: 'My Doc' });

  assert.equal(out.pages, 1);
  assert.equal(out.width, DOCX_DEFAULT_PAGE.width);
  assert.equal(out.height, DOCX_DEFAULT_PAGE.height);
  assert.equal(out.pageHtml.length, 1);
  assert.match(out.html, /^<!DOCTYPE html>/);
  assert.match(out.html, /<title>My Doc<\/title>/);
  assert.match(out.html, /class="docx__page"/);
  assert.match(out.html, /data-docx-page="1"/);
  assert.match(out.html, /<h1 data-docx-level="1">Title<\/h1>/);
  // user text is escaped
  assert.match(out.html, /Hello &amp; &lt;world&gt;/);
  // geometry is inlined on the page div
  assert.match(out.html, new RegExp(`width:${DOCX_DEFAULT_PAGE.width}px`));
  assert.match(out.html, new RegExp(`height:${DOCX_DEFAULT_PAGE.height}px`));
  assert.doesNotMatch(out.html, /min-height:/);
  assert.match(out.html, new RegExp(`padding:${DOCX_DEFAULT_PAGE.marginTop}px ${DOCX_DEFAULT_PAGE.marginRight}px ${DOCX_DEFAULT_PAGE.marginBottom}px ${DOCX_DEFAULT_PAGE.marginLeft}px`));
});

test('docxPreviewHtml honors explicit startPage breaks and keeps a leading break from creating an empty page', () => {
  const out = docxPreviewHtml([
    { type: 'paragraph', text: 'P1', startPage: true }, // first page already empty -> no leading blank
    { type: 'paragraph', text: 'P1b' },
    { type: 'paragraph', text: 'P2', startPage: true },
    { type: 'heading', level: 2, text: 'H2' },
    { type: 'paragraph', text: 'P3', startPage: true },
  ]);

  assert.equal(out.pages, 3);
  assert.equal(out.pageHtml[0], '<p>P1</p>\n<p>P1b</p>');
  assert.match(out.pageHtml[1], /^<p>P2<\/p>/);
  assert.match(out.pageHtml[1], /<h2 data-docx-level="2">H2<\/h2>/);
  assert.equal(out.pageHtml[2], '<p>P3</p>');
  assert.equal((out.html.match(/class="docx__page"/g) || []).length, 3);
});

test('docxPreviewHtml renders tables and uses custom sectPr page geometry', () => {
  const page = { width: 794, height: 1123, marginTop: 72, marginRight: 90, marginBottom: 72, marginLeft: 90 };
  const out = docxPreviewHtml([
    { type: 'table', rows: [['A', 'B'], ['1', '2']] },
  ], { page, title: 'Tbl' });

  assert.equal(out.width, 794);
  assert.equal(out.height, 1123);
  assert.match(out.html, /<table data-docx-table>/);
  assert.match(out.html, /<th>A<\/th><th>B<\/th>/);
  assert.match(out.html, /<td>1<\/td><td>2<\/td>/);
  assert.match(out.html, /padding:72px 90px 72px 90px/);
});

test('docxPreviewHtml emits one page for empty content (stable container)', () => {
  const out = docxPreviewHtml([]);
  assert.equal(out.pages, 1);
  assert.deepEqual(out.pageHtml, ['']);
  assert.match(out.html, /data-docx-page="1"/);
});
