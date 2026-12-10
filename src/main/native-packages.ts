/**
 * Desktop "Native Packages" — a complete, CLI-free install surface for the
 * extension capabilities a desktop-only user can deploy.
 *
 * A user who installed only the desktop app (no coder CLI) still needs to be
 * able to install the native extension packages. This module is that interface:
 * it lists every deployable package with its live status and installs any of
 * them on demand, entirely from the desktop.
 *
 * Two install paths, chosen per package:
 *   - CATALOG packages (`doc-extract`, `office-write`) delegate to the core's
 *     `NativeManager.installFromCatalog` — the "core capability" a desktop-only
 *     user inherits. They npm-install into the shared ~/.nexus/native/extractors/.
 *   - `pdf-qa` is desktop-owned (no CATALOG entry) and uses the offline-first
 *     installer in ./pdf-qa.ts, landing in the desktop-only ~/.nexus/native/desktop/.
 *
 * So the desktop is a first-class deploy surface for ALL extension capabilities,
 * not just the one it owns.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { logger } from '../shared/logger.js';
import { installPdfQa, isPdfQaInstalled, pdfQaStatus } from './pdf-qa.js';

/** Machine-readable package kinds (the renderer maps these to i18n labels). */
export type NativePackageKind = 'extractor' | 'plugin' | 'desktop';

export interface NativePackageInfo {
  name: string;
  kind: NativePackageKind;
  /** Whether the desktop can install it in-app (all of these can). */
  installable: boolean;
  installed: boolean;
  /** How it is provisioned, when installed (pdf-qa: 'vendored' | 'npm'). */
  source?: string;
}

/** Install outcome surfaced to the renderer (message is human-readable receipt). */
export interface NativePackageInstallResult {
  ok: boolean;
  message?: string;
  error?: string;
}

/**
 * The deployable extension capabilities. `doc-extract` + `office-write` come
 * from the core CATALOG (shared RAG/native namespace); `pdf-qa` is desktop-only.
 * Exported so the renderer can render one card per package without hardcoding.
 */
export const NATIVE_PACKAGE_NAMES: readonly string[] = ['doc-extract', 'office-write', 'pdf-qa'];

/**
 * Shared RAG/office native packages live under the core's extractors root.
 * This mirrors the desktop's own install-probes (src/skills/office-write.ts,
 * src/main/pdf-qa.ts): `HOME || USERPROFILE || homedir()` — NOT the core's
 * NEXUS_CONFIG_DIR. In production the desktop never sets NEXUS_CONFIG_DIR, so
 * this resolves to the exact ~/.nexus/native/extractors that core's
 * NativeManager installs into; redirecting HOME in tests keeps the probe
 * sandboxed, matching every other desktop filesystem probe.
 */
function nativeExtractorsRoot(): string {
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  return join(home, '.nexus', 'native', 'extractors');
}

function catalogInstalled(name: string): boolean {
  return existsSync(join(nativeExtractorsRoot(), name, 'index.mjs'));
}

/** Live status for every deployable package (machine data; no i18n here). */
export function listNativePackages(): NativePackageInfo[] {
  return [
    {
      name: 'doc-extract',
      kind: 'extractor',
      installable: true,
      installed: catalogInstalled('doc-extract'),
    },
    {
      name: 'office-write',
      kind: 'plugin',
      installable: true,
      installed: catalogInstalled('office-write'),
    },
    {
      name: 'pdf-qa',
      kind: 'desktop',
      installable: true,
      installed: isPdfQaInstalled(),
      source: pdfQaStatus().source,
    },
  ];
}

// Lazy: the core NativeManager is only needed on install, and its constructor
// spins up a ConfigManager — keep that off the module-load path.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let nativeManager: any = null;
async function coreNativeManager(): Promise<any> {
  if (!nativeManager) {
    const mod = await import('nexus-coder/dist/src/config/native.js');
    nativeManager = new mod.NativeManager();
  }
  return nativeManager;
}

/**
 * Install a deployable package by name. Routes CATALOG packages through the
 * core's NativeManager and pdf-qa through the desktop's offline-first installer.
 * Idempotent: re-installing an installed package is a no-op success.
 */
export async function installNativePackage(name: string): Promise<NativePackageInstallResult> {
  try {
    if (name === 'pdf-qa') {
      const res = await installPdfQa();
      return res.ok
        ? { ok: true, message: `pdf-qa installed via ${res.source}` }
        : { ok: false, error: res.error ?? 'unknown error' };
    }
    if (name !== 'doc-extract' && name !== 'office-write') {
      return { ok: false, error: `Not a desktop-installable package: "${name}"` };
    }
    const mgr = await coreNativeManager();
    const pkg = mgr.getPackage(name);
    if (!pkg || (pkg.type !== 'extractor' && pkg.type !== 'plugin')) {
      return { ok: false, error: `Unknown core package: "${name}"` };
    }
    if (mgr.isInstalled(name)) {
      return { ok: true, message: `${name} is already installed` };
    }
    const receipt: string = await mgr.installFromCatalog(name, pkg);
    logger.info(`[native-packages] installed ${name} via core NativeManager`);
    return { ok: true, message: receipt };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logger.warn(`[native-packages] install "${name}" failed: ${msg}`);
    return { ok: false, error: msg };
  }
}
