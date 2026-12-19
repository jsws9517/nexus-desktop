/**
 * Merged delivery (bg.notifyMerge): external job notifications that arrive
 * while a turn is running are held in AgentService.pendingMergedNotices and
 * flushed as ONE combined message when the turn ends (runTurn's finally ->
 * flushMergedNotices). Events with no active turn are still delivered
 * immediately. The in-session summary lines are unaffected.
 */

import './sandbox-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

const { AgentService } = await import(pathToFileURL(join(dist, 'agent', 'service.js')));

function fakeJob(id, status = 'succeeded', notify) {
  const now = Date.now();
  return {
    id,
    label: `job ${id}`,
    command: 'echo done',
    status,
    pid: 1,
    startedAt: now - 10_000,
    finishedAt: now,
    exitCode: 0,
    logFile: '',
    notify,
  };
}

function makeService({ notifyMerge = false, activeTurn = false } = {}) {
  const svc = new AgentService();
  svc.agent = {
    isBusy: () => false,
    getCurrentSessionId: () => '',
    config: {
      // The narrow reload + bg read used by handleJobNotification / flush.
      reloadMailAndBg: () => {},
      getBgConfig: () => ({
        notifyRoute: 'off', // no channel in tests: the dispatch resolves to route off
        notifyMerge,
      }),
      getPlatforms: () => ({}),
      getMail: () => undefined,
      get: () => ({}),
      getWakeConfig: () => ({
        enabled: false,
        cooldownMs: 60_000,
        maxTurnsPerHour: 6,
        kinds: ['succeeded', 'failed'],
        stallAlertMs: 600_000,
      }),
    },
  };
  const events = [];
  svc.onEvent = (e) => events.push(e);
  svc.onLog = () => {};
  // A "turn in flight" is the real runTurn() bookkeeping flag.
  svc.runInFlight = activeTurn ? 1 : 0;
  return {
    svc,
    events,
    notifEvents: () => events.filter((e) => String(e.type).startsWith('job_notification')),
  };
}

test('merge ON + active turn: notifications are HELD, not dispatched', async () => {
  const h = makeService({ notifyMerge: true, activeTurn: true });
  const { svc } = h;

  const r1 = await svc.handleJobNotification(fakeJob('j1'), 'succeeded', 'job j1 done');
  const r2 = await svc.handleJobNotification(fakeJob('j2'), 'failed', 'job j2 failed');

  assert.equal(r1.externalDelivered, false);
  assert.equal(r1.route, 'merged');
  assert.equal(r2.route, 'merged');
  assert.equal(svc.pendingMergedNotices.length, 2, 'both notifications queued');

  const held = h.notifEvents();
  assert.equal(held.length, 2, 'one neutral "held" notice per queued event');
  for (const e of held) {
    assert.equal(e.type, 'job_notification_suppressed');
    assert.ok(String(e.reason).startsWith('merged:'), `reason is the merged hold notice, got: ${e.reason}`);
  }
});

test('flush at turn end: ONE combined message per delivery target', async () => {
  const h = makeService({ notifyMerge: true, activeTurn: true });
  const { svc } = h;

  // Two jobs with the SAME target (no notify -> undefined) and one with a
  // distinct target: 2 groups after the flush.
  await svc.handleJobNotification(fakeJob('j1'), 'succeeded', 'j1 summary text');
  await svc.handleJobNotification(fakeJob('j2'), 'failed', 'j2 summary text');
  await svc.handleJobNotification(fakeJob('j3', 'failed', { platform: 'feishu', chatId: 'oc_9' }), 'failed', 'j3 summary text');
  assert.equal(svc.pendingMergedNotices.length, 3);

  await svc.flushMergedNotices();

  assert.equal(svc.pendingMergedNotices.length, 0, 'queue drained');
  const batch = h.notifEvents().filter((e) => e.kind === 'merged');
  assert.equal(batch.length, 2, 'one batch event per delivery target');

  // The no-channel fake config resolves to route off, so the batch ids show
  // up in `reason`; with a live channel they would show in `detail`.
  const find = (id) => batch.find((e) => JSON.stringify(e).includes(id));
  // Target group A: j1+j2 (no notify target) merged into ONE message.
  const groupA = find('j1');
  assert.ok(groupA, 'batch carries the queued job ids');
  assert.match(groupA.summary, /merged delivery \(2 items\)/, 'merged header with the item count');
  assert.ok(groupA.summary.includes('j1 summary text') && groupA.summary.includes('j2 summary text'), 'both summaries in one message');
  assert.ok(groupA.summary.includes('---'), 'items separated');
  // With no channel configured the batch resolves to route off -> neutral notice.
  assert.equal(groupA.type, 'job_notification_suppressed');
  assert.ok(String(groupA.reason).includes('j1, j2'), 'batch names every queued job');

  // Target group B: j3 alone.
  const groupB = find('j3');
  assert.match(groupB.summary, /merged delivery \(1 item\)/);
});

