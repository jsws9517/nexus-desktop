/**
 * Auto-allow app-generated temporary capture images in every permission mode.
 *
 * Paste/upload writes screenshots into a `nexus-image-*` directory under
 * `tmpdir()` (the core CLI uses `image-*`); desktop_capture's default output
 * is a `capture-<HHmmssfff>-<pid>.png` file straight in the temp root. In
 * `auto`/`unattended` the core's `authorizePath()` silently denies paths
 * outside the sandbox, so the vision model never receives the attachment
 * unless the user switches to `prompt` mode first. Pre-authorizing ONLY
 * those narrowly-named temp capture directories/files keeps arbitrary temp
 * files behind the normal permission gate.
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
// A capture file written straight into the OS temp root:
//   - pasted-image-1.png / clipboard.png (paste + upload fallbacks),
//   - capture-153012345-4321.png (desktop_capture's default:
//     capture-<HHmmssfff>-<pid>.png, written by the core's host script).
const CAPTURE_FILE_NAME =
  /^(?:clipboard|pasted-image-\d+|nexus-image-[A-Za-z0-9_-]+|capture-[A-Za-z0-9_-]+)\.(?:png|jpe?g|gif|webp|bmp|tiff?)$/i;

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

/**
 * Exported resolver for tool-argument paths (media-capture-exempt.ts):
 * mirrors the core's `resolveRelativePath` — `~` → home, relative → cwd.
 */
export function resolveMediaToolPathArg(p: string): string {
  return resolveImageRef(p);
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

/**
 * Read-side exemption for the app's own capture outputs: `p` is a directory
 * that is itself a narrowly-named capture dir (`nexus-image-*` /
 * `pasted-image-*` / `image-*`) and a REAL direct child of `tempRoot`
 * (canonicalized — a symlink dir planted in tmpdir pointing elsewhere fails).
 * Covers LISTING a capture dir (list_directory_with_sizes).
 */
export function isTempCaptureDir(p: string, tempRoot: string = tmpdir()): boolean {
  if (typeof p !== 'string' || !p) return false;
  let abs: string;
  try {
    abs = resolve(p);
  } catch {
    return false;
  }
  if (!CAPTURE_DIR_NAME.test(basename(abs))) return false;
  return isDirectChildOf(abs, tempRoot);
}

/**
 * Read-side exemption for capture files: `p` is an image that, AFTER
 * following symlinks (canonical form), is either
 *   (a) directly inside a real capture dir (`nexus-image-*` /
 *       `pasted-image-*` / `image-*`) under `tempRoot` — the outputs of
 *       browser_screenshot / url_screenshots / paste-upload, or
 *   (b) a capture-named image straight in the temp root (`capture-*`,
 *       desktop_capture's default `capture-<HHmmssfff>-<pid>.png`).
 * This is what the read tools use so the generate→read-back chain passes
 * without a path prompt in auto/unattended modes — the files hold only
 * images this app wrote. A symlink FILE pointing outside fails (its
 * canonical form leaves the trusted location), as does a capture dir that
 * is itself a symlink to somewhere else.
 */
export function isTempCaptureRead(p: string, tempRoot: string = tmpdir()): boolean {
  if (typeof p !== 'string' || !p) return false;
  let abs: string;
  try {
    abs = resolve(p);
  } catch {
    return false;
  }
  // The REQUESTED name must be an image; a `.txt` in a capture dir or a
  // non-image masquerading as capture-*.png stays behind the normal gate.
  if (!IMAGE_EXT.test(basename(abs))) return false;
  const canon = canonicalPath(abs); // follow symlinks; non-existent → resolved
  const dir = dirname(canon);
  if (CAPTURE_DIR_NAME.test(basename(dir)) && isDirectChildOf(dir, tempRoot)) return true;
  if (CAPTURE_FILE_NAME.test(basename(canon)) && samePath(dir, tempRoot)) return true;
  return false;
}
