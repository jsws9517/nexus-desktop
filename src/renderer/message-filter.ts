/**
 * Conversation noise filter for the chat transcript (`#messages`).
 *
 * When the switch is ON (default), non-essential harness / job-notify chatter
 * is hidden so the conversation reads as user ↔ assistant work. Turning the
 * switch OFF reveals the full transcript — including corrections, guards and
 * notifications — for debugging and learning how the agent works.
 *
 * Filtering is a CSS class on `#messages` plus a marker class on the affected
 * DOM nodes: live streams, history reloads and tab switches all keep working,
 * and unchecking the switch restores every hidden line instantly.
 */

export const NOISE_FILTER_KEY = 'nexus.chat.noiseFilter';
export const NOISE_CLASS = 'msg-noise';
export const FILTER_CLASS = 'filter-noise';

/** Agent event types whose transcript lines are internal harness / notify noise.
 *  Deliberately excludes actionable or safety-relevant notices:
 *  `security_blocked`, `decision_request`, `turn_lost`, `run_recovered`,
 *  `llm_stall_warning`, `turn_end.notice` and failed/unverified `turn_verdict`. */
export const NOISE_EVENT_TYPES: ReadonlySet<string> = new Set([
  'context_long_session',
  'run_checkpoint',
  'thinking_stall',
  'repetition_stall',
  'guard_recover',
  'auto_resume',
  'correction',
  'contract_verdict',
  'completion_gate',
  'spin_break',
  'wake_skipped',
  'job_notification',
  'job_notification_unavailable',
  'job_notification_suppressed',
  'contract_manifest_error',
  'steer_applied',
]);

export function isNoiseEvent(type: string): boolean {
  return NOISE_EVENT_TYPES.has(type);
}

/** Synthetic user-role prompts the harness injects into the transcript:
 *  background-job wakes, auto-continue/recovery nudges, unattended guidance,
 *  harness checkpoints and raw correction blocks. They persist as `role=user`
 *  rows, so event-only filtering never sees them. */
const HARNESS_PROMPT_PREFIXES = [
  '[Background job wake]',
  '【后台作业唤醒】',
  '[harness]',
  '[auto-continue ',
  '[auto-recovery ',
  '[Unattended Safety Guidance]',
  '<harness_correction',
];

export function isHarnessPromptText(raw: string): boolean {
  const text = raw.trimStart();
  return HARNESS_PROMPT_PREFIXES.some((prefix) => text.startsWith(prefix));
}

const HARNESS_CORRECTION_RE = /<harness_correction\b[\s\S]*?<\/harness_correction>/g;

/** Split the body of a persisted `<user_steer>` row into what the user typed
 *  and any `<harness_correction>` blocks merged into the same row. */
export function splitHarnessCorrections(body: string): { userText: string; corrections: string[] } {
  const corrections = body.match(HARNESS_CORRECTION_RE) ?? [];
  if (corrections.length === 0) return { userText: body, corrections: [] };
  const userText = body.replace(HARNESS_CORRECTION_RE, '').trim();
  return { userText, corrections };
}

export function markNoise(el: HTMLElement): void {
  el.classList.add(NOISE_CLASS);
}

/** True = hide non-essential notices (default); false = show every message. */
export function loadNoiseFilter(): boolean {
  try {
    return localStorage.getItem(NOISE_FILTER_KEY) !== '0';
  } catch {
    return true;
  }
}

export function saveNoiseFilter(enabled: boolean): void {
  try {
    localStorage.setItem(NOISE_FILTER_KEY, enabled ? '1' : '0');
  } catch {
    // Storage unavailable — the in-memory switch state still applies.
  }
}

export function applyNoiseFilter(messagesEl: HTMLElement, enabled: boolean): void {
  messagesEl.classList.toggle(FILTER_CLASS, enabled);
}
