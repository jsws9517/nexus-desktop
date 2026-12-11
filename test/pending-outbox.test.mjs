/**
 * Regression coverage for the per-session renderer outbox.
 *
 * The reported bug: queued/steered prompts were kept in one global
 * `pendingQueue: string[]`. After switching worker tabs the optimistic bubble
 * vanished (no DB row yet), and the queue could drain into the wrong session.
 * These tests pin the pure state machine that replaced it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

const { PendingOutbox } = await import(
  pathToFileURL(join(dist, 'renderer', 'pending-outbox.js')).href
);
const { parseUserSteerBlock } = await import(
  pathToFileURL(join(dist, 'shared', 'constants.js')).href
);

test('outbox keeps sessions isolated', () => {
  const q = new PendingOutbox();
  const a = q.enqueue('sess-a', 'for A');
  q.enqueue('sess-b', 'for B');

  assert.deepEqual(q.entries('sess-a').map((e) => e.text), ['for A']);
  assert.deepEqual(q.entries('sess-b').map((e) => e.text), ['for B']);
  assert.equal(q.takeNext('sess-a')?.id, a.id);
  assert.equal(q.takeNext('sess-a'), undefined, 'A has nothing else queued');
  assert.equal(q.counts('sess-b').queued, 1, 'B is untouched');
});

test('steer acceptance and steer_applied consume exactly the matched text', () => {
  const q = new PendingOutbox();
  const one = q.enqueue('s', 'first');
  q.enqueue('s', 'second');

  assert.equal(q.markSteerAccepted('s', one.id), true);
  assert.deepEqual(q.counts('s'), { queued: 1, steerPending: 1, dispatching: 0, total: 2 });

  const removed = q.applySteer('s', ['first']);
  assert.deepEqual(removed.map((e) => e.text), ['first']);
  assert.deepEqual(q.entries('s').map((e) => e.text), ['second']);
  assert.equal(q.counts('s').steerPending, 0);
});

test('duplicate texts consume the steer-pending copy first', () => {
  const q = new PendingOutbox();
  const a = q.enqueue('s', 'same');
  const b = q.enqueue('s', 'same');
  q.markSteerAccepted('s', b.id);

  const [removed] = q.applySteer('s', ['same']);
  assert.equal(removed.id, b.id);
  assert.equal(q.entries('s')[0].id, a.id);
});

test('a steer that never lands is reverted to queued when the turn ends', () => {
  const q = new PendingOutbox();
  const e = q.enqueue('s', 'late steer');
  q.markSteerAccepted('s', e.id);

  const reverted = q.revertSteerPending('s');
  assert.deepEqual(reverted.map((x) => x.text), ['late steer']);
  assert.equal(q.counts('s').queued, 1);
  assert.equal(q.counts('s').steerPending, 0);
});

test('busy rejection requeues at the head and finishDispatch does not drop it', () => {
  const q = new PendingOutbox();
  q.enqueue('s', 'one');
  q.enqueue('s', 'two');
  const head = q.takeNext('s');
  assert.equal(head.text, 'one');
  assert.equal(q.counts('s').dispatching, 1);

  assert.equal(q.requeue('s', head.id), true);
  assert.equal(q.finishDispatch('s', head.id), false, 'no longer dispatching');
  assert.deepEqual(q.entries('s').map((e) => e.text), ['one', 'two']);
  assert.equal(q.counts('s').queued, 2);
});

test('finishDispatch removes a settled dispatching entry', () => {
  const q = new PendingOutbox();
  const e = q.enqueue('s', 'one');
  q.takeNext('s');
  assert.equal(q.finishDispatch('s', e.id), true);
  assert.equal(q.hasPending('s'), false);
});

test('paintable excludes the dispatching entry (chat is already writing it)', () => {
  const q = new PendingOutbox();
  const queued = q.enqueue('s', 'queued');
  const steer = q.enqueue('s', 'steer');
  const dispatching = q.enqueue('s', 'dispatching');
  q.markSteerAccepted('s', steer.id);
  q.takeNext('s'); // takes `queued`, then the next take would be dispatching
  const second = q.takeNext('s');
  assert.equal(second.id, dispatching.id);

  const painted = q.paintable('s').map((e) => e.id);
  assert.ok(painted.includes(steer.id));
  assert.ok(!painted.includes(queued.id), 'dispatching is excluded from paint');
  assert.ok(!painted.includes(dispatching.id), 'dispatching is excluded from paint');
  assert.equal(q.counts('s').dispatching, 2);
});

test('takeAll drains one session and clears its scheduler flags', () => {
  const q = new PendingOutbox();
  q.enqueue('a', 'one');
  q.enqueue('a', 'two');
  q.enqueue('b', 'other');
  q.setRunning('a', true);
  q.setDrainHold('a', true);

  assert.deepEqual(q.sessionIdsWithPending().sort(), ['a', 'b']);
  assert.equal(q.takeAll('a'), 'one\n\ntwo');
  assert.equal(q.hasPending('a'), false);
  assert.equal(q.isRunning('a'), false);
  assert.equal(q.isDrainHold('a'), false);
  assert.equal(q.hasPending('b'), true);
});

test('resetScheduler clears running/hold without losing queued text', () => {
  const q = new PendingOutbox();
  q.enqueue('s', 'keep me');
  q.setRunning('s', true);
  q.setDrainHold('s', true);
  q.resetScheduler();
  assert.equal(q.isRunning('s'), false);
  assert.equal(q.isDrainHold('s'), false);
  assert.equal(q.hasPending('s'), true);
});

test('parseUserSteerBlock restores the original follow-up text', () => {
  const stored =
    '<user_steer>\n' +
    'The user sent a follow-up while you were still working. Take it into account now; abandon any remaining plan that conflicts with it.\n\n' +
    '中止当前任务，改为先跑测试\n\n再加上 lint\n' +
    '</user_steer>';
  assert.equal(parseUserSteerBlock(stored), '中止当前任务，改为先跑测试\n\n再加上 lint');
  assert.equal(parseUserSteerBlock('ordinary prompt'), null);
  assert.equal(parseUserSteerBlock('<user_steer>just text</user_steer>'), 'just text');
});
