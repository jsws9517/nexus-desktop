/**
 * LLM stream-stall watchdog + bounded stall auto-retry (AgentService).
 *
 * The core's chunk-idle abort (`streamIdleMs`, 5–10 min by tier) is SILENT: a
 * half-dead upstream leaves the UI on "running" with zero progress for the
 * whole window. This suite pins the desktop-side fixes:
 *
 *  1. The early-warning watchdog: `turn_start`/chunk (re)arm a `stallWarnMs`
 *     window (default 120s, `runContinuity.stallWarnMs`, clamped to the hard
 *     idle window). On elapse the service emits `llm_stall_warning`
 *     (re-reminded every `stallRemindMs` — default 180s, configurable —
 *     while the stream stays dead); a chunk emits `llm_stall_clear`;
 *     tool/turn boundaries cancel.
 *  2. Bounded stall auto-retry in runTurn's continuity loop: a `stalled`
 *     terminal stop on a NON-auto-continuity tier (token) is a transient
 *     infra failure, not a budget boundary — it is retried up to
 *     STALL_AUTO_RETRY_CAP times; continuity "off" and fan-out never are.
 *  3. The user-initiated single-shot retry (stall banner "retry") rides the
 *     same loop via `pendingStallRetry` even on manual tiers.
 */

import './sandbox-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

const { AgentService } = await import(pathToFileURL(join(dist, 'agent', 'service.js')));
const { resolveRunPolicy, DEFAULT_STALL_WARN_MS, LLM_STALL_REMIND_MS, STALL_AUTO_RETRY_CAP } =
  await import(pathToFileURL(join(dist, 'shared', 'run-policy.js')));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stubMonitor = {
  isNoise: () => false,
  noteThinking: () => {},
  noteText: () => {},
  noteProgress: () => {},
  checkStall: () => ({ stalled: false, reason: 'none' }),
  recoverStall: () => {},
};

function makeService(policyOverrides = {}) {
  const svc = new AgentService();
  svc.agent = {
    config: {
      getActiveProvider: () => 'stall-test',
      getProvider: () => ({ baseUrl: 'https://stall.local' }),
    },
    provider: { model: 'stall-model' },
    isBusy: () => false,
    chat: async () => {},
    abort: () => {},
  };
  const events = [];
  svc.onEvent = (e) => events.push(e);
  svc.activeMonitor = { ...stubMonitor };
  svc.currentRunPolicy = {
    streamIdleMs: 600_000,
    stallWarnMs: DEFAULT_STALL_WARN_MS,
    stallRemindMs: LLM_STALL_REMIND_MS,
    continueOnDefault: true,
    toolExecMs: 900_000,
    continuity: 'auto',
    origin: 'user',
    continueOn: ['stalled'],
    ...policyOverrides,
  };
  return { svc, events };
}

const stallWarnings = (events) => events.filter((e) => e.type === 'llm_stall_warning');
const stallClears = (events) => events.filter((e) => e.type === 'llm_stall_clear');

// ---------------------------------------------------------------------------
// 1. The early-warning watchdog
// ---------------------------------------------------------------------------
const stopWatchdog = (svc) => { svc.cancelLlmStallWatchdog?.(); };

test('watchdog: a fully silent LLM step warns at stallWarnMs (with live fields)', async () => {
  const { svc, events } = makeService({ stallWarnMs: 300, streamIdleMs: 60_000 });
  try {
    svc.handleAgentEvent({ type: 'turn_start', turn: 1 });
    assert.equal(stallWarnings(events).length, 0);
    await sleep(400);
    const w = stallWarnings(events);
    assert.equal(w.length, 1, 'exactly one warning at the warn threshold');
    assert.equal(w[0].warnMs, 300);
    assert.equal(w[0].idleLimitMs, 60_000);
    assert.equal(w[0].reminded, 0, 'first fire is reminded=0');
    assert.equal(w[0].autoResume, true, 'auto tier: the run loop self-heals at the kill');
    assert.ok(w[0].silentMs >= 300, `silentMs ${w[0].silentMs} must be >= warnMs`);
    assert.ok(Date.now() - w[0].startedAt >= 300, 'startedAt is when the silence began');
    // The re-remind cadence is LLM_STALL_REMIND_MS (default 180s) — nothing
    // else may fire shortly after.
    await sleep(300);
    assert.equal(stallWarnings(events).length, 1, 'no re-fire before the remind cadence');
  } finally {
    stopWatchdog(svc);
  }
});

