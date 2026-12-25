/**
 * Read-back exemption for the core's built-in media tools
 * (`analyze_image` / `ocr_extract` / `transcribe_audio`).
 *
 * These tools gate their file argument with the core's `authorizePath()`
 * (nexus-coder path-authorizer) INSIDE the agent worker — a separate
 * permission layer from the desktop's `guardPath` (src/tools/filesystem.ts).
 * The app's own capture outputs (`nexus-image-*` / `capture-*.png` under the
 * OS temp root, written by the main process) therefore get silently denied
 * in `auto`/`unattended` modes: no card may surface, and nothing else has
 * pre-authorized the exact file.
 *
 * This hook runs in the SAME worker process as the path-authorizer's
 * in-memory grants, so when a tool argument resolves to a path covered by
 * the shared `isTempCaptureRead` exemption (one definition, also used by the
 * desktop read tools via `guardPath`), we pre-authorize the EXACT file
 * here: in-memory only, never persisted, no prompt, no card. Everything
 * else stays behind the normal gate.
 */

import { GLOBAL_SCOPE, preAuthorizeRoot } from 'nexus-coder/dist/src/security/path-authorizer.js';
import { isTempCaptureRead, resolveMediaToolPathArg } from './temp-image-auth.js';

export type MediaToolCall = { name: string; arguments?: Record<string, unknown> };

/**
 * The core's built-in media tools and the argument keys that carry the file
 * being read (agent.js: handleAnalyzeImage / handleOcrExtract accept
 * `path`/`image`, handleSttTranscribe accepts `path`). Keep this list in one
 * place — it is the tool dispatch side of the shared capture exemption.
 */
const MEDIA_TOOL_PATH_KEYS: Record<string, readonly string[]> = {
  analyze_image: ['path', 'image'],
  ocr_extract: ['path', 'image'],
  transcribe_audio: ['path'],
};

/**
 * Pre-authorize the capture-exempt file arguments of `toolCall` in this
 * worker's path-authorizer. Returns the number of grants added. Non-exempt
 * paths, unknown tools and non-string arguments add nothing.
 *
 * Note: `transcribe_audio` arguments are audio files, which the image-only
 * `isTempCaptureRead` exemption never matches — it is listed so a future
 * audio-capture output format can extend the shared exemption in one place.
 */
export function preAuthorizeMediaCapturePaths(toolCall: MediaToolCall | null | undefined): number {
  if (!toolCall) return 0;
  const keys = MEDIA_TOOL_PATH_KEYS[toolCall.name];
  if (!keys) return 0;
  const args = toolCall.arguments ?? {};
  let granted = 0;
  for (const key of keys) {
    const raw = args[key];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    let abs: string;
    try {
      abs = resolveMediaToolPathArg(raw);
    } catch {
      continue;
    }
    if (isTempCaptureRead(abs)) {
      preAuthorizeRoot(abs, GLOBAL_SCOPE);
      granted += 1;
    }
  }
  return granted;
}
