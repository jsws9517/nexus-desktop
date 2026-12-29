// Must stay the first import: registers the core overlay resolve hook before any
// nexus-coder module is evaluated. No-op unless the launcher set NEXUS_OVERLAY_CORE_DIR.
import './bootstrap/register.js';
import readline from 'node:readline';
import { AgentService } from './agent-service.js';
import type { AgentEvent } from './agent-service.js';
import { logger } from './shared/logger.js';
import { loadExtractorPackages } from './agent/extractor-loader.js';
import { SideServiceCache, historyBeforeLastUser } from './agent/side-service.js';
import { installProxyFetch, setProxyProvidersSource, refreshProxyRules } from './agent/proxy-fetch.js';
import { EARLY_METHODS } from './shared/constants.js';
import { validateWorkerParams } from './shared/ipc-validation.js';
import type { WorkerMethod } from './ipc/channels.js';

type WorkerRequest =
  | { id: number; method: 'earlyInit'; params?: { cwd?: string } }
  | { id: number; method: 'init'; params?: { cwd?: string; deferMcp?: boolean } }
  | { id: number; method: 'initAcp' }
  | { id: number; method: 'loadSkills' }
  | { id: number; method: 'chat'; params: { input: string } }
  | { id: number; method: 'steer'; params: { input: string; rollback?: boolean } }
  | { id: number; method: 'restore'; params: { backupPath: string } }
  | { id: number; method: 'sideChat'; params: { messages: Array<{ role: string; content: string }> } }
  | { id: number; method: 'regenerate'; params: { sessionId: string; messageId: number } }
  | { id: number; method: 'withdraw'; params: { sessionId: string; messageId: number } }
  | { id: number; method: 'abort' }
  | { id: number; method: 'startSession'; params?: { name?: string; sessionId?: string; metadata?: Record<string, unknown>; prevSessionId?: string; explicitInherit?: boolean } }
  | { id: number; method: 'prepareParentMemory' }
  | { id: number; method: 'listSessions'; params?: { limit?: number; offset?: number; excludeMock?: boolean; excludeEmpty?: boolean; includeAcp?: boolean } }
  | { id: number; method: 'getMessages'; params: { sessionId: string; last?: number; limit?: number; offset?: number } }
  | { id: number; method: 'getSlashLog'; params: { sessionId: string } }
  | { id: number; method: 'getSlashLogPath'; params: { sessionId: string } }
  | { id: number; method: 'deleteSession'; params: { id: string } }
  | { id: number; method: 'ragIngest'; params: { sessionId: string; paths: string[] } }
  | { id: number; method: 'ragRemove'; params: { sessionId: string; path: string } }
  | { id: number; method: 'ragClear'; params: { sessionId: string } }
  | { id: number; method: 'ragStatus'; params: { sessionId: string } }
  | { id: number; method: 'ragCapabilities' }
  | { id: number; method: 'renameSession'; params: { id: string; name: string } }
  | { id: number; method: 'renameProject'; params: { newName: string } }
  | { id: number; method: 'getConfig' }
  | { id: number; method: 'getProviders' }
  | { id: number; method: 'getStatus' }
  | { id: number; method: 'getPermissions' }
  | { id: number; method: 'getLanguage' }
  | { id: number; method: 'reloadConfig' }
  | { id: number; method: 'getSpeechVisionConfig' }
  | { id: number; method: 'voiceTranscribe'; params: { audio: string } }
  | { id: number; method: 'setActiveSpeechProvider'; params: { name: string } }
  | { id: number; method: 'setActiveTtsProvider'; params: { name: string } }
  | { id: number; method: 'setActiveVisionProvider'; params: { name: string } }
  | { id: number; method: 'saveSpeechProvider'; params: { name: string; fields: Record<string, unknown> } }
  | { id: number; method: 'saveVisionProvider'; params: { name: string; fields: Record<string, unknown> } }
  | { id: number; method: 'getSessionStats'; params: { sessionId: string } }
  | { id: number; method: 'switchProvider'; params: { name: string } }
  | { id: number; method: 'switchModel'; params: { modelId: string } }
  | { id: number; method: 'setProviderOverride'; params: { name: string; model?: string } }
  | { id: number; method: 'setModelOverride'; params: { modelId: string } }
  | { id: number; method: 'setDepthOverride'; params: { level: string } }
  | { id: number; method: 'getActiveDepth' }
  | { id: number; method: 'setPermissionsOverride'; params: { mode: string; sessionId?: string } }
  | { id: number; method: 'getActiveMode'; params?: { sessionId?: string } }
  | { id: number; method: 'getModels'; params?: { providerName?: string } }
  | { id: number; method: 'saveProvider'; params: { name: string; fields: Record<string, unknown> } }
  | { id: number; method: 'setCwd'; params: { cwd: string } }
  | { id: number; method: 'getDefaultProjectDir' }
  | { id: number; method: 'getSessionMetadata'; params: { sessionId: string } }
  | { id: number; method: 'setSessionMetadata'; params: { sessionId: string; metadata: Record<string, unknown> } }
  | { id: number; method: 'resolvePermission'; params: { id: string; answer: string } }
  | { id: number; method: 'setMcpEnabled'; params: { enabled: boolean } }
  | { id: number; method: 'getMcpStatus' }
  | { id: number; method: 'getMcpServers' }
  | { id: number; method: 'setMcpServer'; params: { name: string; enabled: boolean } }
  // core bg_ shell jobs (worker-local JobManager).
  | { id: number; method: 'coreBgList'; params?: { sessionId?: string } }
  | { id: number; method: 'coreBgKill'; params: { jobId: string; sessionId?: string } }
  | { id: number; method: 'coreBgTail'; params: { jobId: string; lines?: number; sessionId?: string } }
  | { id: number; method: 'coreBgRemove'; params: { jobId: string; sessionId?: string } }
  | { id: number; method: 'shutdown' };

