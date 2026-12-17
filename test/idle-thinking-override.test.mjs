/**
 * Idle-thinking override knobs: desktop.json `spendMode.idleThinkingTokens`
 * (per-tier threshold, 0 = that tier off) + `spendMode.idleWarningEnabled`
 * (master off-switch). Drives the worker-side resolution in
 * AgentService.getSpendContext and pins the lost-field guarantees: a worker
 * spend-mode write must never drop the override sub-keys.
 *
 *  - per-tier value      -> the tier's threshold
 *  - per-tier 0          -> that tier's idle warning off
 *  - master off          -> off for every tier (beats any per-tier value)
 *  - default write       -> preserves the sub-keys (no clobber)
 *  - provider-mode write -> preserves the sub-keys (no clobber)
 *
 * Runs against the sandbox NEXUS_CONFIG_DIR (sandbox-env.mjs); the real
 * ~/.nexus/desktop.json is never touched.
 */

import './sandbox-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

const { AgentService } = await import(pathToFileURL(join(dist, 'agent', 'service.js')));
const store = await import(pathToFileURL(join(dist, 'agent', 'spend-mode-store.js')));
const { invalidateDesktopConfigCache } = await import(
  pathToFileURL(join(dist, 'agent', 'desktop-config.js'))
);
const { SPEND_POLICIES } = await import(pathToFileURL(join(dist, 'shared', 'spend-policy.js')));

const PROVIDER = 'idle-override';
// A coding-plan host so `writeProviderMode` keeps a stable host in the record.
const BASE = 'https://open.bigmodel.cn/api/anthropic';

function desktopPath() {
  return join(process.env.NEXUS_CONFIG_DIR, 'desktop.json');
}

function makeService() {
  const svc = new AgentService();
  svc.agent = {
    config: { getActiveProvider: () => PROVIDER, getProvider: () => ({ baseUrl: BASE }) },
    provider: { model: 'idle-model' },
    isBusy: () => false,
  };
  return svc;
}

/** Write the whole spendMode section (fresh file), then bust both caches. */
function writeSpendMode(section) {
  mkdirSync(process.env.NEXUS_CONFIG_DIR, { recursive: true });
  writeFileSync(desktopPath(), JSON.stringify({ spendMode: { v: 1, ...section } }, null, 2));
  store.invalidateSpendModeCache();
  invalidateDesktopConfigCache();
}

function resetSandbox() {
  if (existsSync(desktopPath())) rmSync(desktopPath());
  store.invalidateSpendModeCache();
  invalidateDesktopConfigCache();
}

const effIdle = () => makeService().getSpendContext().policy.idleThinkingTokens;

test('idle: no override -> the tier default applies', () => {
  resetSandbox();
  writeSpendMode({ default: 'coding', providers: {} });
  assert.equal(effIdle(), SPEND_POLICIES.coding.idleThinkingTokens);
});

test('idle: a per-tier threshold override wins over the default', () => {
  resetSandbox();
  writeSpendMode({ default: 'coding', idleThinkingTokens: { coding: 16000 } });
  assert.equal(effIdle(), 16000);
});

test('idle: a per-tier 0 disables the idle reminder for that tier', () => {
  resetSandbox();
  writeSpendMode({ default: 'coding', idleThinkingTokens: { coding: 0 } });
  assert.equal(effIdle(), 0);
});

test('idle: the master off-switch beats a per-tier value', () => {
  resetSandbox();
  writeSpendMode({
    default: 'coding',
    idleWarningEnabled: false,
    idleThinkingTokens: { coding: 16000 },
  });
  assert.equal(effIdle(), 0);
});

test('idle: the master off-switch applies with no per-tier value set', () => {
  resetSandbox();
  writeSpendMode({ default: 'token', idleWarningEnabled: false });
  assert.equal(effIdle(), 0);
});

test('idle: an override on another tier does not affect the active tier', () => {
  resetSandbox();
  // coding is active, but only `free` is overridden -> coding keeps its default.
  writeSpendMode({ default: 'coding', idleThinkingTokens: { free: 8000 } });
  assert.equal(effIdle(), SPEND_POLICIES.coding.idleThinkingTokens);
});

test('idle: a /billing default write preserves the override sub-keys', () => {
  resetSandbox();
  writeSpendMode({
    default: 'coding',
    idleThinkingTokens: { coding: 16000 },
    idleWarningEnabled: false,
  });
  const res = store.writeDefaultMode('coding');
  assert.equal(res.ok, true);
  const file = JSON.parse(readFileSync(desktopPath(), 'utf-8'));
  assert.deepEqual(file.spendMode.idleThinkingTokens, { coding: 16000 });
  assert.equal(file.spendMode.idleWarningEnabled, false);
  // Still resolved correctly after the worker write.
  store.invalidateSpendModeCache();
  invalidateDesktopConfigCache();
  assert.equal(effIdle(), 0); // master off still wins
});

test('idle: a provider-mode write preserves the override sub-keys', () => {
  resetSandbox();
  writeSpendMode({ default: 'coding', idleThinkingTokens: { coding: 8000 } });
  const res = store.writeProviderMode(PROVIDER, BASE, 'free');
  assert.equal(res.ok, true);
  const file = JSON.parse(readFileSync(desktopPath(), 'utf-8'));
  assert.deepEqual(file.spendMode.idleThinkingTokens, { coding: 8000 });
  // A manual `free` entry now exists; the coding override is untouched.
  assert.equal(file.spendMode.providers?.[PROVIDER]?.mode, 'free');
});
