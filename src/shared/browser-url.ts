/**
 * Shared address / local-path normalization for the Browser panel and the
 * agent's `browser_*` tools. Zero Electron/Node dependencies so both the
 * renderer address bar and the main-process tool layer agree on what counts
 * as an http(s) URL vs. a local file path.
 */

const MAX_LEN = 4096;

function hasControl(s: string): boolean {
  return /[\0\r\n]/.test(s);
}

function isWindowsDrivePath(s: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(s);
}

function isUncPath(s: string): boolean {
  return s.startsWith('\\\\');
}

/** file:// URL → local path (pure implementation, no node:url needed). */
function fileUrlToLocalPath(raw: string): string | null {
  if (!/^file:\/\//i.test(raw)) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'file:') return null;
  let p: string;
  try {
    p = decodeURIComponent(u.pathname || '');
  } catch {
    return null;
  }
  if (u.hostname && u.hostname.toLowerCase() !== 'localhost') {
    // UNC share: file://server/share/path → //server/share/path
    return `//${u.hostname}${p}`;
  }
  // Windows drive: /C:/dir/file → C:/dir/file
  if (/^\/[A-Za-z]:[\\/]/.test(p)) p = p.slice(1);
  if (!p) return null;
  return p;
}

/** True for a syntactically plausible host (localhost, IP, dotted domain). */
function isHostLike(s: string): boolean {
  const first = s.split(/[/?#]/, 1)[0] ?? '';
  if (!first) return false;
  const hostPort = /^(\[[0-9a-fA-F:]+\]|[^:]+)(?::(\d+))?$/.exec(first);
  if (!hostPort) return false;
  if (hostPort[2] && hostPort[2].length > 5) return false;
  const host = hostPort[1];
  if (host.toLowerCase() === 'localhost') return true;
  if (host.startsWith('[') && host.endsWith(']')) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return host.split('.').every((n) => Number(n) <= 255);
  }
  return /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(host);
}

/** Validate/normalize an http(s) URL (bare domains get https://). */
export function normalizeHttpUrl(raw: string): string | null {
  const u = raw.trim();
  if (!u || u.length > MAX_LEN || hasControl(u) || /\s/.test(u)) return null;
  try {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(u)) {
      // Only accept an explicit http(s) scheme. Host:port forms like
      // "localhost:5173/demo" also match the scheme regexp above, so fall
      // through to the bare-host path when the prefix is not a real scheme.
      if (/^https?:/i.test(u)) {
        const parsed = new URL(u);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        if (!parsed.hostname) return null;
        return parsed.toString();
      }
      if (!isHostLike(u)) return null;
    }
    const parsed = new URL('https://' + u);
    if (parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Validate/normalize an absolute local file path (or file:// URL). */
export function normalizeLocalPath(raw: string): string | null {
  let p = raw.trim();
  if (!p || p.length > MAX_LEN || hasControl(p)) return null;
  if (/^file:\/\//i.test(p)) {
    const converted = fileUrlToLocalPath(p);
    if (!converted) return null;
    p = converted;
  }
  if (!isWindowsDrivePath(p) && !isUncPath(p) && !p.startsWith('/')) return null;
  return p;
}

/** Address-bar normalization: http(s) URL (bare host → https) or local path. */
export function normalizeAddress(value: string): { kind: 'url' | 'local'; target: string } | null {
  const v = value.trim();
  if (!v || v.length > MAX_LEN || hasControl(v)) return null;
  if (/^file:\/\//i.test(v)) {
    const p = normalizeLocalPath(v);
    return p ? { kind: 'local', target: p } : null;
  }
  if (isWindowsDrivePath(v)) return { kind: 'local', target: v };
  if (isUncPath(v)) return { kind: 'local', target: v };
  if (v.startsWith('/')) return { kind: 'local', target: v };
  if (v.includes('\\')) return { kind: 'local', target: v };
  if (/^https?:\/\//i.test(v)) {
    const url = normalizeHttpUrl(v);
    return url ? { kind: 'url', target: url } : null;
  }

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(v);
  if (schemeMatch && !/^https?:/i.test(v)) {
    // A colon can belong to host:port (localhost:5173, example.com:8080/x),
    // not just to a URL scheme. Accept host-like values; reject real foreign
    // schemes (javascript:, mailto:, data:, …).
    if (!isHostLike(v)) return null;
    const url = normalizeHttpUrl(v);
    return url ? { kind: 'url', target: url } : null;
  }
  if (v.includes('/') || v.includes('?')) {
    // A path-like value with a host-like prefix is a URL; anything else
    // (relative path like "foo/bar.html") stays local.
    if (!isHostLike(v)) return { kind: 'local', target: v };
  }
  const url = normalizeHttpUrl(v);
  if (url) return { kind: 'url', target: url };
  // Bare relative-looking word/path: keep local only when it contains a path
  // separator; otherwise it is an invalid URL.
  if (v.includes('/')) return { kind: 'local', target: v };
  return null;
}

/** Browser panel local tabs can only be inspected when they are HTML. */
export function isHtmlPath(p: string): boolean {
  try {
    const clean = p.split(/[?#]/, 1)[0];
    return /\.(?:html?|xhtml)$/i.test(clean);
  } catch {
    return false;
  }
}
