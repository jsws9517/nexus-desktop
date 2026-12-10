import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

// Point the installer at throwaway home + a seeded trimmed pdfjs subset so the
// offline (vendored) path is exercised without touching the real ~/.nexus.
const home = mkdtempSync(join(tmpdir(), 'pdfqa-home-'));
const staticDir = mkdtempSync(join(tmpdir(), 'pdfqa-static-'));
mkdirSync(join(staticDir, 'build'), { recursive: true });
writeFileSync(join(staticDir, 'build/pdf.min.mjs'), 'export const getDocument = () => ({});');
writeFileSync(join(staticDir, 'build/pdf.worker.min.mjs'), '// worker');
mkdirSync(join(staticDir, 'cmaps'), { recursive: true });
writeFileSync(join(staticDir, 'cmaps/Adobe-GB1-0.json'), '{}');
mkdirSync(join(staticDir, 'standard_fonts'), { recursive: true });
writeFileSync(join(staticDir, 'standard_fonts/basefont.json'), '{}');

// These env overrides must be set BEFORE the module computes its path consts.
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.NEXUS_PDFQA_STATIC = staticDir;

const {
  isPdfQaInstalled,
  pdfQaStatus,
  installPdfQa,
  buildPdfQaAdapter,
  resolvePdfQaSource,
  PDFQA_PKG_DIR,
  PDFQA_ENTRY,
} = await import(pathToFileURL(join(dist, 'main/pdf-qa.js')));

test('not installed by default', () => {
  assert.equal(isPdfQaInstalled(), false);
  assert.deepEqual(pdfQaStatus(), { installed: false });
});

test('source decision is pure: vendored subset present → vendored, else npm', () => {
  assert.equal(resolvePdfQaSource(staticDir), 'vendored');
  assert.equal(resolvePdfQaSource(join(tmpdir(), 'no-such-static-dir')), 'npm');
});

test('adapter template is a self-contained pdfjs driver', () => {
  const src = buildPdfQaAdapter();
  assert.match(src, /export async function extractPdfRaw/);
  assert.match(src, /GlobalWorkerOptions/);
  assert.match(src, /cMapUrl/);
  assert.match(src, /vendor\/pdfjs\//);
  assert.match(src, /node_modules\/pdfjs-dist\//);
  // native items only — the geometry math is NOT in the adapter
  assert.doesNotMatch(src, /pdfjsPagesToGeometry/);
  // pdfjs is loaded lazily: the module body must stay side-effect-free so the
  // desktop's lazy loadPdfQa() never pulls pdfjs in at import time (keeps app
  // startup ~0). The package lives at ~/.nexus/native/desktop/ (NOT the RAG
  // native/extractors/ dir), so the worker extractor scan can't see it.
  assert.match(src, /async function loadPdfjs/);
  assert.doesNotMatch(src, /^const pdfjs = await import/m);
  assert.doesNotMatch(src, /^if \(!base\)/m);
  // Node/Electron-main correctness (verified by the pdf-qa probe):
  assert.match(src, /new Uint8Array\(readFileSync/); // Buffer → Uint8Array (pdfjs rejects Buffer)
  assert.match(src, /task\.destroy\(\)/);            // .destroy() lives on the loading task
  assert.doesNotMatch(src, /doc\.destroy\(\)/);      // never the (v4+) document proxy
});

test('installPdfQa copies the vendored subset and writes the entry', async () => {
  const res = await installPdfQa();
  assert.deepEqual({ ok: res.ok, source: res.source }, { ok: true, source: 'vendored' });
  assert.equal(isPdfQaInstalled(), true);
  assert.equal(pdfQaStatus().installed, true);
  assert.equal(pdfQaStatus().source, 'vendored');
  // the trimmed subset was copied in place
  assert.equal(existsSync(join(PDFQA_PKG_DIR, 'vendor/pdfjs/build/pdf.min.mjs')), true);
  assert.equal(existsSync(join(PDFQA_PKG_DIR, 'vendor/pdfjs/cmaps/Adobe-GB1-0.json')), true);
  // the entry is the adapter
  assert.match(readFileSync(PDFQA_ENTRY, 'utf-8'), /extractPdfRaw/);
  // idempotent re-install
  const again = await installPdfQa();
  assert.equal(again.ok, true);
  assert.equal(isPdfQaInstalled(), true);
});
