/**
 * Model-provider egress proxy (worker side, Node-only).
 *
 * The core's LLM SDKs (openai / @anthropic-ai) issue every model request
 * through Node's global `fetch`, which has no proxy support. This module
 * wraps `globalThis.fetch` once at worker startup:
 *
 *   - requests whose target host is in the host→proxy map (the selected
 *     providers, see src/shared/proxy-policy.ts) are re-issued through the
 *     proxy: an HTTPS target is CONNECT-tunnelled (plain or TLS proxy), an
 *     HTTP target goes absolute-form / CONNECT as appropriate. The response
 *     (streaming included) is re-wrapped into a global `Response`, so the
 *     SDKs keep working unchanged.
 *   - everything else goes through the original `fetch` untouched.
 *
 * Rule refresh is cheap and needs no RPC: the desktop settings page writes
 * desktop.json (main process), and each intercepted request stats the file —
 * a changed mtime recomputes the map (mtime cache in desktop-config.ts).
 * Provider base-URL changes (config reload / provider save) call
 * `refreshProxyRules()` explicitly.
 *
 * Zero new dependencies: the CONNECT tunnel is built on node:net /
 * node:tls / node:http(s), the same approach the core uses for its Telegram
 * proxy relay (nexus-coder src/jobs/notify-delivery.ts).
 */

import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { logger } from '../shared/logger.js';
import {
  buildHostRules,
  parseProxyUrl,
  type ParsedProxy,
} from '../shared/proxy-policy.js';
import { desktopConfigMtime, readProxyConfig } from './desktop-config.js';

/** CONNECT tunnel handshake deadline (not the LLM request's — that is unbounded for streaming). */
const TUNNEL_TIMEOUT_MS = 20_000;
/** Redirect-follow budget (undici's default is 20). */
const MAX_REDIRECTS = 20;
/** A streamed request body larger than this falls back to the direct fetch (undici handles it natively). */
const MAX_STREAMED_BODY_BYTES = 200 * 1024 * 1024;

type ProvidersSource = () => Record<string, { baseUrl?: string }> | null | undefined;

let installed = false;
let originalFetch: typeof globalThis.fetch | null = null;
/** Lowercase target host → effective proxy URL. */
let hostRules = new Map<string, string>();
/** desktop.json mtime the current `hostRules` was computed from (-1 = never). */
let rulesMtime = -1;
let providersSource: ProvidersSource | null = null;
/** Last logged rule summary — log once per change, not per request. */
let lastLogged = '';

function recomputeRules(): void {
  const cfg = readProxyConfig();
  if (!cfg) {
    hostRules = new Map();
  } else {
    const providers = providersSource?.() ?? {};
    hostRules = buildHostRules(cfg, providers);
  }
  const summary = [...hostRules.entries()].map(([h, p]) => `${h}→${p}`).join(', ');
  if (summary !== lastLogged) {
    lastLogged = summary;
    if (summary) logger.debug(`model-proxy: routing via proxy — ${summary}`);
    else if (hostRules.size === 0) logger.debug('model-proxy: no providers routed through a proxy (direct)');
  }
}

/**
 * Force a rules recompute (provider config changed without a desktop.json
 * write: earlyInit / reloadConfig / saveProvider). Safe to call before the
 * service has a config — the map just stays empty.
 */
export function refreshProxyRules(): void {
  rulesMtime = desktopConfigMtime();
  recomputeRules();
}

/**
 * Bind the source of the providers' base URLs (the worker's AgentService
 * config, or main's mtime-cached config.json reader). The rules are rebuilt
 * lazily; this must run before any model request.
 */
export function setProxyProvidersSource(fn: ProvidersSource): void {
  providersSource = fn;
  refreshProxyRules();
}

/**
 * Wrap `globalThis.fetch` (once, idempotent). Must run before the core's LLM
 * SDK instances are constructed, so a late-constructed client that captured
 * the global `fetch` still sees the wrapper.
 */
