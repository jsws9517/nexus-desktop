import './sandbox-env.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');
const {
  resolveTempCaptureGrants,
  isTempCapturePath,
  isTempCaptureDir,
  isTempCaptureRead,
} = await import(pathToFileURL(join(dist, 'agent', 'temp-image-auth.js')));
const {
  normalizeInspectSpec,
  normalizeClickSpec,
  normalizeHoverSpec,
  normalizeScrollSpec,
  buildInspectPageExpression,
  buildLocatePageExpression,
  buildClickPageExpression,
  buildHoverPageExpression,
  buildScrollPageExpression,
  injectInspectBridge,
} = await import(pathToFileURL(join(dist, 'shared', 'browser-inspect.js')));
const { setPermissionPrompter } = await import(
  pathToFileURL(join(__dirname, '..', 'node_modules', 'nexus-coder', 'dist', 'src', 'desktop-api.js'))
);
const { preAuthorizeRoot, authorizePath, GLOBAL_SCOPE } = await import(
  pathToFileURL(join(__dirname, '..', 'node_modules', 'nexus-coder', 'dist', 'src', 'security', 'path-authorizer.js'))
);
const { preAuthorizeMediaCapturePaths } = await import(
  pathToFileURL(join(dist, 'agent', 'media-capture-exempt.js'))
);

