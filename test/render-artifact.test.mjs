/**
 * `render` artifact envelope builder — pure-function tests.
 *
 * Covers targetLabelOf, withInspectHint, withCompareVerdict,
 * renderInspectArtifact, renderCompareArtifact, and the content builders.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');
const {
  targetLabelOf,
  withInspectHint,
  withCompareVerdict,
  renderInspectArtifact,
  renderCompareArtifact,
  renderInspectContent,
  renderCompareContent,
} = await import(pathToFileURL(join(dist, 'shared', 'render-artifact.js')).href);
const { parseArtifactContent, isArtifact } = await import(
  pathToFileURL(join(dist, 'shared', 'artifact.js')).href
);

const SHOT = 'C:/Users/pgw/.nexus/render/captures/shot-abc.png';
const SHOT_B = 'C:/Users/pgw/.nexus/render/captures/shot-def.png';

// ── targetLabelOf ───────────────────────────────────────────────────────────

test('targetLabelOf: file source returns the basename', () => {
  assert.equal(targetLabelOf({ source: 'file', path: 'D:/proj/slides.html' }), 'slides.html');
});

test('targetLabelOf: html source returns the kind-labeled string', () => {
  assert.equal(targetLabelOf({ source: 'html', html: '<div/>', kind: 'slide' }), 'inline html (slide)');
});

test('targetLabelOf: nested target object is unwrapped', () => {
  assert.equal(
    targetLabelOf({ target: { source: 'file', path: '/tmp/page.html' } }),
    'page.html',
  );
});

test('targetLabelOf: non-object falls back to generic label', () => {
  assert.equal(targetLabelOf(null), 'render target');
});

// ── withInspectHint ─────────────────────────────────────────────────────────

test('withInspectHint: clean non-blocking gets the "warnings advisory" hint', () => {
  const v = withInspectHint({ ok: true, blocking: false });
  assert.match(v.hint, /No error-severity/);
});

test('withInspectHint: blocking gets the "fix errors" hint', () => {
  const v = withInspectHint({ ok: true, blocking: true, summary: { errors: 2, warnings: 0, infos: 0 } });
  assert.match(v.hint, /Fix the error findings/);
});

test('withInspectHint: failed render gets no hint', () => {
  const v = withInspectHint({ ok: false, error: 'load failed' });
  assert.equal(v.hint, undefined);
});

test('withInspectHint: existing hint is preserved', () => {
  const v = withInspectHint({ ok: true, blocking: false, hint: 'custom' });
  assert.equal(v.hint, 'custom');
});

// ── withCompareVerdict ─────────────────────────────────────────────────────

test('withCompareVerdict: similar=true gets the "match" verdict', () => {
  const v = withCompareVerdict({ ok: true, similar: true, hashDistance: 4 });
  assert.match(v.verdict, /same/);
});

test('withCompareVerdict: similar=false gets the "differ" verdict', () => {
  const v = withCompareVerdict({ ok: true, similar: false, hashDistance: 24 });
  assert.match(v.verdict, /differ/);
});

test('withCompareVerdict: similar=null gets the "no capture" verdict', () => {
  const v = withCompareVerdict({ ok: true, similar: null, hashDistance: null });
  assert.match(v.verdict, /no capture/);
});

test('withCompareVerdict: existing verdict is preserved', () => {
  const v = withCompareVerdict({ ok: true, similar: true, verdict: 'already set' });
  assert.equal(v.verdict, 'already set');
});

// ── renderInspectArtifact ───────────────────────────────────────────────────

test('renderInspectArtifact: failed render → status=error, no refs', () => {
  const a = renderInspectArtifact({ ok: false, error: 'load failed' }, 'slides.html');
  assert.equal(a.status, 'error');
  assert.equal(a.type, 'render');
  assert.equal(a.refs, undefined);
  assert.equal(a.error, 'load failed');
});

test('renderInspectArtifact: blocking errors → status=partial', () => {
  const a = renderInspectArtifact(
    { ok: true, blocking: true, summary: { errors: 3, warnings: 1, infos: 0 }, screenshotPath: SHOT },
    'slides.html',
  );
  assert.equal(a.status, 'partial');
  assert.match(a.title, /3 error/);
  assert.deepEqual(a.refs, [{ kind: 'file', path: SHOT }]);
});

test('renderInspectArtifact: clean → status=done, refs carry the capture', () => {
  const a = renderInspectArtifact(
    { ok: true, blocking: false, summary: { errors: 0, warnings: 1, infos: 0 }, screenshotPath: SHOT, ahash: 'ff00' },
    'slides.html',
  );
  assert.equal(a.status, 'done');
  assert.match(a.title, /clean/);
  assert.equal(a.id, 'render-ff00');
  assert.deepEqual(a.refs, [{ kind: 'file', path: SHOT }]);
});

// ── renderCompareArtifact ───────────────────────────────────────────────────

test('renderCompareArtifact: failed → status=error', () => {
  const a = renderCompareArtifact({ ok: false, error: 'spec error' }, 'a.html', 'b.html');
  assert.equal(a.status, 'error');
});

test('renderCompareArtifact: match → status=done, both captures in refs', () => {
  const a = renderCompareArtifact(
    { ok: true, similar: true, hashDistance: 2, a: { ok: true, screenshotPath: SHOT }, b: { ok: true, screenshotPath: SHOT_B } },
    'a.html', 'b.html',
  );
  assert.equal(a.status, 'done');
  assert.match(a.title, /a.html/);
  assert.match(a.title, /b.html/);
  assert.equal(a.refs?.length, 2);
});

// ── content builders ────────────────────────────────────────────────────────

test('renderInspectContent: produces a valid artifact envelope', () => {
  const content = renderInspectContent(
    { ok: true, blocking: false, summary: { errors: 0, warnings: 0, infos: 0 }, screenshotPath: SHOT, pages: 4 },
    'slides.html',
  );
  const env = parseArtifactContent(content);
  assert.ok(env, 'envelope parsed');
  assert.equal(env.type, 'render');
  assert.equal(env.status, 'done');
  assert.equal(env.refs?.[0]?.path, SHOT);
  assert.equal(env.body.pages, 4, 'the deck-wide page count reaches the model');
  assert.ok(isArtifact(env), 'isArtifact passes');
});

test('renderCompareContent: produces a valid artifact envelope', () => {
  const content = renderCompareContent(
    { ok: true, similar: false, hashDistance: 12 },
    'before.html', 'after.html',
  );
  const env = parseArtifactContent(content);
  assert.ok(env, 'envelope parsed');
  assert.equal(env.type, 'render');
  assert.match(env.title, /before\.html/);
});

// ── round-trip: parseVisualSummary compatibility ───────────────────────────

test('renderInspectContent body is readable by parseVisualSummary (bare JSON shape)', () => {
  // Simulate what the gate does: unwrap the envelope and read the side-b view.
  const content = renderInspectContent(
    { ok: true, blocking: true, summary: { errors: 1, warnings: 0, infos: 0 }, screenshotPath: SHOT },
    'slides.html',
  );
  const o = JSON.parse(content);
  const body = o.artifact?.body ?? o;
  const side = body.b ?? body;
  assert.equal(side.blocking, true);
  assert.equal(side.summary?.errors, 1);
  assert.equal(side.screenshotPath, SHOT);
});