export function installProxyFetch(): void {
  if (installed) return;
  installed = true;
  originalFetch = globalThis.fetch.bind(globalThis);
  const original = originalFetch;
  const wrapped = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let target: URL | null = null;
    try {
      target = resolveTargetUrl(input);
      if (target && (target.protocol === 'https:' || target.protocol === 'http:')) {
        // desktop.json mtime check: one stat per request, cached read otherwise.
        const m = desktopConfigMtime();
        if (m !== rulesMtime) {
          rulesMtime = m;
          recomputeRules();
        }
      }
    } catch (err) {
      // A wrapper bug in the *resolution* path must not take direct traffic
      // down with it: route the original through untouched.
      logger.warn(`model-proxy: resolve failed: ${err instanceof Error ? err.message : String(err)}`);
      return await original(input as never, init as never);
    }
    if (target) {
      const proxyUrl = hostRules.get(target.hostname.toLowerCase());
      if (proxyUrl && parseProxyUrl(proxyUrl)) {
        try {
          return await proxiedFetch(target, init, original);
        } catch (err) {
          // Proxy down / CONNECT rejected: surface it as `TypeError('fetch
          // failed')` (see fetchFailed) so the core's retry regex
          // /connection error|fetch failed/i classifies it as a network
          // error. Deliberate NO direct fallback: the user selected this
          // provider for the proxy because the direct path is flaky.
          throw err;
        }
      }
    }
    return await original(input as never, init as never);
  };
  (globalThis as { fetch: unknown }).fetch = wrapped;
}

/** string/URL inputs resolve; Request inputs pass through to the original fetch. */
function resolveTargetUrl(input: RequestInfo | URL): URL | null {
  if (typeof input === 'string') {
    try {
      return new URL(input);
    } catch {
      return null;
    }
  }
  if (input instanceof URL) return input;
  return null;
}

interface ParsedRequest {
  method: string;
  headers: Record<string, string | string[] | number>;
  body: string | Buffer | null;
  signal: AbortSignal | null;
  redirect: 'follow' | 'manual' | 'error';
}

/** Normalize the SDK's `init` into what the raw http request needs; null = unsupported shape, stay direct. */
function parseRequestInit(init?: RequestInit): ParsedRequest | null {
  if (!init || typeof init !== 'object') {
    return { method: 'GET', headers: {}, body: null, signal: null, redirect: 'follow' };
  }
  const method = typeof init.method === 'string' && init.method ? init.method.toUpperCase() : 'GET';

  let headers: Record<string, string | string[] | number> = {};
  const h = init.headers;
  if (h instanceof Headers) {
    for (const [k, v] of h.entries()) headers[k] = v;
  } else if (Array.isArray(h)) {
    for (const [k, v] of h) {
      if (typeof k === 'string' && typeof v === 'string') {
        if (k.toLowerCase() in headers) {
          const cur = headers[k];
          headers[k] = Array.isArray(cur) ? [...cur, v] : cur === undefined ? v : [String(cur), v];
        } else headers[k] = v;
      }
    }
  } else if (h && typeof h === 'object') {
    for (const [k, v] of Object.entries(h as Record<string, unknown>)) {
      if (typeof v === 'string' || typeof v === 'number') headers[k] = v;
      else if (Array.isArray(v) && v.every((x) => typeof x === 'string')) headers[k] = v;
      else if (v !== undefined) headers[k] = String(v);
    }
  }

  const signal = init.signal instanceof AbortSignal ? init.signal : null;
  const redirect = (init.redirect === 'manual' || init.redirect === 'error' ? init.redirect : 'follow') as ParsedRequest['redirect'];

  const r: ParsedRequest = { method, headers, body: null, signal, redirect };
  const body = init.body;
  if (body === undefined || body === null) return r;
  if (typeof body === 'string') {
    r.body = body;
    return r;
  }
  if (body instanceof Buffer || Buffer.isBuffer(body)) {
    r.body = body;
    return r;
  }
  if (body instanceof Uint8Array) {
    r.body = Buffer.from(body);
    return r;
  }
  if (body instanceof ArrayBuffer || body instanceof SharedArrayBuffer) {
    r.body = Buffer.from(body.slice(0));
    return r;
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return drainBlob(body, signal).then((buf) => {
      r.body = buf;
      return r;
    }) as unknown as ParsedRequest;
  }
  if (body instanceof URLSearchParams) {
    r.body = body.toString();
    return r;
  }
  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
    return drainStream(body, signal).then((buf) => {
      r.body = buf;
      return r;
    }) as unknown as ParsedRequest;
  }
  // FormData / exotic body: let undici's native fetch handle it (direct only).
  return null;
}

