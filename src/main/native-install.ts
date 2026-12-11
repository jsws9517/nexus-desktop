/**
 * Desktop "native install" surface — the CLI-free, one-click path for the core
 * `NativeManager` catalog (MCP servers) and marketplace skills/plugins
 * (the `name@marketplace` syntax).
 *
 * Sibling of native-packages.ts, which covers the small set of desktop-owned
 * capability packages. This module delegates the entire install engine to the
 * core NativeManager — CATALOG mcp entries write the `mcpServers` config and
 * npm-install / download the binary themselves; marketplace entries fetch
 * SKILL.md trees from GitHub. The desktop adds exactly one thing: after a
 * successful MCP catalog install it hot-reloads the mcp-hub, so the new
 * server connects live without an app restart.
 *
 * Lazy NativeManager (same pattern as native-packages.ts): its constructor
 * spins up a ConfigManager — keep that off the module-load path.
 */
import { logger } from '../shared/logger.js';
import { mcpHub } from './mcp-hub.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let nativeManager: any = null;
async function coreNativeManager(): Promise<any> {
  if (!nativeManager) {
    const mod = await import('nexus-coder/dist/src/config/native.js');
    nativeManager = new mod.NativeManager();
  }
  return nativeManager;
}

// Fresh-enough ConfigManager for reading live `mcpServers` (a server added by
// hand in the config web — e.g. a node-installed sequential-thinking — counts
// as installed even when the nativeInstalled tracker never saw it). Reload on
// every listing so external writers are picked up; the instance is shared so
// the disk read happens once per panel open, not per row.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let configReader: any = null;
async function configSnapshot(): Promise<{ mcpServers?: Record<string, unknown> }> {
  if (!configReader) {
    const mod = await import('nexus-coder/dist/src/desktop-api.js');
    configReader = new mod.ConfigManager();
  }
  configReader.reload?.();
  return configReader.get() as { mcpServers?: Record<string, unknown> };
}

export interface McpCatalogEntry {
  name: string;
  description: string;
  homepage?: string;
  installed: boolean;
  /** True when the server is configured in `mcpServers` (spawnable now). */
  configured: boolean;
  /** Optional per-install flags (e.g. github's `--token`); null-safe for the UI. */
  options?: Array<{ flag: string; label: string; default?: string }>;
}

export interface MarketplacePluginEntry {
  name: string;
  description: string;
  marketplace: string;
  category?: string;
  installed: boolean;
  /** The install spec: `<name>@<marketplace>`. */
  spec: string;
}

export interface RegisteredMarketplaceEntry {
  name: string;
  source: string;
  pluginCount: number;
}

export interface NativeInstallResult {
  ok: boolean;
  /** Human-readable install receipt from the core (on success). */
  message?: string;
  error?: string;
  /** True when an mcp-hub hot reload followed an MCP install. */
  mcpReloaded?: boolean;
}

/** One-click MCP catalog: every CATALOG entry of type 'mcp' + live status. */
export async function listMcpCatalog(): Promise<McpCatalogEntry[]> {
  const mgr = await coreNativeManager();
  const { mcpServers } = await configSnapshot();
  return mgr
    .listAvailable()
    .filter((p: { type: string }) => p.type === 'mcp')
    .map((p: { name: string; description: string; homepage?: string; options?: McpCatalogEntry['options'] }) => {
      const configured = Boolean(mcpServers?.[p.name]);
      // "Installed" = tracker list OR a configured mcpServers entry: a server
      // the user node-installed by hand (sequential-thinking) is just as
      // usable as a catalog install, and mcp-hub spawns from mcpServers.
      return {
        name: p.name,
        description: p.description,
        homepage: p.homepage,
        installed: mgr.isInstalled(p.name) || configured,
        configured,
        options: p.options,
      };
    });
}

/** All plugins/skills across registered marketplaces + their install specs. */
export async function listMarketplacePlugins(): Promise<MarketplacePluginEntry[]> {
  const mgr = await coreNativeManager();
  return (mgr.getMarketplacePlugins() as Array<{
    name: string;
    description: string;
    marketplace: string;
    category?: string;
  }>).map((p) => ({
    ...p,
    installed: mgr.isInstalled(p.name),
    spec: `${p.name}@${p.marketplace}`,
  }));
}

/** Registered markets (defaults auto-registered + user-added), for UI hints. */
export async function listMarketplaces(): Promise<RegisteredMarketplaceEntry[]> {
  const mgr = await coreNativeManager();
  return (mgr.marketplaceList() as Array<{ name: string; source: string; plugins: unknown[] }>).map((m) => ({
    name: m.name,
    source: m.source,
    pluginCount: m.plugins?.length ?? 0,
  }));
}

/**
 * Install a native spec: a CATALOG name (`filesystem`, `github`, …) or a
 * marketplace spec (`<skill>@<marketplace>`). `params` carries the catalog
 * entry's option flags (e.g. `{ token: '…' }` for github). On success of an
 * MCP catalog install the mcp-hub is hot-reloaded so the new server
 * connects without a restart.
 */
export async function installNativeSpec(
  spec: string,
  params?: Record<string, string>,
): Promise<NativeInstallResult> {
  const clean = (spec || '').trim();
  if (!clean) return { ok: false, error: 'install spec must be a non-empty string' };
  try {
    const mgr = await coreNativeManager();
    const atIdx = clean.lastIndexOf('@');
    const base = atIdx > 0 ? clean.slice(0, atIdx) : clean;
    // Idempotent guard: the core's CATALOG path throws "already installed"
    // and its marketplace path re-fetches every skill on each click (slow,
    // and it clobbers "refresh" into a 60-second no-op). Report a clean
    // no-op instead; the tracker alias makes base the source of truth.
    if (mgr.isInstalled(base)) {
      return { ok: true, message: `${base} is already installed (re-run via CLI to refresh)` };
    }
    const receipt: string = await mgr.install(clean, params && Object.keys(params).length ? params : undefined);
    // MCP catalog entries write mcpServers into ~/.nexus/config.json — pick
    // them up live. The spec's base name (before any @marketplace suffix) is
    // what CATALOG indexes, and install() itself resolves @-specs through
    // CATALOG first, so a CATALOG mcp hit means the config gained a server.
    const pkg = mgr.getPackage(base);
    let mcpReloaded = false;
    if (pkg && pkg.type === 'mcp') {
      await mcpHub.refresh();
      mcpReloaded = true;
    }
    logger.info(`[native-install] installed "${clean}"${mcpReloaded ? ' (+mcp-hub refresh)' : ''}`);
    return { ok: true, message: receipt, mcpReloaded };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logger.warn(`[native-install] install "${clean}" failed: ${msg}`);
    return { ok: false, error: msg };
  }
}

/**
 * Register a new marketplace (owner/repo or git URL) so its plugins become
 * installable by spec. Delegates to the core; throws-free like its siblings.
 */
export async function addMarketplace(source: string): Promise<NativeInstallResult> {
  const clean = (source || '').trim();
  if (!clean) return { ok: false, error: 'marketplace source must be a non-empty string' };
  try {
    const mgr = await coreNativeManager();
    const receipt: string = await mgr.marketplaceAdd(clean);
    logger.info(`[native-install] registered marketplace from "${clean}"`);
    return { ok: true, message: receipt };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logger.warn(`[native-install] marketplace add "${clean}" failed: ${msg}`);
    return { ok: false, error: msg };
  }
}
