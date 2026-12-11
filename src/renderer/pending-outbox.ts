/**
 * Per-session outbox for user prompts that have been accepted by the composer
 * but not yet persisted by the core.
 *
 * Why this exists: the renderer used to keep a single global `pendingQueue:
 * string[]`. That made a prompt sent in tab A drain into whichever session
 * happened to be visible when its turn ended, and it could not be repainted
 * after `switchTab()` reloaded the transcript from disk (the row had no id
 * yet). This module keeps the queue keyed by session, plus the two scheduler
 * flags the serial drain needs per worker:
 *
 *   running    a chat() call for that session is in flight
 *   drainHold  the head was rejected with "Agent is busy" and must wait for
 *              that session's session_end before re-dispatching
 *
 * The renderer still owns the DOM; this file is intentionally pure so the
 * lifecycle can be unit-tested without happy-dom/Electron.
 *
 * Entry lifecycle:
 *
 *   queued ──takeNext──▶ dispatching ──chat resolves──▶ (removed)
 *     │                        │
 *     │                        └─ "Agent is busy" ──▶ queued (front)
 *     └──markSteerAccepted──▶ steer_pending ──steer_applied──▶ (removed)
 *                                  │
 *                                  └─ turn ended first ──▶ queued
 */

export type PendingMode = 'queued' | 'dispatching' | 'steer_pending';

export interface PendingPrompt {
  id: string;
  sessionId: string;
  text: string;
  rollback: boolean;
  mode: PendingMode;
  createdAt: number;
}

export interface PendingCounts {
  /** Prompts waiting for their own turn (includes the parked head). */
  queued: number;
  /** Prompts handed to the live turn, waiting for `steer_applied`. */
  steerPending: number;
  /** A prompt already handed to `chat()`; the user row is landing in the DB. */
  dispatching: number;
  total: number;
}

interface SessionState {
  entries: PendingPrompt[];
  running: boolean;
  drainHold: boolean;
}

function emptyState(): SessionState {
  return { entries: [], running: false, drainHold: false };
}

export class PendingOutbox {
  private states = new Map<string, SessionState>();
  private seq = 0;

  private state(sessionId: string): SessionState {
    let s = this.states.get(sessionId);
    if (!s) {
      s = emptyState();
      this.states.set(sessionId, s);
    }
    return s;
  }

  /** Append a prompt for `sessionId`; returns the tracked entry (its id is what
   *  the renderer puts on the optimistic bubble). */
  enqueue(sessionId: string, text: string, rollback = false, now = Date.now()): PendingPrompt {
    const entry: PendingPrompt = {
      id: `p${++this.seq}`,
      sessionId,
      text,
      rollback,
      mode: 'queued',
      createdAt: now,
    };
    this.state(sessionId).entries.push(entry);
    return entry;
  }

  /** All tracked entries for a session, oldest first (copy). */
  entries(sessionId: string): PendingPrompt[] {
    return [...this.state(sessionId).entries];
  }

  /** Entries that should be painted as not-yet-persisted bubbles. A dispatching
   *  entry is deliberately excluded: `chat()` is already writing its user row,
   *  so repainting it after a tab switch would duplicate history. */
  paintable(sessionId: string): PendingPrompt[] {
    return this.state(sessionId).entries.filter((e) => e.mode !== 'dispatching');
  }

  counts(sessionId: string): PendingCounts {
    const entries = this.state(sessionId).entries;
    let queued = 0;
    let steerPending = 0;
    let dispatching = 0;
    for (const e of entries) {
      if (e.mode === 'queued') queued++;
      else if (e.mode === 'steer_pending') steerPending++;
      else dispatching++;
    }
    return { queued, steerPending, dispatching, total: entries.length };
  }

  hasPending(sessionId: string): boolean {
    return this.state(sessionId).entries.length > 0;
  }