async function drainBlob(blob: Blob, signal: AbortSignal | null): Promise<Buffer> {
  if (signal?.aborted) throw new TypeError('fetch failed');
  const buf = Buffer.from(await blob.arrayBuffer());
  return buf;
}

async function drainStream(stream: ReadableStream<Uint8Array>, signal: AbortSignal | null): Promise<Buffer> {
  if (signal?.aborted) throw new TypeError('fetch failed');
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      if (signal?.aborted) throw new TypeError('fetch failed');
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_STREAMED_BODY_BYTES) throw new TypeError('proxied body too large');
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* already released */
    }
  }
  return Buffer.concat(chunks);
}

/**
 * Execute `url` through its proxy (or directly, mid-redirect-chain), then
 * follow redirects per the effective mode. One hop at a time so a redirect
 * landing on another proxied host re-routes through the proxy.
 */
async function proxiedFetch(target: URL, init: RequestInit | undefined, original: typeof globalThis.fetch): Promise<Response> {
  const parsed = await parseRequestInit(init);
  if (parsed === null) {
    // Unsupported init shape (FormData body, ...): undici handles it natively.
    return await original(target.href, init as never);
  }
  let url = target;
  let method = parsed.method;
  let body = parsed.body;
  for (let hop = 0; ; hop++) {
    const res = await executeHop(url, parsed, method, body, original, init);
    if (res.status >= 300 && res.status <= 308 && res.status !== 304) {
      const location = res.headers.get('location');
      if (!location) return res; // e.g. 300 without target
      if (parsed.redirect === 'error') {
        res.body?.cancel().catch(() => {});
        throw new TypeError('fetch failed');
      }
      if (parsed.redirect === 'manual' || hop >= MAX_REDIRECTS) {
        if (parsed.redirect !== 'manual') {
          res.body?.cancel().catch(() => {});
          throw new TypeError('fetch failed');
        }
        return res;
      }
      // 303 (and 301/302 for non-GET/HEAD) downgrade to GET without body.
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method !== 'GET' && method !== 'HEAD')) {
        method = 'GET';
        body = null;
      }
      res.body?.cancel().catch(() => {});
      url = new URL(location, url);
      continue;
    }
    return res;
  }
}

async function executeHop(
  url: URL,
  parsed: ParsedRequest,
  method: string,
  body: string | Buffer | null,
  original: typeof globalThis.fetch,
  init: RequestInit | undefined,
): Promise<Response> {
  const proxyUrl = hostRules.get(url.hostname.toLowerCase());
  const proxy = proxyUrl ? parseProxyUrl(proxyUrl) : null;
  if (proxy && (url.protocol === 'https:' || url.protocol === 'http:')) {
    return await tunneledRequest(url, proxy, method, parsed, body);
  }
  // No proxy for this host: use undici's native fetch for one manual hop so
  // the caller's redirect policy keeps working across mixed chains. `body`
  // is passed explicitly (even as null) — a downgraded GET must never
  // re-send the original (possibly drained-stream) init.body.
  const res = await original(url.href, { ...init, method, body, redirect: 'manual' } as never);
  return res;
}

/* ------------------------------------------------------------------ *
 *  CONNECT tunnel + raw request over it
 * ------------------------------------------------------------------ */

