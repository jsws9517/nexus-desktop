import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

const {
  buildCollectorScript,
  collectorTemplateForTest,
  aHashFromRgba,
  aHashDistance,
  aHashSimilar,
  AHASH_SIMILAR_MAX,
  contentFingerprint,
  renderCacheKey,
  contrastRatio,
  relativeLuminance,
  parseRgba,
} = await import(pathToFileURL(join(dist, 'shared', 'render-metrics.js')));

// ── Collector script ───────────────────────────────────────────────────────

test('buildCollectorScript emits one self-contained IIFE expression', () => {
  const script = buildCollectorScript();
  assert.ok(script.startsWith('\n(function __NEXUS_COLLECT__(opts) {'));
  assert.match(script, /\)\(\{"pageSelector":"body","maxElementsPerPage":300\}\);$/);
  // The options are JSON-inlined, so a custom selector/viewport rides along.
  const custom = buildCollectorScript({ pageSelector: '.docx__page', maxElementsPerPage: 50, viewport: { width: 595, height: 842 } });
  assert.match(custom, /"pageSelector":"\.docx__page"/);
  assert.match(custom, /"viewport":\{"width":595,"height":842\}/);
  assert.match(custom, /"maxElementsPerPage":50/);
});

test('buildCollectorScript output is syntactically valid JS', () => {
  // `new Function` parses the body without executing it, so host identifiers
  // (document/window) never run — this is a pure syntax gate on the emitted
  // string. A broken template (unescaped backtick, stray host helper) dies
  // here instead of in the offscreen window at runtime.
  const script = buildCollectorScript({ viewport: { width: 100, height: 100 } });
  assert.doesNotThrow(() => new Function(script));
});

test('buildCollectorScript inlines a focus selector for the drill-down run', () => {
  const script = buildCollectorScript({ focusSelector: 'section[data-index="3"]' });
  // JSON.stringify escapes the inner quotes, so the emitted text is
  // "section[data-index=\"3\"]" — match the backslashes literally.
  assert.match(script, /"focusSelector":"section\[data-index=\\"3\\"\]/);
  // No focus → the option is omitted from the inlined JSON (JSON.stringify
  // drops undefined), so a plain run's options tail is unchanged. (The word
  // "focusSelector" still appears in the IIFE body itself — assert the tail.)
  assert.match(buildCollectorScript(), /\)\(\{"pageSelector":"body","maxElementsPerPage":300\}\);$/);
  // The emitted code still parses with a focus inlined.
  assert.doesNotThrow(() => new Function(script));
});

test('collector template carries the metrics contract fields', () => {
  const t = collectorTemplateForTest();
  for (const field of ['scrollW', 'clientW', 'clippedX', 'fontSize', 'effectiveBg', 'failedMedia', 'fontsReady', 'kind', 'textLength']) {
    assert.ok(t.includes(field), `missing ${field}`);
  }
});

test('collector counts a zero-area broken image before skipping it', () => {
  const t = collectorTemplateForTest();
  // A broken <img> has no intrinsic size, so the area guard must run AFTER
  // the media check or the QA gate never learns the image failed.
  const failAt = t.indexOf('failedMedia += 1');
  const areaAt = t.indexOf('rect.width === 0 && rect.height === 0');
  assert.ok(failAt >= 0 && areaAt >= 0);
  assert.ok(failAt < areaAt, 'media failure is counted before the zero-area skip');
});

// ── aHash ───────────────────────────────────────────────────────────────────

function solidImage(color, size = 8) {
  return new Uint8Array(size * size * 4).map((_, i) => (i % 4 < 3 ? color : 255));
}

test('aHashFromRgba: a solid frame is mean-invariant (all cells equal → all bits 1)', () => {
  assert.equal(aHashFromRgba(solidImage(0), 8, 8), 'ffffffffffffffff');
  assert.equal(aHashFromRgba(solidImage(255), 8, 8), 'ffffffffffffffff');
});

test('aHashFromRgba: left/right split sits 32 bits from a solid frame', () => {
  const lr = new Uint8Array(8 * 8 * 4);
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      const v = x < 4 ? 0 : 255;
      for (let c = 0; c < 3; c += 1) lr[(y * 8 + x) * 4 + c] = v;
      lr[(y * 8 + x) * 4 + 3] = 255;
    }
  }
  const h = aHashFromRgba(lr, 8, 8);
  assert.equal(aHashDistance(h, 'ffffffffffffffff'), 32);
  assert.equal(aHashDistance('ffffffffffffffff', '0000000000000000'), 64);
});

test('aHashFromRgba is scale-invariant (1× vs 2× capture of the same frame)', () => {
  // 8×8 checkerboard at 1×: each aHash cell is 1×1 px.
  const one = new Uint8Array(8 * 8 * 4);
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      const v = (x + y) % 2 === 0 ? 255 : 0;
      for (let c = 0; c < 3; c += 1) one[(y * 8 + x) * 4 + c] = v;
      one[(y * 8 + x) * 4 + 3] = 255;
    }
  }
  // Same frame at 2× (16×16, 2×2 px blocks).
  const two = new Uint8Array(16 * 16 * 4);
  for (let y = 0; y < 16; y += 1) {
    for (let x = 0; x < 16; x += 1) {
      const v = (Math.floor(x / 2) + Math.floor(y / 2)) % 2 === 0 ? 255 : 0;
      for (let c = 0; c < 3; c += 1) two[(y * 16 + x) * 4 + c] = v;
      two[(y * 16 + x) * 4 + 3] = 255;
    }
  }
  assert.equal(aHashFromRgba(one, 8, 8), aHashFromRgba(two, 16, 16));
});

