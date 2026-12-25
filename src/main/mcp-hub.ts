/**
 * Shared MCP (Model Context Protocol) hub owned by the main process.
 *
 * A single `ClientManager` instance holds all MCP server connections. Every
 * worker (global + per-session tab) proxies tool discovery and calls through
 * this hub via IPC (`sendMcp` -> `mcpRequest` -> hub) so that each configured
 * MCP server spawns only ONE OS child process regardless of how many tabs are
 * open.  No code inside `node_modules/` is modified; this works through the
 * core's public `ClientManager` export.
 */

import { logger } from '../shared/logger.js';
import { INTERNAL_MEMORY_TOOLS, MEMORY_TOOL_DEFS, callMemoryTool } from './memory-kg.js';
import { GIT_INTERNAL_TOOLS, GIT_TOOL_DEFS, callGitTool } from './git-internal.js';
import { FETCH_TOOLS, FETCH_TOOL_DEFS, callFetchTool } from './fetch-tools.js';
import { TIME_TOOLS, TIME_TOOL_DEFS, callTimeTool } from './time-tools.js';
import { RENDER_TOOLS, RENDER_TOOL_DEFS, callRenderTool } from './render-tools.js';
import { BROWSER_TOOLS, BROWSER_TOOL_DEFS, callBrowserTool } from './browser-tools.js';
import { URLSHOT_TOOLS, URLSHOT_TOOL_DEFS, callUrlshotTool } from './url-screenshot.js';

// MCP server names fully superseded by in-process implementations. The hub
// must never spawn these (no external process, no npx), and the settings UI
// should report them as connected with their in-process tool counts.
//
// `sequential-thinking` was here until 2026-12: its in-process twin was
// stripped because reasoning-capable models already think natively (depth) and
// the tool's per-call context re-send caused long "thinking that never lands"
// token burns. It now mounts as an ordinary MCP server again — see the
// `sequential-thinking` entry in mcpServers (node, pinned under
// ~/.nexus/native/sequential-thinking/; the npx variant was retired because
// its cold-start loop produced connect timeouts), managed like any other.
const INTERNAL_BUILTIN_SERVERS = new Set([
  'memory',
  'memory-internal',
  'filesystem',
  'filesystem-internal',
  'sqlite',
  'git',
  'git-internal',
  'fetch',
  'time',
  'render',
  'browser',
  'urlshot',
]);

const BUILTIN_TOOL_COUNTS: Record<string, number> = {
  memory: MEMORY_TOOL_DEFS.length,
  filesystem: 3, // read_media_file / list_directory_with_sizes / list_allowed_directories
  sqlite: 10, // query .. transaction
  git: GIT_TOOL_DEFS.length, // the 36 git_* tools
  fetch: FETCH_TOOL_DEFS.length, // fetch
  time: TIME_TOOL_DEFS.length, // get_current_time / convert_time
  render: RENDER_TOOL_DEFS.length, // render_inspect / render_compare
  browser: BROWSER_TOOL_DEFS.length, // browser_tabs / open / inspect / click / hover / scroll / screenshot
  urlshot: URLSHOT_TOOL_DEFS.length, // url_screenshots (headless multi-state capture of a running URL)
};

// nexus-coder exports ClientManager (src/mcp/client-manager.js) and
// ConfigManager (src/config/index.js). Both are plain JS classes with no
// native bindings; safe to import in the main (Electron) process.
import { ClientManager } from 'nexus-coder/dist/src/desktop-api.js';
import { ConfigManager } from 'nexus-coder/dist/src/desktop-api.js';

const log = (msg: string): void => logger.info(`[mcp-hub] ${msg}`);
const warn = (msg: string): void => logger.warn(`[mcp-hub] ${msg}`);

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: unknown;
  server?: string;
}

export interface McpServerInfo {
  name: string;
  autoStart: boolean;
  connected: boolean;
  toolCount: number;
  error?: string;
  /** True for in-process built-in servers (always active, cannot be disabled). */
  internal: boolean;
}

class McpHubImpl {
  private manager = new ClientManager();
  private cfgManager: ConfigManager | null = null;
  private ready: Promise<void> | null = null;
  private enabled = true;