/** Plain TCP (http proxy) or TLS (https proxy) socket to the proxy endpoint. */
async function openProxySocket(proxy: ParsedProxy, signal: AbortSignal | null): Promise<net.Socket> {
  const s = proxy.secure
    ? tls.connect({ host: proxy.host, port: proxy.port, servername: proxy.host })
    : net.connect(proxy.port, proxy.host);
  // Connect-phase deadline only: a socket idle-timeout would destroy the
  // socket on long LLM thinking silences AFTER the tunnel is up, so use a
  // one-shot timer instead of s.setTimeout().
  const timer = setTimeout(
    () => s.destroy(new Error(proxy.secure ? 'proxy TLS connect timed out' : 'proxy connect timed out')),
    TUNNEL_TIMEOUT_MS,
  );
  await new Promise<void>((resolve, reject) => {
    s.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    s.once('connect', () => {
      clearTimeout(timer);
      resolve();
    });
    wireAbort(signal, s, (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
  return s;
}

async function tunneledRequest(
  url: URL,
  proxy: ParsedProxy,
  method: string,
  parsed: ParsedRequest,
  body: string | Buffer | null,
): Promise<Response> {
  const targetHost = url.hostname;
  const targetPort = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  const headers: Record<string, string | string[] | number> = { ...parsed.headers, host: url.host };

  let proxySock: net.Socket;
  try {
    proxySock = await openProxySocket(proxy, parsed.signal);
  } catch (err) {
    throw fetchFailed(err);
  }

  // CONNECT handshake. A plain http target behind an http proxy could also go
  // absolute-form, but CONNECT works uniformly for every supported combo.
  try {
    await writeConnect(proxySock, `${targetHost}:${targetPort}`, proxy, parsed.signal);
  } catch (err) {
    proxySock.destroy();
    throw fetchFailed(err);
  }

  // Request over the tunnel. All post-handshake failure paths share one
  // cleanup path, so the abort handler is wired up before the TLS handshake:
  //  - https target: handshake the raw tunnel socket towards the target
  //    (tls.connect over the established tunnel), then plain http.request
  //    over the secure socket. SNI is sent only for hostname targets — Node
  //    rejects IP literals as servername (local TLS dev servers still work).
  //  - http target: raw HTTP bytes over the (plain) tunnel socket.
  let secure: tls.TLSSocket | null = null;
  let req: http.ClientRequest | null = null;
  const release = (): void => {
    if (parsed.signal) parsed.signal.removeEventListener('abort', onAbort);
    proxySock.destroy();
  };
  const onAbort = (): void => {
    proxySock.destroy(new Error('aborted'));
    if (secure) secure.destroy(new Error('aborted'));
    if (req) req.destroy(new Error('aborted'));
  };
  if (parsed.signal) {
    if (parsed.signal.aborted) onAbort();
    else parsed.signal.addEventListener('abort', onAbort, { once: true });
  }

  if (url.protocol === 'https:') {
    secure = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const t = tls.connect(
        {
          socket: proxySock,
          // SNI only for hostname targets: Node rejects IP literals as
          // servername, and the servername fallback (host) is ignored when a
          // pre-connected socket is supplied anyway.
          servername: net.isIP(targetHost) ? undefined : targetHost,
        },
        () => resolve(t),
      );
      t.once('error', (err) => reject(fetchFailed(err)));
    }).catch((err) => {
      release();
      throw err;
    });
  }
  const client = http.request({
    method,
    host: targetHost,
    port: targetPort,
    path: url.pathname + url.search,
    headers,
    createConnection: () => (secure ?? proxySock),
  });
  req = client;

  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    client.on('response', resolve);
    client.on('error', (err) => reject(fetchFailed(err)));
    if (body) client.write(body);
    client.end();
  }).catch((err) => {
    release();
    throw err;
  });

  return toResponse(response, release);
}

