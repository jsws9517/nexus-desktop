/**
 * Run continuity, Phase 2: recover-first guards + auto-resume.
 *
 * A guard no longer kills the turn on its first verdict: it injects a steer,
 * and only a second verdict of the same guard with no progress since stops the
 * run. A stopped run in `auto` mode is then resumed with a continuation prompt
 * (bounded), while manual/off, user stops, security stops and a spent run
 * budget never resume.
 *
 * Run: node --test test/run-continuity.test.mjs
 */
import './sandbox-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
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
  a.runPolicies = [];
  a.script = [];
  a.abortCalls = [];
  a.subTurns = { general: 8, tester: 4, committer: 4, 'skill-fixer': 8, office: 12, tdd: 10 };
  a.context = { getTokenCount: () => 100 };
  a.provider = { model: 'm' };
  a.config = {
    getMaxTurns: () => a.maxTurns,
    getPermissions: () => ({ mode: 'auto', allowlist: [], mcpAllowlist: [] }),
    getActiveProvider: () => 'scenario',
    getProvider: () => ({ baseUrl: 'http://localhost:9999', model: 'm' }),
    getSubAgentMaxTurnsSnapshot: (roles) =>
      Object.fromEntries(roles.map((r) => [r, a.subTurns[r] ?? 8])),
    setSubAgentMaxTurnsInMemory: () => {},
  };
  a.chat = async (input) => {
    a.inputs.push(input);
    // Emit the scripted terminal event for this cycle, if any.
    const event = a.script[a.inputs.length - 1];
    if (event) a.onEvent?.(event);
  };
  a.setRunPolicy = (p) => {
    a.runPolicies.push({ ...p });
    return { ...p };
  };
  a.abort = (reason) => { a.abortCalls.push(reason); };
  a.enqueueSteer = (text) => { a.steers.push(text); return true; };
  a.getCurrentSessionId = () => 'run-continuity-session';
  return a;
}

function makeService(agent) {
  const svc = new AgentService();
  const events = [];
  svc.onEvent = (e) => { events.push(e); };
  svc.agent = agent;
  // The worker wires this in init(); the tests call runTurn() directly.
  agent.onEvent = (event) => svc.handleAgentEvent(event);
  svc.rateLimiter.acquire = async () => {};
  return { svc, events };
}

const RESUME_PREFIX = '[harness] The previous cycle stopped';

test('a stalled stream is auto-resumed in a new cycle', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' } });
  try {
    const agent = makeAgent();
    agent.script = [{ type: 'turn_end', stopReason: 'stalled', notice: 'stream stalled' }];
    const { svc, events } = makeService(agent);

    await svc.runTurn(CODING_INPUT);

    assert.equal(agent.inputs.length, 2, 'one resume after the stalled cycle');
    assert.equal(agent.inputs[0], CODING_INPUT);
    assert.match(agent.inputs[1], new RegExp(RESUME_PREFIX.replace('[', '\\[')));
    const resumes = events.filter((e) => e.type === 'auto_resume');
    assert.equal(resumes.length, 1);
    assert.equal(resumes[0].reason, 'stalled');
    assert.equal(resumes[0].attempt, 1);
  } finally {
    clearDesktopConfig();
  }
});

test('a manual (token) tier self-heals a stalled stream, capped at STALL_AUTO_RETRY_CAP', async () => {
  setDesktopConfig({ spendMode: { default: 'token' } });
  try {
    const agent = makeAgent();
    // Every cycle stalls; the run must end after the two bounded self-heals
    // (the third stalled stop finds the cap and is left for manual handling).
    agent.script = [
      { type: 'turn_end', stopReason: 'stalled' },
      { type: 'turn_end', stopReason: 'stalled' },
      { type: 'turn_end', stopReason: 'stalled' },
    ];
    const { svc, events } = makeService(agent);

    await svc.runTurn(CODING_INPUT);

    // 1 original cycle + 2 bounded stall self-heals = 3 inputs.
    assert.equal(agent.inputs.length, 3, 'manual tier gets the bounded stall self-heal');
    const resumes = events.filter((e) => e.type === 'auto_resume');
    assert.equal(resumes.length, 2);
    assert.equal(resumes[0].reason, 'stalled');
    assert.equal(resumes[0].attempt, 1);
    assert.equal(resumes[0].maxAttempts, 2, 'bounded by STALL_AUTO_RETRY_CAP');
  } finally {
    clearDesktopConfig();
  }
});