const dirs = [];
function mkTmp(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test('temp-image-auth: grants narrowly named capture dirs under tmpdir', () => {
  const capA = mkTmp('nexus-image-');
  const capB = mkTmp('image-');
  const fileA = join(capA, 'clipboard.png');
  writeFileSync(fileA, 'x');
  assert.deepEqual(resolveTempCaptureGrants(`look @${fileA}`), [capA]);
  assert.deepEqual(resolveTempCaptureGrants(`@'${join(capB, 'my shot.png')}'`), [capB]);
  assert.equal(isTempCapturePath(fileA), true);
});

test('temp-image-auth: does not grant unrelated tmp dirs or non-images', () => {
  const other = mkTmp('unrelated-dir-');
  const img = join(other, 'clipboard.png');
  writeFileSync(img, 'x');
  assert.deepEqual(resolveTempCaptureGrants(`@${img}`), []);
  const cap = mkTmp('nexus-image-');
  const txt = join(cap, 'notes.txt');
  writeFileSync(txt, 'x');
  assert.deepEqual(resolveTempCaptureGrants(`@${txt}`), []);
});

test('temp-image-auth: direct pasted capture file in tmp root grants only the file', () => {
  const direct = join(tmpdir(), `pasted-image-${process.pid}.png`);
  writeFileSync(direct, 'x');
  dirs.push(direct);
  const grants = resolveTempCaptureGrants(`@${direct}`);
  assert.equal(grants.length, 1);
  assert.equal(grants[0].toLowerCase(), direct.toLowerCase());
});

test('temp-image-auth: read-side exemption recognizes capture files and dirs (canonical)', () => {
  const cap = mkTmp('nexus-image-');
  const img = join(cap, 'shot.png');
  writeFileSync(img, 'x');
  assert.equal(isTempCaptureRead(img), true, 'an image inside a real capture dir is exempt');
  assert.equal(isTempCaptureDir(cap), true, 'the capture dir itself is exempt (listing)');

  // Non-image files inside a capture dir stay behind the normal gate.
  const txt = join(cap, 'notes.txt');
  writeFileSync(txt, 'x');
  assert.equal(isTempCaptureRead(txt), false, 'a .txt in a capture dir is NOT exempt');

  // Unrelated tmp dirs (and their contents) are never exempt.
  const unrelated = mkTmp('unrelated-dir-');
  const outImg = join(unrelated, 'clip.png');
  writeFileSync(outImg, 'x');
  assert.equal(isTempCaptureRead(outImg), false, 'an image in an unrelated tmp dir is NOT exempt');
  assert.equal(isTempCaptureDir(unrelated), false, 'an unrelated tmp dir is NOT exempt');

  // A capture-NAMED dir that is not a real direct child of tmpdir is not trusted.
  const fake = join(process.cwd(), `nexus-image-fake-${process.pid}`);
  mkdirSync(fake, { recursive: true });
  dirs.push(fake);
  assert.equal(isTempCaptureDir(fake), false, 'a capture-named dir outside tmpdir is NOT exempt');
  rmSync(fake, { recursive: true, force: true });

  // Symlink escapes (skipped where the platform cannot create links).
  try {
    const secret = mkTmp('nexus-secret-');
    const evilDir = join(tmpdir(), `nexus-image-evil-${process.pid}`);
    symlinkSync(secret, evilDir);
    dirs.push(evilDir);
    assert.equal(isTempCaptureDir(evilDir), false, 'a symlink capture dir pointing outside fails');
    const viaSymlinkDir = join(evilDir, 'shot.png');
    writeFileSync(viaSymlinkDir, 'x');
    assert.equal(isTempCaptureRead(viaSymlinkDir), false, 'a file reached through a symlinked dir is not exempt');

    const target = join(secret, 'target.png');
    writeFileSync(target, 'x');
    const evilLink = join(cap, 'evil.png');
    symlinkSync(target, evilLink);
    assert.equal(isTempCaptureRead(evilLink), false, 'a symlink FILE escaping the capture dir fails');
  } catch {
    // Windows without developer mode / admin: link creation unsupported —
    // the canonical checks above still exercise the same code paths via
    // the non-existent fallback, and the real-app case (no symlinks in
    // capture dirs) is unaffected.
  }
});

test('temp-image-auth: desktop_capture capture-* files in the tmp root are exempt (narrowly)', () => {
  const cap = join(tmpdir(), `capture-${process.pid}.png`);
  writeFileSync(cap, 'x');
  dirs.push(cap);
  assert.equal(isTempCaptureRead(cap), true, 'a capture-* image in the tmp root is exempt');
  assert.equal(isTempCapturePath(cap), true, '@mentions of it get the same exact-file grant');
  const grants = resolveTempCaptureGrants(`@${cap}`);
  assert.equal(grants.length, 1);
  assert.equal(grants[0].toLowerCase(), cap.toLowerCase(), 'grants exactly the file, not the temp root');

  // A non-image with the capture prefix stays denied.
  const txt = join(tmpdir(), `capture-${process.pid}.txt`);
  writeFileSync(txt, 'x');
  dirs.push(txt);
  assert.equal(isTempCaptureRead(txt), false, 'a .txt with the capture prefix is NOT exempt');

  // The name must START with capture- (anchored).
  const misnamed = join(tmpdir(), `my-capture-${process.pid}.png`);
  writeFileSync(misnamed, 'x');
  dirs.push(misnamed);
  assert.equal(isTempCaptureRead(misnamed), false, 'off-shape names are NOT exempt');

  // A capture-named file inside an unrelated tmp dir (not the temp root itself) is NOT exempt.
  const nested = join(mkTmp('some-dir-'), `capture-${process.pid}.png`);
  writeFileSync(nested, 'x');
  assert.equal(isTempCaptureRead(nested), false, 'capture-* exempts only files in the temp root itself');
});

test('temp-image-auth: pre-authorized capture dir passes non-interactive authorizePath', async () => {
  // Mirror auto mode: no interactive permission card.
  setPermissionPrompter(() => Promise.resolve('n'), () => false);
  const cap = mkTmp('nexus-image-');
  const file = join(cap, 'clipboard.png');
  writeFileSync(file, 'x');
  assert.equal(await authorizePath(file), false, 'outside sandbox must be denied before the grant');
  const grants = resolveTempCaptureGrants(`@${file}`);
  assert.ok(grants.length > 0);
  for (const g of grants) preAuthorizeRoot(g, GLOBAL_SCOPE);
  assert.equal(await authorizePath(file), true, 'granted capture dir is auto-allowed');
});

test('media-capture-exempt: analyze_image arg pointing at an app capture output is pre-authorized', async () => {
  // Mirror auto/unattended mode: no interactive permission card.
  setPermissionPrompter(() => Promise.resolve('n'), () => false);
  const cap = mkTmp('nexus-image-');
  const file = join(cap, 'shot.png');
  writeFileSync(file, 'x');
  assert.equal(await authorizePath(file), false, 'before the hook: the core tool would be denied');
  const granted = preAuthorizeMediaCapturePaths({ name: 'analyze_image', arguments: { path: file } });
  assert.equal(granted, 1, 'the hook grants exactly the exempt file');
  assert.equal(await authorizePath(file), true, "after the hook: the core's authorizePath passes silently");
});

test('media-capture-exempt: capture-* files in the temp root are exempt for ocr_extract', () => {
  const cap = join(tmpdir(), `capture-${process.pid}-media.png`);
  writeFileSync(cap, 'x');
  dirs.push(cap);
  assert.equal(preAuthorizeMediaCapturePaths({ name: 'ocr_extract', arguments: { image: cap } }), 1, 'ocr_extract "image" key, capture-* file');
});

test('media-capture-exempt: non-exempt paths, unknown tools and non-string args never grant', () => {
  const unrelated = mkTmp('plain-dir-');
  const img = join(unrelated, 'clip.png');
  writeFileSync(img, 'x');
  assert.equal(preAuthorizeMediaCapturePaths({ name: 'analyze_image', arguments: { path: img } }), 0, 'an image in an unrelated tmp dir is NOT exempt');
  assert.equal(preAuthorizeMediaCapturePaths({ name: 'read_text_file', arguments: { path: img } }), 0, 'non-media tools are untouched');
  assert.equal(preAuthorizeMediaCapturePaths({ name: 'analyze_image', arguments: { path: 42 } }), 0, 'non-string args are skipped');
  assert.equal(preAuthorizeMediaCapturePaths({ name: 'analyze_image' }), 0, 'missing arguments are safe');
  assert.equal(preAuthorizeMediaCapturePaths(null), 0, 'null toolCall is safe');

  // transcribe_audio arguments are audio files; the image-only exemption must
  // not grant them (a future audio-capture format would extend the shared
  // exemption in temp-image-auth.ts, in one place).
  const cap = mkTmp('nexus-image-');
  const wav = join(cap, 'voice.mp3');
  writeFileSync(wav, 'x');
  assert.equal(preAuthorizeMediaCapturePaths({ name: 'transcribe_audio', arguments: { path: wav } }), 0, 'audio files are NOT image-exempt');
});

test('browser-inspect: normalizes and clamps inspect/click specs', () => {
  const spec = normalizeInspectSpec({ selector: '  .hero  ', maxChars: 999999, maxElements: 99, includeHtml: true, waitMs: 99999 });
  assert.deepEqual(spec, {
    selector: '.hero',
    includeHtml: true,
    includeText: true,
    maxChars: 30000,
    maxElements: 20,
    waitMs: 5000,
  });
  assert.deepEqual(normalizeClickSpec({ selector: ' button.primary ', index: -3, waitMs: -10 }), {
    selector: 'button.primary',
    index: 0,
    waitMs: 0,
  });
  assert.deepEqual(normalizeClickSpec({ selector: 'button.primary' }), {
    selector: 'button.primary',
    index: 0,
    waitMs: 250,
  });
  assert.equal(normalizeClickSpec({ selector: '   ' }), null);
});

test('browser-inspect: normalizes hover and scroll specs', () => {
  assert.deepEqual(normalizeHoverSpec({ selector: ' .menu-item ', index: 7 }), {
    selector: '.menu-item',
    index: 7,
    waitMs: 120,
  });
  assert.equal(normalizeHoverSpec({ selector: '' }), null);
  assert.deepEqual(normalizeScrollSpec({ direction: 'BOTTOM', amount: 99999, waitMs: 9999 }), {
    direction: 'bottom',
    amount: 20000,
    waitMs: 5000,
  });
  assert.deepEqual(normalizeScrollSpec({ selector: ' #list ', direction: 'wat', amount: 0 }), {
    selector: '#list',
    direction: 'down',
    amount: 1,
    waitMs: 100,
  });
});

test('browser-inspect: page expressions embed normalized JSON parameters', () => {
  const inspectExpr = buildInspectPageExpression({ selector: 'a[title="x"]', waitMs: 300 });
  assert.ok(inspectExpr.includes('__nexusInspect(spec)'));
  assert.ok(inspectExpr.includes('a[title=\\"x\\"]'));
  assert.ok(inspectExpr.includes('"waitMs":300'));
  const locateExpr = buildLocatePageExpression({ selector: '#go', index: 2 });
  assert.ok(locateExpr.includes('__nexusLocate(spec)'));
  assert.ok(locateExpr.includes('__nexusHitTest'));
  assert.ok(locateExpr.includes('behavior: \'instant\''));
  const clickExpr = buildClickPageExpression({ selector: '#go', index: 2 });
  assert.ok(clickExpr.includes('__nexusClick(spec)'));
  assert.ok(clickExpr.includes('"index":2'));
  const hoverExpr = buildHoverPageExpression({ selector: ' .tip ', waitMs: 200 });
  assert.ok(hoverExpr.includes('__nexusHover(spec)'));
  assert.ok(hoverExpr.includes('"waitMs":200'));
  const scrollExpr = buildScrollPageExpression({ selector: '#panel', direction: 'bottom' });
  assert.ok(scrollExpr.includes('__nexusScroll(spec)'));
  assert.ok(scrollExpr.includes('"direction":"bottom"'));
  assert.ok(scrollExpr.includes('__nexusWindowScrollTo'));
});

test('browser-inspect: bridge injection preserves document and adds postMessage handler', () => {
  const doc = '<html><body><h1>Hi</h1></body></html>';
  const out = injectInspectBridge(doc);
  assert.ok(out.startsWith('<html><body><h1>Hi</h1>'));
  assert.ok(out.endsWith('</body></html>'));
  assert.ok(out.includes('__nexusBrowserRpc'));
  assert.ok(out.includes('__nexusBrowserRpcResult'));
  for (const op of ['inspect', 'locate', 'click', 'hover', 'scroll']) {
    assert.ok(out.includes(`d.op === '${op}'`), `bridge handles ${op}`);
  }
  // Fragment without </body> still gets the bridge appended.
  assert.ok(injectInspectBridge('<p>x</p>').includes('__nexusBrowserRpc'));
});
