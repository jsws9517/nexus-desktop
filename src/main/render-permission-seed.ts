/**
 * Boot-time, append-only seed of the render tools into the permission
 * allowlist (`~/.nexus/config.json` → `permissions.allowlist`).
 *
 * Why: in `auto`/`unattended` modes the core only auto-approves a tool when
 * its name appears in the allowlist (an explicit entry, no `'*'` wildcard in
 * any preset). `render_inspect` / `render_compare` are read-only by
 * construction (the offscreen window renders and measures; the only writes
 * are the capture PNG and temp copies), so they belong in the allowlist
 * exactly like `fetch` and `get_current_time`. Seeding keeps unattended
 * visual-QA loops from dead-ending on a permission prompt.
 *
 * Rules:
 *   - append-only: user entries are read back and written verbatim;
 *   - no-op when both tools are already present (no needless rewrite,
 *     which would race a concurrent config-save);
 *   - must run BEFORE the first worker's Agent constructor reads the file
 *     (src/main/index.ts calls it ahead of startWorker()); session workers
 *     re-read on hot restart, so one seed covers the whole process.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { logger } from '../shared/logger.js';

export const RENDER_TOOL_NAMES = ['render_inspect', 'render_compare'];
/**
 * Every boot-seeded tool: the render family plus the headless URL capture
 * tool. `url_screenshots` is read-only by construction too (offscreen window
 * renders a running app; the only writes are the capture PNGs in the
 * auto-authorized `nexus-image-*` temp dirs), so it belongs in the same
 * allowlist or unattended "screenshot every tab" loops dead-end on a prompt.
 */
export const BOOT_SEED_TOOL_NAMES: string[] = [...RENDER_TOOL_NAMES, 'url_screenshots'];

function configPath(): string {
  // NEXUS_CONFIG_DIR mirrors the core's config resolution (tests pin it).
  return join(process.env.NEXUS_CONFIG_DIR || join(homedir(), '.nexus'), 'config.json');
}

export interface SeedReport {
  /** True when the file was rewritten; false for no-op / file absent / failure. */
  wrote: boolean;
  error?: string;
}

export function seedRenderPermissions(): SeedReport {
  const p = configPath();
  if (!existsSync(p)) {
    // The core creates config.json on its first save; seeding an empty file
    // would race its defaults — skip, the next launch will seed.
    return { wrote: false };
  }
  try {
    const cfg = JSON.parse(readFileSync(p, 'utf-8')) as {
      permissions?: { allowlist?: unknown };
    } & Record<string, unknown>;
    if (!cfg.permissions || typeof cfg.permissions !== 'object') {
      cfg.permissions = {};
    }
    if (!Array.isArray(cfg.permissions.allowlist)) {
      cfg.permissions.allowlist = [];
    }
    // config.json is written by the core with string entries; the `unknown`
    // slot in the parse type just means "not structurally checked".
    const al = cfg.permissions.allowlist as unknown as string[];
    const missing = BOOT_SEED_TOOL_NAMES.filter((n) => !al.includes(n));
    if (missing.length === 0) return { wrote: false };
    for (const n of missing) al.push(n);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(cfg, null, 2));
    logger.info(`[render-permission] allowlist seeded += ${missing.join(', ')}`);
    return { wrote: true };
  } catch (e) {
    // Non-fatal: the tools still work, they just prompt once in unattended.
    logger.warn(`[render-permission] allowlist seed failed: ${e instanceof Error ? e.message : String(e)}`);
    return { wrote: false, error: e instanceof Error ? e.message : String(e) };
  }
}