  /** Ensure a ConfigManager has been created (reads ~/.nexus/config.json). */
  private getConfig(): ConfigManager {
    if (!this.cfgManager) this.cfgManager = new ConfigManager();
    return this.cfgManager;
  }

  /**
   * Connect all auto-start MCP servers. Safe to call more than once; the
   * core's `connectServer` is idempotent per server name.
   */
  async ensureConnected(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = this.doConnect();
    return this.ready;
  }

  private async doConnect(): Promise<void> {
    this.manager.silent = true;
    const cfg = this.getConfig().get();
    const entries = Object.entries(cfg.mcpServers ?? {})
      .filter(([name, s]) => s.autoStart !== false && !INTERNAL_BUILTIN_SERVERS.has(name));
    if (entries.length === 0) return;
    const t0 = Date.now();
    const results = await Promise.allSettled(
      entries.map(async ([name, srv]) => {
        try {
          await this.manager.connectServer(name, srv);
        } catch (e) {
          warn(`connect "${name}" failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }),
    );
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    log(`${ok}/${entries.length} servers connected in ${Date.now() - t0}ms`);
  }

  /**
   * Return MCP-only tool definitions (no builtin tools). Each tool carries a
   * `server` tag so callers can distinguish MCP from builtin. Empty before
   * `ensureConnected()` resolves.
   *
   * The knowledge-graph tools (remember/recall backing) are ALWAYS injected
   * from the built-in engine, regardless of whether the external memory server
   * is configured/connected. Any same-named tools advertised by an external
   * server are shadowed so writes never race the built-in single writer.
   */
  getTools(): McpToolDef[] {
    // `getAllTools()` returns builtin + MCP; builtin tools do NOT have `server`.
    const remote = this.manager.getAllTools()
      .filter((t: McpToolDef) => !!t.server)
      .map((t: McpToolDef) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, server: t.server }));
    const injected = [
      ...MEMORY_TOOL_DEFS,
      ...GIT_TOOL_DEFS,
      ...FETCH_TOOL_DEFS,
      ...TIME_TOOL_DEFS,
      ...RENDER_TOOL_DEFS,
      ...BROWSER_TOOL_DEFS,
      ...URLSHOT_TOOL_DEFS,
    ].map((t) => ({ ...t }));
    const shadowed = new Set(injected.map((t) => t.name));
    return [...remote.filter((t) => !shadowed.has(t.name)), ...injected];
  }

  async callTool(name: string, args: unknown): Promise<{ content: string; isError?: boolean }> {
    if (INTERNAL_MEMORY_TOOLS.has(name)) {
      return callMemoryTool(name, (args ?? {}) as Record<string, unknown>);
    }
    if (GIT_INTERNAL_TOOLS.has(name)) {
      return callGitTool(name, args);
    }
    if (FETCH_TOOLS.has(name)) {
      return callFetchTool(name, args);
    }
    if (TIME_TOOLS.has(name)) {
      return callTimeTool(name, args);
    }
    if (RENDER_TOOLS.has(name)) {
      return callRenderTool(name, args);
    }
    if (BROWSER_TOOLS.has(name)) {
      return callBrowserTool(name, args);
    }
    if (URLSHOT_TOOLS.has(name)) {
      return callUrlshotTool(name, args);
    }
    await this.ensureConnected();
    const res = await this.manager.callTool(name, (args ?? {}) as Record<string, unknown>);
    return { content: res.content ?? '', isError: res.isError };
  }

  status(): { enabled: boolean; servers: Array<{ name: string; toolCount: number; status: string }> } {
    return {
      enabled: this.enabled,
      servers: (this.manager.listConnections() as Array<{ name: string; toolCount: number; status: string }>)
        .map((c) => ({ name: c.name, toolCount: c.toolCount, status: c.status })),
    };
  }

  servers(): McpServerInfo[] {
    const cfg = this.getConfig().get();
    const connected = new Map<string, { toolCount: number }>(
      (this.manager.listConnections() as Array<{ name: string; toolCount: number }>)
        .map((c) => [c.name, { toolCount: c.toolCount }]),
    );
    const errors = new Map<string, { error?: string }>(
      (this.manager.getServerErrors?.() as Array<{ name: string; error?: string }> ?? [])
        .map((e) => [e.name, { error: e.error }]),
    );
    const configured = new Set(Object.keys(cfg.mcpServers ?? {}));
    const internal = Array.from(INTERNAL_BUILTIN_SERVERS)
      .filter((n) => n.endsWith('-internal') || n === 'browser')
      .map((n) => (n.endsWith('-internal') ? n.slice(0, -'-internal'.length) : n));
    const listed = [...configured, ...internal.filter((n) => !configured.has(n))];
    return listed.map((name) => {
      const s = (cfg.mcpServers ?? {})[name] as { autoStart?: boolean } | undefined;
      const isInternal = INTERNAL_BUILTIN_SERVERS.has(name);
      return {
        name,
        autoStart: s ? s.autoStart !== false : false,
        // In-process servers are always "connected" with their injected tool count.
        connected: isInternal ? true : connected.has(name),
        toolCount: isInternal ? BUILTIN_TOOL_COUNTS[name] ?? 0 : connected.get(name)?.toolCount ?? 0,
        error: errors.get(name)?.error,
        internal: isInternal,
      };
    });
  }

  async setServer(name: string, enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    await this.ensureConnected();
    // In-process servers are already served by the built-in engines; never
    // spawn their external counterparts (they would race the local writer).
    if (INTERNAL_BUILTIN_SERVERS.has(name)) {
      return { ok: true };
    }
    const connected = (this.manager.listConnections() as Array<{ name: string }>)
      .some((c) => c.name === name);
    if (enabled && !connected) {
      const cfg = this.getConfig().get();
      const srv = cfg.mcpServers?.[name];
      if (!srv) return { ok: false, error: `MCP server "${name}" not configured` };
      await this.manager.connectServer(name, srv);
      return { ok: true };
    } else if (!enabled && connected) {
      await this.manager.disconnect(name);
      return { ok: true };
    }
    return { ok: true };
  }

  async setEnabled(on: boolean): Promise<{ ok: boolean; error?: string }> {
    if (on === this.enabled) return { ok: true };
    try {
      if (on) {
        const cfg = this.getConfig().get();
        await this.manager.connectAll(cfg.mcpServers ?? {});
      } else {
        await this.manager.disconnect();
      }
      this.enabled = on;
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * Re-read ~/.nexus/config.json and connect servers that appeared after the
   * initial doConnect (e.g. the native installer wrote a new `mcpServers`
   * entry). Resets the cached ConfigManager + connect promise, then re-runs
   * doConnect — safe because `connectServer` is idempotent per server name,
   * so already-connected servers are untouched.
   */
  async refresh(): Promise<void> {
    // Wait out an in-flight first connect (which ran on the stale config),
    // then redo it with a fresh snapshot.
    if (this.ready) await this.ready.catch(() => { /* connect failures are logged in doConnect */ });
    this.cfgManager = new ConfigManager();
    this.ready = null;
    log('config reloaded; re-running MCP connect');
    await this.ensureConnected();
  }

  /** Central dispatch for worker -> main MCP requests. */
  async handle(op: string, params?: Record<string, unknown>): Promise<unknown> {
    switch (op) {
      case 'connect':
        await this.ensureConnected();
        return this.status();
      case 'getTools':
        await this.ensureConnected();
        return this.getTools();
      case 'callTool': {
        const name = typeof params?.name === 'string' ? params.name : '';
        return this.callTool(name, params?.args);
      }
      case 'status':
        return this.status();
      case 'servers':
        return this.servers();
      case 'setServer': {
        const name = typeof params?.name === 'string' ? params.name : '';
        return this.setServer(name, params?.enable === true);
      }
      case 'setEnabled':
        return this.setEnabled(params?.enable === true);
      default:
        throw new Error(`Unknown MCP hub op: ${op}`);
    }
  }
}

// Singleton in the main process.
export const mcpHub = new McpHubImpl();