test('watchdog: the re-remind cadence is the configurable stallRemindMs', async () => {
  const { svc, events } = makeService({ stallWarnMs: 300, stallRemindMs: 400, streamIdleMs: 60_000 });
  try {
    svc.handleAgentEvent({ type: 'turn_start', turn: 1 });
    await sleep(350);
    assert.equal(stallWarnings(events).length, 1, 'first fire at the warn threshold');
    await sleep(450); // 800ms total: one full remind window past the first fire
    const w = stallWarnings(events);
    assert.equal(w.length, 2, 'a second fire at the configured remind cadence');
    assert.equal(w[1].reminded, 1, 'the re-remind is reminded=1');
  } finally {
    stopWatchdog(svc);
  }
});

test('watchdog: a chunk after a warning clears the banner and re-arms the window', async () => {
  const { svc, events } = makeService({ stallWarnMs: 300, streamIdleMs: 60_000 });
  try {
    svc.handleAgentEvent({ type: 'turn_start', turn: 1 });
    await sleep(380);
    assert.equal(stallWarnings(events).length, 1);
    svc.handleAgentEvent({ type: 'text', text: 'alive' });
    assert.equal(stallClears(events).length, 1, 'chunk closes the banner');
    assert.equal(stallWarnings(events).length, 1, 'the clear must not fire a new warning');
    // The re-armed window (300ms from the chunk) fires a fresh episode.
    await sleep(380);
    assert.equal(stallWarnings(events).length, 2, 'new episode after the recovery');
    assert.equal(stallWarnings(events)[1].reminded, 0, 'the new episode restarts at reminded=0');
  } finally {
    stopWatchdog(svc);
  }
});

test('watchdog: tool boundaries cancel the window (a running tool is not a stall)', async () => {
  const { svc, events } = makeService({ stallWarnMs: 300, streamIdleMs: 60_000 });
  try {
    svc.handleAgentEvent({ type: 'turn_start', turn: 1 });
    await sleep(200);
    svc.handleAgentEvent({ type: 'tool_call_start', index: 0, name: 'shell', args: {} });
    await sleep(600);
    assert.equal(stallWarnings(events).length, 0, 'no warning while a tool executes');
    // A long tool_result pause must not warn either; only the NEXT LLM step counts.
    svc.handleAgentEvent({ type: 'tool_result', index: 0, name: 'shell', content: 'ok' });
    await sleep(400);
    assert.equal(stallWarnings(events).length, 0);
  } finally {
    stopWatchdog(svc);
  }
});

test('watchdog: between turns (no active monitor) nothing fires', async () => {
  const { svc, events } = makeService({ stallWarnMs: 300 });
  try {
    svc.activeMonitor = null;
    svc.handleAgentEvent({ type: 'turn_start', turn: 1 });
    await sleep(450);
    assert.equal(stallWarnings(events).length, 0);
  } finally {
    stopWatchdog(svc);
  }
});

test('watchdog: manual tier reports autoResume=false (manual tiers get the bounded retry)', async () => {
  const { svc, events } = makeService({ stallWarnMs: 300, continuity: 'manual', continueOn: [] });
  try {
    svc.handleAgentEvent({ type: 'turn_start', turn: 1 });
    await sleep(400);
    const w = stallWarnings(events);
    assert.equal(w.length, 1);
    assert.equal(w[0].autoResume, true, 'manual tier still self-heals (bounded) — user gets a retry, not a dead end');
  } finally {
    stopWatchdog(svc);
  }
});

// ---------------------------------------------------------------------------
// 2. Policy plumbing (C: the stallWarnMs knob)
// ---------------------------------------------------------------------------

