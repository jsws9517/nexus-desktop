import './sandbox-env.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');
const {
  resolveTempCaptureGrants,
  isTempCapturePath,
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
