/**
 * Crash recovery, Phase 3: the durable "run in flight" record.
 *
 * A run only lives in its worker process, so a crash/quit that kills the worker
 * also loses the knowledge that a task was unfinished. `runTurn()` writes a
 * record before the first LLM call and deletes it when the run settles; the next
 * worker bound to the session resumes an unfinished run (auto for
 * unattended/automation, one-click for interactive).
 *
 * Run: node --test test/run-recovery.test.mjs
 */
import './sandbox-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');
const { AgentService } = await import(pathToFileURL(join(dist, 'agent', 'service.js')).href);
const { invalidateSpendModeCache } = await import(
  pathToFileURL(join(dist, 'agent', 'spend-mode-store.js')).href
);
const { invalidateDesktopConfigCache } = await import(
  pathToFileURL(join(dist, 'agent', 'desktop-config.js')).href
);
const { writeRunState, readRunState, clearRunState, runStateDir } = await import(
  pathToFileURL(join(dist, 'agent', 'run-state.js')).href
);

const SID = 'recovery-session';
const CODING_INPUT = '实现并修复代码模块里的 bug，重构函数并补充测试';

function setDesktopConfig(obj) {
  const cfgDir = process.env.NEXUS_CONFIG_DIR;
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(join(cfgDir, 'desktop.json'), JSON.stringify(obj));
  invalidateSpendModeCache();
  invalidateDesktopConfigCache();
}

function clearDesktopConfig() {
  const cfgDir = process.env.NEXUS_CONFIG_DIR;
  try { rmSync(join(cfgDir, 'desktop.json')); } catch { /* best-effort */ }
  invalidateSpendModeCache();
  invalidateDesktopConfigCache();
}

function makeAgent() {
  const a = {};
  a.maxTurns = 25;
  a.inputs = [];
  a.steers = [];
  a.onChat = null;
  a.subTurns = { general: 8, tester: 4, committer: 4, 'skill-fixer': 8, office: 12, tdd: 10 };
  a.context = { getTokenCount: () => 100 };
  a.provider = { model: 'm' };
  a.config = {
    getMaxTurns: () => a.maxTurns,
    getPermissions: () => ({ mode: a.permissionMode ?? 'auto', allowlist: [], mcpAllowlist: [] }),
    getActiveProvider: () => 'scenario',
    getProvider: () => ({ baseUrl: 'http://localhost:9999', model: 'm' }),
    getSubAgentMaxTurnsSnapshot: (roles) =>
      Object.fromEntries(roles.map((r) => [r, a.subTurns[r] ?? 8])),
    setSubAgentMaxTurnsInMemory: () => {},
    getModelContextLimit: () => 200_000,
  };
  a.chat = async (input) => {
    a.inputs.push(input);
    a.onChat?.(input);
  };
  a.setRunPolicy = (p) => ({ ...p });
  a.abort = () => {};
  a.enqueueSteer = () => true;
  a.getCurrentSessionId = () => SID;
  return a;
}

function makeService(agent) {
  const svc = new AgentService();
  const events = [];
  svc.onEvent = (e) => { events.push(e); };
  svc.agent = agent;
  agent.onEvent = (event) => svc.handleAgentEvent(event);
  svc.rateLimiter.acquire = async () => {};
  return { svc, events };
}

function writeRecord(overrides = {}, { ageMs = 0 } = {}) {
  writeRunState({
    version: 1,
    sessionId: SID,
    input: CODING_INPUT,
    origin: 'user',
    permissionMode: 'auto',
    startedAt: Date.now() - 60_000,
    updatedAt: Date.now(),
    ...overrides,
  });
  if (ageMs > 0) {
    // TTL is judged by the file's mtime, not the record timestamps: backdate
    // it so a staleness assertion never races the write→read round-trip (a
    // maxAgeMs of 1 failed whenever both landed in the same millisecond —
    // which is exactly what the faster CI runners keep doing).
    const p = join(runStateDir(), `${SID}.json`);
    const t = new Date(Date.now() - ageMs);
    utimesSync(p, t, t);
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('run state: write → read → clear, and a stale record is dropped', () => {
  clearRunState(SID);
  writeRecord({}, { ageMs: 60_000 });
  const rec = readRunState(SID);
  assert.equal(rec?.origin, 'user');
  assert.equal(rec?.input, CODING_INPUT);
  assert.equal(typeof rec?.startedAt, 'number');

  assert.equal(readRunState(SID, 1_000), null, 'past maxAge is stale');
  assert.equal(readRunState(SID), null, 'the stale record was removed');
  clearRunState(SID);
});

test('runTurn persists while the turn runs and clears it when it settles', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' } });
  try {
    clearRunState(SID);
    const agent = makeAgent();
    let during = null;
    agent.onChat = () => { during = readRunState(SID); };
    const { svc } = makeService(agent);

    await svc.runTurn(CODING_INPUT);

    assert.ok(during, 'the record exists while the LLM turn is running');
    assert.equal(during.origin, 'user');
    assert.equal(during.input, CODING_INPUT);
    assert.equal(readRunState(SID), null, 'a settled run leaves no record');
  } finally {
    clearRunState(SID);
    clearDesktopConfig();
  }
});

test('a slash command is not persisted as a resumable run', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' } });
  try {
    clearRunState(SID);
    const agent = makeAgent();
    let during = 'unset';
    agent.onChat = () => { during = readRunState(SID); };
    const { svc } = makeService(agent);

    await svc.runTurn('/status');

    assert.equal(during, null, 'slash turns have no resumable task');
  } finally {
    clearRunState(SID);
    clearDesktopConfig();
  }
});