function wireAbort(signal: AbortSignal | null, sock: net.Socket, reject: (e: unknown) => void): void {
  if (!signal) return;
  const onAbort = () => sock.destroy(new Error('aborted'));
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
}

/** Send the CONNECT request line + read the `HTTP/1.x 200` ack. */
async function writeConnect(
  sock: net.Socket,
  targetAddr: string,
  proxy: ParsedProxy,
  signal: AbortSignal | null,
): Promise<void> {
  const lines = [`CONNECT ${targetAddr} HTTP/1.1`, `Host: ${targetAddr}`];
  if (proxy.user) {
    const token = Buffer.from(`${proxy.user}:${proxy.pass ?? ''}`).toString('base64');
    lines.push(`Proxy-Authorization: Basic ${token}`);
  }
  lines.push('', '');
  sock.write(lines.join('\r\n'));
  await new Promise<void>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const onData = (c: Buffer) => {
      chunks.push(c);
      total += c.length;
      if (total > 65_536) {
        cleanupAll();
        reject(new Error('proxy CONNECT response too large'));
        return;
      }
      const all = Buffer.concat(chunks);
      const idx = all.indexOf('\r\n\r\n');
      if (idx === -1) return;
      cleanupAll();
      const firstLine = all.slice(0, all.indexOf('\r\n')).toString('latin1');
      const statusText = firstLine.split(' ')[1] ?? '';
      const status = Number(statusText);
      const leftover = all.slice(idx + 4);
      // Tunnel is transparent from here: re-inject any early target bytes.
      if (leftover.length > 0) sock.unshift(leftover);
      if (Number.isFinite(status) && status >= 200 && status < 300) resolve();
      else reject(new Error(`proxy CONNECT rejected: ${firstLine}`));
    };
    const onError = (err: Error) => {
      cleanupAll();
      reject(err);
    };
    const cleanupAll = () => {
      sock.removeListener('data', onData);
      sock.removeListener('error', onError);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanupAll();
      sock.destroy();
      reject(new Error('aborted'));
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    sock.on('data', onData);
    sock.on('error', onError);
  });
}

/** Wrap a node IncomingMessage into the global `Response` the SDKs expect. */
function toResponse(res: http.IncomingMessage, release: () => void): Response {
  const headers = new Headers();
  for (const [k, v] of Object.entries(res.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const item of v) headers.append(k, item);
    else if (typeof v === 'number') headers.append(k, String(v));
    else headers.append(k, v);
  }
  const status = res.statusCode ?? 599;
  const noBody = status === 204 || status === 205 || status === 304;
  let body: ReadableStream<Uint8Array> | null = null;
  if (!noBody) {
    let iterator: AsyncIterator<Buffer> | null = null;
    let finished = false;
    body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (finished) return;
        try {
          iterator ??= res[Symbol.asyncIterator]();
          for (;;) {
            const { value, done } = await iterator.next();
            if (done) {
              finished = true;
              controller.close();
              return;
            }
            controller.enqueue(new Uint8Array(value));
            // Respect backpressure: stop enqueuing while the consumer is slow;
            // the next pull() resumes this very loop.
            if ((controller.desiredSize ?? 0) <= 0) break;
          }
        } catch (err) {
          if (!finished) {
            finished = true;
            controller.error(err instanceof Error ? err : new Error(String(err)));
          }
        }
      },
      cancel: () => {
        finished = true;
        release();
      },
    });
  } else {
    release();
  }
  const statusText = res.statusMessage || (status >= 200 && status < 300 ? 'OK' : '');
  return new Response(body, { status, statusText, headers });
}

/** undici-style failure: `TypeError('fetch failed')` with the real cause attached. */
function fetchFailed(cause: unknown): TypeError {
  const detail = cause instanceof Error ? cause.message : String(cause ?? 'unknown error');
  const err = new TypeError('fetch failed');
  (err as { cause?: unknown }).cause = cause instanceof Error ? cause : new Error(detail);
  err.message = `fetch failed (${detail})`;
  return err;
}
