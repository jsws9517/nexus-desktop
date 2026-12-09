import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  readdirSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

const { PersistentLru } = await import(pathToFileURL(join(dist, 'main', 'render-cache.js')));

function makeDir() {
  return mkdtempSync(join(tmpdir(), 'nexus-render-cache-'));
}

function listJson(dir) {
  return readdirSync(dir)
    .filter((n) => n.endsWith('.json'))
    .sort();
}

/** Write N entry files with strictly increasing mtimes (newest last). */
function seedFiles(dir, names, values) {
  mkdirSync(dir, { recursive: true });
  const base = Date.now();
  names.forEach((key, i) => {
    const p = join(dir, `${key}.json`);
    writeFileSync(p, JSON.stringify({ v: 1, key, value: values[i] }), 'utf-8');
    const t = base + i * 1000;
    utimesSync(p, t / 1000, t / 1000);
  });
}

test('PersistentLru.get misses on an empty store (no dir) without throwing', async () => {
  const dir = join(makeDir(), 'never-created');
  const c = new PersistentLru({ dir, max: 4 });
  assert.equal(await c.get('k1'), null);
});

test('PersistentLru round-trips entries through disk (new instance rehydrates)', async () => {
  const dir = makeDir();
  const a = new PersistentLru({ dir, max: 4 });
  a.set('aa', { ok: true, ahash: '0000000000000000' });
  a.set('bb', { ok: true, ahash: 'ffffffffffffffff' });
  await a.flush();
  assert.deepEqual(listJson(dir), ['aa.json', 'bb.json']);

  // A brand-new instance over the same dir sees both entries.
  const b = new PersistentLru({ dir, max: 4 });
  assert.deepEqual(await b.get('aa'), { ok: true, ahash: '0000000000000000' });
  assert.deepEqual(await b.get('bb'), { ok: true, ahash: 'ffffffffffffffff' });
  assert.equal(b.size(), 2);
  rmSync(dir, { recursive: true, force: true });
});

test('LRU eviction drops the coldest entry and prunes its file', async () => {
  const dir = makeDir();
  const c = new PersistentLru({ dir, max: 3 });
  c.set('a', 1);
  c.set('b', 2);
  c.set('c', 3);
  await c.flush();
  assert.deepEqual(listJson(dir), ['a.json', 'b.json', 'c.json']);

  // Touch a, then evict the tail with two fresh inserts:
  //   after a,b,c: order [c,b,a]; touch a → [a,c,b]
  //   set d evicts b → [d,a,c]; set e evicts c → [e,d,a]
  await c.get('a');
  c.set('d', 4);
  c.set('e', 5);
  await c.flush();
  assert.equal(await c.get('b'), null);
  assert.equal(await c.get('c'), null);
  assert.equal(c.size(), 3);
  assert.deepEqual(listJson(dir), ['a.json', 'd.json', 'e.json']);
  rmSync(dir, { recursive: true, force: true });
});

test('rehydration prunes the oldest files down to max', async () => {
  const dir = makeDir();
  seedFiles(dir, ['n1', 'n2', 'n3', 'n4'], [11, 12, 13, 14]);
  const c = new PersistentLru({ dir, max: 2 });
  assert.equal(await c.get('n4'), 14, 'newest entry rehydrates');
  assert.equal(await c.get('n3'), 13, 'second-newest survives');
  assert.equal(await c.get('n2'), null, 'older entries were pruned on load');
  assert.equal(await c.get('n1'), null, 'oldest was pruned on load');
  assert.deepEqual(listJson(dir), ['n3.json', 'n4.json']);
  rmSync(dir, { recursive: true, force: true });
});

test('corrupt entry files are pruned, never fatal', async () => {
  const dir = makeDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'bad1.json'), '{not json', 'utf-8');
  writeFileSync(join(dir, 'bad2.json'), JSON.stringify({ v: 999, key: 'bad2', value: 1 }), 'utf-8');
  writeFileSync(join(dir, 'good.json'), JSON.stringify({ v: 1, key: 'good', value: 'v' }), 'utf-8');
  let invalidReports = 0;
  const c = new PersistentLru({ dir, max: 4, onInvalid: () => { invalidReports += 1; } });
  assert.equal(await c.get('good'), 'v');
  assert.equal(await c.get('bad1'), null);
  assert.equal(invalidReports, 2, 'both bad files reported');
  assert.deepEqual(listJson(dir), ['good.json']);
  rmSync(dir, { recursive: true, force: true });
});

test('clear() wipes in-memory entries and every entry file', async () => {
  const dir = makeDir();
  const c = new PersistentLru({ dir, max: 4 });
  c.set('x', 1);
  c.set('y', 2);
  await c.flush();
  assert.equal(c.size(), 2);
  c.clear();
  await c.flush();
  assert.equal(c.size(), 0);
  assert.deepEqual(listJson(dir), []);
  rmSync(dir, { recursive: true, force: true });
});

test('set() on the same key updates in place without evicting', async () => {
  const dir = makeDir();
  const c = new PersistentLru({ dir, max: 2 });
  c.set('a', 1);
  c.set('b', 2);
  c.set('a', 100);
  await c.flush();
  assert.equal(await c.get('b'), 2, 'other entry untouched');
  assert.equal(await c.get('a'), 100, 'updated value wins');
  assert.deepEqual(listJson(dir), ['a.json', 'b.json']);
  rmSync(dir, { recursive: true, force: true });
});

test('a warm in-memory entry survives rehydration without being demoted', async () => {
  const dir = makeDir();
  const c = new PersistentLru({ dir, max: 4 });
  c.set('hot', 1);
  await c.flush();
  // Older disk entry appears while `hot` is warm.
  seedFiles(dir, ['cold'], [99]);
  const st = statSync(join(dir, 'cold.json'));
  const t = st.mtimeMs - 10 * 60 * 1000; // backdate far before `hot`
  utimesSync(join(dir, 'cold.json'), t / 1000, t / 1000);

  const d = new PersistentLru({ dir, max: 4 });
  d.set('hot', 2); // keep `hot` warm in this instance
  // Touch `hot` (NOT cold — touching cold would make it the newest entry):
  // the touch triggers the lazy disk load; `cold` must land at the LRU tail.
  assert.equal(await d.get('hot'), 2);
  assert.equal(d.size(), 2, 'disk entry loaded');
  // Order now [hot, cold]; three fresh inserts evict `cold` first.
  d.set('n1', 1);
  d.set('n2', 2);
  d.set('n3', 3);
  assert.equal(await d.get('cold'), null, 'cold entry evicted first');
  assert.equal(await d.get('hot'), 2, 'warm entry still present');
  rmSync(dir, { recursive: true, force: true });
});