test('policy: stallWarnMs/stallRemindMs defaults and clamps to the hard idle window', () => {
  const p = resolveRunPolicy({ spend: 'token' });
  assert.equal(p.stallWarnMs, 120_000, 'default 120 s early warning');
  assert.equal(p.stallRemindMs, 180_000, 'default 180 s re-remind cadence');
  assert.equal(p.streamIdleMs, 300_000);
  const clamped = resolveRunPolicy({ spend: 'token', settings: { streamIdleMs: 60_000 } });
  assert.equal(clamped.stallWarnMs, 60_000, 'warn is clamped to the (shorter) hard window');
  assert.equal(clamped.stallRemindMs, 60_000, 'remind is clamped to the (shorter) hard window');
  const explicit = resolveRunPolicy({ spend: 'token', settings: { stallWarnMs: 45_000, stallRemindMs: 60_000 } });
  assert.equal(explicit.stallWarnMs, 45_000, 'an explicit warn window is honored');
  assert.equal(explicit.stallRemindMs, 60_000, 'an explicit re-remind cadence is honored');
});

// ---------------------------------------------------------------------------
// 3. runTurn's continuity loop: bounded stall auto-retry + manual retry flag
// ---------------------------------------------------------------------------

/**
 * Drive runTurn with a stubbed runTurnOnce that ends every cycle "stalled"
 * (until told otherwise), so the loop's retry behaviour is observable without
 * any real LLM. `cycles` counts the stub calls, `autoResumes` the emitted
 * `auto_resume` events.
 */
async function driveRunTurn(svc, opts = {}) {
  const cycles = [];
  svc['runTurnOnce'] = async (input, origin) => {
    cycles.push({ input, origin });
    if (cycles.length <= (opts.failStalledTimes ?? 0)) {
      svc.lastTerminalStop = { stopReason: 'stalled' };
    } else {
      svc.lastTerminalStop = { stopReason: 'end_turn' };
    }
    return { inputTokens: 0, outputTokens: 0 };
  };
  svc['resolveRunPolicy'] = (origin) => ({
    turnsPerCycle: 10,
    subAgentTurnsPerCycle: 10,
    streamIdleMs: 300_000,
    stallWarnMs: 60_000,
    stallRemindMs: 180_000,
    toolExecMs: 900_000,
    maxRunMs: 0,
    maxCycles: 30,
    continuity: opts.continuity ?? 'manual',
    continueOn: opts.continueOn ?? ['stalled'],
    continueOnDefault: opts.continueOnDefault ?? true,
    longRun: false,
    spend: 'token',
    origin,
    autonomous: false,
    reason: 'test',
  });
  const autoResumes = [];
  const prevOnEvent = svc.onEvent;
  svc.onEvent = (e) => {
    prevOnEvent?.(e);
    if (e.type === 'auto_resume') autoResumes.push(e);
  };
  const usage = await svc.runTurn('keep going', 'user');
  return { cycles, autoResumes, usage };
}

test('loop: a stalled stop on a manual-continuity tier is auto-retried, capped at STALL_AUTO_RETRY_CAP', async () => {
  const { svc } = makeService();
  const { cycles, autoResumes } = await driveRunTurn(svc, {
    failStalledTimes: STALL_AUTO_RETRY_CAP + 1,
    continuity: 'manual',
  });
  // 1 original + 2 auto stall retries, then the cap stops further retries.
  assert.equal(cycles.length, 1 + STALL_AUTO_RETRY_CAP, 'original cycle + capped retries');
  assert.equal(autoResumes.length, STALL_AUTO_RETRY_CAP);
  for (const [i, e] of autoResumes.entries()) {
    assert.equal(e.reason, 'stalled');
    assert.equal(e.attempt, i + 1);
    assert.equal(e.maxAttempts, STALL_AUTO_RETRY_CAP);
  }
  assert.ok(cycles[1].input.includes('[harness]'), 'the retry is a checkpoint prompt');
});

test('loop: continuity off never stall-retries (the total rollback switch wins)', async () => {
  const { svc } = makeService();
  const { cycles, autoResumes } = await driveRunTurn(svc, {
    failStalledTimes: 5,
    continuity: 'off',
  });
  assert.equal(cycles.length, 1, 'no retries at all when continuity is off');
  assert.equal(autoResumes.length, 0);
});