test('a manual (token) tier with an explicit empty continueOn never resumes', async () => {
  setDesktopConfig({ spendMode: { default: 'token' }, runContinuity: { continueOn: [] } });
  try {
    const agent = makeAgent();
    agent.script = [{ type: 'turn_end', stopReason: 'stalled' }];
    const { svc, events } = makeService(agent);

    await svc.runTurn(CODING_INPUT);

    assert.equal(agent.inputs.length, 1, 'explicit empty continueOn = a deliberate "never continue"');
    assert.equal(events.filter((e) => e.type === 'auto_resume').length, 0);
  } finally {
    clearDesktopConfig();
  }
});

test('user stops and security stops are terminal, never resumed', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' } });
  try {
    for (const stopReason of ['abort', 'security']) {
      const agent = makeAgent();
      agent.script = [{ type: 'turn_end', stopReason, abortReason: stopReason }];
      const { svc } = makeService(agent);
      await svc.runTurn(CODING_INPUT);
      assert.equal(agent.inputs.length, 1, `${stopReason} must not resume`);
    }
  } finally {
    clearDesktopConfig();
  }
});

test('a watchdog guard kill resumes with the guard as the reason', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' } });
  try {
    const agent = makeAgent();
    agent.script = [{ type: 'turn_end', stopReason: 'deadline', abortReason: 'watchdog' }];
    const { svc, events } = makeService(agent);

    await svc.runTurn(CODING_INPUT);

    assert.equal(agent.inputs.length, 2);
    const resume = events.find((e) => e.type === 'auto_resume');
    assert.equal(resume.reason, 'thinking_loop');
  } finally {
    clearDesktopConfig();
  }
});

test('a real turn-deadline expiry (no watchdog) is not resumed', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' } });
  try {
    const agent = makeAgent();
    agent.script = [{ type: 'turn_end', stopReason: 'deadline', abortReason: 'timeout' }];
    const { svc } = makeService(agent);
    await svc.runTurn(CODING_INPUT);
    assert.equal(agent.inputs.length, 1);
  } finally {
    clearDesktopConfig();
  }
});

test('auto-resume is bounded even if every cycle stalls', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' } });
  try {
    const agent = makeAgent();
    agent.script = Array.from({ length: 20 }, () => ({ type: 'turn_end', stopReason: 'stalled' }));
    const { svc, events } = makeService(agent);

    await svc.runTurn(CODING_INPUT);

    assert.equal(agent.inputs.length, 6, '1 cycle + 5 resumes (cap)');
    assert.equal(events.filter((e) => e.type === 'auto_resume').length, 5);
  } finally {
    clearDesktopConfig();
  }
});

test('an explicit empty continueOn disables resuming', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' }, runContinuity: { continueOn: [] } });
  try {
    const agent = makeAgent();
    agent.script = [{ type: 'turn_end', stopReason: 'stalled' }];
    const { svc } = makeService(agent);
    await svc.runTurn(CODING_INPUT);
    assert.equal(agent.inputs.length, 1);
  } finally {
    clearDesktopConfig();
  }
});

test('recover-first: a thinking loop steers once, then stops without progress', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' } });
  try {
    const agent = makeAgent();
    const { svc, events } = makeService(agent);
    // Build the run's recovery policy (a no-op cycle).
    await svc.runTurn(CODING_INPUT);
    agent.steers.length = 0;
    agent.abortCalls.length = 0;
    events.length = 0;

    const loop = { reason: 'loop', thinkingTokens: 4000, repeatCount: 6 };
    svc.handleThinkingStall(loop);

    assert.equal(agent.abortCalls.length, 0, 'first loop verdict must not abort');
    assert.equal(agent.steers.length, 1, 'it injects a corrective steer');
    assert.match(agent.steers[0], /thinking_loop/);
    assert.equal(events.find((e) => e.type === 'guard_recover')?.guard, 'thinking_loop');

    svc.handleThinkingStall(loop);
    assert.deepEqual(agent.abortCalls, ['watchdog'], 'second verdict with no progress stops');
    assert.equal(agent.steers.length, 1, 'no second steer for the same dead end');
  } finally {
    clearDesktopConfig();
  }
});

test('recover-first: off mode keeps the immediate kill', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' }, runContinuity: { mode: 'off' } });
  try {
    const agent = makeAgent();
    const { svc } = makeService(agent);
    await svc.runTurn(CODING_INPUT);
    agent.steers.length = 0;
    agent.abortCalls.length = 0;

    svc.handleRepetitionGuard({ kind: 'fail_seq', repeatCount: 3, repr: 'exec_command:npm test' });

    assert.deepEqual(agent.abortCalls, ['watchdog'], 'legacy behaviour on request');
    assert.equal(agent.steers.length, 0);
  } finally {
    clearDesktopConfig();
  }
});