test('resumeRun continues an interrupted run with a continuation prompt', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' } });
  try {
    writeRecord();
    const agent = makeAgent();
    const { svc } = makeService(agent);
    let asked = '';
    svc.chat = async (input) => { asked = input; };

    const res = await svc.resumeRun();

    assert.deepEqual(res, { ok: true });
    assert.match(asked, /previous worker stopped/);
    assert.match(asked, /Continue the SAME task/);
    assert.match(asked, /do not restart/);
  } finally {
    clearRunState(SID);
    clearDesktopConfig();
  }
});

test('resumeRun refuses when there is nothing to resume or a turn is live', async () => {
  writeRecord();
  const agent = makeAgent();
  const { svc } = makeService(agent);
  svc.chat = async () => {};

  clearRunState(SID);
  assert.deepEqual(await svc.resumeRun(), { ok: false, reason: 'no-interrupted-run' });

  writeRecord();
  svc.runInFlight = 1;
  assert.deepEqual(await svc.resumeRun(), { ok: false, reason: 'busy' });

  clearRunState(SID);
});

test('discardRunRecovery drops the record without running anything', async () => {
  writeRecord();
  const agent = makeAgent();
  const { svc } = makeService(agent);
  svc.chat = async () => { throw new Error('must not run'); };

  assert.deepEqual(svc.discardRunRecovery(), { ok: true });
  assert.equal(readRunState(SID), null);
});

test('an unattended crash is resumed automatically', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' } });
  try {
    writeRecord({ origin: 'automation', permissionMode: 'unattended' });
    const agent = makeAgent();
    const { svc, events } = makeService(agent);
    let asked = '';
    svc.chat = async (input) => { asked = input; };

    svc.armCrashRecovery(SID);
    const evt = events.find((e) => e.type === 'run_recovered');
    assert.equal(evt?.auto, true);

    await tick();
    assert.match(asked, /previous worker stopped/, 'the detached resume ran');
  } finally {
    clearRunState(SID);
    clearDesktopConfig();
  }
});

test('an interactive crash offers resume instead of starting one', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' } });
  try {
    writeRecord({ origin: 'user', permissionMode: 'auto' });
    const agent = makeAgent();
    const { svc, events } = makeService(agent);
    let asked = '';
    svc.chat = async (input) => { asked = input; };

    svc.armCrashRecovery(SID);
    const evt = events.find((e) => e.type === 'run_recovered');
    assert.equal(evt?.auto, false);

    await tick();
    assert.equal(asked, '', 'nothing runs until the user clicks Resume');
  } finally {
    clearRunState(SID);
    clearDesktopConfig();
  }
});

test('runContinuity.mode = "off" disables the whole crash-recovery path', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' }, runContinuity: { mode: 'off' } });
  try {
    clearRunState(SID);
    const agent = makeAgent();
    let during = 'unset';
    agent.onChat = () => { during = readRunState(SID); };
    const { svc, events } = makeService(agent);
    await svc.runTurn(CODING_INPUT);
    assert.equal(during, null, 'an off-mode run is not persisted');

    writeRecord({ origin: 'automation', permissionMode: 'unattended' });
    assert.deepEqual(await svc.resumeRun(), { ok: false, reason: 'disabled' });
    svc.armCrashRecovery(SID);
    assert.equal(events.filter((e) => e.type === 'run_recovered').length, 0);
    assert.equal(readRunState(SID), null, 'the off-mode bind drops the record');
  } finally {
    clearRunState(SID);
    clearDesktopConfig();
  }
});

test('an expired interrupted run is discarded, not resumed', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' } });
  try {
    writeRecord({ origin: 'automation', permissionMode: 'unattended', startedAt: Date.now() - 7 * 60 * 60_000 });
    const agent = makeAgent();
    const { svc, events } = makeService(agent);
    svc.chat = async () => { throw new Error('must not run'); };

    svc.armCrashRecovery(SID);
    assert.equal(events.filter((e) => e.type === 'run_recovered').length, 0);
    assert.equal(readRunState(SID), null);
  } finally {
    clearRunState(SID);
    clearDesktopConfig();
  }
});
