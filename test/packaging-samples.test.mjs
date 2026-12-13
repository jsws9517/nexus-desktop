/**
 * Packaging guard: the nexus-coder sample files must survive the desktop asar.
 *
 * Regression history (the incident this test exists for):
 *   - 4306b7c (2026-10-29, v0.3.0) added generic example-directory negation
 *     globs (the "!"-prefixed example/examples patterns) to build.files to
 *     slim the asar under Gitee's 100 MiB attachment limit. Harmless at the
 *     time: core did not ship examples yet.
 *   - nexus-coder 1.2.10 (the first version with the service-launcher samples
 *     in `dist/examples/services/`) was pinned by 208712c for v0.4.5-beta.2
 *     (2026-12-07). From that release on, every desktop build silently
 *     dropped the samples while the CLI's npm package (no such filter) kept
 *     them — so the config-web wizard, `nexus services sample` and the vision
 *     install wizard reported "sample file missing" in the desktop app only.
 *   - Fix (8b36100): re-include the core's examples tree with a whitelist
 *     line appended at the end of build.files — electron-builder's
 *     fileMatcher applies the LAST matching pattern, so the whitelist must
 *     trail every negation that could swallow the tree.
 *
 * What is asserted:
 *   1. the whitelist exists in build.files and still matches the sample paths;
 *   2. every negation that matches a sample path precedes the whitelist
 *      (re-introducing one after it silently re-breaks the packaging);
 *   3. the source of truth is intact on disk: core's package.json ships
 *      `dist/examples/` and the three sample files exist;
 *   4. the runtime contract: core's services/samples.js can read all three
 *      samples from this tree;
 *   5. when a local build exists, the app.asar actually contains the samples
 *      (the check that would have caught 0.4.5-beta.2…0.4.6-beta.2).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { minimatch } from 'minimatch';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

const files = pkg.build?.files ?? [];
const WHITELIST = 'node_modules/nexus-coder/dist/examples/**/*';

/** The exact files core's samples.js reads at runtime (its SAMPLE_FILES map). */
const SAMPLE_PATHS = [
  'node_modules/nexus-coder/dist/examples/services/launcher-example.sh',
  'node_modules/nexus-coder/dist/examples/services/launcher-example.bat',
  'node_modules/nexus-coder/dist/examples/services/docker-example.md',
];

test('build.files carries the core-examples whitelist', () => {
  const wl = files.indexOf(WHITELIST);
  assert.ok(wl >= 0, `build.files must contain "${WHITELIST}"`);
  for (const p of SAMPLE_PATHS) {
    assert.ok(
      minimatch(p, WHITELIST),
      `whitelist no longer matches ${p} — rename the filter if the core tree moved`,
    );
  }
});

test('no negation that swallows the samples trails the whitelist', () => {
  const wl = files.indexOf(WHITELIST);
  assert.ok(wl >= 0, 'whitelist missing (previous test)');
  const threats = [];
  for (let i = wl + 1; i < files.length; i++) {
    const pat = files[i];
    if (!pat.startsWith('!')) continue;
    const glob = pat.slice(1);
    if (SAMPLE_PATHS.some((p) => minimatch(p, glob))) {
      threats.push(pat);
    }
  }
  assert.deepEqual(
    threats,
    [],
    `these negations come after the whitelist and re-exclude the samples (fileMatcher is last-match-wins): ${threats.join(', ')}`,
  );
});

test('the on-disk source of truth is intact', () => {
  const corePkgPath = join(root, 'node_modules', 'nexus-coder', 'package.json');
  assert.ok(existsSync(corePkgPath), 'run npm install first');
  const corePkg = JSON.parse(readFileSync(corePkgPath, 'utf8'));
  assert.ok(
    (corePkg.files ?? []).some((f) => f.startsWith('dist/examples')),
    'nexus-coder no longer ships dist/examples/ in its npm package — the whitelist has nothing to save',
  );
  for (const p of SAMPLE_PATHS) {
    assert.ok(
      existsSync(join(root, ...p.split('/'))),
      `missing sample on disk: ${p} (sync:core may have produced a core build without it)`,
    );
  }
});

test('core samples.js can read every sample kind from this tree', async () => {
  const mod = await import(
    pathToFileURL(join(root, 'node_modules', 'nexus-coder', 'dist', 'src', 'services', 'samples.js'))
  );
  for (const kind of mod.SERVICE_SAMPLE_KINDS) {
    const body = mod.readServiceSample(kind);
    assert.ok(
      typeof body === 'string' && body.trim().length > 0,
      `readServiceSample('${kind}') returned empty — samples.js resolved a path outside the packaged tree`,
    );
  }
  // The platform default is what the wizard shows; on Windows that is .bat.
  assert.ok(mod.SERVICE_SAMPLE_KINDS.includes(mod.defaultServiceSampleKind('win32')));
});

test('the local app.asar (if built) still contains the samples', async (t) => {
  const asarPath = join(root, 'release', 'win-unpacked', 'resources', 'app.asar');
  if (!existsSync(asarPath)) {
    t.skip('no local build yet (run npm run dist:win)');
    return;
  }
  const asarMod = await import('@electron/asar');
  const asar = asarMod.default ?? asarMod;
  // listPackage yields platform-separated relative paths with a leading
  // separator ("\node_modules\..." on win, "/node_modules/..." elsewhere).
  const listing = asar.listPackage(asarPath).map((p) => p.replace(/^[/\\]+/, '').replace(/\\/g, '/'));
  const missing = SAMPLE_PATHS.filter((p) => !listing.includes(p));
  assert.deepEqual(
    missing,
    [],
    `app.asar is missing: ${missing.join(', ')} — rebuild after touching build.files, or the whitelist regressed`,
  );
});
