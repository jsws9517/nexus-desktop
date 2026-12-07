/**
 * Run budget (src/agent/session-budget.ts), Phase 0 semantics:
 *   - the wall clock counts ACTIVE time only — an overnight idle gap or a
 *     conversation continued a day later must not trip the 6h breach;
 *   - a run starts fresh (`beginRun()`), because a budget describes ONE request;
 *   - identical probes only accumulate inside a no-progress window, so the
 *     30th legitimate `npm test` of a long repair is not a "spin".
 *
 * Run: node --test test/run-budget.test.mjs
 */
import './sandbox-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');
const { SessionBudget } = await import(pathToFileURL(join(dist, 'agent', 'session-budget.js')).href);

const MIN = 60_000;

test('an idle overnight gap does not count toward the wall clock', () => {
  let now = 0;
  const b = new SessionBudget({ maxWallClockMs: 4 * 60 * MIN, maxNoProgressSteps: 999, now: () => now });
  b.noteStep({ outcome: 'progress' });
  // Ten hours later: the user came back to a session from yesterday. The gap
  // is idle time, capped at 5 minutes of "active" time.
  now = 10 * 60 * MIN;
  const breaches = b.noteStep({ outcome: 'progress' });
  assert.deepEqual(breaches, [], 'a 10h idle gap must not trip a 4h run wall clock');
  assert.equal(b.snapshot().runElapsedMs, 5 * MIN, 'idle gap contributes at most 5 minutes');
});

test('a genuinely long working run still trips the wall clock', () => {
  let now = 0;
  const b = new SessionBudget({ maxWallClockMs: 4 * 60 * MIN, maxNoProgressSteps: 999, now: () => now });
  let soft = false;
  // 60 real steps, 5 minutes apart = 4h55m of active work.
  for (let i = 0; i < 60; i += 1) {
    const breaches = b.noteStep({ outcome: 'progress' });
    if (breaches.some((x) => x.kind === 'wall_clock' && x.severity === 'soft')) soft = true;
    now += 5 * MIN;
  }
  assert.equal(soft, true, '4h55m of active work trips the 4h soft watchdog');
});

test('beginRun() starts a fresh budget for the next request', () => {
  let now = 0;
  const b = new SessionBudget({ maxNoProgressSteps: 3, now: () => now });
  b.noteStep({ outcome: 'neutral' });
  b.noteStep({ outcome: 'neutral' });
  assert.equal(b.noteStep({ outcome: 'neutral' }).length, 1, 'soft breach in run 1');
  b.beginRun();
  assert.equal(b.snapshot().runSteps, 0);
  assert.equal(b.snapshot().steps, 3, 'session totals survive the run boundary');
  assert.equal(b.snapshot().noProgressStreak, 0);
  assert.equal(b.noteStep({ outcome: 'neutral' }).length, 0, 'no stale breach after beginRun()');
});

test('progress clears the probe window (no "spin" on a legitimate re-run)', () => {
  const b = new SessionBudget({ maxRepeatProbes: 2, maxNoProgressSteps: 999 });
  const key = 'exec_command:npm-test';
  const fired = [];
  for (let i = 0; i < 4; i += 1) fired.push(...b.noteStep({ outcome: 'neutral', probeKeys: [key] }));
  assert.deepEqual(
    fired.map((f) => `${f.kind}/${f.severity}`),
    ['repeat_probe/soft', 'repeat_probe/hard'],
  );

  // The model edits code (progress) and re-runs the same command: this is a
  // new probe window, not a spin.
  b.noteStep({ outcome: 'progress', probeKeys: [key] });
  assert.equal(b.snapshot().topProbe?.count, 1, 'probe counter restarted after progress');
  assert.deepEqual(b.noteStep({ outcome: 'neutral', probeKeys: [key] }), []);
  assert.deepEqual(b.noteStep({ outcome: 'neutral', probeKeys: [key] }), [], 'soft already fired once');
});
