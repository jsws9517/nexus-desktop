import { WorkerHost } from './worker-host.js';
import { mcpHub } from './mcp-hub.js';
import type { AgentEvent } from '../agent-service.js';
import type { RateLimitRegistry } from './rate-limit-registry.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

/** Bound a worker RPC so one wedged process cannot pin a restart forever. */
async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Deadline for each step of a session-worker re-bind after a core restart. */
const RESTART_RPC_TIMEOUT_MS = 20_000;

/**
 * M9 tick: the periodic rate-limit re-report must never pile up — a worker
 * that misses its 2s tick deadline is simply skipped this round (the next
 * tick retries; a permanently dead host is forgotten by its exit handler).
 */
const RATE_LIMIT_TICK_RPC_TIMEOUT_MS = 2_000;

/**
 * P1: bound every normal open() RPC so a wedged worker cannot freeze the tab
 * click forever. The old restart-only `withTimeout` left the foreground path
 * unbounded — a hung `startSession` (e.g. a post-resume LLM compress) meant the
 * renderer never got its tab and the user saw "click did nothing".
 */
const OPEN_RPC_TIMEOUT_MS = 20_000;

/**
 * Background session binding is allowed a little longer than the foreground
 * steps: it loads the full transcript and may compress it. It never blocks the
 * tab from appearing, so a generous deadline is safe.
 */
const SESSION_BIND_TIMEOUT_MS = 60_000;

/**
 * H6: crash-respawn budget per session (loose cap). A worker that dies
 * unexpectedly is re-spawned and re-bound up to this many times in a row;
 * beyond it we fall back to the pre-H6 behaviour (drop the row) so a
 * pathological crash loop cannot spawn forever. A successful re-bind resets
 * the budget.
 */
const MAX_RESPAWN_ATTEMPTS = 3;

/**
 * session-db is loaded lazily: it pulls in native better-sqlite3, and the main
 * process must keep booting even when that binding is unusable (the sidebar's
 * `nexus:listSessions` already degrades to the worker path for the same reason).
 */
let sessionDbPromise: Promise<typeof import('../session-db.js')> | null = null;
function loadSessionDb(): Promise<typeof import('../session-db.js')> {
  return (sessionDbPromise ??= import('../session-db.js'));
}

/** Absolute path to the agent worker script (shared with the global worker). */
export function workerScriptPath(): string {
  return join(__dirname, '..', 'agent-worker.js');
}

export interface OpenTabInfo {
  sessionId: string;
  provider: string;
  model: string;
  busy: boolean;
  /** Working directory of the tab (T2-3 worktree menus / removal guard). */
  cwd?: string | null;
}

interface BoundWorker {
  sessionId: string;
  provider: string;
  model: string;
  busy: boolean;
  fanout: boolean;
  /** Working directory the tab was opened with (null when the process cwd was kept). */
  cwd: string | null;
  worker: WorkerHost;
}

/**
 * Registry of per-session agent worker processes.
 *
 * Each opened tab owns its own WorkerHost process. The process runs the SAME
 * agent-worker.js, but is bound to one concrete session via `startSession(id)`
 * right after `earlyInit` (no full MCP/skills init — that stays with the global
 * worker so opening a tab is fast). Because every session runs in its own OS
 * process, playing/streaming one tab never blocks another, each tab keeps its
 * own process.cwd(), and per-tab provider/model overrides are applied in that
 * tab's worker only — never writing the shared global config.
 */
export class SessionWorkers {
  private map = new Map<string, BoundWorker>();

  /** Optional cross-session rate-limit aggregator. Wired by main/index.ts. */
  rateLimitRegistry?: RateLimitRegistry;

  /** Core overlay launch params (env + execArgv). Null = base copy. */
  launch?: { env: Record<string, string> };

  /**
   * Health gate for the pre-warmed spare. Wired by main/index.ts (needs the
   * resource monitor + tab ceiling). Absent = never warm.
   */
  canWarm?: () => boolean;
  private spare: WorkerHost | null = null;
  private warming = false;
  /**
   * Set while a core hot-restart is swapping every worker. `open()` awaits it
   * instead of spawning a second worker for a session the restart is already
   * bringing back (the duplicate used to win the registry map and orphan the
   * worker the renderer had just been handed).
   */
  private restarting: Promise<void> | null = null;

  /**
   * H6: session ids the user explicitly closed (close / closeAll). When such a
   * worker exits we must NOT auto-respawn — every other still-bound exit is a
   * crash and gets respawned instead.
   */
  private readonly closedByUser = new Set<string>();
  /** H6: single-flight guard — at most one respawn attempt in flight per session. */
  private readonly respawning = new Set<string>();
  /** H6: consecutive crash-respawn attempts since the last successful (re)bind. */
  private readonly respawnCounts = new Map<string, number>();

