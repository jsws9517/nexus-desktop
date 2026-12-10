import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

// Sandbox home + a seeded trimmed pdfjs subset so the offline (vendored) pdf-qa
// path is exercised without touching the real ~/.nexus — mirrors
// test/pdf-qa.test.mjs. These env overrides must be set BEFORE the module
// computes its path consts.
const home = mkdtempSync(join(tmpdir(), 'nativepkgs-home-'));
const staticDir = mkdtempSync(join(tmpdir(), 'nativepkgs-static-'));
mkdirSync(join(staticDir, 'build'), { recursive: true });
writeFileSync(join(staticDir, 'build/pdf.min.mjs'), 'export const getDocument = () => ({});');
writeFileSync(join(staticDir, 'build/pdf.worker.min.mjs'), '// worker');
mkdirSync(join(staticDir, 'cmaps'), { recursive: true });
writeFileSync(join(staticDir, 'cmaps/Adobe-GB1-0.json'), '{}');
mkdirSync(join(staticDir, 'standard_fonts'), { recursive: true });
writeFileSync(join(staticDir, 'standard_fonts/basefont.json'), '{}');

process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.NEXUS_PDFQA_STATIC = staticDir;

// Seed the two shared CATALOG extractor packages as if core had npm-installed
// them, so `listNativePackages()` reports them installed without hitting npm.
const extractors = join(home, '.nexus', 'native', 'extractors');
mkdirSync(join(extractors, 'doc-extract'), { recursive: true });
writeFileSync(join(extractors, 'doc-extract', 'index.mjs'), 'export default {};\n');
mkdirSync(join(extractors, 'office-write'), { recursive: true });
writeFileSync(join(extractors, 'office-write', 'index.mjs'), 'export default {};\n');

const { listNativePackages, installNativePackage, NATIVE_PACKAGE_NAMES } =
  await import(pathToFileURL(join(dist, 'main/native-packages.js')));

test('the catalogue is exactly the three deployable capabilities', () => {
  assert.deepEqual(NATIVE_PACKAGE_NAMES, ['doc-extract', 'office-write', 'pdf-qa']);
});

test('listNativePackages reports every package with live status', () => {
  const list = listNativePackages();
  assert.equal(list.length, 3);
  const byName = Object.fromEntries(list.map((p) => [p.name, p]));
  assert.equal(byName['doc-extract'].kind, 'extractor');
  assert.equal(byName['office-write'].kind, 'plugin');
  assert.equal(byName['pdf-qa'].kind, 'desktop');
  // all three are installable in-app (the whole point of this surface)
  for (const p of list) assert.equal(p.installable, true);
  // the two seeded shared packages are detected as installed
  assert.equal(byName['doc-extract'].installed, true);
  assert.equal(byName['office-write'].installed, true);
  // pdf-qa is not installed yet (no side effect from listing)
  assert.equal(byName['pdf-qa'].installed, false);
});

test('pdf-qa is installable offline via the generic interface', async () => {
  const res = await installNativePackage('pdf-qa');
  assert.equal(res.ok, true);
  assert.match(res.message ?? '', /pdf-qa installed via vendored/);
  // and the list now reflects it
  const byName = Object.fromEntries(listNativePackages().map((p) => [p.name, p]));
  assert.equal(byName['pdf-qa'].installed, true);
  assert.equal(byName['pdf-qa'].source, 'vendored');
});

test('the generic install is idempotent for pdf-qa', async () => {
  const res = await installNativePackage('pdf-qa');
  assert.equal(res.ok, true);
  assert.equal(existsSync(join(home, '.nexus', 'native', 'desktop', 'index.mjs')), true);
});

test('unknown package names are rejected (no core-delegation leak)', async () => {
  const res = await installNativePackage('not-a-package');
  assert.equal(res.ok, false);
  assert.match(res.error ?? '', /Not a desktop-installable package/);
});
