import { BrowserWindow, Notification } from 'electron';

/**
 * Native desktop notification for the worker's `llm_stall_warning` event (the
 * LLM stream-stall watchdog in AgentService). Both the global worker's event
 * stream (`forwardEvent` in index.ts) and the per-session tab workers
 * (`forwardTabEvent`) funnel through here so the wording stays consistent.
 *
 * Rationale: the core's chunk-idle abort (`streamIdleMs`, 5–10 min by tier)
 * is SILENT — without this, a half-dead upstream that stops delivering
 * chunks leaves the UI on "running" with zero progress for the whole window,
 * and a user who has switched to another app or minimized the window never
 * notices. The native toast is what that user sees; the renderer shows the
 * live in-app banner (with retry / abort / switch-provider actions) for the focused
 * window.
 *
 * Cadence (the worker re-fires the event every `remindMs` —
 * runContinuity.stallRemindMs, default 3 min — while the stream stays dead,
 * `reminded` = 0-based counter):
 *  - first fire: only when the app window is NOT focused — otherwise the
 *    in-app banner is already on screen and a second toast would be noise;
 *  - re-reminds: every 5th (≈ every 15 minutes at the default cadence) so
 *    an away user is told the stall is still ongoing instead of assuming
 *    it recovered.
 */
export function notifyLlmStall(
  event: { type: string; reminded?: number } & Record<string, unknown>,
  sessionId?: string,
): void {
  try {
    const reminded = Number(event.reminded) > 0 ? Math.floor(Number(event.reminded)) : 0;
    const focusedWin = BrowserWindow.getFocusedWindow();
    if (reminded === 0 && focusedWin && !focusedWin.isDestroyed() && focusedWin.isFocused()) {
      return; // in-app banner is on screen for the focused window
    }
    if (reminded > 0 && reminded % 5 !== 0) return;

    const silentMs = Number(event.silentMs) > 0 ? Number(event.silentMs) : 0;
    const idleMs = Number(event.idleLimitMs) > 0 ? Number(event.idleLimitMs) : 0;
    const silentMin = silentMs >= 60_000 ? `${Math.round(silentMs / 60_000)} min` : `${Math.ceil(silentMs / 1000)} s`;
    const who = sessionId ? `session ${String(sessionId).slice(0, 8)}` : 'the active session';
    const auto = event.autoResume === true;
    const body =
      `No LLM output for ${silentMin} in ${who} — the stream is likely half-dead` +
      (idleMs > 0 ? ` and will be ${auto ? 'auto-retried' : 'aborted'} at the ${Math.round(idleMs / 60_000)} min idle timeout` : '') +
      '. Click to focus the window (banner has retry / stop / switch-provider actions).';
    const n = new Notification({ title: 'Nexus · LLM stream stalled', body });
    n.on('click', () => {
      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      if (!win) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    });
    n.show();
  } catch (err) {
    // A failed native notification must never take the event pipeline down.
    console.warn(`llm-stall notification failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