/** JSON-RPC transport. stdio (dev/system node) or parentPort (Electron utilityProcess). */
const useParentPort = !!(process as unknown as { parentPort?: { postMessage: (m: unknown) => void } })
  .parentPort;

function send(msg: unknown): void {
  if (useParentPort) {
    (process as unknown as { parentPort: { postMessage: (m: unknown) => void } }).parentPort.postMessage(msg);
  } else {
    process.stdout.write(JSON.stringify(msg) + '\n');
  }
}

function respond(id: number, data?: unknown): void {
  send({ type: 'result', id, ok: true, data });
}

function respondError(id: number, error: unknown): void {
  send({
    type: 'result',
    id,
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    // Carry the stack so the host can log WHERE the failure happened (the
    // message alone is often generic, e.g. an OpenSSL GCM auth failure).
    errorStack: error instanceof Error ? error.stack : undefined,
  });
}

// Worker -> main request channel (shared MCP hub proxy). The worker issues a
// request carrying an id + op; the main process's WorkerHost forwards to the
// hub and replies with { type: 'mcpResult', id, ok, data|error }.
type McpOp = 'getTools' | 'callTool' | 'status' | 'servers' | 'setServer' | 'setEnabled';
let mcpNextId = 1e9;
const mcpPending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

function sendMcp(op: McpOp, params?: Record<string, unknown>): Promise<unknown> {
  const id = mcpNextId++;
  send({ type: 'mcpRequest', id, op, data: params ?? {} });
  return new Promise((resolve, reject) => {
    mcpPending.set(id, { resolve, reject });
  });
}

function resolveMcpResult(msg: {
  id?: number;
  ok?: boolean;
  data?: unknown;
  error?: string;
}): void {
  if (msg.id == null) return;
  const p = mcpPending.get(msg.id);
  if (!p) return;
  mcpPending.delete(msg.id);
  if (msg.ok) p.resolve(msg.data);
  else p.reject(new Error(msg.error || 'MCP proxy request failed'));
}

const service = new AgentService();
// L5: one lazily-created side service per worker, reused across sideChat
// requests instead of a fresh AgentService + full init() per message.
const sideServiceCache = new SideServiceCache(
  () => new AgentService(),
  (s) => s.init(),
);
service.onEvent = (event: AgentEvent) => send({ type: 'event', event });
service.onPermission = (req) => { tracePerm(`askPermission id=${req.id}`); send({ type: 'permission', ...req }); };
service.onLog = (level, message) => send({ type: 'log', level, message });
service.onRateLimitReport = (data) => send({ type: 'rateLimitReport', data });
// Forward MCP tool discovery + calls to the shared main-process hub (single
// owner, one OS process per server — no per-tab shadow MCP processes).
service.onMcpRequest = (op, params) =>
  sendMcp(op as McpOp, params).catch((e) => {
    logger.debug(`mcp proxy "${op}" failed: ${e instanceof Error ? e.message : String(e)}`);
    throw e;
  });