  /** True while a pre-warmed (session-unbound) spare process exists. */
  get hasSpare(): boolean {
    return this.spare !== null;
  }

  /** Bound tabs + spare, for the resource monitor's real process count. */
  get residentCount(): number {
    return this.size + (this.spare ? 1 : 0);
  }

  onEvent?: (sessionId: string, event: AgentEvent) => void;
  onPermission?: (sessionId: string, req: { id: string; question: string }) => void;
  onLog?: (level: string, message: string) => void;
  onChange?: (tabs: OpenTabInfo[]) => void;

  get size(): number {
    return this.map.size;
  }

  has(sessionId: string): boolean {
    return this.map.has(sessionId);
  }

  /** True when the tab is registered AND its process is still usable. A row
   *  left behind by a failed core restart is registered but dead: IPC must not
   *  route to it (the request would never settle). */
  isLive(sessionId: string): boolean {
    const b = this.map.get(sessionId);
    return !!b && b.worker.alive;
  }

  tabs(): OpenTabInfo[] {
    const out: OpenTabInfo[] = [];
    for (const b of this.map.values()) {
      out.push({ sessionId: b.sessionId, provider: b.provider, model: b.model, busy: b.busy, cwd: b.cwd });
    }
    return out;
  }

  /**
   * Absolute project dirs of every open tab. Used by IPC path containment:
   * a renderer may only browse files under a project the user actually
   * opened (plus the shared `~/.nexus` / temp roots in the IPC layer).
   */
  cwds(): string[] {
    const out: string[] = [];
    for (const b of this.map.values()) {
      if (b.cwd) out.push(b.cwd);
    }
    return out;
  }

  get (sessionId: string): OpenTabInfo | undefined {
    const b = this.map.get(sessionId);
    return b ? { sessionId: b.sessionId, provider: b.provider, model: b.model, busy: b.busy, cwd: b.cwd } : undefined;
  }

  private wire(bound: BoundWorker): void {
    const w = bound.worker;
    w.onEvent = (event: AgentEvent) => {
      // Streaming/turn events from the core don't carry a sessionId; stamp the
      // bound session so the renderer can route them to the correct tab.
      if (event.type === 'session_start') {
        bound.sessionId = String(event.sessionId ?? bound.sessionId);
      }
      if (event.type === 'fanout_start') {
        bound.fanout = true;
        bound.busy = true;
      }
      if (event.type === 'fanout_end' || event.type === 'fanout_error') {
        bound.fanout = false;
        bound.busy = false;
      }
      if (event.type === 'turn_start') bound.busy = true;
      if (event.type === 'session_end') bound.busy = bound.fanout;
      // The worker is the authority on its own (provider, model) pair, and the
      // slash path (via the service's per-session override) never round-trips
      // through switchProvider/switchModel IPC, so refreshState never runs for
      // it. Take the new pair straight off the event instead of leaving this
      // mirror stale for the tab bar and the next applySessionBinding compare.
      if (event.type === 'model_changed') {
        if (typeof event.provider === 'string' && event.provider) bound.provider = event.provider;
        if (typeof event.model === 'string' && event.model) bound.model = event.model;
        this.onChange?.(this.tabs());
      }
      this.onEvent?.(bound.sessionId, { ...event, sessionId: bound.sessionId });
    };
    w.onPermission = (req: { id: string; question: string }) => {
      this.onPermission?.(bound.sessionId, req);
    };
    w.onLog = (level: string, message: string) => this.onLog?.(level, message);
    w.onRateLimitReport = (data: unknown) => {
      const rl = data as import('../agent/types.js').RateLimitStatus;
      if (rl && this.rateLimitRegistry) this.rateLimitRegistry.report(bound.sessionId, rl);
    };
    w.onExit = (code: number | null) => {
      this.onLog?.('warn', `Session worker exited (sessionId=${bound.sessionId}, code=${code})`);
      // A replaced row (intentional close, core hot-restart swap, re-bind) never
      // sees its exit — only the row still in the map can act on it.
      if (this.map.get(bound.sessionId) !== bound) return;
      if (this.closedByUser.has(bound.sessionId)) {
        // Explicit close: drop the row as before, no respawn.
        this.map.delete(bound.sessionId);
        this.rateLimitRegistry?.forget(bound.sessionId);
        this.onChange?.(this.tabs());
        return;
      }
      // H6: unexpected exit = crash. If a turn was in flight, it was just lost —
      // tell the UI so it can offer continue/rollback instead of a stuck
      // "running" chip.
      if (bound.busy || bound.fanout) {
        this.onEvent?.(bound.sessionId, {
          type: 'turn_lost',
          sessionId: bound.sessionId,
          reason: 'worker_exited',
        } as AgentEvent);
      }
      // H6: auto-respawn with a loose cap (global/session isolation: only THIS
      // session's worker is replaced — the global worker and every other tab
      // are untouched). Rebinding goes through open(), so the tab survives the
      // crash instead of silently vanishing from the bar.
      const attempts = this.respawnCounts.get(bound.sessionId) ?? 0;
      if (attempts < MAX_RESPAWN_ATTEMPTS && !this.respawning.has(bound.sessionId)) {
        this.respawnCounts.set(bound.sessionId, attempts + 1);
        this.respawning.add(bound.sessionId);
        this.onLog?.(
          'warn',
          `Session worker auto-respawn (sessionId=${bound.sessionId}, attempt=${attempts + 1})`,
        );
        void this.respawnSession(bound).finally(() => {
          this.respawning.delete(bound.sessionId);
        });
      } else {
        // Budget exhausted: fall back to the pre-H6 behaviour so the user can
        // reopen the tab manually instead of looping forever.
        this.onLog?.('error', `Session worker respawn exhausted (sessionId=${bound.sessionId})`);
        this.map.delete(bound.sessionId);
        this.rateLimitRegistry?.forget(bound.sessionId);
        this.onChange?.(this.tabs());
      }
    };
  }