test('aHashFromRgba rejects mismatched buffers', () => {
  assert.throws(() => aHashFromRgba(new Uint8Array(16), 8, 8));
  assert.throws(() => aHashFromRgba(new Uint8Array(256), 8, 0));
});

test('aHashSimilar uses the documented default threshold', () => {
  assert.equal(AHASH_SIMILAR_MAX, 8);
  // 'fffffffffffffffc' differs from all-ones in 2 cells → similar.
  assert.ok(aHashSimilar('ffffffffffffffff', 'fffffffffffffffc'));
  assert.ok(!aHashSimilar('ffffffffffffffff', '0000000000000000'));
});

// ── fingerprints + cache keys ───────────────────────────────────────────────

test('contentFingerprint is deterministic and distinct', () => {
  const a = contentFingerprint('hello render cache');
  assert.equal(a, contentFingerprint('hello render cache'));
  assert.notEqual(a, contentFingerprint('hello render cache!'));
  assert.match(a, /^[0-9a-f]{16}$/);
});

test('renderCacheKey changes with viewport / pack / content', () => {
  const base = { content: 'x'.repeat(10), viewport: { width: 1280, height: 720 }, rulesPack: 'page' };
  const k0 = renderCacheKey(base);
  assert.equal(k0, renderCacheKey({ ...base }));
  assert.notEqual(k0, renderCacheKey({ ...base, viewport: { width: 800, height: 600 } }));
  assert.notEqual(k0, renderCacheKey({ ...base, rulesPack: 'slide' }));
  assert.notEqual(k0, renderCacheKey({ ...base, content: 'y'.repeat(10) }));
  // mtime/size participation: an unchanged file keeps the key stable only
  // when the fingerprint inputs are identical.
  assert.notEqual(
    renderCacheKey({ ...base, mtime: 100, size: 5 }),
    renderCacheKey({ ...base, mtime: 200, size: 5 }),
  );
});

test('renderCacheKey changes with capture flag and fonts', () => {
  const base = { content: 'abc', viewport: { width: 960, height: 540 }, rulesPack: 'slide' };
  const k0 = renderCacheKey(base);
  // capture=false must differ from the default (capture=true).
  assert.notEqual(k0, renderCacheKey({ ...base, capture: false }));
  // Explicit capture=true equals the default (omitted).
  assert.equal(k0, renderCacheKey({ ...base, capture: true }), 'explicit true ≡ default');
  // Different font sets must produce different keys.
  const fonts = ['C:/fonts/Inter-Regular.woff2'];
  assert.notEqual(k0, renderCacheKey({ ...base, fonts }));
  assert.equal(
    renderCacheKey({ ...base, fonts }),
    renderCacheKey({ ...base, fonts: ['C:/fonts/Inter-Regular.woff2'] }),
    'same fonts → same key',
  );
  assert.notEqual(
    renderCacheKey({ ...base, fonts: ['C:/fonts/A.woff2'] }),
    renderCacheKey({ ...base, fonts: ['C:/fonts/B.woff2'] }),
    'different fonts → different keys',
  );
});

test('renderCacheKey changes with the focus selector (drill-down isolation)', () => {
  const base = { content: 'abc', viewport: { width: 960, height: 540 }, rulesPack: 'slide' };
  const k0 = renderCacheKey(base);
  // A focus run must never hit the full-document cache entry, and vice versa.
  assert.notEqual(k0, renderCacheKey({ ...base, focus: 'section[data-index="3"]' }));
  assert.notEqual(
    renderCacheKey({ ...base, focus: 'section[data-index="3"]' }),
    renderCacheKey({ ...base, focus: 'section[data-index="4"]' }),
  );
  // Explicit empty focus ≡ omitted.
  assert.equal(k0, renderCacheKey({ ...base, focus: '' }));
});

// ── color math ──────────────────────────────────────────────────────────────

test('parseRgba handles collector quadruples and css strings', () => {
  assert.deepEqual(parseRgba('12,34,56,0.5'), [12, 34, 56, 0.5]);
  assert.deepEqual(parseRgba('rgba(0, 0, 0, 0)'), [0, 0, 0, 0]);
  assert.equal(parseRgba(''), null);
  assert.equal(parseRgba('garbage'), null);
});

test('contrastRatio: black/white = 21, white/white = 1', () => {
  assert.equal(contrastRatio([0, 0, 0, 1], [255, 255, 255, 1]), 21);
  assert.equal(contrastRatio([255, 255, 255, 1], [255, 255, 255, 1]), 1);
});

test('contrastRatio: #777 on white ≈ 4.48 (the classic 4.5 border case)', () => {
  const r = contrastRatio([119, 119, 119, 1], [255, 255, 255, 1]);
  assert.ok(r > 4.4 && r < 4.6, `expected ~4.48, got ${r}`);
});

test('relativeLuminance bounds', () => {
  assert.equal(relativeLuminance([0, 0, 0]), 0);
  assert.equal(relativeLuminance([255, 255, 255]), 1);
  assert.ok(relativeLuminance([128, 128, 128]) > 0.2 && relativeLuminance([128, 128, 128]) < 0.25);
});
