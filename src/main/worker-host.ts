import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import readline from 'node:readline';
import { createInterface } from 'node:readline';
import { app, utilityProcess } from 'electron';
import type { UtilityProcess } from 'electron';
import type { AgentEvent } from '../agent-service.js';
import { logger } from '../shared/logger.js';
import { EXTERNAL_RULES_ENV } from '../shared/rules-external.js';

const diag = (s: string): void => {
  logger.debug(s);
};

/**
 * Cap the agent worker's V8 heap. H6: 2GB. The old 1GB cap was below what a
 * long session with heavy tool output + accumulated context needs, and the
 * resulting OOM kill was the single most common *sudden* worker death. 2GB is
 * still far below what one interactive session needs to pressure the host, so
 * a real OOM at this cap is now a genuine fault, not a config one.
 */
const WORKER_V8_FLAG = '--max-old-space-size=2048';
/** Grace period between sending 'shutdown' RPC and force-killing the worker. */
const SHUTDOWN_TIMEOUT_MS = 3000;

interface WorkerResponse {
  type: 'result' | 'event' | 'permission' | 'log' | 'mcpRequest' | 'rateLimitReport';
  id?: number;
  ok?: boolean;
  data?: unknown;
  error?: string;
  errorStack?: string;
  event?: AgentEvent;
  id_p?: string;
  question?: string;
  level?: string;
  message?: string;
  op?: string;
}

type WorkerHandle = ChildLike | UtilityProcess;

interface ChildLike {
  stdin?: { write(chunk: string): boolean; end(): void };
  stdout?: { on(event: 'data', cb: (chunk: string) => void): void };
  stderr?: { on(event: 'data', cb: (chunk: string) => void): void };
  on(event: string, cb: (...args: unknown[]) => void): void;
  kill(): void;
}

/**
 * Manages the process that hosts the nexus core (AgentService).
 *
 * - Dev / npm install: spawns system `node` (worker = stdio JSON-RPC). Native
 *   modules keep their system-Node ABI.
 * - Packaged exe: uses Electron `utilityProcess` (worker = parentPort
 *   JSON-RPC). Native modules ship as an Electron-ABI build compiled under
 *   .native/electron (prepare-electron-native.mjs) and swapped into the output
 *   by the afterPack hook; the exe ships its own Node runtime.
 */