// Model egress proxy: wrap globalThis.fetch BEFORE any LLM SDK client is
// constructed, so the selected providers' traffic tunnels through the proxy
// from desktop.json (settings → 代理; CONNECT implementation in
// src/agent/proxy-fetch.ts). The provider base-URL map comes from the live
// AgentService; the proxy section itself refreshes mtime-cached, so a
// settings-page write takes effect on the NEXT request — no RPC, no restart.
installProxyFetch();
setProxyProvidersSource(() => {
  try {
    return Object.fromEntries(
      service.getProviders().map((p) => [p.name, { baseUrl: p.baseUrl }]),
    );
  } catch {
    return {};
  }
});

// The main process un-gates renderer requests after a timeout even when the
// core is still initializing (init can stall on network fetches), so requests
// can reach the worker while service.init() is still running.
//
// Startup is split into two phases:
//   earlyInit — constructs the Agent (config/session/provider), fast.
//   init      — MCP connect + skills load, slow.
// Session workers stop at earlyInit and add initAcp + loadSkills: skill
// loading was split out of the core's Agent.init() so per-tab workers can
// populate the SkillRegistry without paying the full init.
// Read-only session/config methods only need phase 1 and must NOT wait for
// phase 2; mutations (chat, MCP toggles, ...) wait on the full init promise.
// Full serialization is NOT an option: abort() must stay able to run
// concurrently with an in-flight chat().
let earlyPromise: Promise<void> | null = null;
let earlyDone = false;
let initPromise: Promise<void> | null = null;
let initDone = false;

/**
 * P1: open() now resolves before startSession finishes loading the full
 * transcript (and its optional post-resume compress) on a background RPC.
 * Methods that touch the bound in-memory context must wait for that promise,
 * otherwise the first `chat` on a freshly opened tab races an empty context.
 * Set by the `startSession` handler; null on a worker that never bound a
 * session (e.g. a cold spare before it is leased).
 */
let sessionReadyPromise: Promise<unknown> | null = null;
const SESSION_GATED_METHODS = new Set<WorkerMethod>([
  'chat', 'steer', 'regenerate', 'withdraw', 'prepareParentMemory',
]);
/**
 * Upper bound on how long a turn-producing RPC waits for the background
 * session bind. Without this a wedged startSession left the renderer's
 * chat() promise pending forever; fail loudly so the UI can recover.
 */
const SESSION_READY_WAIT_TIMEOUT_MS = 60_000;

/**
 * P1: extractor packages used to be imported inside earlyInit, which put their
 * module graph (and any native deps) on EVERY tab's startup path even though
 * attachments are rare. The loader is already idempotent, so import on first
 * RAG use instead — zero cost for a plain chat session.
 */