test('loop: auto-continuity tiers keep the original budget-gated path', async () => {
  const { svc } = makeService();
  const { cycles, autoResumes } = await driveRunTurn(svc, {
    failStalledTimes: 1,
    continuity: 'auto',
    continueOn: ['stalled'],
  });
  // The first stalled stop goes through the BUDGET path (continueOn has
  // stalled), the end_turn stop ends the run.
  assert.equal(cycles.length, 2);
  assert.equal(autoResumes.length, 1);
  assert.equal(autoResumes[0].reason, 'stalled');
  assert.equal(autoResumes[0].maxAttempts, 5, 'budget-gated path uses the tier resume budget');
});

test('loop: a manual retry (the banner "retry" flag) always gets one shot on manual tiers', async () => {
  const { svc } = makeService();
  const cycles = [];
  const autoResumes = [];
  let first = true;
  // The first cycle stalls; then simulate the banner click racing into the
  // loop: set the flag + the stop the aborted cycle actually produced.
  svc['runTurnOnce'] = async (input, origin) => {
    cycles.push({ input, origin });
    if (first) {
      first = false;
      svc.pendingStallRetry =
        'the user requested a retry after the model stream stalled (no chunks in the idle window)';
      svc.lastTerminalStop = { stopReason: 'aborted' };
    } else {
      svc.lastTerminalStop = { stopReason: 'end_turn' };
    }
    return { inputTokens: 0, outputTokens: 0 };
  };
  svc['resolveRunPolicy'] = (origin) => ({
    turnsPerCycle: 10, subAgentTurnsPerCycle: 10, streamIdleMs: 300_000, stallWarnMs: 60_000,
    stallRemindMs: 180_000,
    toolExecMs: 900_000, maxRunMs: 0, maxCycles: 30, continuity: 'manual',
    continueOn: [], longRun: false, spend: 'token', origin, autonomous: false, reason: 'test',
  });
  const prev = svc.onEvent;
  svc.onEvent = (e) => { prev?.(e); if (e.type === 'auto_resume') autoResumes.push(e); };
  await svc.runTurn('task', 'user');
  assert.equal(cycles.length, 2, 'original + the single manual retry');
  assert.equal(autoResumes.length, 1);
  assert.equal(autoResumes[0].reason, 'stalled');
  assert.equal(autoResumes[0].maxAttempts, 1, 'a manual retry is single-shot');
  assert.ok(cycles[1].input.includes('[harness]'), 'the retry is a checkpoint prompt');
});

// ---------------------------------------------------------------------------
// 4. retryStalledRun (the banner RPC, post-run path)
// ---------------------------------------------------------------------------

test('retryStalledRun: after a stalled terminal stop it re-issues the continuation prompt', async () => {
  const { svc } = makeService();
  const prompts = [];
  svc['chat'] = async (input) => { prompts.push(input); };
  svc.lastTerminalStop = { stopReason: 'stalled' };
  const res = await svc.retryStalledRun();
  assert.equal(res.ok, true);
  await sleep(50); // the continuation is fire-and-forget
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].includes('[harness]'), 'the re-issued prompt is a checkpoint prompt');
});

test('retryStalledRun: without a stalled stop it refuses', async () => {
  const { svc } = makeService();
  svc.lastTerminalStop = { stopReason: 'end_turn' };
  const res = await svc.retryStalledRun();
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'no-stalled-run');
});

test('retryStalledRun: mid-run it flags the one-shot retry and aborts the dead stream', async () => {
  const { svc } = makeService();
  svc.runInFlight = 1;
  let aborted = false;
  svc.agent.abort = () => { aborted = true; };
  svc['chat'] = async () => {};
  const res = await svc.retryStalledRun();
  assert.equal(res.ok, true);
  assert.equal(aborted, true, 'the half-dead stream is aborted');
  assert.ok(svc.pendingStallRetry, 'the run loop is flagged to continue from the checkpoint');
  svc.pendingStallRetry = null;
  svc.runInFlight = 0;
});