  /**
   * H6: rebind a crashed session's worker through the normal open() path so the
   * tab survives the crash. open() awaits any in-flight core hot-restart
   * (global/session isolation) and re-applies the session binding. A successful
   * re-bind resets the crash budget; a failure leaves no row (open() removes
   * it), which matches the pre-H6 reopen-from-sessions behaviour.
   */
  private async respawnSession(bound: BoundWorker): Promise<void> {
    try {
      // rearm:false — a respawn is NOT a user open: it must not clear the
      // "user closed" marker (a close() racing the rebind has to win) nor reset
      // the crash budget (so consecutive crashes actually accrue toward the cap).
      // A failure leaves no row — the user reopens from the session list.
      await this.open(bound.sessionId, { cwd: bound.cwd ?? undefined, rearm: false });
    } catch (err) {
      this.onLog?.(
        'error',
        `Session worker respawn failed (sessionId=${bound.sessionId}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Pre-warm a spare, SESSION-UNBOUND worker so the next openSession can bind it
   * instead of paying a cold spawn + earlyInit. Because the spare is never
   * attached to a user session until it is handed to an open()/openNew(), it can
   * never be misidentified as an idle, recyclable process carrying an in-flight
   * turn — the failure mode a bound-worker pool would have to guard against.
   * Gated by `canWarm` (resource health + tab headroom) and single-flight.
   */
  async warmSpare(): Promise<void> {
    if (this.spare || this.warming) return;
    if (!this.canWarm || !this.canWarm()) return;
    this.warming = true;
    const worker = new WorkerHost(workerScriptPath(), this.launch ?? { env: {} });
    worker.onLog = (level, message) => this.onLog?.(level, message);
    worker.onExit = (code) => {
      this.onLog?.('warn', `Spare worker exited (code=${code})`);
      if (this.spare === worker) this.spare = null;
    };
    worker.onMcpRequest = (op, params) => mcpHub.handle(op, params);
    try {
      worker.start();
      // earlyInit only — the MCP/skills connect stays with the global worker,
      // matching how open() warms a fresh tab (fast path). cwd is applied at
      // bind time via setCwd (earlyInit without a cwd leaves the process cwd).
      await worker.request('earlyInit');
      // acp.start() lives inside the core's Agent.init(), which session workers
      // never run — without this their registry is empty and every acp_route call
      // fails with "Agent <id> not found" while the global worker works.
      await worker.request('initAcp');
      // The skill scan is now a standalone RPC (split out of the core's
      // Agent.init()): running it here leaves the tab-bound worker with a
      // populated SkillRegistry, so the disclosure tools work on first use.
      // One filesystem pass, absorbed into the prewarm — not on the tab's path.
      await worker.request('loadSkills');
      if (worker.alive) {
        this.spare = worker;
        this.onLog?.('info', 'Spare worker warmed');
      } else {
        // Died mid warm-up — discard.
        try {
          worker.stop();
        } catch {}
      }
    } catch (err) {
      this.onLog?.(
        'warn',
        `Spare worker warm-up failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      try {
        worker.stop();
      } catch {}
    } finally {
      this.warming = false;
    }
  }

  /** Hand a warmed spare to the caller, or null to spawn fresh. Synchronous lease. */
  private async takeSpare(): Promise<WorkerHost | null> {
    const worker = this.spare;
    if (!worker) return null;
    this.spare = null; // single-threaded main: no other open() can grab it now
    if (!worker.alive) {
      try {
        worker.stop();
      } catch {}
      return null;
    }
    return worker;
  }

  /**
   * Re-apply a session's provider/model to its freshly spawned worker.
   *
   * A worker's Agent is built from ~/.nexus/config.json at construction time, so
   * a tab that resumes a session — or branches off one — silently adopts whatever
   * the global default currently is instead of the pair the session was left on.
   * That is how a per-tab override gets clobbered by the global setting one tab
   * switch later, and why the sidebar row drifts away from the live worker.
   *
   * `want` skips the row lookup (used to branch a new tab off its parent's LIVE
   * pair, which is newer than anything the parent row records). Best-effort: a
   * worker that cannot be re-pointed just keeps the global default.
   */
  private async applySessionBinding(
    bound: BoundWorker,
    want?: { provider: string; model: string },
  ): Promise<void> {
    // Session-scoped permission mode: a fresh worker boots from the global config
    // default, so replay the "last bind" kept in session.metadata.permissionMode
    // onto THIS worker. Sessions with no bind inherit the global default (nothing
    // is written). setPermissionsOverride uses persist:false, so the global
    // config.json is never touched — this is strictly a per-worker mem overlay.
    try {
      const meta = (await withTimeout(
        bound.worker.request('getSessionMetadata', { sessionId: bound.sessionId }),
        RESTART_RPC_TIMEOUT_MS,
        'getSessionMetadata(permissionMode)',
      )) as Record<string, unknown> | undefined;
      const boundMode = meta?.permissionMode;
      if (boundMode === 'basic' || boundMode === 'prompt' || boundMode === 'auto' || boundMode === 'unattended') {
        await withTimeout(
          bound.worker.request('setPermissionsOverride', {
            mode: boundMode,
            sessionId: bound.sessionId,
          }),
          RESTART_RPC_TIMEOUT_MS,
          'setPermissionsOverride(restore)',
        );
      }
    } catch (err) {
      this.onLog?.(
        'warn',
        `restore permission mode failed (sessionId=${bound.sessionId}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    let target = want;
    if (!target) {
      try {
        const { getSessionBinding } = await loadSessionDb();
        target = getSessionBinding(bound.sessionId) ?? undefined;
      } catch {
        return;
      }
    }
    if (!target || !target.provider || !target.model) return;
    if (target.provider === bound.provider && target.model === bound.model) return;
    try {
      if (target.provider !== bound.provider) {
        await bound.worker.request('setProviderOverride', { name: target.provider, model: target.model });
      } else {
        await bound.worker.request('setModelOverride', { modelId: target.model });
      }
    } catch (err) {
      this.onLog?.(
        'warn',
        `restore session binding failed (sessionId=${bound.sessionId}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    bound.provider = target.provider;
    bound.model = target.model;
  }

  /**
   * Spawn + bind a worker to `sessionId`. Resolves once the session is loaded.
   * `rearm: false` (crash respawn) must NOT clear the "user closed" marker or
   * the crash budget: a close() racing the rebind has to win, or the tab would
   * resurrect after the user closed it.
   */
  async open(sessionId: string, opts?: { cwd?: string; rearm?: boolean }): Promise<OpenTabInfo> {
    // A core hot-restart is rebinding every live tab right now. Wait for it to
    // settle before deciding whether this session still needs a fresh worker;
    // otherwise an open() racing the restart spawns a duplicate process and the
    // two overwrite each other in the registry.
    if (this.restarting) await this.restarting;
    const existing = this.map.get(sessionId);
    if (existing) {
      // A restart that failed to re-bind leaves the dead host in the map. Treat
      // it as absent so the tab is re-spawned instead of handing the renderer a
      // process that can never answer getMessages.
      if (existing.worker.alive) {
        return { sessionId, provider: existing.provider, model: existing.model, busy: existing.busy };
      }
      this.map.delete(sessionId);
      try { existing.worker.stop(); } catch {}
    }
    // Take the pre-warmed spare when available (skips spawn + Agent construction);
    // a fresh spawn otherwise.
    let worker: WorkerHost | null = await this.takeSpare();
    const fromSpare = worker !== null;
    if (!worker) {
      worker = new WorkerHost(workerScriptPath(), this.launch ?? { env: {} });
      worker.start();
      // Every tab proxies MCP through the single main-process hub (one OS process
      // per MCP server, shared by all tabs — no per-tab shadow processes).
      worker.onMcpRequest = (op, params) => mcpHub.handle(op, params);
    }
    const bound: BoundWorker = {
      sessionId,
      provider: '',
      model: '',
      busy: false,
      fanout: false,
      cwd: opts?.cwd ?? null,
      worker,
    };
    this.wire(bound);
    try {
      if (fromSpare) {
        // Spare already ran earlyInit + initAcp + loadSkills during warm-up.
        // Only this tab's cwd still needs applying. Re-running initAcp/skills
        // here was pure duplicate work on the open path (a fresh filesystem
        // skill scan + ~12 module imports on this machine).
        if (opts?.cwd) {
          await withTimeout(
            worker.request('setCwd', { cwd: opts.cwd }),
            OPEN_RPC_TIMEOUT_MS,
            'setCwd',
          );
        }
      } else {
        await withTimeout(
          worker.request('earlyInit', opts?.cwd ? { cwd: opts.cwd } : undefined),
          OPEN_RPC_TIMEOUT_MS,
          'earlyInit',
        );
        // A fresh worker has never registered ACP targets or scanned skills;
        // a spare has, so skip both in that branch (they are idempotent, but
        // idempotent ≠ free — the scan is the expensive part).
        await withTimeout(worker.request('initAcp'), OPEN_RPC_TIMEOUT_MS, 'initAcp');
        await withTimeout(worker.request('loadSkills'), OPEN_RPC_TIMEOUT_MS, 'loadSkills');
      }
      // Status is read BEFORE startSession now: provider/model come from the
      // config the Agent was constructed with, so they are already correct and
      // we can hand the tab back without waiting for the full transcript load.
      const status = (await withTimeout(
        worker.request('getStatus'),
        OPEN_RPC_TIMEOUT_MS,
        'getStatus',
      )) as {
        provider?: string;
        model?: string;
        busy?: boolean;
      };
      bound.provider = typeof status.provider === 'string' ? status.provider : '';
      bound.model = typeof status.model === 'string' ? status.model : '';
      bound.busy = !!status.busy;
      await this.applySessionBinding(bound);
      // Register the tab and resolve openSession NOW. Loading the whole
      // transcript (and the optional post-resume compress) happens in the
      // background; the renderer paints history from the DB independently of
      // the worker's in-memory context. Worker RPCs that need the bound
      // session (chat/steer/regenerate/...) gate themselves on the background
      // startSession completing, so nothing can race a half-bound context.
      bound.sessionId = sessionId;
      this.map.set(sessionId, bound);
      // H6: a MANUAL open re-arms crash auto-respawn for this session (clears
      // any stale "user closed" marker + resets the budget), so a later crash
      // of this live tab still respawns rather than vanishes. A RE-SPAWN must
      // NOT re-arm: the crash budget only grows across consecutive crash
      // respawns, and is only reset by a deliberate user open — otherwise a
      // worker that dies young would respawn forever (attempts never accrues).
      if (opts?.rearm !== false) {
        this.closedByUser.delete(bound.sessionId);
        this.respawnCounts.delete(bound.sessionId);
      }
      this.onChange?.(this.tabs());
      // Send startSession FIRST (message ordering on the worker's RPC channel),
      // then replenish the spare pool.
      this.bindSessionInBackground(bound, sessionId);
      void this.warmSpare();
      return {
        sessionId: bound.sessionId,
        provider: bound.provider,
        model: bound.model,
        busy: bound.busy,
      };
    } catch (err) {
      try {
        worker.stop();
      } catch {}
      this.map.delete(sessionId);
      throw err;
    }
  }

  /**
   * P1: load a resumed session's full transcript + context on a background RPC
   * so openSession() resolves as soon as the tab is presentable. On failure the
   * tab is removed and the worker stopped (its context was never bound, so it
   * must not be allowed to serve a chat turn); log loudly and let the user
   * reopen from the session list. `rearm:false` crash respawns also come here.
   */
  private bindSessionInBackground(bound: BoundWorker, sessionId: string): void {
    const request = withTimeout(
      bound.worker.request('startSession', { sessionId }),
      SESSION_BIND_TIMEOUT_MS,
      'startSession(background)',
    );
    void request.then(
      (sid) => {
        if (typeof sid === 'string' && sid && sid !== sessionId) {
          this.onLog?.(
            'warn',
            `background startSession returned ${sid} for requested ${sessionId}`,
          );
        }
      },
      (err) => {
        this.onLog?.(
          'error',
          `background session bind failed (sessionId=${sessionId}): ${err instanceof Error ? err.message : String(err)}`,
        );
        if (this.map.get(sessionId) === bound) {
          this.map.delete(sessionId);
          try {
            bound.worker.stop();
          } catch {}
          this.onChange?.(this.tabs());
        }
      },
    );
  }

  /**
   * Spawn a FRESH session inside a new worker via the core's create-new path
   * (no sessionId argument to startSession), optionally carrying the parent
   * session's project memory forward (Desktop /new). The brand-new session id
   * is created inside this worker's process, so its derived baseline lives in
   * the same process that will serve the tab — matching CLI /new exactly.
   *
   * Honors the same override map keyed by the NEW session id on success.
   */
  async openNew(opts?: { cwd?: string; prevSessionId?: string; explicitInherit?: boolean }): Promise<OpenTabInfo> {
    // The parent's memory must be finalized in its OWN process (which holds the
    // real in-memory conversation): compress + persist a structured summary so
    // the derived session inherits substance instead of a blank baseline. Best
    // effort — a failure here must not block the new session (the core's
    // injectDerivedContext falls back to the stored transcript).
    const parentId = opts?.prevSessionId;
    if (parentId) {
      const parent = this.map.get(parentId);
      if (parent && !parent.busy) {
        try {
          await parent.worker.request('prepareParentMemory', {});
        } catch (err) {
          this.onLog?.('warn', `prepareParentMemory failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    let worker: WorkerHost | null = await this.takeSpare();
    const fromSpare = worker !== null;
    if (!worker) {
      worker = new WorkerHost(workerScriptPath(), this.launch ?? { env: {} });
      worker.start();
      worker.onMcpRequest = (op, params) => mcpHub.handle(op, params);
    }
    const bound: BoundWorker = {
      sessionId: '',
      provider: '',
      model: '',
      busy: false,
      fanout: false,
      cwd: opts?.cwd ?? null,
      worker,
    };
    this.wire(bound);
    try {
      if (fromSpare) {
        // Spare already ran earlyInit + initAcp + loadSkills; only the cwd is
        // tab-specific. Re-running the skill scan here duplicated its cost.
        if (opts?.cwd) {
          await withTimeout(
            worker.request('setCwd', { cwd: opts.cwd }),
            OPEN_RPC_TIMEOUT_MS,
            'setCwd',
          );
        }
      } else {
        await withTimeout(
          worker.request('earlyInit', opts?.cwd ? { cwd: opts.cwd } : undefined),
          OPEN_RPC_TIMEOUT_MS,
          'earlyInit',
        );
        // Only a freshly spawned needs ACP targets + a skill scan; a spare
        // already has both from warm-up.
        await withTimeout(worker.request('initAcp'), OPEN_RPC_TIMEOUT_MS, 'initAcp');
        await withTimeout(worker.request('loadSkills'), OPEN_RPC_TIMEOUT_MS, 'loadSkills');
      }
      // openNew must keep startSession on the critical path: the core CREATES
      // the session here and only the returned id identifies the new tab.
      const sid = (await withTimeout(
        worker.request('startSession', {
          prevSessionId: opts?.prevSessionId,
          explicitInherit: opts?.explicitInherit === true || undefined,
        }),
        OPEN_RPC_TIMEOUT_MS,
        'startSession',
      )) as string;
      if (!sid || typeof sid !== 'string' || sid.length === 0) {
        throw new Error('worker startSession returned no session id');
      }
      bound.sessionId = sid;
      const status = (await withTimeout(
        worker.request('getStatus'),
        OPEN_RPC_TIMEOUT_MS,
        'getStatus',
      )) as {
        provider?: string;
        model?: string;
      };
      bound.provider = typeof status.provider === 'string' ? status.provider : '';
      bound.model = typeof status.model === 'string' ? status.model : '';
      // A branched tab continues on its parent's LIVE pair, not on the global
      // default the fresh worker was just constructed with — the parent row is
      // not consulted because the parent is by definition the tab being copied,
      // and its worker is the authoritative record of what it is running.
      const parentLive = parentId ? this.map.get(parentId) : undefined;
      await this.applySessionBinding(
        bound,
        parentLive ? { provider: parentLive.provider, model: parentLive.model } : undefined,
      );
      this.map.set(sid, bound);
      this.onChange?.(this.tabs());
      // Keep one spare warm for the next open (gated on resource health).
      void this.warmSpare();
      return {
        sessionId: sid,
        provider: bound.provider,
        model: bound.model,
        busy: bound.busy,
      };
    } catch (err) {
      try {
        worker.stop();
      } catch {}
      this.map.delete(bound.sessionId);
      throw err;
    }
  }

  /**
   * Re-read config.json into every open session worker's in-memory ConfigManager.
   *
   * After the config Web UI rewrites ~/.nexus/config.json (e.g. a provider was
   * added/removed), each session worker otherwise keeps a STALE in-memory copy;
   * its next save() would then silently write the old provider list back to
   * disk and re-surface deleted providers in the UI. Reloading them all here
   * prevents that lost-update overwrite.
   */
  async reloadAll(): Promise<void> {
    for (const b of this.map.values()) {
      try {
        await b.worker.request('reloadConfig');
      } catch {
        /* best-effort — a worker may be mid-turn or already gone */
      }
    }
  }

  /** Route a worker method call to the session's own process. */
  request<T = unknown>(
    sessionId: string,
    method: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number },
  ): Promise<T> {
    const b = this.map.get(sessionId);
    if (!b) throw new Error(`No open session worker for ${sessionId}`);
    if (!b.worker.alive) throw new Error(`Open session worker for ${sessionId} is not running`);
    return b.worker.request<T>(method, params, opts);
  }

  /**
   * M9 tick: re-ask every live session worker for its LIVE rate-limit status
   * and re-report it to the aggregator. The per-worker 60s sliding window only
   * shrinks when re-read, so without this the sidebar pool freezes at the
   * last LLM call's count (or stays "—" after an app restart until the first
   * call of each worker's lifetime). Each read is short-timed: a worker stuck
   * mid-restart is skipped this round — its exit handler already forgets its
   * registry entry, and the next tick catches it once it is live again.
   */
  async tickRateLimit(): Promise<void> {
    if (!this.rateLimitRegistry) return;
    const registry = this.rateLimitRegistry;
    await Promise.allSettled(
      [...this.map.entries()].map(async ([sessionId, bound]) => {
        if (!bound.worker.alive) return;
        try {
          const status = await withTimeout(
            bound.worker.request('getRateLimitStatus'),
            RATE_LIMIT_TICK_RPC_TIMEOUT_MS,
            `tickRateLimit(${sessionId})`,
          );
          const rl = status as import('../agent/types.js').RateLimitStatus | null;
          if (rl) registry.report(sessionId, rl);
        } catch {
          /* wedged / restarting host — skip this round; exit handlers forget it */
        }
      }),
    );
  }

  /** Best-effort async state refresh after a provider/model switch. */
  async refreshState(sessionId: string): Promise<void> {
    const b = this.map.get(sessionId);
    if (!b) return;
    try {
      const status = (await b.worker.request('getStatus')) as {
        provider?: string;
        model?: string;
        busy?: boolean;
      };
      b.provider = typeof status.provider === 'string' ? status.provider : b.provider;
      b.model = typeof status.model === 'string' ? status.model : b.model;
      b.busy = !!status.busy;
    } catch {}
  }

  /**
   * Hot-restart every open session worker so it re-binds to the same session
   * but on the new core overlay. Used after `activateCoreUpdate()` — the main
   * worker restarts itself but each tab's own OS process still holds the old
   * nexus-coder module set and the old per-launch `_NEXUS_ENCRYPT_KEY`, so its
   * in-memory `mem:` blobs can't be decrypted by the new main worker and every
   * provider call in those tabs fails. Restarting here makes every tab load
   * the active overlay on its next spawn, matching what a full app restart does.
   */
  async restartAll(): Promise<void> {
    // Coalesce concurrent calls (overlay activation + a crash restart can both
    // fire): two overlapping runs would spawn two workers per session.
    if (this.restarting) return this.restarting;
    const run = this.restartWorkers();
    this.restarting = run;
    try {
      await run;
    } finally {
      if (this.restarting === run) this.restarting = null;
    }
  }

  private async restartWorkers(): Promise<void> {
    const entries = [...this.map.entries()];
    // Empty the registry before the first swap: while the loop runs, IPC for a
    // not-yet-processed session must fall back to the already-restarted global
    // worker instead of racing a process that is about to be stopped.
    this.map.clear();
    const failed = new Map<string, BoundWorker>();
    for (const [sessionId, bound] of entries) {
      const launch = this.launch ?? { env: {} };
      const provider = bound.provider;
      const model = bound.model;
      const fanout = bound.fanout;
      const old = bound.worker;
      // M13: a turn in flight on this tab dies with the process swap below —
      // the rebind starts a FRESH worker, and the lost turn does not survive.
      // Tell the UI now (the H6 handler releases the stuck "running" hold and
      // shows the continue card) so a restart never looks like a hang.
      this.noteRestartLoss(bound);
      try {
        old.stop();
      } catch {}
      const b: BoundWorker = { sessionId, provider, model, busy: false, fanout, cwd: bound.cwd, worker: old };
      let worker: WorkerHost | null = null;
      try {
        const w = new WorkerHost(workerScriptPath(), launch);
        worker = w;
        w.start();
        w.onMcpRequest = (op, params) => mcpHub.handle(op, params);
        // Fresh spawn: run earlyInit first (matching open()) so the Agent
        // constructor picks up the new overlay, then re-bind. Every RPC is
        // bounded: a wedged worker must not pin the whole restart forever.
        await withTimeout(
          w.request('earlyInit', bound.cwd ? { cwd: bound.cwd } : undefined),
          RESTART_RPC_TIMEOUT_MS,
          'earlyInit',
        );
        // ACP registration and the skill scan are per-Agent steps that live
        // behind Agent.init(), which session workers never run.
        await withTimeout(w.request('initAcp'), RESTART_RPC_TIMEOUT_MS, 'initAcp');
        await withTimeout(w.request('loadSkills'), RESTART_RPC_TIMEOUT_MS, 'loadSkills');
      } catch (err) {
        this.onLog?.('warn', `session worker restart init failed (sessionId=${sessionId}): ${err instanceof Error ? err.message : String(err)}`);
        try { worker?.stop(); } catch {}
        failed.set(sessionId, b);
        continue;
      }
      const w = worker!;
      b.worker = w;
      this.wire(b);
      try {
        await withTimeout(w.request('setCwd', { cwd: bound.cwd ?? undefined }), RESTART_RPC_TIMEOUT_MS, 'setCwd');
        await withTimeout(w.request('startSession', { sessionId }), RESTART_RPC_TIMEOUT_MS, 'startSession');
        const status = (await withTimeout(w.request('getStatus'), RESTART_RPC_TIMEOUT_MS, 'getStatus')) as {
          provider?: string; model?: string; busy?: boolean;
        };
        b.provider = typeof status.provider === 'string' && status.provider ? status.provider : provider;
        b.model = typeof status.model === 'string' && status.model ? status.model : model;
        b.busy = !!status.busy;
        await withTimeout(this.applySessionBinding(b), RESTART_RPC_TIMEOUT_MS, 'applySessionBinding');
        this.map.set(b.sessionId, b);
      } catch (err) {
        this.onLog?.('warn', `session worker restart re-bind failed (sessionId=${sessionId}): ${err instanceof Error ? err.message : String(err)}`);
        try { w.stop(); } catch {}
        failed.set(sessionId, b);
      }
    }
    // A session whose re-bind failed keeps its row (with the dead host) so the
    // tab is not silently closed under the user. `open()` sees the dead host and
    // respawns, and IPC falls back to the global worker meanwhile.
    for (const [sid, b] of failed) this.map.set(sid, b);
    // The pre-warmed spare was built against the old launch env — discard it
    // so the next open() spawns fresh with the new overlay.
    if (this.spare) {
      const s = this.spare;
      this.spare = null;
      try { s.stop(); } catch {}
      this.onLog?.('info', 'Spare worker discarded (core overlay restart)');
    }
    // One notify at the end: per-session emits during the swap made the tab bar
    // flicker through half-restarted states.
    this.onChange?.(this.tabs());
  }

  /**
   * M13: tell the UI that a session's in-flight turn just died because its
   * worker was hot-swapped (a core restart rebinds every tab on the new core).
   * The renderer's `turn_lost` handler (added in H6) releases the stuck
   * "running" hold and shows the continue card. Idle tabs emit nothing — there
   * is no turn to lose. Exposed as a small public seam so the restart path can
   * be tested without spawning a real worker process.
   */
  noteRestartLoss(bound: { sessionId: string; busy: boolean; fanout: boolean }): void {
    if (!(bound.busy || bound.fanout)) return;
    this.onEvent?.(bound.sessionId, {
      type: 'turn_lost',
      sessionId: bound.sessionId,
      reason: 'worker_restarted',
    } as AgentEvent);
  }

  close(sessionId: string): void {
    const b = this.map.get(sessionId);
    if (!b) return;
    // H6: an explicit close must not trigger the crash auto-respawn on exit.
    this.closedByUser.add(sessionId);
    this.map.delete(sessionId);
    try {
      b.worker.stop();
    } catch {}
    this.onChange?.(this.tabs());
    // Closing a tab is idle time — refill the spare so the next open is warm.
    void this.warmSpare();
  }

  closeAll(): void {
    for (const sessionId of [...this.map.keys()]) this.close(sessionId);
    if (this.spare) {
      const w = this.spare;
      this.spare = null;
      try {
        w.stop();
      } catch {}
    }
  }
}