test('merge ON but no active turn: immediate dispatch (nothing held)', async () => {
  const h = makeService({ notifyMerge: true, activeTurn: false });
  const r = await h.svc.handleJobNotification(fakeJob('j1'), 'succeeded', 'j1 done');
  assert.equal(h.svc.pendingMergedNotices.length, 0, 'nothing queued without a turn');
  // route off (no channel in the fake config) -> the IMMEDIATE path's wording,
  // not the merged hold notice.
  assert.ok(!String(r.reason || '').startsWith('merged:'), `reason: ${r.reason}`);
  assert.equal(h.notifEvents().length, 1);
  assert.equal(h.notifEvents()[0].type, 'job_notification_suppressed');
});

test('merge OFF + active turn: immediate dispatch (default behaviour)', async () => {
  const h = makeService({ notifyMerge: false, activeTurn: true });
  await h.svc.handleJobNotification(fakeJob('j1'), 'succeeded', 'j1 done');
  assert.equal(h.svc.pendingMergedNotices.length, 0, 'the default delivers immediately');
  assert.equal(h.notifEvents().length, 1);
  assert.ok(!String(h.notifEvents()[0].reason || '').startsWith('merged:'));
});

test('the real runTurn() finally flushes the queue (turn-end trigger)', async () => {
  const h = makeService({ notifyMerge: true });
  const { svc } = h;
  // Stub the LLM cycle so runTurn() runs for real; its finally block is the
  // production flush trigger.
  svc.runTurnOnce = async () => ({ prompt: 0, completion: 0 });
  svc.resumableStopKind = () => null; // no auto-resume cycles

  // A completed job BOTH wakes the agent (succeeded is a default wake kind)
  // and notifies it — the wake turn settles in the same microtask stream as
  // the notification hook, so the notification is enqueued inside the wake
  // turn's flush window and delivered by the post-decrement safety pass.
  const mgr = new EventEmitter();
  svc.attachJobWatcher(mgr);
  mgr.emit('event', { type: 'completed', job: fakeJob('j9', 'succeeded') });
  await new Promise((r) => setTimeout(r, 50)); // watcher -> hook -> wake turn settle

  assert.equal(svc.pendingMergedNotices.length, 0, 'nothing left pending after the wake turn settled');
  let batch = h.notifEvents().filter((e) => e.kind === 'merged');
  assert.equal(batch.length, 1, 'the held j9 notification was flushed at the wake turn end');
  assert.ok(JSON.stringify(batch[0]).includes('j9'), 'the batch names j9');

  // A user turn in flight: the notification queues and the REAL runTurn()
  // finally releases it.
  svc.runInFlight = 1;
  mgr.emit('event', { type: 'completed', job: fakeJob('j10', 'failed') });
  await new Promise((r) => setTimeout(r, 50)); // the 60s wake cooldown blocks a second wake
  assert.equal(svc.pendingMergedNotices.length, 1, 'held while the turn runs');

  await svc.runTurn('continue');

  assert.equal(svc.pendingMergedNotices.length, 0, 'flushed at turn end');
  assert.equal(svc.runInFlight, 1, 'runTurn released only its own increment; the simulated user turn is still in flight');
  batch = h.notifEvents().filter((e) => e.kind === 'merged');
  assert.equal(batch.length, 2, 'one merged batch per turn end');
  assert.ok(JSON.stringify(batch[1]).includes('j10'), 'the second batch names j10');
});
