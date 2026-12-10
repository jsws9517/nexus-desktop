/**
 * PDF visual QA — the `pdf-qa` native package.
 *
 * A plugin-style mount at `~/.nexus/native/desktop/` — a desktop-only
 * namespace, distinct from the CLI/agent `native/extractors/` dir, so the
 * extractor scan never sees it. It is desktop-owned (no nexus-coder CATALOG
 * bump, no CLI), so it can be installed from the GUI ("Settings → Native
 * Packages") by users who never touch the coder CLI.
 *
 * The package is a THIN pdfjs driver: its `index.mjs` runs pdfjs and returns
 * native per-page text items (transform matrix + text-space size + string).
 * The matrix → user-space math lives in src/shared/pdf-geometry.ts (pure,
 * unit-tested), and the acceptance contract is `lintPdfGeometry` in
 * src/shared/design-lint.ts. So installing the package is the only moving part.
 *
 * Install strategies (offline-first, chosen at click-time):
 *   1. VENDOR  — copy the trimmed pdfjs subset shipped in the app's
 *      `dist/static/pdfjs/` into the package's `vendor/pdfjs/`. No npm,
 *      works offline, deterministic. (Default.)
 *   2. NPM     — fallback when the vendored subset is absent: `npm install
 *      pdfjs-dist` into the package dir (office-write model).
 */
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { logger } from '../shared/logger.js';

// ── package layout ─────────────────────────────────────────────────────────

function nativeDesktopDir(): string {
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  return join(home, '.nexus', 'native', 'desktop');
}

// The pdf-qa package lives at ~/.nexus/native/desktop/ — this directory IS the
// package (index.mjs + vendor/pdfjs/ directly inside it). It is a desktop-only
// namespace, deliberately NOT under native/extractors/ so the CLI/agent
// extractor scan never discovers it.
export const PDFQA_PKG_DIR = nativeDesktopDir();
export const PDFQA_ENTRY = join(PDFQA_PKG_DIR, 'index.mjs');

const PDFJS_VERSION = '6.5.438';
/**
 * App-shipped trimmed subset that the offline install copies from.
 * Overridable via NEXUS_PDFQA_STATIC for tests.
 */
function appStaticPdfJs(): string {
  if (process.env.NEXUS_PDFQA_STATIC) return process.env.NEXUS_PDFQA_STATIC;
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'static', 'pdfjs');
}

export interface PdfQaStatus {
  installed: boolean;
  /** How pdfjs was provisioned, once installed: 'vendored' | 'npm' | unknown. */
  source?: 'vendored' | 'npm';
  version?: string;
}

/** Filesystem truth: is the adapter entry present (same contract as office-write)? */
export function isPdfQaInstalled(): boolean {
  return existsSync(PDFQA_ENTRY);
}

export function pdfQaStatus(): PdfQaStatus {
  if (!isPdfQaInstalled()) return { installed: false };
  let source: 'vendored' | 'npm' | undefined;
  if (existsSync(join(PDFQA_PKG_DIR, 'vendor', 'pdfjs', 'build', 'pdf.min.mjs'))) source = 'vendored';
  else if (existsSync(join(PDFQA_PKG_DIR, 'node_modules', 'pdfjs-dist', 'build', 'pdf.min.mjs'))) source = 'npm';
  return { installed: true, source };
}

/**
 * Pure install-source decision: the offline (vendored) copy wins whenever the
 * app-shipped subset is present, else fall back to an npm install.
 */
export function resolvePdfQaSource(staticDir: string): 'vendored' | 'npm' {
  return existsSync(join(staticDir, 'build', 'pdf.min.mjs')) ? 'vendored' : 'npm';
}

/**
 * Install the pdf-qa package. Idempotent: re-installs refresh the entry and
 * the pdfjs provision. Offline-first (vendored subset) with an npm fallback.
 */
export async function installPdfQa(): Promise<{ ok: boolean; source: 'vendored' | 'npm'; error?: string }> {
  try {
    mkdirSync(PDFQA_PKG_DIR, { recursive: true });
    const staticDir = appStaticPdfJs();
    const source = resolvePdfQaSource(staticDir);
    if (source === 'vendored') {
      // Mirror the app subset into vendor/pdfjs/ (Electron's patched fs reads the
      // asar path in a packaged app; in dev it is a real directory).
      const dest = join(PDFQA_PKG_DIR, 'vendor', 'pdfjs');
      rmSync(dest, { recursive: true, force: true });
      cpSync(staticDir, dest, { recursive: true });
    } else {
      const pkg = join(PDFQA_PKG_DIR, 'package.json');
      writeFileSync(
        pkg,
        JSON.stringify({
          name: 'nexus-pdf-qa',
          version: '1.0.0',
          private: true,
          type: 'module',
          dependencies: { 'pdfjs-dist': PDFJS_VERSION },
        }, null, 2),
        'utf-8',
      );
      execFileSync('npm', ['install', '--ignore-scripts', '--loglevel', 'error'], {
        cwd: PDFQA_PKG_DIR, stdio: 'pipe', timeout: 300000, env: process.env,
      });
    }
    writeFileSync(PDFQA_ENTRY, buildPdfQaAdapter(), 'utf-8');
    logger.info(`[pdf-qa] installed via ${source}`);
    return { ok: true, source };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logger.warn(`[pdf-qa] install failed: ${msg}`);
    return { ok: false, source: 'npm', error: msg };
  }
}

