/**
 * Constants shared across the main process, the agent worker and the renderer.
 *
 * Single source of truth for values that were previously duplicated (and drifted)
 * in main/index.ts, agent-service.ts, agent-worker.ts and renderer.ts. Pure
 * data/functions only — importable from both Node (main/worker) and the browser
 * (renderer, which is bundled as plain ESM with no Node APIs).
 */

/** Mask shown for any non-empty API key. */
export const KEY_MASK = '••••••••••••';

/** Root left/right sidebar width contract (px). `SIDEBAR_WIDTH_FALLBACK` is the
 *  safe floor every persisted, dragged or user-configured width is clamped to,
 *  so a bad preference can never squash a panel; `SIDEBAR_WIDTH_MAX` is the
 *  drag/typing ceiling. Both sidebars share the contract. */
export const SIDEBAR_WIDTH_FALLBACK = 274;
export const SIDEBAR_WIDTH_MAX = 720;
/** Maximum sidebar width as a fraction of the viewport width. */
export const SIDEBAR_WIDTH_RATIO_MAX = 0.66;

/** Clamp a sidebar width to the safe range; non-finite input → fallback. */
export function clampSidebarWidth(px: unknown, maxOverride?: number): number {
  const max = typeof maxOverride === 'number' && Number.isFinite(maxOverride) ? maxOverride : SIDEBAR_WIDTH_MAX;
  const n = typeof px === 'number' && Number.isFinite(px) ? px : SIDEBAR_WIDTH_FALLBACK;
  return Math.max(SIDEBAR_WIDTH_FALLBACK, Math.min(max, Math.round(n)));
}

/** Lower-left workbench panel height share (percent of the sidebar's free
 *  vertical space). The session list gets the remainder. 75% is the default so
 *  content-heavy panels stop needing a scroll-to-bottom on every open; 100%
 *  collapses the list entirely. Only 50–100 is accepted so the workbench can
 *  never be squeezed into an unusable sliver. */
export const WORKBENCH_SHARE_DEFAULT = 75;
export const WORKBENCH_SHARE_MIN = 50;
export const WORKBENCH_SHARE_MAX = 100;

/** Clamp a workbench share to 50–100%; non-finite input → default. */
export function clampWorkbenchShare(pct: unknown): number {
  const n = typeof pct === 'number' && Number.isFinite(pct) ? pct : WORKBENCH_SHARE_DEFAULT;
  return Math.max(WORKBENCH_SHARE_MIN, Math.min(WORKBENCH_SHARE_MAX, Math.round(n)));
}

/** Categories `/provider [switch|set] <cat> <name>` understands. Only `chat` is a
 *  per-session (provider, model) pair on the desktop; the rest are global
 *  config selections the core registry keeps owning. Shared by the agent
 *  worker's slash interception and the renderer's ledger re-arm check. */
export const PROVIDER_CATEGORIES = ['chat', 'vision', 'ocr', 'stt', 'tts'];

/** Worker blocks (sub-agent dispatch) start with these markers. They are skipped
 *  from display AND from regenerate()'s user index, so the desktop's numbering
 *  matches the core's. Mirrors core resumeMessages()/sub-agent worker prompts. */
export const WORKER_MARKERS = ['[Project Directory]', '[Original Request]', '[Prior Task Results]', '[Role:'];

export function isWorkerPrompt(m: { role?: string; content?: unknown }): boolean {
  if (m.role !== 'user') return false;
  const head = String(m.content ?? '').slice(0, 200);
  return WORKER_MARKERS.some((mk) => head.includes(mk));
}

export function isWorkerBlockText(text: string): boolean {
  const head = String(text ?? '').slice(0, 200);
  return WORKER_MARKERS.some((mk) => head.includes(mk));
}

/**
 * Protocol frames that an opencode/claude-style upstream may leak into the
 * assistant's `content` stream as literal XML (instead of structured tool_calls):
 *   - </parameter> / </invoke> / </tool_calls> closing residue
 *   - <invoke name="…"> tool-call openings
 *   - <system-reminder>…</system-reminder> reminder blocks (often unterminated)
 * These are bridge artifacts, never user-authored content. Stripping them keeps
 * the live stream and the persisted transcript clean. Only texts containing the
 * literal tags are touched, so ordinary prose passes through untouched.
 */
const PROTOCOL_XML_RE = /\s*(?:<\/parameter>\s*<\/invoke>|<\/tool_calls>|<invoke\b[^>]*>[\s\S]*?<\/invoke>|<system-reminder\b[^>]*>[\s\S]*?(?:<\/system-reminder>|$)|<\/?(?:invoke|parameter|tool_calls)[^>]*>)/g;

/** Remove leaked protocol XML frames from an assistant text delta. */
export function stripProtocolXml(text: string): string {
  if (typeof text !== 'string' || !text.includes('<')) return text;
  return text.replace(PROTOCOL_XML_RE, '');
}

/** The core wraps consumed mid-turn follow-ups in this block when persisting
 *  them (`nexus-coder` Agent.drainSteerQueue). Reloading a session used to show
 *  the raw XML (and lost the speaker's original text); parse it so history can
 *  render the prompt itself plus a "mid-turn follow-up" tag. */
const USER_STEER_BLOCK_RE = /^\s*<user_steer>\s*([\s\S]*?)\s*<\/user_steer>\s*$/;
/** The instruction line the core prepends before the actual user texts. */
const USER_STEER_PREAMBLE_RE =
  /^\s*The user sent a follow-up[\s\S]*?\n[ \t]*\n/;

/** Return the original user text from a persisted `<user_steer>` row, or null
 *  when the row is an ordinary user message. */
export function parseUserSteerBlock(text: string): string | null {
  if (typeof text !== 'string' || !text.includes('<user_steer>')) return null;
  const m = USER_STEER_BLOCK_RE.exec(text);
  if (!m) return null;
  const body = m[1].replace(USER_STEER_PREAMBLE_RE, '').trim();
  return body || m[1].trim();
}

/** Methods that are safe before MCP/skills finish connecting (phase-1 read-only). */
export const EARLY_METHODS = new Set<string>([
  'listSessions', 'getMessages', 'getConfig', 'getProviders', 'getStatus',
  'getPermissions', 'getSpeechVisionConfig', 'getSessionStats',
  'getMcpServers', 'getMcpStatus', 'startSession',
  'getRateLimitStatus',
  'getSlashLog', 'getSlashLogPath',
  'setCwd', 'getDefaultProjectDir', 'getSessionMetadata',
  'sideChat',
  'ragIngest', 'ragRemove', 'ragClear', 'ragStatus',
]);