export class WorkerHost {
  private handle: WorkerHandle | null = null;
  private rl: ReturnType<typeof createInterface> | null = null;
  private pending = new Map<
    number,
    {
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  private nextId = 1;
  private stopping = false;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  private exited = false;

  /** True while the underlying process is present and not shutdown-in-progress. */
  get alive(): boolean {
    return !this.exited && !this.stopping && this.handle !== null;
  }

  onEvent?: (event: AgentEvent) => void;
  onPermission?: (req: { id: string; question: string }) => void;
  onLog?: (level: string, message: string) => void;
  onExit?: (code: number | null) => void;
  /** Worker -> main request handler (currently the shared MCP hub proxy). */
  onMcpRequest?: (op: string, params?: Record<string, unknown>) => Promise<unknown>;
  /** Fired after every callLlm() so the main process can aggregate across sessions. */
  onRateLimitReport?: (data: unknown) => void;

  /** Fired once, on the first message from the worker (worker is loaded and running). */
  onHealthy?: () => void;
  private healthyNotified = false;

  /**
   * @param launch optional extra worker env (core overlay). Omit to run the base copy.
   */
  constructor(
    private workerPath: string,
    private launch: { env: Record<string, string> } = { env: {} },
  ) {}

  start(): void {
    diag(`start() path=${this.workerPath}`);
    if (app.isPackaged) {
      this.startUtilityProcess();
    } else {
      this.startChildProcess();
    }
  }

  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number },
  ): Promise<T> {
    // A stopped/exited host can never answer: registering a pending entry here
    // would leave the promise unsettled FOREVER (failAllPending already ran, and
    // no second exit event is coming). This is the other half of the "app looks
    // frozen after a core restart" bug — IPC sent to a host that died between the
    // caller's liveness check and the request.
    if (!this.alive) {
      return Promise.reject(new Error(this.stopping ? 'Worker stopped' : 'Worker exited'));
    }
    const id = this.nextId++;
    const payload = { id, method, ...(params ? { params } : {}) };
    diag(`request id=${id} method=${method}`);
    return new Promise<T>((resolve, reject) => {
      const timeoutMs = opts?.timeoutMs;
      const timer = timeoutMs && timeoutMs > 0
        ? setTimeout(() => {
            const p = this.pending.get(id);
            if (!p) return;
            this.pending.delete(id);
            p.reject(new Error(`${method} timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : undefined;
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      if (app.isPackaged) {
        (this.handle as UtilityProcess).postMessage(payload);
      } else {
        const child = this.handle as ChildLike;
        if (!child.stdin?.write) {
          if (timer) clearTimeout(timer);
          this.pending.delete(id);
          reject(new Error('Worker is not running'));
          return;
        }
        child.stdin.write(JSON.stringify(payload) + '\n');
      }
    });
  }

  /** Send a raw message to the worker (used to reply to a worker->main request). */
  post(msg: Record<string, unknown>): void {
    if (!this.alive) return;
    if (app.isPackaged) {
      (this.handle as UtilityProcess)?.postMessage(msg);
    } else {
      (this.handle as ChildLike | null)?.stdin?.write(JSON.stringify(msg) + '\n');
    }
  }

  stop(): void {
    if (this.stopping) return;
    this.stopping = true;
    const h = this.handle;
    if (!h) return;
    // Graceful shutdown: send the 'shutdown' RPC so the worker can flush the
    // session DB/WAL before exiting. Fall back to a hard kill after a timeout.
    try {
      if (app.isPackaged) {
        (h as UtilityProcess).postMessage({ id: this.nextId++, method: 'shutdown' });
      } else {
        (h as ChildLike).stdin?.write(JSON.stringify({ id: this.nextId++, method: 'shutdown' }) + '\n');
      }
    } catch {}
    this.stopTimer = setTimeout(() => {
      this.stopTimer = null;
      this.failAllPending(new Error('Worker stopped'));
      try {
        if (app.isPackaged) {
          (h as UtilityProcess).kill();
        } else {
          (h as ChildLike)?.stdin?.end();
        }
      } catch {}
    }, SHUTDOWN_TIMEOUT_MS);
  }

  private clearStopTimer(): void {
    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
  }

  private startChildProcess(): void {
    // Register the overlay resolve hook via `--import` so it is in place BEFORE
    // the entry's static import graph is linked. A static import of the hook
    // from the entry is too late for that graph (modules are linked before
    // evaluation), which would leave a dev-mode worker running on a MIXED
    // base+overlay module set. The `--import` registration is a no-op when no
    // overlay env is set, and the entry's static import stays as a backstop
    // for paths where `--import` is unavailable. `--import` needs a URL on
    // Windows (drive paths parse as the `d:` scheme and fail).
    const args: string[] = [WORKER_V8_FLAG];
    const registerPath = join(dirname(this.workerPath), 'bootstrap', 'register.js');
    if (existsSync(registerPath)) args.push('--import', pathToFileURL(registerPath).href);
    args.push(this.workerPath);
    const child = spawn('node', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, ...EXTERNAL_RULES_ENV, ...this.launch.env },
    });
    this.handle = child;

    // A write to stdin after the child dies errors EPIPE ASYNCROUSLY (inside
    // the stream's write callback). The alive guard in request() covers the
    // common case, but a child that exits between the guard and the write
    // still delivers that error — and an error event with no listener on the
    // stream becomes an uncaught exception in the MAIN process (the freeze
    // dialog the user saw). Swallowing it here: "writing to a dead worker"
    // is expected, not a fault.
    child.stdin?.on('error', (err: unknown) => {
      this.onLog?.('debug', `worker stdin error (ignored): ${err instanceof Error ? err.message : String(err)}`);
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) {
        if (line.trim()) this.onLog?.('stderr', line);
      }
    });

    this.rl = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
    this.rl.on('line', (line: string) => {
      if (!line.trim()) return;
      let msg: WorkerResponse;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      this.dispatch(msg);
    });

    child.on('error', (err) => {
      this.onLog?.('error', `Worker spawn failed: ${err.message}`);
    });
    child.on('exit', (code) => {
      this.exited = true;
      this.onLog?.('warn', `Worker exited (code=${code})`);
      this.clearStopTimer();
      this.onExit?.(code);
      this.failAllPending(new Error('Worker exited'));
    });
  }

  private startUtilityProcess(): void {
    const child = utilityProcess.fork(this.workerPath, [], {
      serviceName: 'nexus-core',
      stdio: 'pipe',
      execArgv: [WORKER_V8_FLAG],
      env: { ...process.env, ...EXTERNAL_RULES_ENV, ...this.launch.env },
    });
    this.handle = child;
    diag(`utilityProcess forked pid=${(child as unknown as { pid?: number }).pid}`);

    // Same stdin EPIPE rule as the child-process path: writes racing the
    // worker's exit error asynchronously; without a listener that error is an
    // uncaught exception in the main process.
    (child as unknown as { stdin?: { on(event: string, cb: (err: unknown) => void): void } })
      .stdin?.on('error', (err) => {
        this.onLog?.('debug', `utility worker stdin error (ignored): ${err instanceof Error ? err.message : String(err)}`);
      });

    child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.toString().split('\n')) {
        if (line.trim()) {
          diag(`stderr: ${line}`);
          this.onLog?.('stderr', line);
        }
      }
    });

    child.on('message', (msg) => {
      diag(`message: ${(msg as WorkerResponse)?.type}:${(msg as WorkerResponse)?.id ?? ''}`);
      this.dispatch(msg as WorkerResponse);
    });
    child.on('error', (err) => {
      diag(`error: ${(err as unknown as Error).message ?? String(err)}`);
      this.onLog?.('error', `Utility worker failed: ${(err as unknown as Error).message ?? String(err)}`);
    });
    child.on('exit', (code) => {
      this.exited = true;
      diag(`exit code=${code}`);
      this.onLog?.('warn', `Utility worker exited (code=${code})`);
      this.clearStopTimer();
      this.onExit?.(code);
      this.failAllPending(new Error('Worker exited'));
    });
  }

  private dispatch(msg: WorkerResponse): void {
    if (!this.healthyNotified) {
      this.healthyNotified = true;
      this.onHealthy?.();
    }
    switch (msg.type) {
      case 'result':
        this.resolveResult(msg.id!, msg.ok!, msg.data, msg.error, msg.errorStack);
        break;
      case 'event':
        this.onEvent?.(msg.event!);
        break;
      case 'permission':
        this.onPermission?.({ id: String(msg.id ?? ''), question: msg.question! });
        break;
      case 'log':
        this.onLog?.(msg.level!, msg.message!);
        break;
      case 'mcpRequest': {
        const id = msg.id ?? 0;
        const op = msg.op ?? '';
        const params = msg.data as Record<string, unknown> | undefined;
        // Forward to the shared MCP hub (single owner, one process per server),
        // then reply to this worker with the result. Await so MCP calls are
        // serialized through the hub without blocking the main thread.
        void (async () => {
          try {
            const res = this.onMcpRequest ? await this.onMcpRequest(op, params) : undefined;
            this.post({ type: 'mcpResult', id, ok: true, data: res });
          } catch (e) {
            this.post({ type: 'mcpResult', id, ok: false, error: e instanceof Error ? e.message : String(e) });
          }
        })();
        break;
      }
      case 'rateLimitReport':
        this.onRateLimitReport?.(msg.data);
        break;
    }
  }

  private resolveResult(id: number, ok: boolean, data: unknown, error: string | undefined, errorStack?: string): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    if (p.timer) clearTimeout(p.timer);
    if (ok) {
      p.resolve(data);
      return;
    }
    const e = new Error(error || 'Worker error');
    if (errorStack) e.stack = errorStack;
    p.reject(e);
  }

  private failAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }
}
