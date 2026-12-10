/**
 * Regression test — background-job events must stay inside the tab/session
 * that owns the job.
 *
 * Reported leak: session `d7b830d2` (project `D:\广东移动...`) received a
 * "[Background job wake]" turn for `cd_8yrs`, a job launched by session
 * `d39de800` (project `E:\设备资源`). Root cause: the desktop runs one worker per
 * tab against the shared sessions.db, and the core JobManager.reconcile()
 * adopts EVERY running row (`tracker.listJobs({ status })`) — it is written for
 * the single-session CLI/daemon. So each tab's manager watched every other
 * tab's jobs and fired their terminal wake turn / progress text locally.
 *
 * Fix under test (AgentService):
 *   - `scopeJobManagerToSession()` injects the bound sessionId into the
 *     tracker query the manager uses for adoption (unbound => adopt nothing);
 *   - the JobWatcher only receives events for jobs tagged with this session
 *     (untagged legacy/test events still pass).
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

const OWN_SID = 'd7b830d2-0032-4576-8c64-7c13514ba931';
const FOREIGN_SID = 'd39de800-6138-495a-85ea-dcbadc993786';

function fakeJob({ sessionId, label = 'job', status = 'succeeded' } = {}) {
  const now = Date.now();
  return {
    id: `bg_${label}`,
    label,
    command: 'npm test',
    status,
    pid: 4242,
    startedAt: now - 10_000,
    finishedAt: status === 'succeeded' ? now : undefined,
    exitCode: status === 'succeeded' ? 0 : 1,
    logFile: 'C:\\logs\\bg_test.log',
    logBytes: 1024,
    sessionId,
  };
}

function makeService({ sessionId = OWN_SID } = {}) {
  let sid = sessionId;
  const svc = new AgentService();
  svc.agent = {
    isBusy: () => false,
    getCurrentSessionId: () => sid,
    config: {
      getWakeConfig: () => ({
        enabled: false, // core default — the desktop host flips it ON
        cooldownMs: 60_000,
        maxTurnsPerHour: 6,
        kinds: ['succeeded', 'failed'],
        stallAlertMs: 600_000,
      }),
      get: () => ({}),
    },
  };
  const events = [];
  const wakePrompts = [];
  svc.onEvent = (e) => events.push(e);
  svc.onLog = () => {};
  svc.runTurn = async (input) => {
    wakePrompts.push(input);
    return { prompt: 0, completion: 0 };
  };
  return {
    svc,
    events,
    wakePrompts,
    setSession: (v) => { sid = v; },
    attach: (mgr) => svc.attachJobWatcher(mgr),
    flush: async () => {
      for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
    },
  };
}

function makeManager(rows = []) {
  const mgr = new EventEmitter();
  const calls = [];
  mgr.tracker = {
    listJobs: (opts) => {
      calls.push(opts);
      return rows;
    },
  };
  return { mgr, calls };
}

test('a job owned by another session never wakes or renders in this tab', async () => {
  const h = makeService();
  const { mgr } = makeManager();
  h.attach(mgr);

  mgr.emit('event', { type: 'completed', job: fakeJob({ sessionId: FOREIGN_SID, label: 'cd_8yrs' }) });
  await h.flush();

  assert.equal(h.wakePrompts.length, 0, 'foreign terminal event must not wake this tab');
  assert.equal(
    h.events.filter((e) => e.type === 'text').length,
    0,
    'foreign job text must not render in this tab',
  );
});

test('this session’s own job still wakes normally', async () => {
  const h = makeService();
  const { mgr } = makeManager();
  h.attach(mgr);

  mgr.emit('event', { type: 'completed', job: fakeJob({ sessionId: OWN_SID, label: 'rnodbv3' }) });
  await h.flush();

  assert.equal(h.wakePrompts.length, 1);
  assert.ok(h.wakePrompts[0].includes('rnodbv3'));
});

test('untagged events (legacy jobs / test doubles) still pass through', async () => {
  const h = makeService();
  const { mgr } = makeManager();
  h.attach(mgr);

  mgr.emit('event', { type: 'completed', job: fakeJob({ label: 'legacy' }) });
  await h.flush();

  assert.equal(h.wakePrompts.length, 1);
});

test('manager adoption queries are scoped to the bound session', () => {
  const h = makeService();
  const row = fakeJob({ sessionId: FOREIGN_SID, status: 'running' });
  const { mgr, calls } = makeManager([row]);
  h.attach(mgr);

  // Simulate the core's reconcile(): listJobs({ status: ['running'] }) with no
  // session filter. It must be rewritten to the worker's own session.
  mgr.tracker.listJobs({ status: ['running'] });
  assert.deepEqual(calls, [{ status: ['running'], sessionId: OWN_SID }]);

  // A later bind change is honoured at call time (no stale captured id).
  h.setSession('other-session');
  mgr.tracker.listJobs({ status: ['running'] });
  assert.equal(calls[1].sessionId, 'other-session');
});

test('an unbound worker adopts nothing from the shared DB', () => {
  const h = makeService({ sessionId: '' });
  const row = fakeJob({ sessionId: FOREIGN_SID, status: 'running' });
  const { mgr, calls } = makeManager([row]);
  h.attach(mgr);

  const rows = mgr.tracker.listJobs({ status: ['running'] });
  assert.deepEqual(rows, []);
  assert.equal(calls.length, 0, 'unbound worker must not even query for adoptable rows');
});
