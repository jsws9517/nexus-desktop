/**
 * Run continuity, Phase 0: the per-cycle turn floors are resolved from the
 * BILLING TIER + AUTONOMY, not from a task-string guess.
 *
 * The old predicate (`unattended && spend==='coding' && inferTaskKind(input)
 * ==='coding'`) meant:
 *   - `auto`/`prompt` users never relaxed;
 *   - a follow-up ("继续") classified as `chat` lost the floor mid-task;
 *   - scheduled/automation runs (not `unattended`) never relaxed.
 * This file pins the new contract (src/shared/run-policy.ts):
 *   - coding/free relax on every permission mode;
 *   - unattended/automation relax any tier;
 *   - token keeps the configured value unless the user opts in;
 *   - the per-cycle floors are restored in `finally`, floors never ceilings.
 *
 * Run: node --test test/turn-relaxation.test.mjs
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
const CHAT_INPUT = '继续';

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

function makeAgent({ mode = 'unattended' } = {}) {
  const a = {};
  a.maxTurns = 25;
  a.subTurns = { general: 8, tester: 4, committer: 4, 'skill-fixer': 8, office: 12, tdd: 10 };
  a.subOverrideCalls = [];
  a.context = { getTokenCount: () => 200 };
  a.provider = { model: 'm' };
  a.config = {
    getMaxTurns: () => a.maxTurns,
    getPermissions: () => ({ mode, allowlist: [], mcpAllowlist: [] }),
    getActiveProvider: () => 'scenario',
    getProvider: () => ({ baseUrl: 'http://localhost:9999', model: 'm' }),
    getSubAgentMaxTurnsSnapshot: (roles) =>
      Object.fromEntries(roles.map((r) => [r, a.subTurns[r] ?? 8])),
    setSubAgentMaxTurnsInMemory: (patch) => {
      a.subOverrideCalls.push({ ...patch });
      Object.assign(a.subTurns, patch);
    },
  };
  a.chat = async function chat() {
    a.maxTurnsDuringChat = a.maxTurns;
    a.subTurnsDuringChat = { ...a.subTurns };
  };
  a.runPolicies = [];
  a.setRunPolicy = function setRunPolicy(p) {
    a.runPolicies.push({ ...p });
    return { ...p };
  };
  a.abort = () => {};
  a.enqueueSteer = () => true;
  a.getCurrentSessionId = () => 'turn-relax-session';
  return a;
}

function makeService(agent) {
  const svc = new AgentService();
  svc.onEvent = () => {};
  svc.agent = agent;
  svc.rateLimiter.acquire = async () => {};
  return svc;
}

test('coding tier relaxes on prompt mode too (no unattended requirement)', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' } });
  try {
    const agent = makeAgent({ mode: 'prompt' });
    const original = { ...agent.subTurns };
    const svc = makeService(agent);

    await svc.runTurn(CODING_INPUT);

    assert.equal(agent.maxTurnsDuringChat, 300, 'coding tier floor = 300 turns/cycle');
    assert.ok(
      Object.values(agent.subTurnsDuringChat).every((v) => v >= 90),
      `sub-agent floor 90 applied: ${JSON.stringify(agent.subTurnsDuringChat)}`,
    );
    assert.equal(agent.maxTurns, 25, 'parent maxTurns restored after chat');
    assert.deepEqual(agent.subTurns, original, 'sub-agent budgets restored after chat');
  } finally {
    clearDesktopConfig();
  }
});

test('a follow-up classified as "chat" keeps the coding floor', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' } });
  try {
    const agent = makeAgent({ mode: 'auto' });
    const svc = makeService(agent);

    await svc.runTurn(CHAT_INPUT);

    assert.equal(
      agent.maxTurnsDuringChat,
      300,
      'task-string classification must not shrink the budget mid-task',
    );
  } finally {
    clearDesktopConfig();
  }
});

test('token tier keeps the configured value (no surprise spend)', async () => {
  setDesktopConfig({ spendMode: { default: 'token' } });
  try {
    const agent = makeAgent({ mode: 'prompt' });
    const svc = makeService(agent);

    await svc.runTurn(CODING_INPUT);

    assert.equal(agent.maxTurnsDuringChat, 25, 'configured 25 preserved for pay-per-call');
    assert.equal(agent.subOverrideCalls.length, 0, 'no sub-agent override for token tier');
  } finally {
    clearDesktopConfig();
  }
});

test('unattended raises even the token tier to the autonomy floor', async () => {
  setDesktopConfig({ spendMode: { default: 'token' } });
  try {
    const agent = makeAgent({ mode: 'unattended' });
    const svc = makeService(agent);

    await svc.runTurn(CODING_INPUT);

    assert.equal(agent.maxTurnsDuringChat, 300, 'unattended floor = 300');
  } finally {
    clearDesktopConfig();
  }
});

test('automation origin earns the long-run defaults', async () => {
  setDesktopConfig({ spendMode: { default: 'token' } });
  try {
    const agent = makeAgent({ mode: 'prompt' });
    const svc = makeService(agent);

    await svc.runTurn(CODING_INPUT, 'automation');

    assert.equal(agent.maxTurnsDuringChat, 300, 'automation floor = 300');
  } finally {
    clearDesktopConfig();
  }
});

test('configured maxTurns above the floor is not lowered', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' } });
  try {
    const agent = makeAgent({ mode: 'unattended' });
    agent.maxTurns = 500;
    const svc = makeService(agent);

    await svc.runTurn(CODING_INPUT);

    assert.equal(agent.maxTurnsDuringChat, 500, 'floor semantics: configured 500 preserved');
    assert.equal(agent.maxTurns, 500, 'configured 500 restored after chat');
  } finally {
    clearDesktopConfig();
  }
});

test('runContinuity.turnsPerCycle is an explicit override', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' }, runContinuity: { turnsPerCycle: 120, subAgentTurnsPerCycle: 40 } });
  try {
    const agent = makeAgent({ mode: 'prompt' });
    const svc = makeService(agent);

    await svc.runTurn(CODING_INPUT);

    assert.equal(agent.maxTurnsDuringChat, 120, 'explicit turnsPerCycle wins over the tier default');
    assert.ok(
      Object.values(agent.subTurnsDuringChat).every((v) => v >= 40),
      `explicit sub-agent floor applied: ${JSON.stringify(agent.subTurnsDuringChat)}`,
    );
  } finally {
    clearDesktopConfig();
  }
});

test('legacy spendMode.relax still raises the floor (back-compat)', async () => {
  setDesktopConfig({ spendMode: { default: 'coding', relax: { turns: 500, subAgentTurns: 90 } } });
  try {
    const agent = makeAgent({ mode: 'unattended' });
    const original = { ...agent.subTurns };
    const svc = makeService(agent);

    await svc.runTurn(CODING_INPUT);

    assert.equal(agent.maxTurnsDuringChat, 500, 'legacy override turns=500 applied');
    assert.ok(
      Object.values(agent.subTurnsDuringChat).every((v) => v >= 90),
      `legacy override subAgentTurns=90 applied: ${JSON.stringify(agent.subTurnsDuringChat)}`,
    );
    assert.equal(agent.maxTurns, 25, 'parent maxTurns restored after chat');
    assert.deepEqual(agent.subTurns, original, 'sub-agent budgets restored after chat');
  } finally {
    clearDesktopConfig();
  }
});

test('turn budgets are restored even when chat() throws', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' } });
  try {
    const agent = makeAgent({ mode: 'prompt' });
    const original = { ...agent.subTurns };
    agent.chat = async () => { throw new Error('boom'); };
    const svc = makeService(agent);

    await assert.rejects(() => svc.runTurn(CODING_INPUT), /boom/);

    assert.equal(agent.maxTurns, 25, 'parent maxTurns restored after throw');
    assert.deepEqual(agent.subTurns, original, 'sub-agent budgets restored after throw');
  } finally {
    clearDesktopConfig();
  }
});

// ---------------------------------------------------------------------------
// The RUN budget handed to the core (Phase 1): the per-cycle cap becomes a
// checkpoint, and these limits are the only hard turn stop.
// ---------------------------------------------------------------------------

test('coding hands the core an auto-continue run policy with the 6h wall clock', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' } });
  try {
    const agent = makeAgent({ mode: 'prompt' });
    const svc = makeService(agent);

    await svc.runTurn(CODING_INPUT);

    assert.equal(agent.runPolicies.length, 1, 'exactly one run policy per run');
    assert.deepEqual(agent.runPolicies[0], {
      mode: 'auto',
      maxCycles: 30,
      maxRunMs: 6 * 60 * 60 * 1000,
    });
  } finally {
    clearDesktopConfig();
  }
});

test('token hands the core a manual policy (no surprise auto-continue)', async () => {
  setDesktopConfig({ spendMode: { default: 'token' } });
  try {
    const agent = makeAgent({ mode: 'prompt' });
    const svc = makeService(agent);

    await svc.runTurn(CODING_INPUT);

    assert.equal(agent.runPolicies[0].mode, 'manual');
  } finally {
    clearDesktopConfig();
  }
});

test('runContinuity.mode "off" is passed through to the core', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' }, runContinuity: { mode: 'off' } });
  try {
    const agent = makeAgent({ mode: 'prompt' });
    const svc = makeService(agent);

    await svc.runTurn(CODING_INPUT);

    assert.equal(agent.runPolicies[0].mode, 'off', 'legacy behaviour on request');
  } finally {
    clearDesktopConfig();
  }
});

test('a core without setRunPolicy (older pin) still runs the turn', async () => {
  setDesktopConfig({ spendMode: { default: 'coding' } });
  try {
    const agent = makeAgent({ mode: 'prompt' });
    delete agent.setRunPolicy;
    const svc = makeService(agent);

    await svc.runTurn(CODING_INPUT);

    assert.equal(agent.maxTurnsDuringChat, 300, 'turn floors still apply');
  } finally {
    clearDesktopConfig();
  }
});
