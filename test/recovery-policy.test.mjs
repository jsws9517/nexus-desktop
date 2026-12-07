/**
 * Recover-first guards (src/agent/recovery-policy.ts).
 *
 * The contract: a guard's FIRST verdict steers the model; a second verdict of
 * the same guard with no progress since that steer stops the turn. Real
 * progress anywhere clears every pending marker, so a later trip is a new
 * incident. `off` never recovers.
 *
 * Run: node --test test/recovery-policy.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');
const {
  RecoveryController,
  GUARD_STEER,
  GUARD_KINDS,
  guardStopKind,
  buildResumePrompt,
} = await import(pathToFileURL(join(dist, 'agent', 'recovery-policy.js')).href);

test('first trip recovers, second trip without progress stops', () => {
  const r = new RecoveryController({ enabled: true });
  assert.deepEqual(r.tryRecover('thinking_loop'), { recover: true, attempt: 1 });
  // No progress since the steer: the same guard must not steer again.
  assert.deepEqual(r.tryRecover('thinking_loop'), {
    recover: false,
    attempt: 2,
    reason: 'no_progress_since_last',
  });
});

test('progress clears every pending recovery', () => {
  const r = new RecoveryController({ enabled: true });
  assert.equal(r.tryRecover('repetition').recover, true);
  r.noteProgress();
  assert.equal(r.tryRecover('repetition').recover, false, 'per-kind cap is 1 by default');
});

test('a different guard still earns its own recovery', () => {
  const r = new RecoveryController({ enabled: true, maxPerRun: 4 });
  assert.equal(r.tryRecover('thinking_loop').recover, true);
  assert.equal(r.tryRecover('repetition').recover, true);
  assert.equal(r.tryRecover('correction_l4').recover, true);
  assert.equal(r.tryRecover('session_budget').recover, true);
  assert.deepEqual(r.tryRecover('thinking_loop'), {
    recover: false,
    attempt: 2,
    reason: 'no_progress_since_last',
  });
  assert.equal(r.snapshot().used, 4);
});

test('the per-run budget cannot be exceeded even with progress', () => {
  const r = new RecoveryController({ enabled: true, maxPerKind: 5, maxPerRun: 2 });
  assert.equal(r.tryRecover('thinking_loop').recover, true);
  r.noteProgress();
  assert.equal(r.tryRecover('repetition').recover, true);
  r.noteProgress();
  assert.deepEqual(r.tryRecover('correction_l4'), {
    recover: false,
    attempt: 1,
    reason: 'budget',
  });
});

test('off never recovers', () => {
  const r = new RecoveryController({ enabled: false });
  assert.deepEqual(r.tryRecover('thinking_loop'), {
    recover: false,
    attempt: 1,
    reason: 'disabled',
  });
});

test('every guard maps to a run stop kind and has steer text', () => {
  assert.deepEqual([...GUARD_KINDS].sort(), [
    'correction_l4',
    'repetition',
    'session_budget',
    'thinking_loop',
  ]);
  assert.equal(guardStopKind('session_budget'), 'budget');
  assert.equal(guardStopKind('correction_l4'), 'repetition');
  assert.equal(guardStopKind('thinking_loop'), 'thinking_loop');
  for (const kind of GUARD_KINDS) {
    assert.match(GUARD_STEER[kind], /<harness_correction/);
    assert.ok(GUARD_STEER[kind].length > 80, `${kind} steer must be actionable`);
  }
});

test('the resume prompt is a continuation, not a restart', () => {
  const text = buildResumePrompt('the model stream stalled before the task finished');
  assert.match(text, /checkpoint, NOT a new task/);
  assert.match(text, /Continue the SAME task/);
  assert.match(text, /do not restart/);
  assert.match(text, /switch strategy/);
});
