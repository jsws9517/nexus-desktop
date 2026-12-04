/**
 * Root-sidebar initial widths (desktop.json).
 *
 * The width values exposed in 设置 › 外观 must round-trip through the desktop
 * state store and always clamp to the safe fallback range, so a hand-edited or
 * stale value can never squash a panel.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const {
  SIDEBAR_WIDTH_FALLBACK,
  SIDEBAR_WIDTH_MAX,
  clampSidebarWidth,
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