  /** First queued prompt, moved to `dispatching`. */
  takeNext(sessionId: string): PendingPrompt | undefined {
    const s = this.state(sessionId);
    const entry = s.entries.find((e) => e.mode === 'queued');
    if (entry) entry.mode = 'dispatching';
    return entry;
  }

  /** Put a dispatching entry back at the head as queued (busy rejection). */
  requeue(sessionId: string, id: string): boolean {
    const s = this.state(sessionId);
    const idx = s.entries.findIndex((e) => e.id === id);
    if (idx === -1) return false;
    const [entry] = s.entries.splice(idx, 1);
    entry.mode = 'queued';
    s.entries.unshift(entry);
    return true;
  }

  /** Drop a dispatching entry after chat() settled. Entries requeued in the
   *  meantime keep their new mode and are left alone. */
  finishDispatch(sessionId: string, id: string): boolean {
    const s = this.state(sessionId);
    const idx = s.entries.findIndex((e) => e.id === id);
    if (idx === -1) return false;
    if (s.entries[idx].mode !== 'dispatching') return false;
    s.entries.splice(idx, 1);
    return true;
  }

  /** The live turn accepted this prompt: it now waits for `steer_applied`. */
  markSteerAccepted(sessionId: string, id: string): boolean {
    const entry = this.state(sessionId).entries.find((e) => e.id === id);
    if (!entry || entry.mode !== 'queued') return false;
    entry.mode = 'steer_pending';
    return true;
  }

  /** `steer_applied` arrived: consume one entry per text. Matching is by exact
   *  text, preferring an entry already marked steer_pending so a duplicate
   *  string does not consume the wrong copy. */
  applySteer(sessionId: string, texts: string[]): PendingPrompt[] {
    const s = this.state(sessionId);
    const removed: PendingPrompt[] = [];
    for (const text of texts) {
      let idx = s.entries.findIndex((e) => e.mode === 'steer_pending' && e.text === text);
      if (idx === -1) idx = s.entries.findIndex((e) => e.mode === 'queued' && e.text === text);
      if (idx === -1) idx = s.entries.findIndex((e) => e.mode === 'dispatching' && e.text === text);
      if (idx !== -1) removed.push(s.entries.splice(idx, 1)[0]);
    }
    return removed;
  }

  /** No `steer_applied` before the turn ended: those prompts never reached the
   *  model, so they must run as an ordinary next turn. */
  revertSteerPending(sessionId: string): PendingPrompt[] {
    const reverted: PendingPrompt[] = [];
    for (const entry of this.state(sessionId).entries) {
      if (entry.mode === 'steer_pending') {
        entry.mode = 'queued';
        reverted.push(entry);
      }
    }
    return reverted;
  }

  isRunning(sessionId: string): boolean {
    return this.state(sessionId).running;
  }

  setRunning(sessionId: string, value: boolean): void {
    this.state(sessionId).running = value;
  }

  isDrainHold(sessionId: string): boolean {
    return this.state(sessionId).drainHold;
  }

  setDrainHold(sessionId: string, value: boolean): void {
    this.state(sessionId).drainHold = value;
  }

  /** Remove and return every pending text for a session, joined in order. The
   *  worker-restart path hands this back to the composer/draft instead of
   *  auto-sending into a process that may already have consumed one. */
  takeAll(sessionId: string): string {
    const s = this.state(sessionId);
    const text = s.entries.map((e) => e.text).join('\n\n');
    s.entries = [];
    s.running = false;
    s.drainHold = false;
    return text;
  }

  /** Worker restart: dead turns mean no session is running and no parked head
   *  should fire. Queue contents are left for the draft rescue path. */
  resetScheduler(): void {
    for (const s of this.states.values()) {
      s.running = false;
      s.drainHold = false;
    }
  }

  /** Every session that still has queued text (worker restart rescue). */
  sessionIdsWithPending(): string[] {
    const ids: string[] = [];
    for (const [sid, s] of this.states) if (s.entries.length > 0) ids.push(sid);
    return ids;
  }

  clearSession(sessionId: string): void {
    this.states.delete(sessionId);
  }
}
