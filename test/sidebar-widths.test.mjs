/**
 * Root-sidebar initial widths (desktop.json).
 *
 * The width values exposed in 设置 › 外观 must round-trip through the desktop
 * state store and always clamp to the safe fallback range, so a hand-edited or
 * stale value can never squash a panel.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const {
  SIDEBAR_WIDTH_FALLBACK,
  SIDEBAR_WIDTH_MAX,
  clampSidebarWidth,
  WORKBENCH_SHARE_DEFAULT,
  WORKBENCH_SHARE_MIN,
  WORKBENCH_SHARE_MAX,
  clampWorkbenchShare,
} = await import('../dist/shared/constants.js');
const { createDesktopState } = await import('../dist/main/desktop-state.js');

test('clampSidebarWidth keeps every width inside the safe fallback range', () => {
  assert.equal(clampSidebarWidth(undefined), SIDEBAR_WIDTH_FALLBACK);
  assert.equal(clampSidebarWidth(NaN), SIDEBAR_WIDTH_FALLBACK);
  assert.equal(clampSidebarWidth('600'), SIDEBAR_WIDTH_FALLBACK);
  assert.equal(clampSidebarWidth(10), SIDEBAR_WIDTH_FALLBACK);
  assert.equal(clampSidebarWidth(320.4), 320);
  assert.equal(clampSidebarWidth(9999), SIDEBAR_WIDTH_MAX);
});

test('clampWorkbenchShare keeps the lower panel usable (50–100%)', () => {
  assert.equal(clampWorkbenchShare(undefined), WORKBENCH_SHARE_DEFAULT);
  assert.equal(clampWorkbenchShare(NaN), WORKBENCH_SHARE_DEFAULT);
  assert.equal(clampWorkbenchShare('75'), WORKBENCH_SHARE_DEFAULT);
  assert.equal(clampWorkbenchShare(10), WORKBENCH_SHARE_MIN);
  assert.equal(clampWorkbenchShare(75.4), 75);
  assert.equal(clampWorkbenchShare(1000), WORKBENCH_SHARE_MAX);
});

test('desktop-state round-trips the workbench share and clamps bad input', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'nexus-workbench-share-'));
  process.env.NEXUS_CONFIG_DIR = tmp;
  try {
    const fresh = createDesktopState();
    assert.equal(fresh.getWorkbenchShare(), WORKBENCH_SHARE_DEFAULT);

    fresh.setWorkbenchShare(100);
    assert.equal(fresh.getWorkbenchShare(), WORKBENCH_SHARE_MAX);

    // Too-small / non-finite input falls back to the safe range.
    fresh.setWorkbenchShare(5);
    assert.equal(fresh.getWorkbenchShare(), WORKBENCH_SHARE_MIN);

    // Survives a fresh instance (desktop.json round-trip).
    const reread = createDesktopState();
    assert.equal(reread.getWorkbenchShare(), WORKBENCH_SHARE_MIN);

    writeFileSync(join(tmp, 'desktop.json'), JSON.stringify({ workbenchShare: 140 }), 'utf-8');
    const bad = createDesktopState();
    assert.equal(bad.getWorkbenchShare(), WORKBENCH_SHARE_MAX);
  } finally {
    delete process.env.NEXUS_CONFIG_DIR;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('desktop-state round-trips sidebar widths and clamps bad input', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'nexus-sidebar-widths-'));
  process.env.NEXUS_CONFIG_DIR = tmp;
  try {
    // Absent → null, so the renderer can migrate its localStorage seed.
    const fresh = createDesktopState();
    assert.deepEqual(fresh.getSidebarWidths(), { left: null, right: null });

    fresh.setSidebarWidths({ left: 320, right: 9999 });
    assert.deepEqual(fresh.getSidebarWidths(), { left: 320, right: SIDEBAR_WIDTH_MAX });

    // A too-small update clamps to the fallback; the other side is untouched.
    fresh.setSidebarWidths({ left: 10 });
    assert.deepEqual(fresh.getSidebarWidths(), { left: SIDEBAR_WIDTH_FALLBACK, right: SIDEBAR_WIDTH_MAX });

    // Survives a fresh instance (desktop.json round-trip).
    const reread = createDesktopState();
    assert.deepEqual(reread.getSidebarWidths(), { left: SIDEBAR_WIDTH_FALLBACK, right: SIDEBAR_WIDTH_MAX });

    // Hand-edited values: non-numeric → null (migrate), numeric → clamped.
    writeFileSync(
      join(tmp, 'desktop.json'),
      JSON.stringify({ leftSidebarWidth: 'wide', rightSidebarWidth: 12 }),
      'utf-8',
    );
    const bad = createDesktopState();
    assert.deepEqual(bad.getSidebarWidths(), { left: null, right: SIDEBAR_WIDTH_FALLBACK });
  } finally {
    delete process.env.NEXUS_CONFIG_DIR;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('desktop-state patches runContinuity.stallWarnMs without clobbering worker keys', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'nexus-stall-warn-'));
  process.env.NEXUS_CONFIG_DIR = tmp;
  try {
    // Absent → null (the worker falls back to its 120 s default).
    const fresh = createDesktopState();
    assert.equal(fresh.getStallWarnMs(), null);

    // The /billing worker writes the full block first (spend-mode-store.ts).
    writeFileSync(
      join(tmp, 'desktop.json'),
      JSON.stringify({
        runContinuity: {
          v: 1,
          mode: 'long',
          minutes: 30,
          cycles: 3,
          turns: 300,
          streamIdleMs: 600_000,
        },
      }),
      'utf-8',
    );
    const read = createDesktopState();
    read.setStallWarnMs(90_000);
    assert.equal(read.getStallWarnMs(), 90_000);

    // The main-side merge-write keeps every worker-owned key alive.
    const onDisk = JSON.parse(
      // Read through a fresh instance so we check what was flushed, not the cache.
      new readFileSync(join(tmp, 'desktop.json')),
    );
    assert.equal(onDisk.runContinuity.mode, 'long');
    assert.equal(onDisk.runContinuity.turns, 300);
    assert.equal(onDisk.runContinuity.stallWarnMs, 90_000);

    // Clearing restores the default path without dropping the worker keys.
    read.setStallWarnMs(null);
    assert.equal(read.getStallWarnMs(), null);
    const cleared = JSON.parse(new readFileSync(join(tmp, 'desktop.json')));
    assert.equal(cleared.runContinuity.stallWarnMs, undefined);
    assert.equal(cleared.runContinuity.mode, 'long');

    // The re-remind cadence patch follows the same merge contract.
    read.setStallRemindMs(240_000);
    assert.equal(read.getStallRemindMs(), 240_000);
    const reminded = JSON.parse(new readFileSync(join(tmp, 'desktop.json')));
    assert.equal(reminded.runContinuity.stallRemindMs, 240_000);
    assert.equal(reminded.runContinuity.mode, 'long', 'worker keys survive the remind patch');
    read.setStallRemindMs(null);
    assert.equal(read.getStallRemindMs(), null);
    const clearedRemind = JSON.parse(new readFileSync(join(tmp, 'desktop.json')));
    assert.equal(clearedRemind.runContinuity.stallRemindMs, undefined);
  } finally {
    delete process.env.NEXUS_CONFIG_DIR;
    rmSync(tmp, { recursive: true, force: true });
  }
});
