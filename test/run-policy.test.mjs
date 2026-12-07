/**
 * Run policy resolver (src/shared/run-policy.ts) — the budget matrix that
 * replaced the old `shouldRelaxTurns()` predicate.
 *
 * Run: node --test test/run-policy.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');
const {
  resolveRunPolicy,
  normalizeRunContinuity,
  describeRunPolicy,
  DEFAULT_RUN_CONTINUITY,
} = await import(pathToFileURL(join(dist, 'shared', 'run-policy.js')).href);

test('coding tier: long-run defaults on every permission mode', () => {
  for (const permissionMode of ['prompt', 'auto', 'basic', 'unattended']) {
    const p = resolveRunPolicy({ spend: 'coding', permissionMode, origin: 'user' });
    assert.equal(p.turnsPerCycle, 300, `coding/${permissionMode} turns`);
    assert.equal(p.subAgentTurnsPerCycle, 90, `coding/${permissionMode} sub-agent turns`);
    assert.equal(p.streamIdleMs, 600_000, `coding/${permissionMode} stream idle`);
    assert.equal(p.continuity, 'auto', `coding/${permissionMode} continuity`);
  }
});

test('free tier: patient but tighter than coding, auto-continue', () => {
  const p = resolveRunPolicy({ spend: 'free', permissionMode: 'prompt' });
  assert.equal(p.turnsPerCycle, 200);
  assert.equal(p.subAgentTurnsPerCycle, 60);
  assert.equal(p.continuity, 'auto');
});

test('token tier: configured value kept, manual continuity', () => {
  const p = resolveRunPolicy({ spend: 'token', permissionMode: 'auto' });
  assert.equal(p.turnsPerCycle, 0, '0 means "do not relax the configured value"');
  assert.equal(p.subAgentTurnsPerCycle, 0);
  assert.equal(p.continuity, 'manual');
  assert.equal(p.streamIdleMs, 300_000);
});

test('autonomy (unattended / automation) raises any tier to 300/90', () => {
  for (const input of [
    { spend: 'token', permissionMode: 'unattended', origin: 'user' },
    { spend: 'token', permissionMode: 'prompt', origin: 'automation' },
  ]) {
    const p = resolveRunPolicy(input);
    assert.equal(p.autonomous, true);
    assert.equal(p.turnsPerCycle, 300);
    assert.equal(p.subAgentTurnsPerCycle, 90);
    assert.equal(p.continuity, 'auto');
  }
});

test('explicit runContinuity fields win over every default', () => {
  const p = resolveRunPolicy({
    spend: 'coding',
    permissionMode: 'prompt',
    settings: { turnsPerCycle: 120, subAgentTurnsPerCycle: 40, streamIdleMs: 120_000, mode: 'off', maxMinutes: 60 },
  });
  assert.equal(p.turnsPerCycle, 120);
  assert.equal(p.subAgentTurnsPerCycle, 40);
  assert.equal(p.streamIdleMs, 120_000);
  assert.equal(p.continuity, 'off');
  assert.equal(p.maxRunMs, 60 * 60_000);
});

test('legacy spendMode.relax acts as a floor and never lowers a setting', () => {
  const p = resolveRunPolicy({ spend: 'coding', legacyRelax: { turns: 500, subAgentTurns: 120 } });
  assert.equal(p.turnsPerCycle, 500);
  assert.equal(p.subAgentTurnsPerCycle, 120);

  const explicit = resolveRunPolicy({
    spend: 'coding',
    settings: { turnsPerCycle: 80 },
    legacyRelax: { turns: 500 },
  });
  assert.equal(explicit.turnsPerCycle, 80, 'explicit user value wins over the legacy floor');
});

test('run wall clock: 6h default, 0 = unlimited, >24h dropped', () => {
  assert.equal(resolveRunPolicy({ spend: 'coding' }).maxRunMs, 360 * 60_000);
  assert.equal(
    resolveRunPolicy({ spend: 'coding', settings: { maxMinutes: 0 } }).maxRunMs,
    0,
  );
  assert.equal(
    resolveRunPolicy({ spend: 'coding', settings: { maxMinutes: 1441 } }).maxRunMs,
    360 * 60_000,
    'out-of-range minutes are dropped, not clamped upward',
  );
});

test('normalizer rejects garbage without widening a safety limit', () => {
  const n = normalizeRunContinuity({
    mode: 'sometimes',
    maxMinutes: 'lots',
    maxCycles: 10_000,
    turnsPerCycle: -3,
    streamIdleMs: 10,
    toolExecMinutes: 100_000,
    continueOn: ['turn_cap', 'nonsense', 'budget'],
  });
  assert.deepEqual(n, {});
  assert.deepEqual(DEFAULT_RUN_CONTINUITY.continueOn, [
    'turn_cap',
    'stalled',
    'thinking_loop',
    'repetition',
    'budget',
  ]);
});

test('an explicit empty continueOn list is preserved (never auto-continue)', () => {
  const n = normalizeRunContinuity({ continueOn: [] });
  assert.deepEqual(n.continueOn, []);
  const p = resolveRunPolicy({ spend: 'coding', settings: { continueOn: [] } });
  assert.deepEqual(p.continueOn, []);
});

test('tool silence budget: tier default, autonomy floor, explicit override', () => {
  // A long silent build must not be killed at the 300s remote-watchdog value.
  assert.equal(resolveRunPolicy({ spend: 'coding' }).toolExecMs, 30 * 60_000);
  assert.equal(resolveRunPolicy({ spend: 'free' }).toolExecMs, 30 * 60_000);
  assert.equal(resolveRunPolicy({ spend: 'token' }).toolExecMs, 15 * 60_000);
  assert.equal(
    resolveRunPolicy({ spend: 'token', permissionMode: 'unattended' }).toolExecMs,
    60 * 60_000,
    'unattended earns the longest silence budget',
  );
  assert.equal(
    resolveRunPolicy({ spend: 'coding', settings: { toolExecMinutes: 45 } }).toolExecMs,
    45 * 60_000,
    'explicit minutes win',
  );
  assert.equal(
    resolveRunPolicy({ spend: 'coding', settings: { toolExecMinutes: 5000 } }).toolExecMs,
    30 * 60_000,
    'out of range falls back to the tier default',
  );
});

test('describeRunPolicy is a one-line, non-empty summary', () => {
  const line = describeRunPolicy(resolveRunPolicy({ spend: 'coding' }));
  assert.match(line, /turns\/cycle 300/);
  assert.match(line, /continuity auto/);
  assert.match(line, /run ≤ 360min/);
  assert.match(line, /tool silence 30min/);
});
