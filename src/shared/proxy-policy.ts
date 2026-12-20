/**
 * Model-provider egress proxy policy (shared by main, the agent workers and the
 * renderer type surface).
 *
 * The core's LLM calls (openai / anthropic SDKs) go through Node's global
 * `fetch`, which has no proxy support of its own. The desktop therefore wraps
 * `globalThis.fetch` inside every worker process (src/agent/proxy-fetch.ts) and
 * tunnels the requests of the SELECTED providers through an HTTP(S) proxy —
 * every other provider keeps connecting directly.
 *
 * The selection is persisted in `~/.nexus/desktop.json` under `proxy`
 * (desktop-only: the core's zod schema strips unknown fields from config.json):
 *
 *   "proxy": {
 *     "url": "http://127.0.0.1:7890",
 *     "providers": { "coding": true, "agnes": "http://10.0.0.5:1080" }
 *   }
 *
 * - `url`           — the default proxy for every selected provider.
 * - `providers`     — provider name → `true` (use `url`) or a per-provider
 *                     proxy URL (advanced override; the settings UI only
 *                     writes `true`/delete, a hand-edited desktop.json can
 *                     pin a different proxy per provider).
 *
 * This module is pure (web `URL` only, no Node APIs) so it stays importable
 * from the renderer bundle as well.
 */

export interface ModelProxyConfig {
  /** Default egress proxy URL (http:// or https://). May be '' when every
   *  provider carries its own URL. */
  url: string;
  /** Provider name → `true` (use `url`) or a per-provider proxy URL. */
  providers: Record<string, string | true>;
}

/** Parsed proxy endpoint. `secure` = https proxy (TLS to the proxy itself). */
export interface ParsedProxy {
  host: string;
  port: number;
  user?: string;
  pass?: string;
  secure: boolean;
}

/**
 * Parse a proxy URL. Only `http://` and `https://` egress proxies are supported
 * (anything else — socks, garbage, missing port>65535 — yields null so the
 * provider simply stays DIRECT instead of breaking).
 *
 * Scheme-less entries default to `http://`: `127.0.0.1:7890`,
 * `localhost:10809`, `user:pass@host:1080` — the way v2rayN / Clash / hand-
 * typed endpoints are usually written. An explicit different scheme
 * (`socks5://...`) is left untouched and rejected below.
 */
export function parseProxyUrl(raw: unknown): ParsedProxy | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s) ? s : `http://${s}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname;
  if (!host) return null;
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const out: ParsedProxy = { host, port, secure: u.protocol === 'https:' };
  if (u.username) out.user = decodeURIComponent(u.username);
  if (u.password) out.pass = decodeURIComponent(u.password);
  return out;
}

/**
 * Normalize the raw desktop.json `proxy` section into a validated config, or
 * `null` when nothing is actionable (absent section, no valid proxy URL for
 * any selected provider). Garbage values are dropped entry-by-entry so a
 * hand-edited desktop.json can never route a provider through a broken
 * proxy string.
 */
export function normalizeModelProxy(raw: unknown): ModelProxyConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const url = typeof r.url === 'string' ? r.url.trim() : '';
  const providers: Record<string, string | true> = {};
  if (r.providers && typeof r.providers === 'object' && !Array.isArray(r.providers)) {
    for (const [name, val] of Object.entries(r.providers as Record<string, unknown>)) {
      if (typeof val === 'string') {
        const v = val.trim();
        // An empty per-provider string falls back to the default `url`.
        providers[name] = v ? v : true;
      } else if (val === true) {
        providers[name] = true;
      }
    }
  }
  const clean: Record<string, string | true> = {};
  let anyValid = false;
  for (const [name, val] of Object.entries(providers)) {
    const eff = val === true ? url : val;
    if (parseProxyUrl(eff)) {
      clean[name] = val;
      anyValid = true;
    }
  }
  if (!anyValid) return null;
  return { url, providers: clean };
}

/** Effective proxy URL for one provider (validated), or null. */
export function proxyUrlFor(cfg: ModelProxyConfig, provider: string): string | null {
  const v = cfg.providers[provider];
  if (v === undefined) return null;
  const eff = v === true ? cfg.url : v;
  return parseProxyUrl(eff) ? eff : null;
}

/** Loopback hosts must NEVER be tunneled through a remote proxy. */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === 'localhost' || h === '::1' || h.startsWith('127.');
}

/**
 * Resolve `cfg.providers` against the providers' base URLs into a
 * host → proxy-url map (lowercase hostnames). Providers without a baseUrl, or
 * pointing at loopback (local Ollama / llama.cpp endpoints), are skipped.
 */
export function buildHostRules(
  cfg: ModelProxyConfig,
  providers: Record<string, { baseUrl?: string }>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const [name, proxy] of Object.entries(cfg.providers)) {
    const eff = proxyUrlFor(cfg, name);
    if (!eff) continue;
    const base = providers[name]?.baseUrl;
    if (typeof base !== 'string' || !base.trim()) continue;
    let target: URL;
    try {
      target = new URL(base);
    } catch {
      continue;
    }
    const host = target.hostname.toLowerCase();
    if (!host || isLoopbackHost(host)) continue;
    out.set(host, eff);
  }
  return out;
}