async function ensureExtractors(): Promise<void> {
  try {
    await loadExtractorPackages();
  } catch (e) {
    logger.warn(`extractor-loader: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// EARLY_METHODS imported from src/shared/constants.ts (single source).

function writeDiag(data: unknown): void {
  logger.debug(`init-diag ${JSON.stringify(data)}`);
}
function tracePerm(msg: string): void {
  logger.debug(`perm ${msg}`);
}

// Single dispatch table replacing the historic switch. Each handler mirrors its
// old case body 1:1: it returns the value to respond with (or throws), and the
// dispatcher in handleRequest performs the actual respond/respondError. earlyInit
// stays on its own fast path (handled before dispatch).
type DispatchMethod = Exclude<WorkerMethod, 'earlyInit'>;
// Uniform handler signature: `req` is cast at the single dispatch site. Each
// literal entry re-narrows it (WorkerRequest & { method: 'X' }) so bodies keep
// full param typing without paying a giant per-key union at lookup time.
type DispatchHandler = (req: never) => unknown;
const HANDLERS: Record<DispatchMethod, DispatchHandler> = {
  init: async (req: WorkerRequest & { method: 'init' }) => {
    const t0 = Date.now();
    try {
      initPromise = service.init(req.params?.cwd, { deferMcp: req.params?.deferMcp });
      await initPromise;
      initDone = true;
      writeDiag({ ok: true, ms: Date.now() - t0, cwd: service.getCwd() });
      return { ok: true, cwd: service.getCwd() };
    } catch (e) {
      initDone = false;
      writeDiag({ ok: false, ms: -1, error: e instanceof Error ? `${e.message}\n${e.stack}` : String(e) });
      throw e;
    }
  },
  initAcp: async () => {
    const agents = await service.initAcp();
    return { agents };
  },
  // Session workers skip the full init() (MCP is hub-owned, the skill scan was
  // the 10-20s cost that used to live inside Agent.init()). It is now a
  // cheap, idempotent standalone step, so tabs load their skills the same
  // way they register ACP targets — after earlyInit, before startSession.
  loadSkills: async () => {
    const count = await service.loadSkills();
    return { count };
  },
  chat: async (req: WorkerRequest & { method: 'chat' }) => {
    await service.chat(req.params.input);
  },
  // Phase 3 crash recovery: continue a run a worker crash / app quit cut short.
  // `resumeRun` runs the continuation turn to completion but the renderer does
  // not await it (the click is fire-and-forget); `discardRunRecovery` drops the
  // persisted record without running anything.
  resumeRun: () => service.resumeRun(),
  discardRunRecovery: () => service.discardRunRecovery(),
  // The stall banner's "retry now": abort the half-dead stream and continue
  // from the checkpoint immediately, without waiting for the hard chunk-idle
  // timeout. Returns as soon as the retry is scheduled (the run continues in
  // the background, like resumeRun).
  retryStalledRun: () => service.retryStalledRun(),
  // One-time attachment RAG: extract + index the picked files into the session's
  // transient store. `paths` is already validated as a string[] by the shared
  // spec; the per-file allowlist decision lives in the module.
  ragIngest: async (req: WorkerRequest & { method: 'ragIngest' }) => {
    // First real attachment use is the earliest point that needs extractors;
    // loading them here keeps them off the every-tab startup path.
    await ensureExtractors();
    const paths = Array.isArray(req.params.paths)
      ? (req.params.paths as unknown[]).filter((p): p is string => typeof p === 'string' && p.length > 0)
      : [];
    const results = await service.ingestAttachments(req.params.sessionId, paths);
    return { results };
  },
  ragRemove: (req: WorkerRequest & { method: 'ragRemove' }) => {
    service.removeAttachment(req.params.sessionId, req.params.path);
    return { ok: true };
  },
  ragClear: (req: WorkerRequest & { method: 'ragClear' }) => {
    service.clearAttachmentStore(req.params.sessionId);
    return { ok: true };
  },
  ragStatus: async (req: WorkerRequest & { method: 'ragStatus' }) => {
    await ensureExtractors();
    return service.attachmentStoreStatus(req.params.sessionId);
  },
  ragCapabilities: async () => {
    await ensureExtractors();
    return service.ragCapabilities();
  },
  steer: (req: WorkerRequest & { method: 'steer' }) => service.steer(req.params.input, req.params.rollback === true),  restore: async (req: WorkerRequest & { method: 'restore' }) => {
    const res = await service.restore(req.params.backupPath);
    return res ? { restored: res.restored } : null;
  },
  sideChat: async (req: WorkerRequest & { method: 'sideChat' }) => {
    // Isolated scratch conversation on the worker's shared side service (L5):
    // one lazily-init'd AgentService per worker, never the owning session
    // service. It doesn't touch the session store, the owning service's
    // context or busy state — side chat stays usable while the real session
    // is mid-turn and can never pollute it.
    //
    // Unlike the previous callLlm() path (bare provider.complete() with zero
    // tools), this runs through the full agent.chat() loop so tool calls are
    // actually executed. The renderer replays the whole transcript each
    // request, so re-seed the reused side context from it — that is what
    // gives side chat multi-turn memory (the old per-request service saw
    // only the last user message).
    const messages = req.params.messages.map((m) => ({ role: m.role as 'user' | 'assistant' | 'system', content: m.content }));
    const side = await sideServiceCache.get();
    const history = historyBeforeLastUser(messages);
    const ctx = (side as any).agent?.context;
    if (history.length > 0 && typeof ctx?.setMessages === 'function') {
      ctx.setMessages(history);
    }
    // Wire an event collector so we can extract the final assistant text
    // without forwarding events to the main UI (side chat is isolated).
    const collected: string[] = [];
    const prevOnEvent = (side as any)['onEvent'];
    (side as any)['onEvent'] = (event: unknown) => {
      if (event && typeof event === 'object' && (event as { type: string }).type === 'text') {
        const text = (event as { text: string }).text;
        if (text) collected.push(text);
      }
    };
    try {
      // Run the full chat turn with the last user message; the pre-built
      // transcript is held by the renderer and replayed each request.
      const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user');
      const input = lastUserMsg ? lastUserMsg.content : '';
      await side.chat(input);
    } finally {
      (side as any)['onEvent'] = prevOnEvent;
    }
    const reply = collected.join('');
    return { reply };
  },
  regenerate: async (req: WorkerRequest & { method: 'regenerate' }) => {
    await service.regenerate(req.params.sessionId, req.params.messageId);
  },
  withdraw: async (req: WorkerRequest & { method: 'withdraw' }) => service.withdraw(req.params.sessionId, req.params.messageId),
  abort: () => {
    service.abort();
  },
  startSession: async (req: WorkerRequest & { method: 'startSession' }) => {
    // Capture the promise synchronously at handler entry so any later RPC
    // (chat/steer/...) that lands on this worker can gate on it, regardless of
    // whether main awaited this response or fired it in the background.
    const p = service.startSession(
      req.params?.name,
      req.params?.sessionId,
      req.params?.metadata,
      req.params?.prevSessionId,
      req.params?.explicitInherit === true,
    );
    sessionReadyPromise = p;
    return p;
  },
  prepareParentMemory: () => service.prepareParentMemory(),
  listSessions: (req: WorkerRequest & { method: 'listSessions' }) => service.listSessions(req.params ?? {}),
  getMessages: (req: WorkerRequest & { method: 'getMessages' }) => service.getMessages(req.params.sessionId, req.params),
  getSlashLog: (req: WorkerRequest & { method: 'getSlashLog' }) => service.getSlashLog(req.params.sessionId),
  getSlashLogPath: (req: WorkerRequest & { method: 'getSlashLogPath' }) => service.getSlashLogPath(req.params.sessionId),
  deleteSession: async (req: WorkerRequest & { method: 'deleteSession' }) => {
    await service.deleteSession(req.params.id);
  },
  renameSession: async (req: WorkerRequest & { method: 'renameSession' }) => {
    await service.renameSession(req.params.id, req.params.name);
  },
  renameProject: async (req: WorkerRequest & { method: 'renameProject' }) => {
    await service.renameProject(req.params.newName);
  },
  getConfig: () => service.getConfig(),
  getProviders: () => service.getProviders(),
  getStatus: () => ({
    cwd: service.getCwd(),
    busy: service.busy,
    provider: service.getActiveProvider(),
    model: service.getActiveModel(),
    contextLimit: service.getActiveContextLimit(),
    contextUsage: service.getContextUsage(),
    summaryCount: service.getSummaryCount() ?? 0,
    summaryThreshold: service.getSummaryThresholdTokens() ?? 100000,
    lastSummaryTokens: service.getLastSummaryTokenCount() ?? 0,
    strategyCounts: service.getStrategyCounts(),
    rateLimit: service.getRateLimitStatus(),
  }),
  // M9 tick: lightweight read of the live rate-limit status (null until the
  // Agent is constructed). The main process polls this every few seconds so
  // the aggregated sidebar pool decays with the sliding window instead of
  // freezing at the last LLM call.
  getRateLimitStatus: () => service.getRateLimitStatus(),
  getPermissions: () => service.getPermissions(),
  getLanguage: () => service.getLanguage(),
  reloadConfig: () => {
    const r = service.reloadConfig();
    // baseUrl edits land in the config here: recompute the proxy host map.
    refreshProxyRules();
    return r;
  },
  getSpeechVisionConfig: () => service.getSpeechVisionConfig(),
  voiceTranscribe: async (req: WorkerRequest & { method: 'voiceTranscribe' }) => {
    return service.transcribeVoice(req.params.audio);
  },
  setActiveSpeechProvider: (req: WorkerRequest & { method: 'setActiveSpeechProvider' }) => {
    service.setActiveSpeechProvider(req.params.name);
  },
  setActiveTtsProvider: (req: WorkerRequest & { method: 'setActiveTtsProvider' }) => {
    service.setActiveTtsProvider(req.params.name);
  },
  setActiveVisionProvider: (req: WorkerRequest & { method: 'setActiveVisionProvider' }) => {
    service.setActiveVisionProvider(req.params.name);
  },
  saveSpeechProvider: (req: WorkerRequest & { method: 'saveSpeechProvider' }) => {
    service.saveSpeechProvider(req.params.name, req.params.fields);
  },
  saveVisionProvider: (req: WorkerRequest & { method: 'saveVisionProvider' }) => {
    service.saveVisionProvider(req.params.name, req.params.fields);
  },
  getSessionStats: (req: WorkerRequest & { method: 'getSessionStats' }) => service.getSessionStats(req.params.sessionId),
  switchProvider: async (req: WorkerRequest & { method: 'switchProvider' }) => {
    await service.switchProvider(req.params.name);
  },
  switchModel: (req: WorkerRequest & { method: 'switchModel' }) => service.switchModel(req.params.modelId),
  setProviderOverride: (req: WorkerRequest & { method: 'setProviderOverride' }) => service.setProviderOverride(req.params.name, req.params.model),
  setModelOverride: (req: WorkerRequest & { method: 'setModelOverride' }) => service.setModelOverride(req.params.modelId),
  setDepthOverride: (req: WorkerRequest & { method: 'setDepthOverride' }) => service.setDepthOverride(req.params.level),
  getActiveDepth: () => service.getActiveDepth(),
  setPermissionsOverride: (req: WorkerRequest & { method: 'setPermissionsOverride' }) => service.setPermissionsOverride(req.params.mode, req.params.sessionId),
  getActiveMode: () => service.getActiveMode(),
  getModels: (req: WorkerRequest & { method: 'getModels' }) => service.getModels(req.params?.providerName),
  saveProvider: (req: WorkerRequest & { method: 'saveProvider' }) => {
    service.saveProvider(req.params.name, req.params.fields);
    // A new/changed baseUrl moves (or adds) the provider's host rule.
    refreshProxyRules();
  },
  setCwd: async (req: WorkerRequest & { method: 'setCwd' }) => {
    await service.setCwd(req.params.cwd);
    return { cwd: service.getCwd() };
  },
  getDefaultProjectDir: () => ({ dir: service.getDefaultProjectDir() }),
  getSessionMetadata: (req: WorkerRequest & { method: 'getSessionMetadata' }) => service.getSessionMetadata(req.params.sessionId),
  setSessionMetadata: (req: WorkerRequest & { method: 'setSessionMetadata' }) => {
    service.setSessionMetadata(req.params.sessionId, req.params.metadata);
  },
  resolvePermission: async (req: WorkerRequest & { method: 'resolvePermission' }) => {
    tracePerm(`resolvePermission id=${req.params.id} answer=${req.params.answer}`);
    await service.resolvePermission(req.params.id, req.params.answer);
  },
  setMcpEnabled: (req: WorkerRequest & { method: 'setMcpEnabled' }) => service.setMcpEnabled(req.params.enabled),
  getMcpStatus: () => service.getMcpStatus(),
  getMcpServers: () => service.getMcpServers(),
  setMcpServer: (req: WorkerRequest & { method: 'setMcpServer' }) => service.setMcpServer(req.params.name, req.params.enabled),
  // core bg_ shell jobs: hit this worker's JobManager (reconcile first so a
  // prior restart re-adopts RUNNING rows before we list/kill/tail them).
  coreBgList: async (req: WorkerRequest & { method: 'coreBgList' }) => {
    return service.listCoreBgJobs(req.params?.sessionId);
  },
  coreBgKill: async (req: WorkerRequest & { method: 'coreBgKill' }) => {
    return service.killCoreBgJob(req.params.jobId);
  },
  coreBgTail: async (req: WorkerRequest & { method: 'coreBgTail' }) => {
    return service.tailCoreBgJob(req.params.jobId, req.params.lines);
  },
  coreBgRemove: async (req: WorkerRequest & { method: 'coreBgRemove' }) => {
    return service.removeCoreBgJob(req.params.jobId);
  },
  shutdown: () => service.shutdown(),
};

async function handleRequest(line: string | Record<string, unknown>): Promise<void> {
  let req: WorkerRequest;
  if (typeof line === 'string') {
    if (!line.trim()) return;
    try {
      req = JSON.parse(line);
    } catch {
      return;
    }
  } else {
    // utilityProcess (packaged) delivers the request object directly via parentPort.
    req = line as unknown as WorkerRequest;
    if (!req || typeof req.id !== 'number' || typeof req.method !== 'string') return;
  }
  if (req.method === 'earlyInit') {
    try {
      const t0 = Date.now();
      // P1: extractor imports moved to first RAG use (ensureExtractors). They
      // used to sit here, on every tab's startup path, for a feature most
      // sessions never touch.
      earlyPromise = service.earlyInit(req.params?.cwd);
      await earlyPromise;
      earlyDone = true;
      // Provider base URLs are now known: rebuild the proxy host map so the
      // fetch wrapper can route the selected providers from the next request.
      refreshProxyRules();
      writeDiag({
        early: true,
        ok: true,
        ms: Date.now() - t0,
        cwd: service.getCwd(),
      });
      respond(req.id, { ok: true, cwd: service.getCwd() });
    } catch (e) {
      earlyDone = false;
      writeDiag({ early: true, ok: false, ms: -1, error: e instanceof Error ? `${e.message}\n${e.stack}` : String(e) });
      respondError(req.id, e);
    }
    return;
  }
  // C1: validate params against the single-source spec before dispatch.
  {
    const r = req as unknown as { method: string; params?: Record<string, unknown> };
    const err = validateWorkerParams(r.method, r.params);
    if (err) {
      respondError(req.id, new Error(`invalid request: ${err}`));
      return;
    }
  }
  if (req.method === 'init' && earlyPromise !== null) {
    // Serialize init after earlyInit so the two can never double-construct the
    // Agent (service.init() reuses the Agent built by earlyInit).
    await earlyPromise.catch(() => {});
  } else if (EARLY_METHODS.has(req.method) && earlyPromise !== null && !earlyDone) {
    // Early reads only need the Agent object, not the MCP/skills phase.
    await earlyPromise.catch(() => {});
  }
  if (req.method !== 'init' && !EARLY_METHODS.has(req.method) && initPromise !== null && !initDone) {
    await initPromise.catch(() => {});
  }
  // P1: a resumed tab is registered before its transcript finishes loading.
  // Keep turn-producing RPCs behind the background startSession so the first
  // message can never run against a half-bound context. Read-only methods
  // (getStatus/getMessages/...) stay ungated — they come from the DB/config.
  if (SESSION_GATED_METHODS.has(req.method as WorkerMethod) && sessionReadyPromise) {
    let gateTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        sessionReadyPromise.catch(() => {}),
        new Promise((_, reject) => {
          gateTimer = setTimeout(
            () => reject(new Error(`Session still loading after ${SESSION_READY_WAIT_TIMEOUT_MS}ms; ${req.method} aborted`)),
            SESSION_READY_WAIT_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (e) {
      respondError(req.id, e);
      return;
    } finally {
      if (gateTimer) clearTimeout(gateTimer);
    }
  }
  const handler = HANDLERS[req.method as DispatchMethod];
  if (!handler) {
    respondError(req.id, `Unknown method: ${(req as { method: string }).method}`);
    return;
  }
  try {
    const data = await handler(req as never);
    respond(req.id, data);
    if (req.method === 'shutdown') process.exit(0);
  } catch (e) {
    respondError(req.id, e);
  }
}

if (useParentPort) {
  const pp = (process as unknown as { parentPort: { on: (ev: 'message', cb: (e: { data: string | { type: string; id?: number; ok?: boolean; data?: unknown; error?: string } }) => void) => void } }).parentPort;
  pp.on('message', (e) => {
    const d = e.data as unknown;
    if (d && typeof d === 'object' && 'type' in d) {
      const msg = d as { type?: string; id?: number; ok?: boolean; data?: unknown; error?: string };
      if (msg.type === 'mcpResult') {
        resolveMcpResult(msg);
        return;
      }
    }
    void handleRequest(d as string | Record<string, unknown>);
  });
} else {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    try {
      const msg = JSON.parse(line) as { type?: string };
      if (msg.type === 'mcpResult') {
        resolveMcpResult(msg as { id?: number; ok?: boolean; data?: unknown; error?: string });
        return;
      }
    } catch { /* not JSON — fall through */ }
    void handleRequest(line);
  });
}

process.on('uncaughtException', (err) => {
  send({ type: 'log', level: 'error', message: err.stack ?? err.message });
});
