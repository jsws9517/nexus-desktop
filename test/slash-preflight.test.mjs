/**
 * Slash commands must not queue behind pre-turn LLM work.
 *
 * Regression for the /paths hang on long resumed sessions: chat() used to run
 * the MCP tool-cache warmup (up to 5s) and proactiveSummarize() (an LLM call
 * with a 120s timeout) before even recognizing a slash command. Pure slash
 * commands now skip both; LLM-backed slash commands and plain messages keep
 * the preflight. The post-resume compression is deferred out of startSession()
 * (which gates every session-worker RPC) to the next real model turn.
 */

import './sandbox-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');
const { AgentService } = await import(pathToFileURL(join(dist, 'agent', 'service.js')));

function makeService(overrides = {}) {
  const svc = new AgentService();
  const counts = { warmups: 0, summaries: 0, turns: 0, compresses: 0 };
  const context = {
    hasRealSystemPrompt: () => false,
    getTokenCount: () => 200_000,
    getLastSummaryTokenCount: () => 0,
    getSummaryThresholdTokens: () => 100_000,
    getMessages: () => new Array(10).fill({ role: 'user', content: 'x' }),
    getSummaryAfterMsgs: () => 4,
    getSummaryCount: () => 0,
    proactiveSummarize: async () => { counts.summaries++; },
    compress: async () => { counts.compresses++; },
    ...overrides.context,
  };
  const fake = {
    config: {
      getContextWindow: () => 500_000,
      getModelContextLimit: () => 500_000,
      getActiveProvider: () => 'p',
      getProvider: () => ({ baseUrl: 'https://example.test' }),
      ...overrides.config,
    },
    provider: { model: 'test-model' },
    context,
    isBusy: () => false,
    getCurrentSessionId: () => 'sess-preflight',
    session: {
      addMessage: () => {},
      get: () => undefined,
      rename: () => {},
    },
    ...overrides.agent,
  };
  svc.agent = fake;
  svc.refreshMcpToolCache = async () => { counts.warmups++; };
  svc.runTurn = async () => { counts.turns++; };
  return { svc, counts };
}

test('pure slash command (/paths) skips MCP warmup and proactiveSummarize', async () => {
  const { svc, counts } = makeService();

  await svc.chat('/paths');

  assert.equal(counts.warmups, 0, 'must not wait on the MCP tool cache');
  assert.equal(counts.summaries, 0, 'must not run proactiveSummarize');
  assert.equal(counts.turns, 1, 'the slash command still reaches the core turn');
});

test('plain user message keeps MCP warmup and proactiveSummarize', async () => {
  const { svc, counts } = makeService();

  await svc.chat('hello there');

  assert.equal(counts.warmups, 1);
  assert.equal(counts.summaries, 1);
  assert.equal(counts.turns, 1);
});

test('LLM-backed slash command (/plan) keeps preflight', async () => {
  const { svc, counts } = makeService();

  await svc.chat('/plan build a widget');

  assert.equal(counts.warmups, 1);
  assert.equal(counts.summaries, 1);
  assert.equal(counts.turns, 1);
});

test('startSession defers post-resume compress to the next real model turn', async () => {
  const { svc, counts } = makeService({
    context: {
      getTokenCount: () => 490_000, // > 95% of the 500k limit
    },
    config: {
      getModelContextLimit: () => 500_000,
    },
    agent: {
      startSession: async () => 'sess-preflight',
    },
  });

  await svc.startSession(undefined, 'sess-preflight');
  assert.equal(counts.compresses, 0, 'startSession must not await compression');
  assert.equal(svc.pendingPostResumeCompress, 'sess-preflight');

  // A pure slash command still does not trigger the deferred compression.
  await svc.chat('/paths');
  assert.equal(counts.compresses, 0);
  assert.equal(svc.pendingPostResumeCompress, 'sess-preflight');

  // The next plain message runs it before proceeding.
  await svc.chat('continue');
  assert.equal(counts.compresses, 1);
  assert.equal(svc.pendingPostResumeCompress, null);
  assert.equal(counts.turns, 2);
});