// ── lazy adapter loader ────────────────────────────────────────────────────

export interface PdfQaModule {
  extractPdfRaw(pdfPath: string, opts?: { maxPages?: number }): Promise<import('../shared/pdf-geometry.js').RawPdfjsPage[]>;
}

let pdfQaPromise: Promise<PdfQaModule> | null = null;
export async function loadPdfQa(): Promise<PdfQaModule> {
  if (!isPdfQaInstalled()) {
    throw new Error('pdf-qa package is not installed; call installPdfQa() first');
  }
  if (!pdfQaPromise) {
    pdfQaPromise = import(pathToFileURL(PDFQA_ENTRY).href).then((m) => (m.default ?? m) as PdfQaModule);
  }
  return pdfQaPromise;
}

// ── the thin pdfjs driver (written into ~/.nexus at install time) ─────────

/**
 * Builds the `index.mjs` source. It resolves pdfjs from `vendor/pdfjs/`
 * (offline install) or `node_modules/pdfjs-dist/` (npm install), drives the
 * text layer, and returns NATIVE items — the geometry math stays in the
 * desktop (src/shared/pdf-geometry.ts). Self-contained: no cross-package
 * imports, so the installed package is fully standalone.
 */
export function buildPdfQaAdapter(): string {
  return `import { readFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = new URL('.', import.meta.url);
// vendor/pdfjs/ (offline) wins over node_modules/pdfjs-dist/ (npm install).
// This is a cheap fs probe; it must NOT load pdfjs. The module body stays
// side-effect-free so the desktop's lazy loadPdfQa() (run only on the .pdf
// inspect path) never pulls pdfjs in at import time — keeping app startup ~0
// and avoiding pdfjs for all non-PDF work.
const base = [
  new URL('vendor/pdfjs/', here),
  new URL('node_modules/pdfjs-dist/', here),
].find((u) => existsSync(new URL(u.href + 'build/pdf.min.mjs')));

// pdfjs is loaded lazily, only when extractPdfRaw is actually called — which
// happens solely from the desktop's render_inspect .pdf path, never from the
// extractor scan.
let pdfjsMod;
async function loadPdfjs() {
  if (pdfjsMod) return pdfjsMod;
  if (!base) {
    throw new Error('pdf-qa: pdfjs not provisioned (missing vendor/pdfjs and node_modules/pdfjs-dist)');
  }
  pdfjsMod = await import(new URL('build/pdf.min.mjs', base).href);
  if (pdfjsMod.GlobalWorkerOptions) {
    pdfjsMod.GlobalWorkerOptions.workerSrc = new URL('build/pdf.worker.min.mjs', base).href;
  }
  return pdfjsMod;
}

/**
 * Drive pdfjs's text layer and return native per-page items.
 * Returns: { index, width, height, items: [{ str, transform, width, height, hasEOL }] }
 */
export async function extractPdfRaw(pdfPath, opts = {}) {
  const pdfjs = await loadPdfjs();
  if (pdfjs.setVerbosityLevel) pdfjs.setVerbosityLevel(0); // ERRORS only: keep the main log clean
  const maxPages = opts && opts.maxPages ? Number(opts.maxPages) : 80;
  // pdfjs in Node rejects a Buffer (shared-pool ArrayBuffer); pass a plain
  // Uint8Array sized exactly to the bytes.
  const data = new Uint8Array(readFileSync(pdfPath));
  // .destroy() lives on the LOADING TASK, not the document proxy (pdfjs v4+).
  const task = pdfjs.getDocument({
    data,
    cMapUrl: new URL('cmaps/', base).href,
    cMapPacked: true,
    standardFontDataUrl: new URL('standard_fonts/', base).href,
    isEvalSupported: false,
  });
  const doc = await task.promise;
  const out = [];
  const n = Math.min(doc.numPages, maxPages);
  for (let i = 1; i <= n; i += 1) {
    const page = await doc.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const items = (content.items || []).map((it) => ({
      str: it.str ?? '',
      transform: it.transform || [1, 0, 0, 1, 0, 0],
      width: it.width ?? 0,
      height: it.height ?? 0,
      hasEOL: !!it.hasEOL,
    }));
    out.push({ index: i - 1, width: vp.width, height: vp.height, items });
    page.cleanup();
  }
  await task.destroy();
  return out;
}

export const meta = { version: '1.0.0', file: fileURLToPath(import.meta.url) };
`;
}
