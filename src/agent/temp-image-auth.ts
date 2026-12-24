/**
 * Auto-allow app-generated temporary capture images in every permission mode.
 *
 * Paste/upload writes screenshots into a `nexus-image-*` directory under
 * `tmpdir()` (the core CLI uses `image-*`). In `auto`/`unattended` the
 * core's `authorizePath()` silently denies paths outside the sandbox, so the
 * vision model never receives the attachment unless the user switches to
 * `prompt` mode first. Pre-authorizing ONLY those narrowly-named temp capture
 * directories keeps arbitrary temp files behind the normal permission gate.
 */

import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';

const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|bmp|tiff?)$/i;
const BARE_IMAGE_REF = /@([^\s@'"<>]+?\.(?:png|jpe?g|gif|webp|bmp|tiff?))/gi;
const QUOTED_REF = /@(?:"([^"]+)"|'([^']+)')/g;

// `mkdtempSync(join(tmpdir(), 'nexus-image-'))` -> nexus-image-Ab12Cd;
// core CLI capture dirs -> image-g4rz7Y; paste fallbacks -> pasted-image-*.
const CAPTURE_DIR_NAME = /^(?:nexus-image|pasted-image|image)-[A-Za-z0-9_-]+$/;
// A capture file written straight into the OS temp root (e.g. pasted-image-1.png).
const CAPTURE_FILE_NAME =
  /^(?:clipboard|pasted-image-\d+|nexus-image-[A-Za-z0-9_-]+)\.(?:png|jpe?g|gif|webp|bmp|tiff?)$/i;

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function samePath(a: string, b: string): boolean {
  const na = canonicalPath(a);
  const nb = canonicalPath(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function isDirectChildOf(child: string, parent: string): boolean {
  // Canonicalize the child itself too: a symlink living inside tmpdir that
  // points elsewhere must NOT pass as a temp capture directory.
  return samePath(dirname(canonicalPath(child)), parent);
}

/** Mirror the core's `resolveRelativePath` so `@~/x.png` resolves the same way. */
function resolveImageRef(ref: string): string {
  if (ref.startsWith('~')) {
    return resolve(homedir(), ref.slice(1).replace(/^[/\\]/, ''));
  }
  return resolve(process.cwd(), ref);
}

function extractImageRefs(input: string): string[] {
  const out: string[] = [];
  const add = (raw: string): void => {
    if (!raw || !IMAGE_EXT.test(raw) || out.includes(raw)) return;
    out.push(raw);
  };
  for (const m of input.matchAll(QUOTED_REF)) add(m[1] ?? m[2]);
  for (const m of input.matchAll(BARE_IMAGE_REF)) add(m[1]);
  return out;
}

/**
 * Return the temp capture roots/files referenced by `@path` image mentions in
 * `input` that are safe to pre-authorize globally.
 */
export function resolveTempCaptureGrants(input: string, tempRoot: string = tmpdir()): string[] {
  if (!input || !input.includes('@')) return [];
  const tmp = canonicalPath(tempRoot);
  const grants = new Set<string>();
  for (const ref of extractImageRefs(input)) {
    if (/[\0\r\n]/.test(ref)) continue;
    let abs: string;
    try {
      abs = resolveImageRef(ref);
    } catch {
      continue;
    }
    if (!IMAGE_EXT.test(abs)) continue;
    const dir = dirname(abs);
    if (CAPTURE_DIR_NAME.test(basename(dir)) && isDirectChildOf(dir, tempRoot)) {
      grants.add(canonicalPath(dir));
    } else if (
      CAPTURE_FILE_NAME.test(basename(abs)) &&
      samePath(dir, tmp)
    ) {
      // Exact-file root: authorizes only this image, not the whole temp dir.
      grants.add(canonicalPath(abs));
    }
  }
  return [...grants];
}

/** True when `p` looks like a temp capture path we are willing to exempt. */
export function isTempCapturePath(p: string, tempRoot: string = tmpdir()): boolean {
  return resolveTempCaptureGrants(`@${p}`, tempRoot).length > 0;
}
