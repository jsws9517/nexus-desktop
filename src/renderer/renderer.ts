/// <reference lib="dom" />

import { initFx, setFxManualDisabled, startFx, stopFx } from './fx.js';
import { isModelUnavailableError, RemediationLedger } from './model-remediation.js';
import {
  clampSidebarWidth,
  clampWorkbenchShare,
  isWorkerBlockText,
  parseUserSteerBlock,
  PROVIDER_CATEGORIES,
  SIDEBAR_WIDTH_FALLBACK,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_RATIO_MAX,
  stripProtocolXml,
  WORKBENCH_SHARE_DEFAULT,
} from '../shared/constants.js';
import { PendingOutbox, type PendingPrompt, type PendingMode } from './pending-outbox.js';
import { formatSpeed } from '../shared/update-sources.js';
import { parseProxyUrl } from '../shared/proxy-policy.js';
import { t, fmtNum, getUiLang, loadLanguage, localizeError, onI18nApplied } from './i18n.js';
import { renderBlocks, attachCodeCopy, hydrateImages, attachMath } from './markdown.js';
import { classify, isPreviewable } from '../shared/preview.js';
import type { ParsedDocument } from '../shared/preview-docs.js';
import { tryMountArtifact } from './artifacts/index.js';
import { TaskStatusCard, initTaskStatusCardTooltips } from './components/TaskStatusCard.js';
import type { SubTaskResult, SubTaskStatus } from '../agent/types.js';
import { SidebarRegistryImpl } from './sidebar/registry.js';
import type { SidebarContext, SidebarTabRegistration, SubAgentRunKind } from './sidebar/types.js';
import { SubAgentsPage, mountSubAgentsPage } from './sidebar/pages/sub-agents.js';
import { mountSideChatPage } from './sidebar/pages/side-chat.js';
import { AutomationPage, mountAutomationPage } from './sidebar/pages/automations.js';
import { JobsPage, mountJobsPage } from './sidebar/pages/jobs.js';
import { ArtifactsPage, mountArtifactsPage } from './sidebar/pages/artifacts.js';
import { AgentsPage, mountAgentsPage } from './sidebar/pages/agents.js';
import { mountFileBrowser, FILE_DRAG_MIME } from './components/FileBrowser.js';
import type { FileBrowserContext, FileBrowserHandle } from './components/FileBrowser.js';
import { openPath as previewOpenPath, openContent as previewOpenContent, close as previewClose, toggleFullscreen, getLiveHandle, bindDock, getDock } from './preview/open.js';
import { mountDocDock } from './preview/dock.js';
import { mountBrowserTabs, type BrowserTabs } from './browser-tab.js';
import { mountRsideTabs, type RsideTabsHandle } from './rside-tabs.js';
import { createInlinePreviewCard, type InlinePreviewCard } from './preview/inline.js';
import { findPreviewablePaths, partitionPreviewPaths, findRawPathHits } from './preview/paths.js';
import { registerPreviewPaths } from './preview/register.js';
import { installHistorySelectionCopy, installRightClickPaste } from './clipboard-behavior.js';
import { AtMentionController } from './at-mention.js';
import { SlashMenuController, SLASH_COMMANDS, slashCommandsFor } from './slash-menu.js';
import { VoiceInputController, type VoiceTranscribeResult } from './voice-input.js';
import { hydrateIcons, iconEl, type IconName } from './icons.js';
import {
  applyNoiseFilter,
  isHarnessPromptText,
  isNoiseEvent,
  loadNoiseFilter,
  markNoise,
  saveNoiseFilter,
  splitHarnessCorrections,
} from './message-filter.js';

interface SessionInfo {
  id: string;
  name: string;
  provider: string;
  model: string;
  created_at?: number;
  updated_at?: number;
}

interface ProviderInfo {
  name: string;
  type: string;
  model: string;
  baseUrl?: string;
  hasKey: boolean;
}

interface StatusInfo {
  cwd: string;
  busy: boolean;
  provider: string;
  model: string;
  summaryCount?: number;
  summaryThreshold?: number;
  lastSummaryTokens?: number;
  strategyCounts?: { summarize: number; truncate: number; snapshot: number };
  rateLimit?: { family: string; providerName: string; baseUrl: string; rpm: number; recentRequests: number; backoffMs: number; queuedMs?: number; status: 'normal' | 'warning' | 'throttled' };
}

interface PermissionsInfo {
  mode: string;
  allowlist: string[];
  safePaths: string[];
  mcpAllowlist: string[];
  safetyRules?: {
    dbDeletion?: string;
    iterativeDelete?: string;
    batchWriteLimit?: number;
    requireGitCheckpoint?: boolean;
    autoCheckpoint?: boolean;
  };
}

interface McpServerStatus {
  name: string;
  toolCount: number;
  status: string;
}

interface SpeechProviderSettings {
  name: string;
  category: string;
  model: string;
  baseUrl: string;
  voice?: string;
  hasKey: boolean;
}

interface VisionProviderSettings {
  name: string;
  model: string;
  baseUrl: string;
  hasKey: boolean;
}

interface SpeechVisionConfig {
  activeSpeech: string;
  activeTts: string;
  activeVision: string;
  speechProviders: SpeechProviderSettings[];
  visionProviders: VisionProviderSettings[];
}

interface SessionStats {
  tokenEstimate: number;
  messageCount: number;
}

/** A persisted message row returned by getMessages(). Only user/assistant rows
 *  are rendered for history; `content`/`thinking` may be absent. */
interface StoredMsg {
  id?: number;
  role: string;
  content?: string;
  thinking?: string;
  toolCalls?: string;
  toolCallId?: string;
}

/** A slash-command execution restored from the per-session log file. */
interface SlashLogEntry {
  ts: string;
  command: string;
  anchorId?: number;
  content: string;
}

type AgentEvent =
  | { type: 'session_start'; sessionId: string }
  | { type: 'turn_start'; turn: number }
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string }
  | { type: 'tool_call_start'; index: number; name: string; args: Record<string, unknown> }
  | { type: 'tool_call_end'; index: number; id: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; index: number; name: string; content: string; isError?: boolean }
  | { type: 'security_blocked'; toolName: string; rule: string; reason: string }
  | { type: 'file_ready'; path: string; mimeType: string; name: string }
  | { type: 'state_delta'; contextTokens: number; turn: number }
  | {
      type: 'turn_end';
      stopReason: string;
      usage?: { inputTokens: number; outputTokens: number };
      /** Present when the turn ended WITHOUT completing (all_failed /
       * turns_exhausted / unverified / aborted / arg_storm). Human-readable
       * "where it got stuck + what to do next" — must be surfaced, never
       * dropped, or a broken session looks like the agent just stopped. */
      notice?: string;
    }
  // A mid-turn follow-up reached the running turn's context. `texts` is exactly
  // what was consumed, so the queue can drop those and keep anything else.
  | { type: 'steer_applied'; texts: string[] }
  // The interrupted attempt was discarded from context + DB + transcript.
  // `backupPath` is where it was saved, or null when the backup could not be
  // written (the rollback itself still happened).
  | {
      type: 'rollback_applied';
      removedMessages: number;
      removedToolCalls: number;
      backupPath: string | null;
    }
  | { type: 'rollback_restored'; restored: number; backupPath: string }
  | { type: 'session_end' }
  /** A per-cycle checkpoint (core run continuity): `resume` means the run
   *  continued in a new cycle, `pause` means it stopped at a resumable
   *  boundary. The turn is not over on `resume`. */
  | {
      type: 'run_checkpoint';
      action: 'resume' | 'pause';
      cycle: number;
      maxCycles: number;
      turnsPerCycle: number;
      runTurns: number;
      runMs: number;
    }
  | {
      type: 'thinking_stall';
      reason: string;
      thinkingTokens: number;
      repeatCount: number;
      aborting?: boolean;
      /** Phase 2: a steer was injected and the turn continues. */
      recovering?: boolean;
    }
  /** Worker LLM stream-stall watchdog: the stream went completely quiet for
   *  `warnMs` (default 2 min, the `stallWarnMs` knob) — well before the core's
   *  hard chunk-idle kill (`idleLimitMs`, 5–10 min by tier). Drives the live
   *  "stream stalled" banner; the main process mirrors it with a native
   *  desktop notification. Re-fired every `stallRemindMs` (default 3 min)
   *  while the stream stays dead (`reminded` = 0-based counter). */
  | {
      type: 'llm_stall_warning';
      /** Epoch ms when the silence started (last chunk / step start) — the banner's live counter. */
      startedAt: number;
      silentMs: number;
      warnMs: number;
      idleLimitMs: number;
      reminded: number;
      /** The run loop will self-heal at the hard timeout (auto tiers, or the
       *  bounded stall auto-retry) instead of leaving it to manual handling. */
      autoResume: boolean;
    }
  /** A chunk arrived after a stall warning: the stream is alive again, close the banner. */
  | { type: 'llm_stall_clear' }
  | {
      type: 'repetition_stall';
      kind: string;
      repeatCount: number;
      repr: string;
      /** Phase 2: a steer was injected and the turn continues. */
      recovering?: boolean;
    }
  /** Recover-first: a guard tripped and the harness steered instead of stopping. */
  | { type: 'guard_recover'; guard: string; attempt: number; reason: string }
  /** A resumable stop was auto-continued in a new cycle. */
  | { type: 'auto_resume'; attempt: number; maxAttempts: number; reason: string }
  // Evidence-based terminal verdict for the finished turn. `unclaimed` is
  // filtered out by the renderer; every other status is visible so a turn can
  // never end looking successful when the harness could not verify it.
  | {
      type: 'turn_verdict';
      status: string;
      claimed: boolean;
      reason: string;
      failed?: string[];
      skipped?: string[];
      blocked?: string[];
      evidence?: string[];
    }
  // A correction was applied by the controller (L1 steer .. L4 abort). These
  // used to be emitted with no consumer, so the user never learned that the
  // harness had intervened.
  | {
      type: 'correction';
      level: number;
      kind: string;
      reason: string;
      evidence?: string[];
      steer?: string;
      aborted?: boolean;
      step?: number;
    }
  | {
      type: 'contract_verdict';
      passed: boolean;
      checked: number;
      failed?: unknown[];
      skipped?: unknown[];
      findings?: unknown[];
      source?: string;
    }
  | {
      type: 'security_probe';
      category?: string;
      probe?: string;
      reason?: string;
      fatal?: boolean;
      evidence?: string[];
      blocked?: boolean;
      kind?: string;
      detail?: string;
      severity?: string;
    }
  | {
      type: 'completion_gate';
      gate?: string;
      reason?: string;
      attempt?: number;
      exhausted?: boolean;
    }
  // Capability denial -> the user must decide. Deliberately carries no
  // "try another spelling" option.
  | {
      type: 'decision_request';
      tool: string;
      command?: string;
      reason: string;
      options?: Array<{ id: string; label: string }>;
      note?: string;
      grant_hint?: {
        kind: string;
        instruction: string;
        configKey?: string;
        suggestedValue?: string;
        targetMode?: string;
      };
    }
  | { type: 'spin_break'; kind: string; severity: string; evidence?: string[] }
  | { type: 'wake_skipped'; reason: string; jobId?: string }
  | { type: 'job_notification'; jobId: string; kind: string; route: string; detail?: string; summary?: string }
  | { type: 'job_notification_unavailable'; jobId: string; kind: string; reason: string; summary?: string }
  | { type: 'job_notification_suppressed'; jobId: string; kind: string; reason?: string; route?: string; summary?: string }
  | { type: 'contract_manifest_error'; error: string }
  | {
      type: 'task_graph';
      graphId: string;
      tasks: Array<{
        id: string;
        description: string;
        role: string;
        status: 'pending' | 'assigned' | 'in_progress' | 'completed' | 'failed' | 'cancelled';
        error?: string;
      }>;
    }
  | { type: 'task_started'; taskId: string; description: string; role: string }
  | { type: 'task_completed'; taskId: string }
  | { type: 'task_failed'; taskId: string; error: string }
  | { type: 'task_interrupted'; taskId: string; error?: string; interrupter?: string }
  | {
      type: 'subagent_status';
      run: {
        id: string;
        graphId?: string;
        role: string;
        taskDesc: string;
        status: string;
        currentTool?: string;
        currentTurn: number;
        maxTurns: number;
        startedAt: number;
        lastHeartbeat: number;
        finishedAt?: number;
        result?: string;
        error?: string;
        interrupter?: string;
      };
    }
  | { type: 'sessionRenamed'; sessionId: string; name: string }
  | { type: 'cwdChanged'; sessionId: string; cwd: string }
  // The session's (provider, model) pair changed — toolbar dropdown, /model,
  // /provider, or auto-remediation. Carries the pair explicitly so the panel
  // and both dropdowns repaint from the event instead of re-pulling getStatus.
  | { type: 'model_changed'; sessionId: string; provider: string; model: string }
  // Session-scoped permission-mode picker (input toolbar) and in-session /bypass
  // both funnel through service.setPermissionsOverride, which emits this so the
  // picker + sidebar repaint from the worker's authoritative value.
  | { type: 'permission_mode_changed'; sessionId: string; mode: string }
  | { type: 'context_cleared'; sessionId: string }
  // The core's long-session guard (cumulative transcript past 2× the model
  // window): `message` is ALREADY localized by the agent (i18n
  // `long_session_guard`), the renderer just surfaces it.
  | { type: 'context_long_session'; message: string; sessionId?: string }
  // H2: a pending permission card was released by the worker (auto-deny on
  // timeout, or abort/shutdown flush). `ids` are the released card ids; `reason`
  // tells the UI why it closed (so a timeout can toast, not just vanish).
  | { type: 'permission_resolved'; ids: string[]; reason: string }
  // H6: the worker behind this tab died with a turn still in flight. The
  // progress is kept in the transcript; the worker is auto-respawned, so the
  // card just explains the interruption and the user continues by typing.
  | { type: 'turn_lost'; sessionId: string; reason: string }
  // Phase 3: a session was bound with a persisted run that never finished.
  // `auto` means unattended/automation — the worker is already resuming it;
  // otherwise the user gets a one-click Resume card.
  | {
      type: 'run_recovered';
      sessionId: string;
      auto: boolean;
      origin: string;
      startedAt: number;
      ageMs: number;
    }
  // M9: a request in THIS worker's rate limiter just started waiting (429
  // backoff or a full RPM window). Informational — the turn continues once a
  // slot opens; the UI hints only when the cumulative wait crosses 60s.
  | { type: 'rate_limit_queued'; family: string; waitMs: number; queuedMs: number; reason: 'backoff' | 'window' }
  | { type: 'slash_start'; command: string; anchorId?: number }
  | { type: 'slash'; text: string }
  | { type: 'slash_end'; anchorId?: number; command: string }
  | { type: 'fanout_start'; sessionId: string; prompt: string; tasks?: Array<{ id: string; description: string; status: string }> }
  | { type: 'fanout_end'; sessionId: string; tasks: Array<{ taskId: string; status: SubTaskStatus; output: string; durationMs: number; error?: string; tokenUsage: { prompt: number; completion: number } }>; tokenUsage: { prompt: number; completion: number } }
  | { type: 'fanout_error'; sessionId: string; error: string }
  // Renderer-synthesized events (not emitted by the worker) driven by local state:
  | { type: 'fanout_task_progress'; taskId: string; status: string; description?: string; error?: string }
  // Any sub-agent task card changed, whatever produced the run (dag /
  // standalone / fanout). Pages re-render on it; the run's own state is the
  // source of truth, not this event.
  | { type: 'subagent_task_progress'; taskId: string; status: string; description?: string; error?: string }
  | { type: 'session_changed'; sessionId: string }
  // Desktop /billing (spend mode) wrote or reset the provider's billing tier:
  // the sidebar chip + an open settings overlay repaint from it. `hostChanged`
  // is set (true) only when a manual entry exists but its host no longer
  // matches, so the UI shows the fallback instead of the stale tier.
  | { type: 'spend_mode'; provider: string; mode: string | null; source: 'manual' | 'default'; hostChanged?: boolean }
  // saveProvider produced a vendor-based spend-mode SUGGESTION (never written):
  // the renderer shows a one-time dismissible chip with an apply button.
  | { type: 'spend_mode_suggest'; provider: string; host?: string; suggested: string; reason?: string }
  // T6 automation control plane: tray-notification click → jump to the run's
  // session (emitted from the main process, not from the worker).
  | { type: 'open_session_request'; sessionId: string }
  | { type: 'language_changed' }
  // Core bg_ shell-job lifecycle (worker-local JobManager).
  | { type: 'bg_job_event'; kind: 'completed' | 'status' | 'stalled' | 'progress'; job: CoreBgJobView; idleMs?: number; elapsedMs?: number; logDeltaBytes?: number; buffered?: boolean };

/** Serializable subset of a core JobManager BgJob (shell `bg_` jobs). */
interface CoreBgJobView {
  id: string;
  label: string;
  status: string;
  pid?: number;
  command?: string;
  cwd?: string;
  logBytes?: number;
  startedAt?: number;
  finishedAt?: number;
  exitCode?: number | null;
  error?: string;
  sessionId?: string;
}

declare global {
  interface Window {
    nexusDesktop: {
      chat(input: string, opts?: { sessionId?: string }): Promise<unknown>;
      /** Mid-turn follow-up merged into the running turn's context. Resolves
       *  false when no turn was in flight (caller keeps the message queued). */
      steer(input: string, opts?: { sessionId?: string; rollback?: boolean }): Promise<boolean>;
      /** Undo a rollback from a core-written backup file. Null when rejected. */
      restore(backupPath: string, opts?: { sessionId?: string }): Promise<{ restored: number } | null>;
      sideChat(messages: Array<{ role: string; content: string }>): Promise<{ reply: string }>;
      abort(opts?: { sessionId?: string }): Promise<unknown>;
      startSession(name?: string, sessionId?: string, metadata?: Record<string, unknown>): Promise<string>;
      listSessions(options?: { limit?: number; offset?: number; excludeMock?: boolean; excludeEmpty?: boolean; search?: string; includeAcp?: boolean }): Promise<{ items: SessionInfo[]; total: number }>;
      getMessages(
        sessionId: string,
        options?: { last?: number; limit?: number; offset?: number },
      ): Promise<{ items: StoredMsg[]; total: number; userBefore: number }>;
      getSlashLog(sessionId: string): Promise<SlashLogEntry[]>;
      getSlashLogPath(sessionId: string): Promise<string>;
      deleteSession(id: string): Promise<unknown>;
      renameSession(id: string, name: string): Promise<unknown>;
      getConfig(): Promise<Record<string, unknown>>;
      getIntentRecognition(): Promise<{ intentRecognition: boolean; intentRollback: boolean }>;
      getOrchestrationEnabled(): Promise<boolean>;
      getProviders(): Promise<ProviderInfo[]>;
      getStatus(opts?: { sessionId?: string }): Promise<StatusInfo>;
      getPermissions(): Promise<PermissionsInfo>;
      getLanguage(): Promise<string>;
      setLanguage(language: string): Promise<{ ok: boolean; error?: string }>;
      reloadConfig(): Promise<{ ok: boolean }>;
      getSpeechVisionConfig(): Promise<SpeechVisionConfig>;
      /** WAV (base64) → text via the active core STT provider, routed through the worker. */
      voiceTranscribe(audioBase64: string): Promise<VoiceTranscribeResult>;
      setActiveSpeechProvider(name: string): Promise<unknown>;
      setActiveTtsProvider(name: string): Promise<unknown>;
      setActiveVisionProvider(name: string): Promise<unknown>;
      saveSpeechProvider(name: string, fields: Record<string, unknown>): Promise<unknown>;
      saveVisionProvider(name: string, fields: Record<string, unknown>): Promise<unknown>;
      getSessionStats(sessionId: string): Promise<SessionStats>;
      switchProvider(name: string, opts?: { sessionId?: string }): Promise<unknown>;
      switchModel(modelId: string, opts?: { sessionId?: string }): Promise<unknown>;
      getModels(providerName?: string, opts?: { sessionId?: string }): Promise<{
        models: string[];
        ok: boolean;
        error?: string;
        separatorIndex?: number;
      }>;
      saveProvider(name: string, fields: Record<string, unknown>): Promise<unknown>;
      openSession(sessionId: string, cwd?: string): Promise<{ ok: boolean; tab?: TabInfo; reason?: string }>;
      openNewSession(opts?: { cwd?: string; prevSessionId?: string; explicitInherit?: boolean }): Promise<{ ok: boolean; sessionId?: string; tab?: TabInfo; reason?: string }>;
      closeSession(sessionId: string): Promise<{ ok: boolean }>;
      getOpenTabs(): Promise<TabInfo[]>;
      getTabStatus(sessionId: string): Promise<TabInfo | null>;
      resumeRun(sessionId: string): Promise<{ ok: boolean; reason?: string }>;
      discardRunRecovery(sessionId: string): Promise<{ ok: boolean }>;
      /** Stall banner "retry now": abort the half-dead stream and continue
       *  from the checkpoint (or re-issue the continuation prompt after a
       *  `stalled` stop). Settles as soon as the retry is scheduled. */
      retryStalledRun(opts?: { sessionId?: string }): Promise<{ ok: boolean; reason?: string }>;
      /** LLM stall-warn threshold (ms) from desktop.json `runContinuity`; null = built-in default. */
      getStallWarnMs(): Promise<number | null>;
      setStallWarnMs(ms: number | null): Promise<{ ok: boolean }>;
      /** LLM stall re-remind cadence (ms) from desktop.json `runContinuity`; null = built-in default. */
      getStallRemindMs(): Promise<number | null>;
      setStallRemindMs(ms: number | null): Promise<{ ok: boolean }>;
      /** Model egress proxy (desktop.json `proxy`): default proxy URL + which
       *  providers' model traffic is tunneled through it. */
      getProxy(): Promise<{ url: string; providers: Record<string, string | true> }>;
      setProxy(p: { url?: string; providers?: Record<string, string | true> }): Promise<{ ok: boolean }>;
      openConfigWeb(): Promise<{ ok: boolean; port?: number; error?: string }>;
      setCwd(cwd: string, opts?: { sessionId?: string }): Promise<unknown>;
      getDefaultProjectDir(): Promise<{ dir: string }>;
      getSessionMetadata(sessionId: string): Promise<Record<string, unknown>>;
      setSessionMetadata(sessionId: string, metadata: Record<string, unknown>): Promise<void>;
      openFolder(): Promise<{ canceled: boolean; path?: string }>;
      openFile(): Promise<{ canceled: boolean; paths: string[] }>;
      // One-time attachment RAG (separate from the `+` attach flow above).
      ragIngest(sessionId: string, paths: string[]): Promise<{
        results: Array<{ path: string; name: string; ok: boolean; reason?: string; format?: string; chunkCount?: number; message?: string }>;
      }>;
      ragRemove(sessionId: string, path: string): Promise<{ ok: boolean }>;
      ragClear(sessionId: string): Promise<{ ok: boolean }>;
      ragStatus(sessionId: string): Promise<{
        count: number;
        chunks: number;
        autoInject: boolean;
        attachments: Array<{ ref: string; path: string; name: string; size: number; ext: string; chunkCount: number; ingestedAt: string }>;
      }>;
      ragCapabilities(): Promise<{ allowlist: string[]; supported: string[]; unsupported: string[] }>;
      ragPickFile(): Promise<{ canceled: boolean; paths: string[] }>;
      revealFile(path: string): Promise<{ ok: boolean }>;
      getFileInfos(paths: string[]): Promise<Array<{ path: string; name: string; size: number; isImage: boolean; preview?: string }>>;
      listDirectory(root: string, path: string): Promise<{ ok: boolean; entries?: Array<{ name: string; type: 'file' | 'directory'; size: number }>; truncated?: boolean; error?: string }>;
      openExternalUrl(url: string): Promise<{ ok: boolean; error?: string }>;
      openExternalFile(path: string, trustedArtifact?: boolean): Promise<{ ok: boolean; error?: string }>;
      listProjectRules(cwd: string): Promise<{
        ok: boolean;
        files: Array<{ name: string; path: string; size: number }>;
        reason: string;
        error?: string;
      }>;
      updatePermissionsConfig(permissions: Record<string, unknown>): Promise<{
        ok: boolean; error?: string; code?: string;
      }>;
      readImagePreview(path: string): Promise<string | undefined>;
      // Paste image from system clipboard (consistent with coder-core ALT+V).
      pasteImage(): Promise<{ path: string; preview: string } | null>;
      // Linux-style clipboard actions: write a transcript selection, or replay
      // the native paste command into the focused composer (right-click paste).
      writeClipboard(text: string): Promise<{ ok: boolean }>;
      pasteClipboard(): Promise<{ ok: boolean }>;
      // Git status (file-browser badges) + T2-2 controlled diff text.
      getGitStatus(root: string): Promise<{
        ok: boolean; isRepo: boolean; branch?: string;
        statuses?: Array<{ path: string; state: 'untracked' | 'modified' | 'ignored' }>;
        error?: string;
      }>;
      gitDiff(cwd: string, staged?: boolean): Promise<{ ok: boolean; text: string; truncated: boolean; root?: string; error?: string }>;
      // T2-3: controlled git worktree lifecycle.
      worktreeCreate(cwd: string, name: string, branch?: string): Promise<{ ok: boolean; path?: string; branch?: string; code?: string; error?: string }>;
      worktreeList(cwd: string): Promise<{
        ok: boolean;
        worktrees: Array<{ path: string; head: string; branch: string | null; bare: boolean; detached: boolean }>;
        error?: string;
      }>;
      worktreeRemove(cwd: string, name: string): Promise<{ ok: boolean; code?: string; error?: string }>;
      // T2-1: file-based custom agent roles.
      listCustomAgents(cwd: string, refresh?: boolean): Promise<{
        ok: boolean;
        agents: Array<{ id: string; name: string; description: string; tools?: string[]; systemPrompt: string; source: 'user' | 'project'; path: string; error?: string }>;
        reason?: string;
        error?: string;
      }>;
      saveCustomAgent(params: {
        cwd: string; scope: 'user' | 'project'; id: string; name: string;
        description: string; tools: string; systemPrompt: string;
      }): Promise<{ ok: boolean; path?: string; error?: string; code?: string }>;
      deleteCustomAgent(params: { cwd: string; scope: 'user' | 'project'; id: string }): Promise<{ ok: boolean; error?: string; code?: string }>;
      // T2-4: cross-session artifact index + full payload.
      listArtifacts(opts?: { limit?: number; sessionId?: string; type?: string; sinceMs?: number }): Promise<{
        ok: boolean;
        items: Array<{ id: number; sessionId: string; sessionName: string; type: string; title: string; createdAt: number; preview: string }>;
        error?: string;
      }>;
      getArtifact(messageId: number): Promise<{ ok: boolean; content?: string }>;
      // Export an artifact payload (base64 bytes or text) via a save dialog.
      saveArtifact(defaultName: string, data: string, encoding?: 'base64' | 'text'): Promise<{ ok: boolean; path?: string; error?: string }>;
      // Copy a real file to a user-picked destination (inline preview Download).
      copyFileTo(src: string): Promise<{ ok: boolean; path?: string; error?: string }>;
      getPathForFile(file: File): string;
      regenerate(sessionId: string, messageId: number): Promise<unknown>;

      // P0 preview subsystem (main-process owned).
      previewOpen(path: string): Promise<{
        ok: boolean; token?: string; url?: string; kind?: string; mime?: string; size?: number; name?: string; path?: string; error?: string;
      }>;
      previewClose(token: string): Promise<{ ok: boolean; error?: string }>;
      previewRead(token: string, maxBytes?: number): Promise<{
        ok: boolean; text?: string; truncated?: boolean; error?: string;
      }>;
      // PR3 document preview — main-process parse of docx/xlsx/pptx.
      previewDocument(path: string, body?: string): Promise<{
        ok: boolean; source?: 'parse' | 'cache' | 'artifact'; doc?: ParsedDocument; error?: string;
      }>;
      // PPTX high-fidelity mode: export to a temp PDF via a local Office
      // provider (PowerPoint / WPS COM automation) for the PDF viewer.
      officePdf(path: string, provider?: 'powerpoint' | 'wps'): Promise<{
        ok: boolean; pdfPath?: string; provider?: 'powerpoint' | 'wps'; error?: string;
      }>;
      // Widen the preview containment list with user-reached directories
      // (attached files / agent-generated outputs). No-op when already known.
      previewAllowPaths(paths: string[]): Promise<{ ok: boolean; added: number; error?: string }>;
      // PR2 browser tab — WebContentsView manager (main-process owned).
      webviewOpen(
        url: string,
        bounds: { x: number; y: number; width: number; height: number },
        viewId?: string,
        hidden?: boolean,
      ): Promise<{
        ok: boolean;
        viewId?: string;
        url?: string;
        title?: string;
        canGoBack?: boolean;
        canGoForward?: boolean;
        error?: string;
      }>;
      webviewBack(viewId: string): Promise<{ ok: boolean; error?: string }>;
      webviewForward(viewId: string): Promise<{ ok: boolean; error?: string }>;
      webviewReload(viewId: string): Promise<{ ok: boolean; error?: string }>;
      webviewClose(viewId: string): Promise<{ ok: boolean; error?: string }>;
      webviewBounds(
        bounds: { x: number; y: number; width: number; height: number },
        hidden?: boolean,
      ): Promise<{ ok: boolean }>;
      browserSyncTabs(
        tabs: Array<{
          id: string;
          name: string;
          url: string;
          kind: 'local' | 'external';
          viewId?: string;
          active: boolean;
          loading: boolean;
        }>,
      ): Promise<{ ok: boolean; error?: string }>;
      browserResponse(id: number, result: unknown): void;
      onBrowserRequest(
        cb: (req: { id: number; op: string; params?: Record<string, unknown> }) => void,
      ): void;
      onWebviewEvent(
        cb: (ev: {
          viewId: string;
          type: 'loading' | 'loaded' | 'navigated' | 'title' | 'fallback';
          url?: string;
          title?: string;
          canGoBack?: boolean;
          canGoForward?: boolean;
          error?: string;
        }) => void,
      ): void;
      withdraw(sessionId: string, messageId: number): Promise<string>;
      respondPermission(id: string, answer: string, sessionId?: string): Promise<unknown>;
      setMcpEnabled(enabled: boolean): Promise<{ ok: boolean; error?: string }>;
      getMcpStatus(): Promise<{ enabled: boolean; servers: McpServerStatus[] }>;
      getMcpServers(): Promise<Array<{ name: string; autoStart: boolean; connected: boolean; toolCount: number; error?: string; stderr?: string; internal?: boolean }>>;
      setMcpServer(name: string, enabled: boolean): Promise<{ ok: boolean; error?: string }>;
      getDeferMcp(): Promise<boolean>;
      setDeferMcp(enabled: boolean): Promise<{ ok: boolean }>;
      getRenderPdfQa(): Promise<boolean>;
      setRenderPdfQa(enabled: boolean): Promise<{ ok: boolean }>;
      pdfQaStatus(): Promise<{ installed: boolean; source?: 'vendored' | 'npm'; version?: string }>;
      installPdfQa(): Promise<{ ok: boolean; source: 'vendored' | 'npm'; error?: string }>;
      listNativePackages(): Promise<Array<{
        name: string;
        kind: 'extractor' | 'plugin' | 'desktop';
        installable: boolean;
        installed: boolean;
        source?: string;
      }>>;
      installNativePackage(name: string): Promise<{ ok: boolean; message?: string; error?: string }>;
      listMcpCatalog(): Promise<Array<{
        name: string;
        description: string;
        homepage?: string;
        installed: boolean;
        configured: boolean;
        options?: Array<{ flag: string; label: string; default?: string }>;
      }>>;
      listMarketplacePlugins(): Promise<Array<{
        name: string;
        description: string;
        marketplace: string;
        category?: string;
        installed: boolean;
        spec: string;
      }>>;
      listMarketplaces(): Promise<Array<{ name: string; source: string; pluginCount: number }>>;
      addMarketplace(source: string): Promise<{ ok: boolean; message?: string; error?: string }>;
      installNativeSpec(
        spec: string,
        params?: Record<string, string>,
      ): Promise<{ ok: boolean; message?: string; error?: string; mcpReloaded?: boolean }>;
      getPinned(): Promise<string[]>;
      setPinned(ids: string[]): Promise<{ ok: boolean }>;
      getMinimizeToTray(): Promise<boolean>;
      setMinimizeToTray(enabled: boolean): Promise<{ ok: boolean }>;
      getRestoreSessionOnLaunch(): Promise<boolean>;
      setRestoreSessionOnLaunch(enabled: boolean): Promise<{ ok: boolean }>;
      getLastOpenTabs(): Promise<string[]>;
      setLastOpenTabs(ids: string[]): Promise<{ ok: boolean }>;
      setDepthOverride(level: string): Promise<{ depth: string }>;
      getActiveDepth(): Promise<string>;
      setPermissionsOverride(mode: string, opts?: { sessionId?: string }): Promise<{ mode: string }>;
      getActiveMode(opts?: { sessionId?: string }): Promise<string>;
      getInputRows(): Promise<number>;
      setInputRows(rows: number): Promise<{ ok: boolean }>;
      getSidebarWidths(): Promise<{ left: number | null; right: number | null }>;
      setSidebarWidths(widths: { left?: number; right?: number }): Promise<{ ok: boolean }>;
      getSidebarWidthMaxRatio(): Promise<number>;
      setSidebarWidthMaxRatio(ratio: number): Promise<{ ok: boolean }>;
      getWorkbenchShare(): Promise<number>;
      setWorkbenchShare(pct: number): Promise<{ ok: boolean }>;
      readRecentLogs(maxLines?: number): Promise<string[]>;
      getGlobalRulesPath(): Promise<{ ok: boolean; path: string }>;
      resetGlobalRules(): Promise<{ ok: boolean; path: string; backup?: string }>;
      coreBgList(params?: { sessionId?: string }): Promise<{ ok: boolean; jobs?: unknown[]; error?: string }>;
      coreBgKill(jobId: string, sessionId?: string): Promise<{ ok: boolean; text?: string; error?: string }>;
      coreBgTail(jobId: string, lines?: number, sessionId?: string): Promise<{ ok: boolean; text?: string; error?: string }>;
      coreBgRemove(jobId: string, sessionId?: string): Promise<{ ok: boolean; text?: string; error?: string }>;
      getMaxTabs(): Promise<number>;
      setMaxTabs(n: number): Promise<{ ok: boolean }>;
      getMemThreshold(): Promise<number>;
      setMemThreshold(n: number): Promise<{ ok: boolean }>;
      getCpuThreshold(): Promise<number>;
      setCpuThreshold(n: number): Promise<{ ok: boolean }>;
      getMonitorEnabled(): Promise<boolean>;
      setMonitorEnabled(enabled: boolean): Promise<{ ok: boolean }>;
      getLazyWorker(): Promise<boolean>;
      setLazyWorker(enabled: boolean): Promise<{ ok: boolean }>;
      getPanelIdleMs(): Promise<number>;
      setPanelIdleMs(ms: number): Promise<{ ok: boolean }>;
      getLinuxClipboard(): Promise<boolean>;
      setLinuxClipboard(enabled: boolean): Promise<{ ok: boolean }>;
      getReduceEffects(): Promise<boolean>;
      setReduceEffects(enabled: boolean): Promise<{ ok: boolean }>;
      getAllowBetaUpdates(): Promise<boolean>;
      setAllowBetaUpdates(enabled: boolean): Promise<{ ok: boolean }>;
      getPermissionTimeoutMs(): Promise<number>;
      setPermissionTimeoutMs(ms: number): Promise<{ ok: boolean }>;
      getResourceState(): Promise<ResourceStateInfo>;
      getUpdateState(): Promise<Record<string, unknown>>;
      getCurrentVersion(): Promise<string>;
      getCoreVersion(): Promise<string>;
      getCoreOverlayState(): Promise<Record<string, unknown>>;
      checkForUpdate(): Promise<Record<string, unknown>>;
      downloadUpdate(): Promise<Record<string, unknown>>;
      installUpdate(): Promise<unknown>;
      onEvent(cb: (event: AgentEvent) => void): void;
      onEvents(cb: (events: AgentEvent[]) => void): void;
      onPermission(cb: (req: { id: string; question: string }) => void): void;
      onLog(cb: (log: { level: string; message: string }) => void): void;
      onConfigWindowClosed(cb: () => void): void;
      onWorkerRestarted(cb: () => void): void;
      onResourceState(cb: (state: ResourceStateInfo) => void): void;
      onTabEvent(cb: (payload: { sessionId: string; event: AgentEvent }) => void): void;
      onTabEvents(cb: (payloads: Array<{ sessionId: string; event: AgentEvent }>) => void): void;
      onTabsChanged(cb: (tabs: TabInfo[]) => void): void;
      onUpdateState(cb: (state: Record<string, unknown>) => void): void;
      getRateLimitStatus(): Promise<{ providers: Array<{ family: string; providerName: string; baseUrl: string; rpm: number; recentRequests: number; backoffMs: number; status: string }> }>;
      onRateLimitUpdate(cb: (data: { providers: Array<{ family: string; providerName: string; baseUrl: string; rpm: number; recentRequests: number; backoffMs: number; queuedMs?: number; status: string }> }) => void): void;
      // Spend mode: per-provider billing tier + global default.
      getSpendMode(): Promise<{ default: string; providers: Record<string, { mode: string; host?: string; updatedAt?: string }> }>;
      setSpendModeDefault(mode: string): Promise<{ ok: boolean }>;
      setProviderSpendMode(provider: string, host: string, mode: string | null): Promise<{ ok: boolean }>;
      // Idle-thinking override (desktop.json `spendMode`): per-tier thresholds
      // (0 = that tier off) + master off-switch.
      getIdleThinkingConfig(): Promise<{ ok: boolean; perTier: Partial<Record<string, number>>; enabled: boolean }>;
      setIdleThinkingPerTier(mode: string, tokens: number | null): Promise<{ ok: boolean }>;
      setIdleWarningEnabled(enabled: boolean): Promise<{ ok: boolean }>;
      blacklistRead(): Promise<Record<string, Record<string, string>>>;
      blacklistWrite(data: Record<string, Record<string, string>>): Promise<void>;
      // T6 automation control plane (main-process owned).
      automationList(): Promise<{ ok: boolean; automations?: unknown[]; error?: string }>;
      automationUpsert(params: {
        id?: string;
        name?: string;
        enabled?: boolean;
        schedule?: unknown;
        prompt?: string;
        cwd?: string;
        profile?: string;
        provider?: string;
        model?: string;
        missPolicy?: string;
      }): Promise<{ ok: boolean; id?: string; error?: string }>;
      automationDelete(id: string): Promise<{ ok: boolean; error?: string }>;
      automationRunNow(id: string): Promise<{ ok: boolean; runId?: string; reason?: string; error?: string }>;
      automationRuns(params?: { id?: string; limit?: number }): Promise<{ ok: boolean; runs?: unknown[]; error?: string }>;
      // Core overlay updates (phase 2).
      getCoreUpdateState(): Promise<Record<string, unknown>>;
      checkCoreUpdate(): Promise<Record<string, unknown>>;
      downloadCoreUpdate(): Promise<Record<string, unknown>>;
      activateCoreUpdate(): Promise<Record<string, unknown>>;
      cancelCoreDownload(): Promise<Record<string, unknown>>;
      onCoreUpdateState(cb: (state: Record<string, unknown>) => void): void;
    };
  }
}

interface ResourceStateInfo {
  status: 'normal' | 'warning' | 'overloaded';
  running: boolean;
  memoryPct: number;
  cpuPct: number;
  atMax?: boolean;
  updatedAt: number;
  processMemoryMb?: number;
  workerCount?: number;
}

/** An open multi-session tab: each maps to a per-session agent worker process. */
interface TabInfo {
  sessionId: string;
  provider: string;
  model: string;
  busy: boolean;
  cwd?: string | null;
  /** Optimistic placeholder shown from the click until openSession resolves. */
  loading?: boolean;
}

// ---------- element helpers ----------
const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T;

const messagesEl = $('#messages');
const noiseFilterEl = $('#noise-filter') as HTMLLabelElement;
const noiseFilterChk = $('#chk-noise-filter') as HTMLInputElement;
const chatEmptyEl = $('#chat-empty');
const inputEl = $('#input') as HTMLTextAreaElement;
const sendBtn = $('#btn-send');
const stopBtn = $('#btn-stop');
const rollbackBtn = $('#btn-rollback') as HTMLButtonElement;
const freezeBtn = $('#btn-freeze') as HTMLButtonElement;
const sessionListEl = $('#session-list');
const searchEl = $('#session-search') as HTMLInputElement;
const sessionPagerEl = $('#session-pager');
const sidebarEl = $('#sidebar') as HTMLElement;
const collapseBtn = $('#btn-collapse-sidebar') as HTMLButtonElement;

// ---------- P1 sidebar extension registry (DSH Better SideBar port) ----------
const sidebarRegistry = new SidebarRegistryImpl();
const sidebarTabsEl = $('#sidebar-tabs') as HTMLElement;
const sidebarPageEl = $('#sidebar-page') as HTMLElement;
const workbenchBtn = $('#btn-workbench') as HTMLButtonElement | null;
const workbenchPanel = $('#workbench-panel') as HTMLElement | null;
const workbenchCloseBtn = $('#btn-workbench-close') as HTMLButtonElement | null;
let activeSidebarTabId: string | null = null;
/** Remembered workbench section so re-opening the collapsed panel restores it. */
let lastWorkbenchTabId = 'agents';
// Unsubscribe hook for the currently mounted sidebar page (registry tracks it;
// we keep the active id so switching tabs can re-mount when a tab re-opens).

/**
 * Render the sidebar tab bar from the registry, highlighting the active tab.
 * The page container stays empty until a tab is opened (click toggles).
 */
function renderSidebarTabs(): void {
  const regs = sidebarRegistry.list();
  sidebarTabsEl.replaceChildren();
  if (regs.length === 0) {
    sidebarTabsEl.classList.add('hidden');
    return;
  }
  sidebarTabsEl.classList.remove('hidden');
  for (const reg of regs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sidebar-tab' + (reg.id === activeSidebarTabId ? ' active' : '');
    btn.dataset.tabId = reg.id;
    // Built-in panels carry an i18n key for their title; third-party regs fall
    // back to their static title. Icon + label are separate spans so the
    // workbench segmented nav can stack them vertically and stay compact.
    const label = reg.titleKey ? t(reg.titleKey) : reg.title;
    if (reg.icon) {
      const ico = document.createElement('span');
      ico.className = 'wb-tab-ico';
      ico.setAttribute('aria-hidden', 'true');
      ico.textContent = reg.icon;
      btn.appendChild(ico);
    }
    const lab = document.createElement('span');
    lab.className = 'wb-tab-label';
    lab.textContent = label;
    btn.appendChild(lab);
    btn.title = label;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(reg.id === activeSidebarTabId));
    btn.addEventListener('click', () => toggleSidebarTab(reg.id));
    sidebarTabsEl.appendChild(btn);
  }
}

/** Build the SidebarContext handed to page mounts (live view of renderer state). */
function makeSidebarContext(sessionId: string): SidebarContext {
  return {
    sessionId,
    getActiveSessionId: () => currentSessionId,
    // Live language accessor so pages re-render with the running UI language.
    getUiLang: () => getUiLang(),
    getSubAgentRuns: () => subAgentRuns as ReadonlyMap<string, SubAgentRun>,
    pruneSubAgentRuns: (ttlMs?: number) => pruneSubAgentRuns(ttlMs),
    // Force-close stale running tasks (per-task timeout + dead-run sweep) so
    // pages can self-heal by calling it from their own render/timer loops.
    forceCloseStaleTasks: () => { sweepStuckSubAgentRuns(); },
    // Modal-owning pages (role editor) suspend idle folding for their lifetime.
    setAutoHidePaused: setSidebarAutoHidePaused,
    subscribe: (fn) => {
      const wrapped = (event: AgentEvent) => fn(event);
      eventSubscribers.add(wrapped);
      return () => {
        eventSubscribers.delete(wrapped);
      };
    },
  };
}

/** Show/hide the workbench panel shell (entry state + panel visibility). */
function setWorkbenchOpen(open: boolean): void {
  if (workbenchPanel) workbenchPanel.hidden = !open;
  // The height split only applies while the panel is open; closing it must
  // hand the whole free area back to the session list (even at a 100% share).
  sidebarEl.classList.toggle('wb-open', open);
  workbenchBtn?.setAttribute('aria-expanded', String(open));
  workbenchBtn?.classList.toggle('open', open);
}

/** Mount a workbench section into the shared page surface (the registry
 *  disposes the previously mounted page, so switching sections never leaks). */
function mountSidebarTab(id: string): void {
  const reg = sidebarRegistry.get(id);
  if (!reg) return;
  sidebarPageEl.hidden = false;
  sidebarRegistry.mount(id, sidebarPageEl, makeSidebarContext(currentSessionId));
  activeSidebarTabId = id;
  lastWorkbenchTabId = id;
  renderSidebarTabs();
  // Auto-hide: collapse the workbench back to its entry after idle.
  armSidebarAutoHide();
}

/** Toggle a workbench section on/off (click the active section again to fold
 *  the whole panel closed — registry disposes the page). */
function toggleSidebarTab(id: string): void {
  if (activeSidebarTabId === id && !sidebarPageEl.hidden) {
    hideSidebarPage();
    return;
  }
  setWorkbenchOpen(true);
  mountSidebarTab(id);
}

/** Open the collapsed workbench, restoring the last-used section. */
function openWorkbench(): void {
  const id = sidebarRegistry.get(lastWorkbenchTabId)
    ? lastWorkbenchTabId
    : (sidebarRegistry.list()[0]?.id ?? lastWorkbenchTabId);
  setWorkbenchOpen(true);
  mountSidebarTab(id);
}

/** Bind the workbench entry + close button once at startup. */
function bindWorkbench(): void {
  workbenchBtn?.addEventListener('click', () => {
    if (!workbenchPanel || workbenchPanel.hidden) openWorkbench();
    else hideSidebarPage();
  });
  workbenchCloseBtn?.addEventListener('click', () => hideSidebarPage());
}

/**
 * Auto-hide the idle workbench. Once a section is open it stays until the user
 * interacts, then folds back to the collapsed entry after
 * `SIDEBAR_AUTO_HIDE_MS` of inactivity — the entry alone never takes space from
 * the session list. (Mouse/keyboard activity inside the panel re-arms it.)
 */
const SIDEBAR_AUTO_HIDE_DEFAULT_MS = 10_000;
/** Configurable idle auto-collapse delay (sidebar + file browser), in ms.
 *  Persisted via desktop.json (getPanelIdleMs/setPanelIdleMs); the default
 *  matches the historical 10-second constant. */
let SIDEBAR_AUTO_HIDE_MS = SIDEBAR_AUTO_HIDE_DEFAULT_MS;
let sidebarAutoHideTimer: number | null = null;
/** A page-owned modal (e.g. the role editor) suspends idle collapse so the
 *  workbench cannot fold — and dispose the page — mid-edit. Refcounted: a
 *  nested `closeEditor()` inside `openEditor()` must not release a hold that
 *  the *new* modal is about to take, and two modals must not clobber each
 *  other. */
let sidebarAutoHideHolds = 0;
function sidebarAutoHidePaused(): boolean {
  return sidebarAutoHideHolds > 0;
}
/** Live handle of the mounted right-panel file browser (set at startup). */
let fileBrowserHandle: FileBrowserHandle | null = null;

/** Apply a persisted idle-delay change to both panels immediately: re-arm
 *  the sidebar auto-hide countdown and let the file browser pick up the new
 *  delay on its next idle cycle. */
function applyPanelIdleMs(ms: number): void {
  SIDEBAR_AUTO_HIDE_MS = ms;
  if (activeSidebarTabId !== null) armSidebarAutoHide();
  fileBrowserHandle?.setIdleMs(ms);
}

/** Collapse the open workbench back to its entry (dispose + hide the page). */
function hideSidebarPage(): void {
  sidebarAutoHideHolds = 0;
  cancelSidebarAutoHide();
  setWorkbenchOpen(false);
  if (activeSidebarTabId === null) return;
  sidebarRegistry.mountDispose(activeSidebarTabId);
  activeSidebarTabId = null;
  sidebarPageEl.hidden = true;
  sidebarPageEl.replaceChildren();
  renderSidebarTabs();
}

/** (Re)arm the idle-close timer for the currently open sidebar page. A page
 *  holding a modal suspends this entirely — no idle folding while editing. */
function armSidebarAutoHide(): void {
  cancelSidebarAutoHide();
  if (sidebarAutoHidePaused() || activeSidebarTabId === null) return;
  // Belt and braces: a modal lives on <body>, outside the sidebar's activity
  // listeners, so an unrelated re-arm (idle-delay change, pointer event on the
  // tab strip) must never fold the panel — and dispose the page — while one is
  // open. This also covers older/optional page contexts that do not wire the
  // setAutoHidePaused hook at all.
  // NOTE: built-in modals (settings/confirm/perm/...) are always in the DOM
  // with aria-modal="true" and toggled via the `hidden` class, so we must
  // ignore hidden overlays or auto-collapse will be permanently suppressed.
  if (document.body?.querySelector('.overlay[aria-modal="true"]:not(.hidden)')) return;
  sidebarAutoHideTimer = window.setTimeout(() => {
    sidebarAutoHideTimer = null;
    if (activeSidebarTabId === null) return;
    if (sidebarAutoHidePaused() || document.body?.querySelector('.overlay[aria-modal="true"]:not(.hidden)')) {
      armSidebarAutoHide();
      return;
    }
    hideSidebarPage();
  }, SIDEBAR_AUTO_HIDE_MS);
}

/** Called by pages with a modal dialog: cancel the countdown on the first hold
 *  and restart it only when the last hold is released. Refcounted so a nested
 *  `closeEditor()` inside `openEditor()` cannot drop the incoming modal's
 *  protection. */
function setSidebarAutoHidePaused(paused: boolean): void {
  const wasPaused = sidebarAutoHidePaused();
  sidebarAutoHideHolds = Math.max(0, sidebarAutoHideHolds + (paused ? 1 : -1));
  const isPaused = sidebarAutoHidePaused();
  if (isPaused) cancelSidebarAutoHide();
  else if (wasPaused && activeSidebarTabId !== null) armSidebarAutoHide();
}

function cancelSidebarAutoHide(): void {
  if (sidebarAutoHideTimer !== null) {
    window.clearTimeout(sidebarAutoHideTimer);
    sidebarAutoHideTimer = null;
  }
}

/** Interaction anywhere in the page/tab-strip resets the idle-close timer. */
function resetSidebarAutoHide(): void {
  armSidebarAutoHide();
}

/** Every AgentEvent also fans out to sidebar pages (in addition to handleEvent). */
const eventSubscribers = new Set<(event: AgentEvent) => void>();
function notifySidebarSubscribers(event: AgentEvent): void {
  for (const fn of [...eventSubscribers]) {
    try { fn(event); } catch { /* page errors never break the core loop */ }
  }
}

/** Broadcast that the active session changed (tab switch / close / sweep) so
 *  scoped sidebar pages re-render against the live session id immediately. */
function notifyActiveSessionChanged(sessionId: string): void {
  for (const fn of [...eventSubscribers]) {
    try { fn({ type: 'session_changed', sessionId }); } catch { /* page errors never break the core loop */ }
  }
}

/** Broadcast that the UI language changed so open sidebar pages re-paint their
 *  static labels / empty states in the new language. */
function notifyLanguageChanged(): void {
  for (const fn of [...eventSubscribers]) {
    try { fn({ type: 'language_changed' }); } catch { /* page errors never break the core loop */ }
  }
}
const pagerPrevEl = $('#pager-prev') as HTMLButtonElement;
const pagerNextEl = $('#pager-next') as HTMLButtonElement;
const pagerInfoEl = $('#pager-info');
const providerSelect = $('#provider-select') as HTMLSelectElement;
const modelSelect = $('#model-select') as HTMLSelectElement;
const themeSelect = $('#theme-select') as HTMLSelectElement;
const cwdLabel = $('#cwd-label');
const busyIndicator = $('#busy-indicator');
const inputStatus = $('#input-status');
const attachmentsEl = $('#attachments');
const attachBtn = $('#btn-attach');
const atMentionPanel = $('#at-mention-panel') as HTMLElement;
const slashMenuPanel = $('#slash-menu-panel') as HTMLElement;
// One-time attachment RAG: its own state + row, fully separate from `+`.
const ragAttachmentsEl = $('#rag-attachments');
const ragAttachBtn = $('#btn-rag');
interface RagAttachment { path: string; name: string; size: number; chunkCount: number }
let ragAttachments: RagAttachment[] = [];
let ragAutoInject = true;

/**
 * Human-readable ingest failure; PDF/Office name the package that would fix
 * them instead of a bare "unsupported".
 */
function ragReasonLabel(reason?: string, pkg?: string): string {
  if (reason === 'unsupported') {
    return pkg ? t('ragReasonUnsupportedPkg', { pkg }) : t('ragReasonUnsupported');
  }
  if (reason === 'binary') return t('ragReasonBinary');
  if (reason === 'empty') return t('ragReasonEmpty');
  if (reason === 'not-allowed') return t('ragReasonNotAllowed');
  return t('ragReasonError');
}
const mcpToggle = $('#mcp-toggle') as HTMLButtonElement;
const mcpStatusEl = $('#mcp-status');
const mcpBoxEl = $('#mcp-box');
const mcpServersBtn = $('#mcp-servers-btn');
const mcpPopoverEl = $('#mcp-popover');
const mcpServersEl = $('#mcp-servers');

// Permission-mode picker (input toolbar, next to MCP selector). Session-scoped.
const permBoxEl = $('#perm-box') as HTMLElement | null;
const permTriggerEl = $('#perm-trigger') as HTMLButtonElement | null;
const permPopoverEl = $('#perm-popover') as HTMLElement | null;
const permNameEl = $('#perm-name') as HTMLElement | null;

const rsideProvider = $('#rside-provider');
const rsideModel = $('#rside-model');
const rsideSessionId = $('#rside-session-id');
const rsideCwd = $('#rside-cwd');
const rsidePerm = $('#rside-perm');
const rsideMcp = $('#rside-mcp');
const rsideResourceEl = $('#rside-resource') as HTMLElement;
const rsideToken = $('#rside-token');
const rsideSummaryCount = $('#rside-summary-count');
const rsideSummaryThreshold = $('#rside-summary-threshold');
const rsideSpeech = $('#rside-speech');
const rsideVision = $('#rside-vision');
const rsideRateLimit = $('#rside-rate-limit');
const rsideSpendMode = $('#rside-spend-mode');
const taskListEl = $('#task-list');
const taskEmptyEl = $('#task-empty');
const btnCompact = $('#btn-compact') as HTMLButtonElement | null;
const tabBarEl = $('#tab-bar') as HTMLElement;
const scrollBottomBtn = $('#btn-scroll-bottom') as HTMLButtonElement | null;
const scrollBottomCountEl = $('#scroll-bottom-count') as HTMLElement | null;

// ---------- state ----------
let currentSessionId = '';
/** T2-1: role applied to the CURRENT session only (mirrors session `agentId`).
 *  New sessions start with no role; enabling is an explicit per-session action. */
let activeRoleId = '';
let busy = false;
/** Mirror of the VISIBLE session's serial-chain state. The source of truth is
 *  `outbox` (per-session); syncSchedulerMirrors() keeps this in step so the
 *  existing UI predicates can stay simple. */
let running = false;
let stopRequested = false;
// Mirror of the core "Context Window → Intent Recognition" / "Intent Rollback"
// toggles (`contextWindow.intentRecognition` default ON,
// `contextWindow.intentRollback` default OFF). Fetched from the config via IPC at
// boot and refreshed when the full config Web UI closes.
let intentRecognitionEnabled = true;
// Destructive: a mid-turn follow-up also discards what the interrupted turn
// produced. Off by default; while off the rollback entry point is not rendered.
let intentRollbackEnabled = false;
// Set by a live core turn of the visible session (turn_start) and cleared on
// its session_end: mirrors the core's session span so a turn that started
// OUTSIDE the renderer's serial chain (a post-reload in-flight turn, a model
// probe, a bg-job wake turn) still keeps the running indicator lit.
let activeTurnLive = false;
// Mirror of the VISIBLE session's parked head (a 'Agent is busy' reject).
let drainHold = false;
// Tracks which subsystem last wrote #input-status, so the queue readout can
// clear its own stale text without clobbering the jobs readout (and vice versa).
let queueStatusShown = false;
let jobsStatusShown = false;
// When frozen, auto-scroll is suppressed so the user can review earlier context
// while a turn is still streaming. New content keeps rendering normally below;
// only the viewport stays put (safe — no DOM/state is deferred). The lock is
// session-scoped: it persists across turns/messages until the user unfreezes,
// and resets when switching to another session (see resetViewState).
let frozen = false;
// Stick-to-bottom: auto-scroll only when the user is near the bottom.
let stickToBottom = true;
let unseenBottomCount = 0;
// Visual/perf mode (persisted via desktop settings).
let reduceEffects = false;
let reduceEffectsMql: MediaQueryList | null = null;
// Prompts accepted by the composer but not yet persisted, keyed by session.
// Replaces the old single `pendingQueue: string[]`, which leaked prompts across
// tabs and vanished on tab switch.
const outbox = new PendingOutbox();
let attachments: string[] = [];
let providers: ProviderInfo[] = [];
let status: StatusInfo = { cwd: '', busy: false, provider: '', model: '' };

// Open multi-session tabs (each backed by a per-session worker process).
const tabs = new Map<string, TabInfo>();
let activeTabId = '';
// Session id → display name cache for tab chips (kept in sync with sidebar).
const tabNames = new Map<string, string>();

// 0-based sequence over the session's *displayable* user messages (worker
// blocks are skipped). Diagnostic only now: transcript edits (withdraw /
// regenerate) anchor on the persisted row id, never on this positional index,
// because DB-only user rows (wake prompts / injected steer follow-ups) shift it.
let userMessageSeq = 0;

// Per-provider model list cache (filled from the provider API on demand).
// Refreshed after MODEL_LIST_TTL_MS so provider-side additions/deprecations are
// picked up instead of being frozen for the whole app lifetime.
const MODEL_LIST_TTL_MS = 10 * 60 * 1000;
interface ModelsCacheEntry {
  list: string[];
  ts: number;
  ok: boolean;
  error?: string;
  separatorIndex?: number;
}
const modelsCache = new Map<string, ModelsCacheEntry>();
// Per-provider blacklist of model ids confirmed unavailable at call time
// (403, Model is unavailable, etc.). Survives TTL cache refreshes so the dead
// id is never re-added to the dropdown until the user explicitly re-selects it.
// Persisted to localStorage so the blacklist survives renderer restarts
// (e.g. window minimize → taskbar restore).
// Value = lastProbe epoch (0 = never probed).
const BLACKLIST_PROBE_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 h
const modelBlacklist = new Map<string, Map<string, number>>();
function epochToIso(ms: number): string {
  return new Date(ms).toLocaleString('sv-SE');
}
function isoToEpoch(s: string): number {
  const d = new Date(s);
  return isNaN(d.getTime()) ? 0 : d.getTime();
}
(async function restoreBlacklist() {
  try {
    const obj = await window.nexusDesktop.blacklistRead();
    for (const [k, v] of Object.entries(obj)) {
      const inner = new Map<string, number>();
      for (const [id, iso] of Object.entries(v)) inner.set(id, isoToEpoch(iso));
      modelBlacklist.set(k, inner);
    }
  } catch {}
})();
async function persistBlacklist(): Promise<void> {
  try {
    const obj: Record<string, Record<string, string>> = {};
    for (const [k, v] of modelBlacklist) {
      const inner: Record<string, string> = {};
      for (const [id, ts] of v) inner[id] = epochToIso(ts);
      obj[k] = inner;
    }
    await window.nexusDesktop.blacklistWrite(obj);
  } catch {}
}

// --- Periodic blacklist probe ---
// Each day, probe one stale blacklisted model with a minimal chat call.
// If it succeeds → remove from blacklist; otherwise update lastProbe timestamp.
//
// The probe temporarily switches the model, so EVERY call in it must be scoped
// to the same session id. An unscoped switchModel lands on the global worker and
// persists straight into ~/.nexus/config.json — which both clobbers the user's
// saved default and leaves a dead model in the shared config for every future
// session worker to boot from. The probe chat must also carry that same id, or it
// exercises a different process's provider object than the one just configured.
let probeTimer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval> | undefined;
let probeInFlight = false;
function probeBlacklistedModels(): void {
  if (probeInFlight) return;
  const now = Date.now();
  const activeProvider = status.provider;
  const bl = modelBlacklist.get(activeProvider);
  if (!bl || bl.size === 0) return;
  let oldest: { modelId: string; ts: number } | null = null;
  for (const [id, ts] of bl) {
    if (now - ts >= BLACKLIST_PROBE_INTERVAL_MS && (!oldest || ts < oldest.ts)) {
      oldest = { modelId: id, ts };
    }
  }
  if (!oldest) return;
  const { modelId } = oldest;
  // Pin the scope up front: a tab switch mid-probe must not redirect the restore
  // to a different worker than the one that was switched away from.
  const sid = currentSessionId || undefined;
  const savedModel = status.model;
  probeInFlight = true;
  void (async () => {
    try {
      await window.nexusDesktop.switchModel(modelId, { sessionId: sid });
      await window.nexusDesktop.chat('hi', { sessionId: sid });
      if (bl.has(modelId)) {
        bl.delete(modelId);
        if (bl.size === 0) modelBlacklist.delete(activeProvider);
        void persistBlacklist();
      }
    } catch {
      if (bl.has(modelId)) {
        bl.set(modelId, Date.now());
        void persistBlacklist();
      }
    } finally {
      // Restore unconditionally. Gating on the renderer's `status.model` was a
      // no-op: switchModel() never writes back to `status`, so the comparison
      // always matched and the dead model stayed live (and persisted) forever.
      if (savedModel && savedModel !== modelId) {
        try {
          await window.nexusDesktop.switchModel(savedModel, { sessionId: sid });
          status = await window.nexusDesktop.getStatus({ sessionId: sid });
          refreshModelSelect();
        } catch {}
      }
      probeInFlight = false;
    }
  })();
}
function scheduleBlacklistProbe(): void {
  // Deferred, not immediate: restoreBlacklist() (async, from disk) and boot's
  // refreshModelSelect() must land before the first probe reads the cache,
  // otherwise a just-persisted blacklist is invisible and the probe is skipped.
  probeTimer = setTimeout(() => {
    probeBlacklistedModels();
    probeTimer = setInterval(probeBlacklistedModels, BLACKLIST_PROBE_INTERVAL_MS);
  }, BLACKLIST_PROBE_INTERVAL_MS);
}

// Auto-remediation bookkeeping: (session, provider, model) triples already
// handled. Keyed by ALL THREE — not just the session — so that a mismatch which
// is permanent by nature (a model the provider's /models list does not expose,
// e.g. a gateway-only or hand-entered id) is remediated exactly once instead of
// on every tab switch, every /models refetch and every app restart. The entry is
// dropped again as soon as the user explicitly picks a provider/model, so a
// deliberate choice always gets a fresh evaluation.
const modelFallbacked = new RemediationLedger();
function clearFallbackGuard(sessionId: string): void {
  modelFallbacked.rearmSession(sessionId);
}

// Session sidebar pagination: 20 most recent non-ACP sessions per page.
const SESSION_PAGE_SIZE = 20;
let sessionPage = 0;
let sessionTotal = 0;

// Task lifecycle state (task_graph / task_started / task_completed / task_failed events)
interface TaskItem {
  id: string;
  description: string;
  role: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  error?: string;
}
const tasks = new Map<string, TaskItem>();

// ---------- sub-agent run registry ----------
/**
 * The run registry is keyed per RUN, not per session: one session can host a
 * DAG, a standalone spawn and a fan-out batch at the same time. `kind` (see
 * SubAgentRunKind in sidebar/types.ts) is what the Sub-Agents page groups by:
 * the three are genuinely different things, so they get their own sections.
 */
interface SubAgentRun {
  /** Registry key (see the runKey* helpers): unique per RUN, not per session —
   *  one session can host several graphs, a graph, and a fan-out batch at once. */
  key: string;
  kind: SubAgentRunKind;
  /** Owning session — scopes the run to a workspace tab. */
  sessionId: string;
  /** Core task-graph id (dag runs only). */
  graphId?: string;
  prompt: string;
  startTime: number;
  /** Last time any activity touched this run (start/progress/end/error). */
  lastActivityAt: number;
  /** DAG topological order of task ids, captured verbatim from the task_graph
   *  event. The panel renders these in this order — re-sorting by status would
   *  destroy the dependency chain the graph encodes. */
  taskOrder?: string[];
  tasks: Map<string, { description?: string; status: string; output?: string; error?: string; durationMs?: number; updatedAt?: number }>;
  /** Fan-out dock state (kind === 'fanout' only). `ended` once fanout_end or
   *  fanout_error lands; `collapsed` folds the dock into its pill. */
  ended?: boolean;
  endError?: string;
  collapsed?: boolean;
}
const subAgentRuns = new Map<string, SubAgentRun>();

/** The core task graph currently reporting for a session. Bare task_* events
 *  carry no graphId, so this is what files them under the right DAG run (and
 *  routes them to `standalone` when the session has no graph at all). */
const sessionGraphId = new Map<string, string>();

const fanoutRunKey = (sessionId: string): string => `fanout:${sessionId}`;
const dagRunKey = (graphId: string): string => `dag:${graphId}`;
const standaloneRunKey = (sessionId: string): string => `standalone:${sessionId}`;

// Session ids with a fan-out batch STILL EXECUTING. Distinct from
// `subAgentRuns` (which keeps the completed run for the progress card
// until the user closes it): the running indicator must stay lit while a batch
// is genuinely in flight, so the intermediate session_end events that each
// sub-task's agent.chat() emits must NOT clear busy until fanout_end lands.
const fanoutBatches = new Set<string>();
/** The fixed bottom-right fan-out dock (body-level, never inside #messages). */
let fanoutDockEl: HTMLElement | null = null;

// ---------- background job running hold ----------
/** Non-terminal core bg_ jobs indexed by owning session (job id → session id,
 *  '' when unknown). Waiting on a bg_ job is a RUNNING state: the turn has
 *  ended but the session's work is still in flight, so the input area must
 *  keep a running readout instead of dropping to the idle send-available look
 *  that reads as "the conversation died". */
const activeBgJobSessions = new Map<string, string>();

/** Per-tab live-turn flag: sessions whose core turn started (turn_start) and
 *  has not settled yet (a non-fan-out session_end, or the fan-out's terminal).
 *  Kept SEPARATE from `tab.busy` (one bool) so a background tab's job terminal
 *  event may release the chip only when NO live turn holds it — a jobs-only
 *  hold must never look like a live turn, and a live turn must never be
 *  dropped by the last job finishing. */
const tabTurnLive = new Set<string>();

const CORE_TERMINAL_JOB_STATUSES = new Set(['succeeded', 'failed', 'timeout', 'killed', 'lost']);

/** Non-terminal bg_ jobs owned by `sessionId`; '' counts every job (no view). */
function activeBgJobCount(sessionId: string): number {
  if (!sessionId) return activeBgJobSessions.size;
  let n = 0;
  for (const s of activeBgJobSessions.values()) if (s === sessionId) n++;
  return n;
}

/** Full chip predicate: a session HOLDS its tab's busy indicator while a live
 *  turn, an in-flight fan-out batch, OR non-terminal background jobs exist.
 *  Every event touching any holder recomputes this; the chip moves only when
 *  a holder actually gained or lost. */
function tabHoldsBusy(sessionId: string): boolean {
  return tabTurnLive.has(sessionId) || fanoutBatches.has(sessionId) || activeBgJobCount(sessionId) > 0;
}

/** Busy predicate used by bulk tab closes: a running worker must never be
 *  hard-stopped by a sweep. The chip's mirrored flag is OR-ed in so a tab that
 *  arrived pre-lit (restored session) is protected even before its first event. */
function isTabBusy(sessionId: string): boolean {
  return tabHoldsBusy(sessionId) || tabs.get(sessionId)?.busy === true;
}

/** Recompute a tab's chip from the holder predicate; re-render only when the
 *  boolean actually flips (job progress events are frequent). */
function syncTabBusy(sessionId: string): void {
  const tab = tabs.get(sessionId);
  if (!tab) return;
  const now = tabHoldsBusy(sessionId);
  if (tab.busy === now) return;
  tab.busy = now;
  renderTabBar();
}

/** Write the "N background jobs running" readout into #input-status. */
function paintJobsStatusLine(n: number): void {
  inputStatus.textContent = t('jobsRunning', { n });
  inputStatus.classList.add('running');
  inputStatus.classList.remove('stopping');
  inputStatus.classList.remove('stopped');
  jobsStatusShown = true;
  queueStatusShown = false;
}

/** Enter the jobs-only hold: the running indicator stays lit and the send
 *  button stays gated, but the stop button is hidden — with no live turn,
 *  abort() has nothing to interrupt. A just-completed stop keeps its
 *  confirmation for one settle before the jobs readout takes over. */
function paintJobsWaitState(n: number): void {
  busy = true;
  busyIndicator.classList.remove('hidden');
  stopBtn.classList.add('hidden');
  (stopBtn as HTMLButtonElement).disabled = false;
  updateSendButtonVisibility();
  updateRollbackButtonVisibility();
  // We entered the jobs-only hold from a RUNNING state, so the transcript
  // edit buttons were disabled by setBusy(true). ownsWork() is FALSE here,
  // so undo/regenerate are allowed again — re-enable to match.
  document.querySelectorAll('.regen-btn').forEach((b) => {
    (b as HTMLButtonElement).disabled = false;
  });
  if (stopRequested) {
    inputStatus.textContent = t('stopped');
    inputStatus.classList.add('stopped');
    inputStatus.classList.remove('running');
    stopRequested = false;
    jobsStatusShown = false;
    queueStatusShown = false;
  } else {
    paintJobsStatusLine(n);
  }
}

/** Settle the running indicator after any work-completion event: stay lit
 *  while the renderer still owns work (serial chain, parked head, queued
 *  follow-ups, an in-flight fan-out batch, a live core turn) or the session
 *  still has non-terminal background jobs; only then release to fully idle.
 *  This is THE release point — no other path clears busy directly. */
function settleBusy(): void {
  const sid = currentSessionId;
  if (
    outbox.isRunning(sid) ||
    outbox.isDrainHold(sid) ||
    activeTurnLive ||
    outbox.hasPending(sid) ||
    fanoutBatches.has(sid)
  ) {
    setBusy(true);
    const n = activeBgJobCount(sid);
    if (n > 0) paintJobsStatusLine(n);
    refreshQueuedStatus();
    return;
  }
  const n = activeBgJobCount(sid);
  if (n > 0) {
    paintJobsWaitState(n);
    return;
  }
  setBusy(false);
}

/** Idempotently fold a bg job event into the active index + the running hold
 *  (status line / tab chip). */
function trackBgJobForStatusLine(event: AgentEvent): void {
  if (event.type !== 'bg_job_event') return;
  const job = event.job;
  const id = job?.id;
  if (!id) return;
  const terminal = event.kind === 'completed' && CORE_TERMINAL_JOB_STATUSES.has(String(job?.status));
  if (terminal) activeBgJobSessions.delete(id);
  else activeBgJobSessions.set(id, job?.sessionId ?? '');
  const sid = job?.sessionId ?? '';
  if (sid === currentSessionId) {
    // The active input area must reflect the new job count immediately.
    settleBusy();
    // ...and its own chip from the same holders.
    syncTabBusy(sid);
    return;
  }
  // A background tab's chip: a terminal job event may be the ONLY release
  // chance for a jobs-only hold (the owning session_end already fired), so
  // recompute the full predicate — a live turn or fan-out batch keeps the chip
  // lit even as the last job finishes.
  syncTabBusy(sid);
}

/** Terminal bg-job toast (active-tab path; inactive tabs toast from applyTabEvent). */
function toastBgJobTerminal(
  title: string,
  status: string,
  error?: string,
  kind?: 'completed' | 'stalled',
): void {
  if (kind === 'stalled') {
    showToast(t('bgJobStalled', { label: title }), 'warning', 8000);
    return;
  }
  const ok = status === 'succeeded';
  const msg = error && !ok ? `${title}: ${error}` : t('bgJobDone', { title, status });
  showToast(msg, ok ? 'success' : 'error', 5000);
}

// Finished sub-agent runs are recycled automatically: either TTL-swept once
// they've sat complete for RUN_SESSION_TTL_MS, or hard-capped so the map
// can never grow unbounded. In-flight fan-out batches are never evicted.
const RUN_SESSION_TTL_MS = 10 * 60 * 1000;
/** Standalone runs (a single spawn_subagent call) are short-lived by nature —
 *  clean them up faster once they finish so retries don't leave ghost cards. */
const STANDALONE_COMPLETE_TTL_MS = 2 * 60 * 1000;
const RUN_SESSION_MAX = 20;
/** A run with NO activity at all for this long is treated as hung and
 *  force-cancelled so stuck running cards + busy indicators close the loop. */
const RUN_STUCK_TTL_MS = 30 * 60 * 1000;
/** A single sub-task that stays non-terminal with no progress of its own for
 *  this long is force-closed individually (the run sweep above only catches a
 *  WHOLE run going silent; a lone stuck task inside an otherwise busy run
 *  must still close its loop). */
const RUN_TASK_STUCK_TTL_MS = 15 * 60 * 1000;
const TERMINAL_TASK_STATUS = new Set(['succeeded', 'failed', 'timeout', 'cancelled']);

function isTerminalTask(t: { status: string }): boolean {
  return TERMINAL_TASK_STATUS.has(t.status);
}

/** True while this run's fan-out batch is still executing in the worker. */
function isLiveFanout(run: SubAgentRun): boolean {
  return run.kind === 'fanout' && fanoutBatches.has(run.sessionId);
}

function pruneSubAgentRuns(ttlMs: number = RUN_SESSION_TTL_MS): number {
  const now = Date.now();
  let removed = 0;
  for (const [key, run] of subAgentRuns) {
    const done = run.tasks.size > 0 && [...run.tasks.values()].every(isTerminalTask);
    // Standalone runs finish fast and get retried with fresh taskIds — prune
    // them sooner so a successful retry doesn't leave the old failed card behind.
    const effectiveTtl = run.kind === 'standalone' && done ? STANDALONE_COMPLETE_TTL_MS : ttlMs;
    if (done && !isLiveFanout(run) && now - run.startTime >= effectiveTtl) {
      subAgentRuns.delete(key);
      removed++;
    }
  }
  if (subAgentRuns.size > RUN_SESSION_MAX) {
    const newestFirst = [...subAgentRuns].sort((a, b) => (b[1].startTime ?? 0) - (a[1].startTime ?? 0));
    for (const [key, run] of newestFirst) {
      if (subAgentRuns.size <= RUN_SESSION_MAX) break;
      // Never evict a live batch: an in-flight core sub-agent run (mirrored here
      // without a fanoutBatches marker) would lose its task state mid-run —
      // the stuck sweep closes those first, then they become evictable.
      if (isLiveFanout(run) || [...run.tasks.values()].some((t) => !isTerminalTask(t))) continue;
      subAgentRuns.delete(key);
      removed++;
    }
  }
  return removed;
}

/** Refresh the activity heartbeat of the session's fan-out run (serializes to
 *  nothing when the run is unknown, so it is safe from any event stream). */
function touchFanoutRun(sessionId: string): void {
  const run = subAgentRuns.get(fanoutRunKey(sessionId));
  if (run) run.lastActivityAt = Date.now();
}

/** Apply a per-task progress sample to the session's fan-out run so the
 * sub-agent cards flip queued→running→succeeded live instead of at fanout_end. */
function handleFanoutTaskProgress(sessionId: string, taskId: string, status: string): void {
  touchFanoutRun(sessionId);
  const run = subAgentRuns.get(fanoutRunKey(sessionId));
  if (!run) return;
  const task = run.tasks.get(taskId);
  if (task && status) {
    task.status = status;
    // Refresh the PER-TASK liveness heartbeat: the per-task force-close sweep
    // keys off this so a genuinely progressing task never gets auto-closed.
    task.updatedAt = Date.now();
  }
  if (sessionId === currentSessionId) renderFanoutDock();
}

/**
 * Persist the renderer's force-closed task statuses back into the session's
 * `fanoutExecution` metadata. Without this, a stale run whose metadata still
 * claims non-terminal tasks (worker crashed / app closed mid-batch) is
 * re-created from scratch every time the session is reopened — the zombie batch
 * keeps resurrecting no matter how often the in-memory sweep deletes it.
 * Best-effort: any read/write error is swallowed.
 */
async function reconcileStaleFanoutMetadata(sessionId: string): Promise<void> {
  try {
    const meta = ((await window.nexusDesktop.getSessionMetadata(sessionId)) ?? {}) as Record<string, unknown>;
    const fanoutState = meta.fanoutExecution as { tasks?: Array<{ id: string; status: string }> } | undefined;
    if (!fanoutState?.tasks) return;
    const run = subAgentRuns.get(fanoutRunKey(sessionId));
    if (!run) return;

    let changed = false;
    const tasks = fanoutState.tasks.map((t) => {
      // A persisted task that the renderer has since force-closed to a
      // terminal status (timeout/succeeded/failed/cancelled) is a straggler of
      // a dead run — reconcile the metadata so the next restore is a closed one.
      if (TERMINAL_TASK_STATUS.has(t.status)) return t;
      const live = run.tasks.get(t.id);
      if (live && TERMINAL_TASK_STATUS.has(live.status)) {
        changed = true;
        return { ...t, status: live.status, error: live.error };
      }
      return t;
    });
    if (!changed) return;
    await window.nexusDesktop.setSessionMetadata(sessionId, {
      ...meta,
      fanoutExecution: { ...fanoutState, tasks },
    });
  } catch {
    // Metadata reconciliation is best-effort; the in-memory panel is already closed.
  }
}

/**
 * Force-close stale sub-agent runs so the Sub-Agents task graph never leaves a
 * "running" state unclosed:
 *
 *   1. Per-task: any non-terminal sub-task with no progress of its own for
 *      RUN_TASK_STUCK_TTL_MS is force-closed (`timeout`) individually.
 *   2. Whole-run: a run with no activity at all for
 *      `stuckTtlMs` (worker crash, abandoned request, restored stale metadata)
 *      is force-cancelled: delete the run + its in-flight marker, unstick
 *      busy, and — when the stuck fan-out batch is the ACTIVE session —
 *      surface a visible closure on its transcript card.
 *
 * Reconciles the persisted metadata for any affected session so a stale run
 * cannot resurrect on the next session restore. Returns runs recycled.
 */
function sweepStuckSubAgentRuns(stuckTtlMs: number = RUN_STUCK_TTL_MS): number {
  const now = Date.now();
  const stuck: string[] = [];
  const closed: Array<{ runKey: string; sessionId: string; taskId: string; status: string }> = [];

  for (const [key, run] of subAgentRuns) {
    // 1. Per-task force-close: a non-terminal task without liveness for
    //    RUN_TASK_STUCK_TTL_MS is closed even when sibling tasks keep the
    //    run heartbeat alive.
    for (const [taskId, task] of run.tasks) {
      if (isTerminalTask(task)) continue;
      const lastProgress = task.updatedAt ?? run.startTime;
      if (now - lastProgress < RUN_TASK_STUCK_TTL_MS) continue;
      task.status = 'timeout';
      task.error = getUiLang() === 'zh-CN' ? '超过时限无进展，已强制闭环' : 'Force-closed: no progress within the time limit';
      task.durationMs = now - lastProgress;
      task.updatedAt = now;
      closed.push({ runKey: key, sessionId: run.sessionId, taskId, status: task.status });
    }

    // 2. Whole-run force-close (coarser backstop): NO activity at all.
    const lastActivity = run.lastActivityAt ?? run.startTime;
    if (now - lastActivity < stuckTtlMs) continue;
    const incomplete = [...run.tasks.values()].some((t) => !isTerminalTask(t));
    if (incomplete || isLiveFanout(run)) stuck.push(key);
  }

  // Surface per-task closures: a fully-closed run releases its in-flight
  // marker and — when it is an active-session fan-out batch — rebuilds the
  // transcript card with the final (closed) state, exactly like a normal
  // fanout_end.
  if (closed.length > 0) {
    const byRun = new Map<string, typeof closed>();
    for (const c of closed) {
      const arr = byRun.get(c.runKey) ?? [];
      arr.push(c);
      byRun.set(c.runKey, arr);
    }
    for (const [key, closedTasks] of byRun) {
      const run = subAgentRuns.get(key);
      if (run && [...run.tasks.values()].every(isTerminalTask)) {
        if (run.kind === 'fanout') {
          fanoutBatches.delete(run.sessionId);
          tabTurnLive.delete(run.sessionId);
          if (run.sessionId === currentSessionId) {
            handleFanoutEnd(run.sessionId, [...run.tasks].map(([taskId, t]) => ({
              taskId,
              status: t.status as SubTaskStatus,
              output: t.output ?? '',
              durationMs: t.durationMs ?? 0,
              error: t.error,
              tokenUsage: { prompt: 0, completion: 0 },
            })));
          }
          // A background session's batch just closed: recompute its chip from
          // the remaining holders (jobs may still hold it).
          syncTabBusy(run.sessionId);
        }
        void reconcileStaleFanoutMetadata(run.sessionId);
      }
      for (const c of closedTasks) {
        notifySidebarSubscribers({ type: 'subagent_task_progress', taskId: c.taskId, status: c.status });
      }
    }
  }

  if (stuck.length === 0 && closed.length === 0) return 0;

  for (const key of stuck) {
    const run = subAgentRuns.get(key);
    if (!run) continue;
    if (run.kind === 'fanout') {
      fanoutBatches.delete(run.sessionId);
      tabTurnLive.delete(run.sessionId);
      // The dock only paints the active tab, so a background stuck batch just
      // gets its error closure recorded and is dropped below.
      if (run.sessionId === currentSessionId) {
        handleFanoutError(run.sessionId, getUiLang() === 'zh-CN' ? '长时间无进展，已自动取消' : 'No progress for a long time — auto-cancelled');
      }
      // Recompute the chip from the remaining holders (background jobs may
      // still hold it even though the batch was auto-cancelled).
      syncTabBusy(run.sessionId);
    }
    subAgentRuns.delete(key);
    void reconcileStaleFanoutMetadata(run.sessionId);
  }
  // Settle through the scheduler instead of forcing idle: a parked head, a
  // queued follow-up, or the session's background jobs keep the hold lit.
  drain();
  renderTabBar();
  notifyActiveSessionChanged(currentSessionId);
  return stuck.length;
}

// per-turn DOM handles
let curAssistant: { bubble: HTMLElement; stream: HTMLElement; buffer: string; cleaned: boolean } | null = null;
let curThinking: { content: HTMLElement; buffer: string; cleaned: boolean } | null = null;
interface SlashCardRec {
  card: HTMLElement;
  body: HTMLElement;
  chevron: HTMLElement;
}
let curSlash: SlashCardRec | null = null;
// Anchor (DB message id) of the turn's slash input; used to fold a finished
// live card into slashLogCache so it survives later re-renders.
let curSlashAnchorId: number | undefined;
interface ToolCardRec {
  card: HTMLElement;
  resultEl: HTMLElement | null;
  resultText: string;
  /** args recorded at tool_call_start so tool_result can detect previewable paths. */
  args?: unknown;
}
const toolCards = new Map<number, ToolCardRec>();

/** Slash-log entries for the active session, re-inserted after every history
 *  re-render (resume / load-earlier) so collapsible cards track their anchor. */
let slashLog: SlashLogEntry[] = [];

// Each session's slash log is fetched from disk exactly once per app run
// ("first restore"), then served from memory. Re-renders, tab switches and
// worker restarts reuse the cache instead of re-reading the file and re-flowing
// every card — that constant re-positioning is what made slash cards jump
// between the top and the tail of the transcript.
const slashLogCache = new Map<string, SlashLogEntry[]>();
const slashLogFetched = new Set<string>();

// ---------- history windowing + cache ----------
// History is fetched in windows so a long session never renders every message
// at once. `msgItems` holds the loaded rows (oldest→newest), `msgOffset` is
// their global start index, and `msgUserBefore` is the count of user-role rows
// before msgItems[0] — the renderer uses it to rebuild the global regenerate()
// user index regardless of how much history has been loaded.
const MSG_WINDOW = 40;
/** Page size used when loading a session's entire history (DB caps one read
 *  at 500 rows, so "load all" walks the DB in pages and renders once). */
const HISTORY_PAGE = 500;
let msgItems: StoredMsg[] = [];
let msgOffset = 0;
let msgTotal = 0;
let msgUserBefore = 0;
let msgWindowStart = 0;
/** Sessions whose full history was explicitly loaded (right-click on the
 *  "load earlier" control). Switching worker tabs keeps them fully expanded;
 *  closing the tab or restarting the app forgets the marker. */
const fullyLoadedSessions = new Set<string>();
/** Guards the (potentially multi-page) full-history load against re-entry. */
let loadingAllHistory = false;

// ---------- Accessibility & UX utilities ----------

/** Trap focus within a modal dialog for keyboard navigation */
function trapFocus(modal: HTMLElement): void {
  const focusableElements = modal.querySelectorAll<HTMLElement>(
    'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
  );
  const firstFocusable = focusableElements[0];
  const lastFocusable = focusableElements[focusableElements.length - 1];

  modal.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;

    if (e.shiftKey) {
      if (document.activeElement === firstFocusable) {
        lastFocusable?.focus();
        e.preventDefault();
      }
    } else {
      if (document.activeElement === lastFocusable) {
        firstFocusable?.focus();
        e.preventDefault();
      }
    }
  });

  firstFocusable?.focus();
}

/** Create a skeleton loader element */
function createSkeleton(type: 'text' | 'session' | 'avatar' = 'text'): HTMLElement {
  const el = document.createElement('div');
  el.className = type === 'session' ? 'session-skeleton' : `skeleton skeleton-${type}`;
  el.setAttribute('aria-hidden', 'true');
  if (type === 'session') {
    el.innerHTML = '<div class="skeleton skeleton-line"></div><div class="skeleton skeleton-line"></div>';
  }
  return el;
}

/** Add skip link for background animation */
function addSkipLink(): void {
  const skipLink = document.createElement('a');
  skipLink.href = '#input';
  skipLink.className = 'skip-link';
  skipLink.textContent = '跳转到输入框';
  skipLink.setAttribute('data-i18n', 'skipToInput');
  document.body.insertBefore(skipLink, document.body.firstChild);
}

/** Show onboarding overlay for first-time users */
const ONBOARDING_KEY = 'nexus.onboarding.completed';
function showOnboarding(): void {
  const completed = localStorage.getItem(ONBOARDING_KEY);
  if (completed) return;

  const overlay = document.createElement('div');
  overlay.className = 'overlay onboarding-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-label', '新手引导');

  const modal = document.createElement('div');
  modal.className = 'modal onboarding-modal';

  const steps = [
    { icon: '💬', title: '开始对话', desc: '在下方输入框输入消息，按 Enter 发送' },
    { icon: '📁', title: '打开项目', desc: '点击左上角「打开项目」选择工作目录' },
    { icon: '⚙️', title: '配置模型', desc: '点击右上角「设置」配置 AI 模型和 API Key' },
    { icon: '🔑', title: '权限控制', desc: '工具执行前会请求权限，可选择「始终允许」' },
  ];

  let currentStep = 0;

  const renderStep = () => {
    modal.innerHTML = '';
    const step = steps[currentStep];

    const icon = document.createElement('div');
    icon.className = 'onboarding-icon';
    icon.textContent = step.icon;

    const title = document.createElement('h3');
    title.textContent = step.title;

    const desc = document.createElement('p');
    desc.textContent = step.desc;

    const progress = document.createElement('div');
    progress.className = 'onboarding-progress';
    progress.textContent = `${currentStep + 1} / ${steps.length}`;

    const actions = document.createElement('div');
    actions.className = 'modal-actions';

    if (currentStep > 0) {
      const prevBtn = document.createElement('button');
      prevBtn.className = 'btn ghost';
      prevBtn.textContent = '上一步';
      prevBtn.addEventListener('click', () => { currentStep--; renderStep(); });
      actions.appendChild(prevBtn);
    }

    if (currentStep < steps.length - 1) {
      const nextBtn = document.createElement('button');
      nextBtn.className = 'btn primary';
      nextBtn.textContent = '下一步';
      nextBtn.addEventListener('click', () => { currentStep++; renderStep(); });
      actions.appendChild(nextBtn);
    } else {
      const finishBtn = document.createElement('button');
      finishBtn.className = 'btn primary';
      finishBtn.textContent = '开始使用';
      finishBtn.addEventListener('click', () => { overlay.remove(); localStorage.setItem(ONBOARDING_KEY, 'true'); });
      actions.appendChild(finishBtn);
    }

    const skipBtn = document.createElement('button');
    skipBtn.className = 'btn ghost';
    skipBtn.textContent = '跳过引导';
    skipBtn.addEventListener('click', () => { overlay.remove(); localStorage.setItem(ONBOARDING_KEY, 'true'); });

    modal.appendChild(icon);
    modal.appendChild(title);
    modal.appendChild(desc);
    modal.appendChild(progress);
    modal.appendChild(actions);
    modal.appendChild(skipBtn);
  };

  renderStep();
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  positionOverlayToRenderArea(overlay);
  trapFocus(modal);
}

// ---------- i18n ---------- (moved to i18n.ts; see imports above)

// ---------- theme ----------
const THEME_KEY = 'nexus.theme';
type ThemeName =
  | 'system'
  | 'dark'
  | 'warm'
  | 'hearth'
  | 'matcha'
  | 'cream'
  | 'light'
  | 'cartoon'
  | 'tech';

const VALID_THEMES: ThemeName[] = [
  'system',
  'dark',
  'warm',
  'hearth',
  'matcha',
  'cream',
  'light',
  'cartoon',
  'tech',
];

/** Retired theme ids that should land on their replacement, not on the default. */
const LEGACY_THEMES: Record<string, ThemeName> = { daybreak: 'hearth' };

/** Resolve the effective CSS theme name from a saved preference. */
function resolveTheme(
  preference: ThemeName,
): 'dark' | 'warm' | 'hearth' | 'matcha' | 'cream' | 'light' | 'cartoon' | 'tech' {
  if (preference !== 'system') return preference;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

let _themeSwitchRaf = 0;
function finishThemeSwitch(): void {
  _themeSwitchRaf = 0;
  document.documentElement.classList.remove('theme-switching');
}
function scheduleThemeSwitchEnd(): void {
  if (_themeSwitchRaf) cancelAnimationFrame(_themeSwitchRaf);
  // Two rAFs: first queues after style calc, second runs after the switch paint.
  _themeSwitchRaf = requestAnimationFrame(() => {
    _themeSwitchRaf = requestAnimationFrame(finishThemeSwitch);
  });
}
function applyTheme(theme: ThemeName): void {
  const effective = resolveTheme(theme);
  const root = document.documentElement;
  const prev = root.dataset.theme;
  themeSelect.value = theme;
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {}
  syncSystemThemeListener(theme);
  if (prev === effective) {
    // Still ensure no stale switching class.
    root.classList.remove('theme-switching');
    return;
  }
  // Suppress transitions/expensive paints during the variable swap to avoid jank.
  root.classList.add('theme-switching');
  root.dataset.theme = effective;
  scheduleThemeSwitchEnd();
}

function loadTheme(): ThemeName {
  let theme: ThemeName = 'dark';
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved && VALID_THEMES.includes(saved as ThemeName)) {
      theme = saved as ThemeName;
    } else if (saved && LEGACY_THEMES[saved]) {
      theme = LEGACY_THEMES[saved];
    }
  } catch {}
  applyTheme(theme);
  return theme;
}

/** Listen / unlisten to OS dark-mode changes when theme is "system". */
let systemMql: MediaQueryList | null = null;
let systemMqlHandler: (() => void) | null = null;

function syncSystemThemeListener(theme: ThemeName): void {
  if (theme === 'system') {
    if (systemMql) return; // already listening
    systemMql = window.matchMedia('(prefers-color-scheme: dark)');
    systemMqlHandler = () => {
      const root = document.documentElement;
      const next = resolveTheme('system');
      if (root.dataset.theme === next) return;
      root.classList.add('theme-switching');
      root.dataset.theme = next;
      scheduleThemeSwitchEnd();
    };
    systemMql.addEventListener('change', systemMqlHandler);
  } else if (systemMql && systemMqlHandler) {
    systemMql.removeEventListener('change', systemMqlHandler);
    systemMql = null;
    systemMqlHandler = null;
  }
}

const savedTheme = loadTheme();
themeSelect.addEventListener('change', () => {
  const val = themeSelect.value as ThemeName;
  applyTheme(VALID_THEMES.includes(val) ? val : 'dark');
});

// ---------- markdown ---------- (moved to markdown.ts; see imports above)

// ---------- message rendering ----------
// Worker-block detection now uses the shared single-source markers
// (src/shared/constants.ts); the definition here was removed to avoid drift.

/** ON: hide non-essential harness / notify lines. OFF: show the full transcript.
 *  Applied as a CSS class on #messages so toggling never disturbs live streams
 *  or history reloads, and hidden lines reappear immediately when switched off. */
function setNoiseFilter(enabled: boolean, persist = true): void {
  noiseFilterChk.checked = enabled;
  noiseFilterEl.classList.toggle('active', enabled);
  applyNoiseFilter(messagesEl, enabled);
  if (persist) saveNoiseFilter(enabled);
}
setNoiseFilter(loadNoiseFilter(), false);
noiseFilterChk.addEventListener('change', () => setNoiseFilter(noiseFilterChk.checked));

/** Add a system line, optionally tagged as non-essential noise so the switch
 *  can hide it while leaving actionable / safety notices visible. */
function addSystem(text: string, level: 'essential' | 'noise' = 'essential'): void {
  const wrap = document.createElement('div');
  wrap.className = 'msg system';
  if (level === 'noise') markNoise(wrap);
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  wrap.appendChild(bubble);
  messagesEl.appendChild(wrap);
  scrollToBottom();
}

/** System line driven by an agent event: the noise policy lives in
 *  message-filter.ts so event classification stays in one place. */
function addEventSystem(type: AgentEvent['type'], text: string): void {
  addSystem(text, isNoiseEvent(type) ? 'noise' : 'essential');
}

/**
 * Rollback notice. When the core managed to write a backup the line becomes a
 * one-click restore affordance — the whole point of backing up before a
 * destructive delete.
 */
function addRollbackNotice(text: string, backupPath: string | null): void {
  const wrap = document.createElement('div');
  wrap.className = 'msg system';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  if (backupPath) {
    const restore = document.createElement('button');
    restore.className = 'btn tiny';
    restore.textContent = t('rollbackRestore');
    restore.addEventListener('click', () => void restoreRollback(backupPath, restore));
    bubble.appendChild(document.createTextNode(' '));
    bubble.appendChild(restore);
  }
  wrap.appendChild(bubble);
  messagesEl.appendChild(wrap);
  scrollToBottom();
}

async function restoreRollback(backupPath: string, btn: HTMLButtonElement): Promise<void> {
  btn.disabled = true;
  try {
    const res = await window.nexusDesktop.restore(backupPath, {
      sessionId: currentSessionId || undefined,
    });
    if (!res) addSystem(`${t('error')}${t('rollbackRestoreFailed')}`);
    // Success is announced by the core's rollback_restored event, which also
    // drives the transcript resync — do not resync here or we would render the
    // pre-restore rows.
  } catch (err) {
    btn.disabled = false;
    addSystem(`${t('error')}${errText(err)}`);
  }
}

/** "12 min ago" / "3 h ago" for the crash-recovery card. */
function formatRunAge(ageMs: number): string {
  const min = Math.max(1, Math.round(ageMs / 60_000));
  if (min < 60) return getUiLang() === 'zh-CN' ? `${min} 分钟前` : `${min} min ago`;
  return getUiLang() === 'zh-CN'
    ? `${Math.round(min / 60)} 小时前`
    : `${Math.round(min / 60)} h ago`;
}

/**
 * Phase 3 crash recovery card: a persisted run never finished (worker crash or
 * app quit). Progress is already in the transcript, so resuming is one click —
 * never a silent new turn the user did not ask for. Unattended runs are resumed
 * by the worker itself and never reach this path.
 */
function addRunRecoveryNotice(
  sessionId: string,
  event: { origin: string; ageMs: number },
): void {
  const zh = getUiLang() === 'zh-CN';
  const wrap = document.createElement('div');
  wrap.className = 'msg system';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = zh
    ? `↻ 检测到未完成的运行（${event.origin}，${formatRunAge(event.ageMs)}中断）。已完成的工作保留。`
    : `↻ Detected an unfinished run (${event.origin}, interrupted ${formatRunAge(event.ageMs)}). Work so far is kept.`;
  const resume = document.createElement('button');
  resume.className = 'btn tiny';
  resume.textContent = zh ? '继续' : 'Resume';
  resume.addEventListener('click', () => {
    resume.disabled = true;
    discard.disabled = true;
    // Fire-and-forget: the resumed run can take hours; its turn events drive
    // the UI, and a failure is reported as a system line.
    void window.nexusDesktop
      .resumeRun(sessionId)
      .then((res) => {
        if (!res.ok) {
          resume.disabled = false;
          discard.disabled = false;
          addSystem(
            zh
              ? `无法继续该运行：${res.reason ?? 'unknown'}`
              : `Could not resume the run: ${res.reason ?? 'unknown'}`,
          );
        }
      })
      .catch((err) => {
        resume.disabled = false;
        discard.disabled = false;
        addSystem(`${t('error')}${errText(err)}`);
      });
  });
  const discard = document.createElement('button');
  discard.className = 'btn tiny';
  discard.textContent = zh ? '丢弃' : 'Discard';
  discard.addEventListener('click', () => {
    resume.disabled = true;
    discard.disabled = true;
    void window.nexusDesktop.discardRunRecovery(sessionId).catch(() => {});
    addSystem(zh ? '已丢弃未完成的运行记录。' : 'Discarded the interrupted-run record.');
  });
  bubble.appendChild(document.createTextNode(' '));
  bubble.appendChild(resume);
  bubble.appendChild(document.createTextNode(' '));
  bubble.appendChild(discard);
  wrap.appendChild(bubble);
  messagesEl.appendChild(wrap);
  scrollToBottom();
}

/**
 * Re-pull the whole history window after the transcript changed underneath us
 * (rollback / restore). Deliberately NOT an incremental DOM patch: both
 * operations shift `userMessageSeq`, so every regenerate/undo index rendered
 * afterwards must come from a fresh read.
 *
 * Also clears the live-stream pointers — `renderMessageWindow()` detaches their
 * nodes, and a stream still flushing deltas would write into a detached tree.
 */
async function resyncAfterTranscriptChange(): Promise<void> {
  toolCards.clear();
  curAssistant = null;
  curThinking = null;
  _lastStreamRenderLen = 0;
  _lastStreamRenderAt = 0;
  clearStreamRender();
  await syncMsgCache(currentSessionId);
  renderMessageWindow();
  // The rebuilt window only contains persisted rows; prompts still in the
  // outbox (a steer the aborted turn never absorbed, a queued follow-up) have
  // no row yet and must be repainted or they would vanish from the pane.
  renderPendingOutbox(currentSessionId);
  await refreshSessions(currentSessionId);
  await refreshSessionStats();
}

interface AddUserOpts {
  /** Outbox entry id: marks this optimistic bubble as not-yet-persisted. */
  pendingId?: string;
  /** Caption to paint for the restored entry (defaults to `queued`). */
  pendingMode?: PendingMode;
  /** False for outbox bubbles restored after a tab switch (no DB row yet, so
   *  undo/regenerate would have nothing to anchor on). */
  actions?: boolean;
  /** Small caption under the bubble (e.g. the mid-turn follow-up tag). */
  tag?: string;
  /** Harness-synthesized prompt: hidden while the chat noise filter is ON. */
  noise?: boolean;
}

function appendUserActions(wrap: HTMLElement, text: string): void {
  const actions = document.createElement('div');
  actions.className = 'user-actions';
  const undoBtn = document.createElement('button');
  undoBtn.className = 'btn ghost small regen-btn undo-btn';
  undoBtn.textContent = t('undo');
  undoBtn.title = t('undoHint');
  undoBtn.addEventListener('click', () => void undoAt(wrap));
  const regenBtn = document.createElement('button');
  regenBtn.className = 'btn ghost small regen-btn';
  regenBtn.textContent = t('regenerate');
  regenBtn.title = text;
  regenBtn.addEventListener('click', () => void regenerateAt(wrap));
  const copyBtn = makeMsgCopyBtn(text);
  actions.appendChild(undoBtn);
  actions.appendChild(regenBtn);
  actions.appendChild(copyBtn);
  wrap.appendChild(actions);
}

function addUser(text: string, mid?: number, opts?: AddUserOpts): void {
  if (isWorkerBlockText(text)) return;
  const userIndex = userMessageSeq++;
  const wrap = document.createElement('div');
  wrap.className = 'msg user';
  if (opts?.noise) markNoise(wrap);
  wrap.dataset.userIndex = String(userIndex);
  if (mid != null) wrap.dataset.mid = String(mid);
  if (opts?.pendingId) wrap.dataset.pendingId = opts.pendingId;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  linkifyPreviewPaths(bubble); // pasted paths in user messages become clickable previews
  wrap.appendChild(bubble);
  if (opts?.tag) {
    const tag = document.createElement('div');
    tag.className = 'msg-tag';
    tag.textContent = opts.tag;
    wrap.appendChild(tag);
  }
  if (opts?.pendingId) {
    const mode = opts.pendingMode ?? 'queued';
    const status = document.createElement('div');
    status.className = 'msg-status pending';
    status.dataset.pendingMode = mode;
    status.textContent = pendingStatusText(mode);
    wrap.appendChild(status);
    if (mode === 'steer_pending') wrap.classList.add('pending-steer');
  }
  if (opts?.actions !== false) appendUserActions(wrap, text);
  messagesEl.appendChild(wrap);
  stickToBottom = true;
  unseenBottomCount = 0;
  scrollToBottom(true);
}

/** Plain-language status for an outbox bubble. */
function pendingStatusText(mode: PendingMode): string {
  if (mode === 'steer_pending') return t('pendingSteer');
  if (mode === 'dispatching') return t('pendingSending');
  return t('pendingQueued');
}

function pendingBubbleEl(pendingId: string): HTMLElement | null {
  return messagesEl.querySelector<HTMLElement>(`[data-pending-id="${pendingId}"]`);
}

/** Repaint every outbox bubble currently in the visible transcript. Background
 *  sessions have no DOM; their state is repainted by renderPendingOutbox() when
 *  the tab is activated. Includes `dispatching` entries so a bubble that is
 *  waiting on chat() shows "Sending…" instead of a stale caption. */
function syncPendingBubbles(sessionId = currentSessionId): void {
  if (sessionId !== currentSessionId) return;
  for (const entry of outbox.entries(sessionId)) {
    const wrap = pendingBubbleEl(entry.id);
    if (!wrap) continue;
    const status = wrap.querySelector<HTMLElement>('.msg-status');
    if (!status) continue;
    status.dataset.pendingMode = entry.mode;
    status.textContent = pendingStatusText(entry.mode);
    wrap.classList.toggle('pending-steer', entry.mode === 'steer_pending');
  }
}

/** Keep the visible scheduler mirrors aligned with the outbox. */
function syncSchedulerMirrors(sessionId = currentSessionId): void {
  running = outbox.isRunning(sessionId);
  drainHold = outbox.isDrainHold(sessionId);
}

/** The core consumed these follow-ups: leave a durable "merged" caption on the
 *  bubbles that are still in the live DOM. History reloads render the same
 *  information from the persisted `<user_steer>` row. */
function finalizeSteerBubbles(entries: PendingPrompt[]): void {
  for (const entry of entries) {
    const wrap = pendingBubbleEl(entry.id);
    if (!wrap) continue;
    delete wrap.dataset.pendingId;
    wrap.dataset.pendingDone = '1';
    const status = wrap.querySelector<HTMLElement>('.msg-status');
    if (status) {
      status.dataset.pendingMode = 'steer_done';
      status.classList.add('committed');
      status.textContent = t('pendingSteerDone');
    }
    wrap.classList.remove('pending-steer');
  }
}

/** chat() resolved: the user row is now in the DB, so the optimistic caption
 *  (and the `pendingId` marker used for later outbox lookups) is no longer
 *  needed. A bubble restored after a tab switch has no action buttons yet;
 *  they are added IN PLACE so the bubble keeps its position above the turn's
 *  assistant output. */
function settlePendingBubble(entry: PendingPrompt): void {
  const wrap = pendingBubbleEl(entry.id);
  if (!wrap) return;
  delete wrap.dataset.pendingId;
  wrap.querySelector('.msg-status')?.remove();
  wrap.classList.remove('pending-steer');
  if (!wrap.querySelector('.user-actions')) appendUserActions(wrap, entry.text);
}

/** Repaint this session's not-yet-persisted prompts at the end of the loaded
 *  history. Called by switchTab() after renderMessageWindow(): those rows are
 *  absent from the DB, so without this the queued message looked lost. */
function renderPendingOutbox(sessionId = currentSessionId): void {
  if (sessionId !== currentSessionId) return;
  for (const entry of outbox.paintable(sessionId)) {
    addUser(entry.text, undefined, {
      pendingId: entry.id,
      pendingMode: entry.mode,
      actions: false,
    });
  }
}

function ensureAssistant(): { bubble: HTMLElement; stream: HTMLElement; buffer: string; cleaned: boolean } {
  if (!curAssistant) {
    const wrap = document.createElement('div');
    wrap.className = 'msg assistant';
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    const stream = document.createElement('div');
    stream.className = 'stream-text streaming';
    stream.style.whiteSpace = 'pre-wrap';
    bubble.appendChild(stream);
    wrap.appendChild(bubble);
    const copyBtn = makeMsgCopyBtn(() => stream.textContent ?? '');
    wrap.appendChild(copyBtn);
    messagesEl.appendChild(wrap);
    curAssistant = { bubble, stream, buffer: '', cleaned: false };
  }
  return curAssistant;
}

function ensureThinking(): { content: HTMLElement; buffer: string } {
  if (!curThinking) {
    const wrap = document.createElement('div');
    wrap.className = 'thinking';
    const toggle = document.createElement('button');
    toggle.className = 'thinking-toggle';
    toggle.textContent = t('thinkingDot');
    const content = document.createElement('div');
    content.className = 'thinking-content hidden';
    content.style.whiteSpace = 'pre-wrap';
    wrap.appendChild(toggle);
    wrap.appendChild(content);
    messagesEl.appendChild(wrap);
    toggle.addEventListener('click', () => {
      if (content.classList.contains('hidden')) {
        // Lazy fill: the buffered thinking text is only written on first expand,
        // so a collapsed long deep-thinking stream never hydrates the DOM.
        if (!content.dataset.filled) {
          content.textContent = curThinking!.buffer;
          content.dataset.filled = '1';
        }
        content.classList.remove('hidden');
        toggle.textContent = t('collapseThinking');
      } else {
        content.classList.add('hidden');
        toggle.textContent = t('thinkingDot');
      }
    });
    curThinking = { content, buffer: '', cleaned: false };
  }
  return curThinking;
}

/** Append a standalone collapsible thinking block (used when restoring history).
 *  The full text is NOT written to the DOM until the block is first expanded —
 *  long deep-thinking sessions otherwise hydrate megabytes of hidden content. */
function addThinkingBlock(text: string): void {
  const wrap = document.createElement('div');
  wrap.className = 'thinking';
  const toggle = document.createElement('button');
  toggle.className = 'thinking-toggle';
  toggle.textContent = t('thinkingDot');
  const content = document.createElement('div');
  content.className = 'thinking-content hidden';
  content.style.whiteSpace = 'pre-wrap';
  wrap.appendChild(toggle);
  wrap.appendChild(content);
  messagesEl.appendChild(wrap);
  let filled = false;
  toggle.addEventListener('click', () => {
    if (!filled) {
      content.textContent = text.replace(/^[\s\u00a0]+/, '');
      filled = true;
    }
    content.classList.toggle('hidden');
    toggle.textContent = content.classList.contains('hidden') ? t('thinkingDot') : t('collapseThinking');
  });
}

function addToolCard(event: Extract<AgentEvent, { type: 'tool_call_start' }>): void {
  const card = document.createElement('div');
  card.className = 'tool-card collapsed';
  const header = document.createElement('button');
  header.className = 'tool-header';
  const chevron = document.createElement('span');
  chevron.className = 'tool-chevron';
  chevron.textContent = '▸';
  const name = document.createElement('span');
  name.className = 'tool-name';
  name.textContent = `🔧 ${event.name}`;
  header.appendChild(chevron);
  header.appendChild(name);
  const args = document.createElement('div');
  args.className = 'tool-args hidden';
  args.textContent = JSON.stringify(event.args ?? {}, null, 2);
  linkifyPreviewPaths(args); // paths in the expanded args JSON become clickable
  // result is built lazily on first expand (see tool_result)
  card.appendChild(header);
  card.appendChild(args);
  messagesEl.appendChild(card);
  const rec: ToolCardRec = { card, resultEl: null, resultText: '', args: event.args };
  toolCards.set(event.index, rec);
  header.addEventListener('click', () => {
    const collapsed = card.classList.toggle('collapsed');
    chevron.textContent = collapsed ? '▸' : '▾';
    args.classList.toggle('hidden', collapsed);
    if (rec.resultEl) rec.resultEl.classList.toggle('hidden', collapsed);
    // hydrate a deferred result the first time the card is expanded
    if (!collapsed && rec.resultText && (!rec.resultEl || !rec.resultEl.dataset.filled)) {
      const resultEl = rec.resultEl ?? document.createElement('div');
      resultEl.className = 'tool-result';
      resultEl.textContent = rec.resultText;
      resultEl.dataset.filled = '1';
      linkifyPreviewPaths(resultEl); // paths in the result text become clickable
      rec.card.appendChild(resultEl);
      rec.resultEl = resultEl;
    }
    // Deferred preview paths (recorded on `dataset.previewPaths` while the card
    // was collapsed) are mounted by the single delegated expand listener below,
    // so this handler stays focused on result hydration only.
  });
  scrollToBottom();
}

function addFileChip(file: Extract<AgentEvent, { type: 'file_ready' }>): void {
  const chip = document.createElement('div');
  chip.className = 'file-chip';
  chip.textContent = `📄 ${file.name}`;
  chip.title = file.path;
  chip.addEventListener('click', () => {
    void window.nexusDesktop.revealFile(file.path);
  });
  messagesEl.appendChild(chip);
  // Inline preview card appears below the chip in the chat stream.
  openInlinePreviewCard(chip, file.path);
  scrollToBottom();
}

/** M9: cumulative rate-limit queue wait (ms) that earns a visible toast hint. */
const RATE_QUEUED_HINT_MS = 60_000;
/** M9: last `rate_limit_queued` cumulative wait for this tab (crossing guard). */
let rateQueuedLastMs = 0;

// ---------------------------------------------------------------------------
// LLM stream-stall banner (driven by the worker's `llm_stall_warning` events).
// Shown after an LLM stream stays completely silent past stallWarnMs (default
// 2 min, `runContinuity.stallWarnMs`) — far earlier than the core's SILENT
// chunk-idle kill (5–10 min). The card counts the silence live and gives the
// user real actions (retry / abort / switch provider) instead of a featureless
// "running" indicator; the main process mirrors it with a native desktop
// notification when the app window is not focused. Re-reminds (every
// stallRemindMs, default 3 min) refresh the banner in place and never force
// the chat back to the bottom.
// ---------------------------------------------------------------------------
let stallBanner: {
  wrap: HTMLElement;
  tickEl: HTMLElement;
  noteEl: HTMLElement;
  providerSel: HTMLSelectElement;
  timer: ReturnType<typeof setInterval> | null;
  startedAt: number;
  frozen: boolean;
  autoResume: boolean;
} | null = null;

function fmtStallDur(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

function setStallNote(text: string): void {
  if (stallBanner) stallBanner.noteEl.textContent = text;
}

function dismissStallBanner(): void {
  if (stallBanner) {
    if (stallBanner.timer) clearInterval(stallBanner.timer);
    stallBanner.wrap.remove();
    stallBanner = null;
  }
}

function upsertStallBanner(ev: {
  startedAt: number;
  warnMs: number;
  idleLimitMs: number;
  reminded: number;
  autoResume: boolean;
}): void {
  const zh = getUiLang() === 'zh-CN';
  const idleMin = Math.max(1, Math.round(ev.idleLimitMs / 60_000));
  if (!stallBanner || !stallBanner.wrap.isConnected) {
    const wrap = document.createElement('div');
    wrap.className = 'msg llm-stall';
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    const title = document.createElement('div');
    title.className = 'llm-stall-title';
    title.textContent = zh
      ? '⚠️ LLM 流疑似挂起 — 连续无输出（文本/思维链均无）'
      : '⚠️ LLM stream appears stalled — no text or thinking output for';
    const tick = document.createElement('span');
    tick.className = 'llm-stall-tick';
    tick.textContent = fmtStallDur(ev.warnMs);
    if (!zh) tick.textContent += ' (counting)';
    const note = document.createElement('div');
    note.className = 'llm-stall-note';
    const actions = document.createElement('div');
    actions.className = 'llm-stall-actions';
    const retryBtn = document.createElement('button');
    retryBtn.className = 'llm-stall-btn';
    retryBtn.textContent = zh ? '重试' : 'Retry';
    const stopBtn = document.createElement('button');
    stopBtn.className = 'llm-stall-btn';
    stopBtn.textContent = zh ? '中止' : 'Stop';
    const providerSel = document.createElement('select');
    providerSel.className = 'llm-stall-btn llm-stall-provider';
    const ph = document.createElement('option');
    ph.value = '';
    ph.textContent = zh ? '换供应商…' : 'Switch provider…';
    providerSel.appendChild(ph);
    actions.appendChild(retryBtn);
    actions.appendChild(stopBtn);
    actions.appendChild(providerSel);
    bubble.appendChild(title);
    bubble.appendChild(document.createTextNode(zh ? ' ' : ' '));
    bubble.appendChild(tick);
    bubble.appendChild(note);
    bubble.appendChild(actions);
    wrap.appendChild(bubble);
    messagesEl.appendChild(wrap);
    stallBanner = {
      wrap,
      tickEl: tick,
      noteEl: note,
      providerSel,
      timer: null,
      startedAt: ev.startedAt,
      frozen: false,
      autoResume: ev.autoResume,
    };
    // Retry: don't wait for the hard timeout — abort the half-dead stream and
    // continue from the checkpoint now (the run keeps running in the
    // background; events drive the UI).
    retryBtn.addEventListener('click', async () => {
      retryBtn.disabled = true;
      const z = getUiLang() === 'zh-CN';
      try {
        const res = await window.nexusDesktop.retryStalledRun(
          currentSessionId ? { sessionId: currentSessionId } : undefined,
        );
        if (res?.ok && stallBanner) {
          stallBanner.frozen = false;
          stallBanner.startedAt = Date.now();
          setStallNote(z ? '已发起重试（中止挂起流并从检查点继续），等待输出…' : 'Retry started (aborted the stalled stream, continuing from the checkpoint) — waiting for output…');
        } else {
          retryBtn.disabled = false;
          if (res && !res.ok && res.reason === 'no-stalled-run') {
            dismissStallBanner(); // the run moved on; nothing left to retry
          } else {
            showToast(z ? '重试失败' : `retry failed${res?.reason ? ` (${res.reason})` : ''}`, 'warning');
          }
        }
      } catch {
        retryBtn.disabled = false;
      }
    });
    // Abort: stop the whole run (the existing abort path).
    stopBtn.addEventListener('click', () => {
      const z = getUiLang() === 'zh-CN';
      window.nexusDesktop
        .abort(currentSessionId ? { sessionId: currentSessionId } : undefined)
        .then(() => {
          if (stallBanner) {
            stallBanner.frozen = true;
            setStallNote(z ? '已中止本次运行。' : 'Run stopped.');
          }
        })
        .catch(() => {});
    });
    // Switch provider: takes effect on the NEXT LLM call — the current stalled
    // stream still needs a retry (or the timeout) to pick it up.
    providerSel.addEventListener('change', () => {
      const name = providerSel.value;
      if (!name) return;
      const z = getUiLang() === 'zh-CN';
      window.nexusDesktop
        .switchProvider(name, currentSessionId ? { sessionId: currentSessionId } : undefined)
        .then(() => {
          setStallNote(
            z
              ? `已切换到 ${name}（下一次 LLM 调用生效）— 点「重试」立即续跑。`
              : `Switched to ${name} (takes effect on the next LLM call) — click "Retry" to continue now.`,
          );
        })
        .catch((err) => showToast((z ? '切换供应商失败: ' : 'switch provider failed: ') + errText(err), 'warning'));
    });
    void (async () => {
      try {
        const provs = await window.nexusDesktop.getProviders();
        if (!stallBanner) return; // dismissed while the list was loading
        for (const p of provs) {
          if (!p.hasKey) continue; // a keyless provider cannot serve a call
          const opt = document.createElement('option');
          opt.value = p.name;
          opt.textContent = `${p.name} · ${p.model}`;
          stallBanner.providerSel.appendChild(opt);
        }
      } catch { /* the provider select stays placeholder-only; retry/stop still work */ }
    })();
    stallBanner.timer = setInterval(() => {
      if (!stallBanner) return;
      if (!stallBanner.frozen) {
        stallBanner.tickEl.textContent = fmtStallDur(Date.now() - stallBanner.startedAt);
      }
    }, 1000);
  } else {
    // Re-remind from the worker: refresh the episode (a new LLM step started,
    // or the tick survived) and keep counting from its clock.
    if (ev.startedAt !== stallBanner.startedAt) {
      stallBanner.startedAt = ev.startedAt;
      stallBanner.frozen = false;
    }
    stallBanner.autoResume = ev.autoResume;
    setStallNote(
      zh
        ? ev.autoResume
          ? `硬超时 ${idleMin} 分钟后将自动重试 · 也可立即操作`
          : `硬超时 ${idleMin} 分钟后将中止 · 需手动处理`
        : ev.autoResume
          ? `auto-retry at the ${idleMin}-min idle timeout · or act now`
          : `will be aborted at the ${idleMin}-min idle timeout · manual action needed`,
    );
    // Deliberately NO scrollToBottom() on re-reminds: the banner already lives
    // in view (or the user scrolled away to read history) — forcing the chat
    // to the bottom every few minutes read as "constantly popping". The tick
    // keeps counting in place; only a NEW banner creation scrolls (below).
    return;
  }
  setStallNote(
    zh
      ? ev.autoResume
        ? `硬超时 ${idleMin} 分钟后将自动重试 · 也可立即操作`
        : `硬超时 ${idleMin} 分钟后将中止 · 需手动处理`
      : ev.autoResume
        ? `auto-retry at the ${idleMin}-min idle timeout · or act now`
        : `will be aborted at the ${idleMin}-min idle timeout · manual action needed`,
  );
  scrollToBottom();
}

function handleEvent(event: AgentEvent): void {
  switch (event.type) {
    case 'session_start':
      // Only reset the task progress list when the session ACTUALLY changed.
      // Re-entrant session_start events (parent chat, merged sub-agents) reuse
      // the same id and must not wipe the in-flight task list.
      if (event.sessionId !== currentSessionId) {
        tasks.clear();
        renderTasks();
        // Restore fan-out execution state from session metadata
        void restoreFanoutState(event.sessionId);
      }
      currentSessionId = event.sessionId;
      void refreshSidebarSession();
      void refreshSessionStats();
      // A new session may carry a different provider: refresh the spend chip.
      refreshSpendModeChip();
      break;
    case 'turn_start':
      // Keep the task progress list across turns (a worker runs many turns per
      // task; clearing on every turn made the sidebar only flash).
      // A live core turn owns this session: keep the running hold even when
      // the turn started OUTSIDE the renderer's serial chain (a post-reload
      // in-flight turn, a model probe, a bg-job wake turn) — otherwise the
      // input area would look idle while the agent is streaming.
      activeTurnLive = true;
      if (!busy) setBusy(true);
      break;
    case 'task_graph':
      // Replace the whole list with every task from the graph so pending tasks
      // are visible alongside running/completed ones. The event's array order IS
      // the DAG's topological order, so it is handed to the mirror verbatim.
      tasks.clear();
      for (const t of event.tasks) {
        tasks.set(t.id, {
          id: t.id,
          description: t.description,
          role: t.role,
          status: t.status === 'in_progress' ? 'running' : t.status === 'assigned' ? 'pending' : t.status,
          error: t.error,
        });
      }
      declareCoreRun(currentSessionId, event.graphId, event.tasks.map((t) => t.id));
      // Every graph task is mirrored in one pass so `taskOrder` is set before
      // the individual task states land (a task_* event can arrive in between).
      for (const t of event.tasks) {
        mirrorCoreRun({
          sessionId: currentSessionId,
          taskId: t.id,
          description: t.description,
          status: t.status,
          error: t.error,
        });
      }
      renderTasks();
      break;
    case 'task_started':
    case 'task_completed':
    case 'task_failed':
      handleTaskEvent(event);
      mirrorCoreRun({
        sessionId: currentSessionId,
        taskId: event.taskId,
        description: event.type === 'task_started' ? event.description : undefined,
        status: event.type === 'task_started' ? 'in_progress' : event.type === 'task_completed' ? 'completed' : 'failed',
        error: event.type === 'task_failed' ? event.error : undefined,
      });
      break;
    case 'task_interrupted':
      handleTaskEvent(event);
      mirrorCoreRun({
        sessionId: currentSessionId,
        taskId: event.taskId,
        status: 'interrupted',
        error: event.error,
      });
      break;
    case 'subagent_status': {
      const run = event.run;
      mirrorCoreRun({
        sessionId: currentSessionId,
        taskId: run.id,
        description: run.taskDesc,
        status: run.status,
        error: run.error,
        output: run.result,
        durationMs: run.finishedAt && run.startedAt ? run.finishedAt - run.startedAt : undefined,
        // A run with a graphId belongs to that DAG; without one it is a
        // standalone spawn_subagent.
        graphId: run.graphId,
      });
      break;
    }
    case 'sessionRenamed':
      // Session was renamed (manually via /rename or auto-named on first message)
      if (event.sessionId && event.name) tabNames.set(event.sessionId, event.name);
      renderTabBar();
      void refreshSidebarSession();
      break;
    case 'context_cleared':
      // /clear wiped the in-memory context; the token counter reset to ~0 so
      // refresh the sidebar immediately (no turn_end fires for slash output).
      if (event.sessionId === currentSessionId) {
        void refreshSessionStats();
      }
      break;
    case 'context_long_session': {
      // The core's long-session guard (cumulative transcript past 2× the model
      // window, throttled to one notice per 30 min): `event.message` is
      // already localized by the agent (i18n `long_session_guard`), so it is
      // rendered verbatim — persistent system line like the compress notices,
      // plus a toast when the user has scrolled away. A notice from ANOTHER
      // tab's worker carries that tab's sessionId and is skipped here.
      if (event.sessionId && event.sessionId !== currentSessionId) break;
      addEventSystem('context_long_session', event.message);
      showToast(event.message, 'warning', 6000);
      break;
    }
    case 'permission_resolved':
      // H2: the worker already released this card (timeout / abort / shutdown)
      // and auto-denied it. Drop it from the pending batch so the overlay
      // closes instead of hanging, and show WHY for a timeout.
      {
        const ids: string[] = Array.isArray(event.ids)
          ? (event.ids as unknown[]).filter((x): x is string => typeof x === 'string')
          : [];
        if (ids.length > 0) {
          if (permTimer !== null) { clearTimeout(permTimer); permTimer = null; }
          for (let i = permBatch.length - 1; i >= 0; i--) {
            if (ids.includes(permBatch[i].id)) permBatch.splice(i, 1);
          }
          if (permBatch.length === 0) permOverlay.classList.add('hidden');
          else flushPermBatch();
        }
        if (event.reason === 'timeout') {
          showToast(t('permTimeoutToast'), 'warning', 4000);
        }
      }
      break;
    case 'turn_lost':
      // H6/M13: this tab's worker died mid-turn — either an unexpected crash
      // (reason 'worker_exited', main auto-respawned it) or a core hot-restart
      // swap (reason 'worker_restarted', the session re-bound on the new core).
      // Either way the in-flight turn is gone; the partial progress is already
      // in the transcript, so explain the interruption per reason and hand the
      // composer back to the user — "continue" is one keystroke.
      if (event.sessionId === currentSessionId) {
        // The dead turn can never emit steer_applied. A prompt it had accepted
        // must go back to `queued` or it would be stuck "handed to the live
        // turn" and never run; the next send (or the chat rejection's drain)
        // picks it up.
        const reverted = outbox.revertSteerPending(currentSessionId);
        outbox.setDrainHold(currentSessionId, false);
        if (reverted.length > 0) syncPendingBubbles(currentSessionId);
        syncSchedulerMirrors(currentSessionId);
        refreshQueuedStatus();
        addSystem(event.reason === 'worker_restarted' ? t('turnLostRestart') : t('turnLost'));
        inputEl.focus();
      }
      break;
    case 'run_recovered':
      // Phase 3: the bound session still had an unfinished run. Unattended /
      // automation runs are already being resumed by the worker (the turn_start
      // follows); an interactive run gets a one-click card instead of a silent
      // restart.
      if (event.sessionId === currentSessionId) {
        if (event.auto) {
          addSystem(
            getUiLang() === 'zh-CN'
              ? `↻ 检测到未完成的运行（${formatRunAge(event.ageMs)}中断），正在自动续跑。`
              : `↻ Detected an unfinished run (interrupted ${formatRunAge(event.ageMs)}) — resuming automatically.`,
            'noise',
          );
        } else {
          addRunRecoveryNotice(event.sessionId, event);
        }
      }
      break;
    case 'rate_limit_queued': {
      // M9: a request just started waiting in the provider's rate limiter
      // (429 backoff or full RPM window). One toast per burst, only when the
      // CUMULATIVE wait crosses the loose 60s threshold — short waits are
      // normal and not worth a toast. The crossing guard uses the last
      // reported value, reset when the sidebar status shows queuedMs back at 0.
      if (event.queuedMs >= RATE_QUEUED_HINT_MS && rateQueuedLastMs < RATE_QUEUED_HINT_MS) {
        showToast(t('rateLimitQueued', { n: Math.round(event.queuedMs / 1000) }), 'warning', 4000);
      }
      rateQueuedLastMs = event.queuedMs;
      break;
    }
    case 'model_changed':
      // The session's (provider, model) pair just moved. Without this the
      // sidebar rows and both toolbar dropdowns are pull-only and stay on the
      // old pair: a slash command never reaches session_start (the core returns
      // from runRemoteSlashCommand before that emit), so /model and /provider
      // left the panel showing a model the session was no longer on until the
      // next tab switch or real turn.
      if (!event.sessionId || event.sessionId === currentSessionId) {
        applyModelChanged(event.provider, event.model);
        refreshSpendModeChip();
      }
      break;
    case 'permission_mode_changed':
      // Toolbar pick, in-session /bypass, or a main-side restore replay — all
      // funnel through the worker's authoritative value. Ignore other tabs so a
      // batch restart cannot repaint the active tab with a foreign session's mode.
      if (!event.sessionId || event.sessionId === currentSessionId) {
        applyPermModeUI(event.mode);
      }
      break;
    case 'spend_mode': {
      // /billing wrote (or reset) the active provider's spend mode. The slash
      // card already shows the human text; this keeps the sidebar chip and an
      // open settings overlay in sync.
      refreshSpendModeChip();
      if (!settingsOverlay.classList.contains('hidden')) {
        // Re-render the spend block inside an open settings overlay so its
        // per-provider list reflects the write that just happened.
        const spendBlock = settingsBody.querySelector<HTMLElement>('#spend-mode-block');
        if (spendBlock?.parentElement) buildSpendModeSection(spendBlock.parentElement);
      }
      break;
    }
    case 'spend_mode_suggest': {
      // saveProvider produced a vendor-based spend-mode suggestion (never
      // auto-written): show the one-time dismissible chip with an apply button.
      if (event.provider && event.suggested) {
        showSpendSuggest({ provider: event.provider, host: event.host, suggested: event.suggested });
      }
      break;
    }
    case 'cwdChanged':
      // Session's working directory changed (e.g. /setdir or /chcwd): refresh
      // the status label + sidebar so the UI reflects where the agent operates.
      // projectDir persistence happens in the service (/setdir only); /chcwd is
      // transient and never touches metadata.
      if (event.sessionId === currentSessionId) {
        status = { ...status, cwd: event.cwd };
        cwdLabel.textContent = event.cwd;
        cwdLabel.title = event.cwd;
        void refreshSidebarSession();
      }
      break;
    case 'bg_job_event':
      // Core bg_ structured event. Active tab already gets the human text
      // summary from the core — only warn on stall here (completed: no toast).
      trackBgJobForStatusLine(event);
      if (event.kind === 'stalled') {
        toastBgJobTerminal(event.job?.label || event.job?.id || 'bg', event.job?.status || 'running', undefined, 'stalled');
      }
      break;
    case 'open_session_request':
      // T6 tray-notification click → jump to the automation's run session.
      if (event.sessionId) {
        void openTab(String(event.sessionId));
      }
      break;
    case 'text':
      if (event.text) {
        const asst = ensureAssistant();
        let delta = stripProtocolXml(event.text);
        // The provider often emits newline-only `content` deltas before the
        // real text (e.g. one blank line per pending tool call).  Skip leading
        // whitespace until the first non-empty chunk so the bubble never opens
        // with a run of blank lines.
        if (!asst.cleaned) {
          const trimmed = delta.replace(/^[\s\u00a0]+/, '');
          if (!trimmed) break;
          delta = trimmed;
          asst.cleaned = true;
        }
        asst.buffer += delta;
        // Append only the delta text node instead of rewriting the whole buffer
        // per token; a debounced pass re-renders the buffer as markdown while
        // streaming (see scheduleStreamRender) and turn_end finalizes it.
        appendTextDelta(asst.stream, delta);
        scheduleStreamRender(asst);
        scrollToBottom();
      }
      break;
    case 'slash_start':
      // Open a single collapsible card for this command's output.
      if (curSlash) {
        // Defensive: close any dangling card before starting a new one.
        curSlash = null;
      }
      curSlash = makeSlashCardEl(event.command, '');
      curSlashAnchorId = event.anchorId;
      messagesEl.appendChild(curSlash.card);
      scrollToBottom();
      break;
    case 'slash':
      if (event.text && curSlash) {
        curSlash.body.textContent += event.text;
        scrollToBottom();
      }
      break;
    case 'slash_end': {
      const anchorId = curSlashAnchorId;
      if (curSlash) {
        const content = curSlash.body.textContent;
        // Auto-collapse only when the accumulated content is actually large;
        // an empty card from a no-output command is simply removed.
        if (content.trim().length === 0) {
          curSlash.card.remove();
        } else {
          if (slashShouldCollapse(content)) {
            curSlash.card.classList.add('collapsed');
            curSlash.chevron.textContent = '▸';
            curSlash.body.classList.add('hidden');
          }
          // Fold the finished live card into the session cache (same array the
          // active slashLog points to) so later re-renders keep it anchored.
          if (anchorId != null && slashLogFetched.has(currentSessionId)) {
            slashLogCache.get(currentSessionId)!.push({
              ts: new Date().toISOString(),
              command: event.command,
              anchorId,
              content,
            });
          }
        }
        curSlash = null;
        curSlashAnchorId = undefined;
      }
      // Safety net for /model and /provider. Those are intercepted in the
      // service and emit model_changed, which handles the happy path — but the
      // read-only forms (`/provider switch vision x`, a `/models` list) and any
      // future core-side change still land here with no model_changed, and the
      // panel is otherwise pull-only. Re-pull the live pair for exactly these
      // commands; cheap, and it makes the panel self-correcting rather than
      // dependent on a signal every code path has to remember to send.
      if (/^\/(model|models|provider|providers)\b/i.test((event.command || '').trim())) {
        // Chain the dropdown repaint off the pull so both read the SAME fresh
        // status — refreshSidebarSession reassigns `status`, and repainting the
        // selects first would paint them from the pre-pull value.
        void refreshSidebarSession().then(() => {
          refreshProviderSelect();
          refreshModelSelect();
        }).catch(() => {});
      }
      break;
    }
    case 'thinking':
      if (event.thinking) {
        let delta = event.thinking;
        // Defensive noise filter: the service already drops pure-whitespace /
        // replacement-char deltas, but restored history or other senders may
        // carry them. Never render/count garbage thinking.
        if (!delta.replace(/\uFFFD/g, '').trim()) break;
        // Context compression pauses the session between LLM calls. Surface it
        // as a visible system notice (chat card + toast) instead of burying the
        // progress line inside the collapsible thinking block.
        const compressMatch = delta
          .trim()
          .toLowerCase()
          .match(/^(summarizing|truncating|snapshotting) context \(round (\d+)\)/);
        if (compressMatch) {
          renderCompressNotice(compressMatch[1] as 'summarizing' | 'truncating' | 'snapshotting', Number(compressMatch[2]));
          break;
        }
        // Strip leading whitespace exactly once (one blank line per pending
        // tool call), then preserve all real internal \n / \t formatting.
        if (!curThinking?.cleaned) {
          const noLead = delta.replace(/^[\s\u00a0]+/, '');
          if (!noLead) break;
          delta = noLead;
        }
        const t = ensureThinking();
        t.buffer += delta;
        if (!t.content.classList.contains('hidden')) appendTextDelta(t.content, delta);
        curThinking!.cleaned = true;
        scrollToBottom();
      }
      break;
    case 'thinking_stall': {
      // Empty/stalled deep reasoning was detected by the service's thinking
      // guard — surface a compact warning so the wasted-token burn is visible.
      // `aborting: true` means the turn was already aborted (loop signal).
      const wrap = document.createElement('div');
      wrap.className = 'msg thinking-stall';
      markNoise(wrap);
      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      const title = document.createElement('div');
      title.className = 'thinking-stall-title';
      const zhS = getUiLang() === 'zh-CN';
      const reason = event.reason === 'loop' ? (zhS ? '空转循环' : 'thinking loop') : (zhS ? '无进展思考' : 'idle thinking');
      title.textContent = `⚠️ ${zhS ? '检测到' : 'Detected '} ${reason}`;
      const body = document.createElement('div');
      body.className = 'thinking-stall-body';
      body.textContent = event.recovering
        ? getUiLang() === 'zh-CN'
          ? '已注入纠偏提示，本轮继续（先不中止）。'
          : 'Injected a corrective steer — the turn continues.'
        : event.aborting
          ? t('thinkingStallAbort', { n: fmtNum(event.thinkingTokens) })
          : t('thinkingStallWarn', { n: fmtNum(event.thinkingTokens) });
      bubble.appendChild(title);
      bubble.appendChild(body);
      wrap.appendChild(bubble);
      messagesEl.appendChild(wrap);
      scrollToBottom();
      break;
    }
    case 'llm_stall_warning': {
      // The worker's stream-stall watchdog: ZERO LLM chunks for `warnMs`
      // (default 60s) — far earlier than the core's silent chunk-idle kill.
      // Upsert the live banner (counting timer + retry / abort / switch provider). The main
      // process mirrors this with a native desktop notification when the app
      // window is not focused.
      upsertStallBanner(event);
      break;
    }
    case 'llm_stall_clear': {
      // A chunk arrived after a stall warning: the stream is alive again.
      dismissStallBanner();
      break;
    }
    case 'tool_call_start':
      addToolCard(event);
      break;
    case 'tool_call_end':
      break;
    case 'tool_result': {
      const rec = toolCards.get(event.index);
      if (rec) {
        // Artifact skills return an envelope — mount the preview card directly
        // (no truncation, no collapse) so the product is visible immediately.
        if (!event.isError) {
          const artifactEl = tryMountArtifact(event.content);
          if (artifactEl) {
            rec.card.classList.remove('collapsed');
            const chevronEl = rec.card.querySelector('.tool-chevron');
            if (chevronEl) chevronEl.textContent = '▾';
            const argsEl = rec.card.querySelector('.tool-args');
            if (argsEl) argsEl.classList.remove('hidden');
            const resultEl = rec.resultEl ?? document.createElement('div');
            resultEl.className = 'tool-result';
            resultEl.appendChild(artifactEl);
            rec.card.appendChild(resultEl);
            rec.resultEl = resultEl;
            scrollToBottom();
            break;
          }
        }
        rec.resultText = event.isError
          ? `❌ ${event.content}`
          : event.content.length > 4000
            ? event.content.slice(0, 4000) + '\n… (truncated)'
            : event.content;
        rec.card.classList.toggle('error', !!event.isError);
        // Detect every previewable path in args or content. Eager media
        // (image/video) mounts immediately as a VISIBLE sibling of the tool
        // card, no matter the collapsed state. Non-media kinds only mount now
        // when the card is already expanded; otherwise they are recorded on
        // `dataset.previewPaths` so the single delegated expand listener mounts
        // them lazily (and the main-process token store isn't flooded at render
        // time). No paths survive on an error result.
        if (!event.isError) {
          const plan = partitionPreviewPaths(findPreviewablePaths(rec.args, event.content));
          if (plan.eager.length) {
            // Eager media is the deliverable itself, so it must show the
            // moment it lands, mounted below the tool card — the same shape
            // history restore uses. Tool cards start collapsed and a media result
            // (media_task "succeeded" carrying files[]) typically arrives
            // while the card is still collapsed; routing the eager paths
            // through dataset.previewPaths would hide the player/thumbnail
            // until a manual expand, so the generated image/video is never
            // seen live.
            for (const p of plan.eager) openInlinePreviewCard(rec.card, p);
          }
          if (plan.deferred.length) {
            if (!rec.card.classList.contains('collapsed')) {
              // Card is expanded — mount the deferred previews into it now.
              const strip = document.createElement('div');
              strip.className = 'tool-preview-strip';
              rec.card.appendChild(strip);
              for (const p of plan.deferred) openInlinePreviewCard(strip, p);
            } else {
              // Card is collapsed — defer to first expand (lazy mount).
              stampDeferredPreviews(rec.card, plan.deferred);
            }
          }
        }
        if (rec.card.classList.contains('collapsed')) {
          // Card still collapsed — defer the DOM write until first expand.
          scrollToBottom();
          break;
        }
        const resultEl = rec.resultEl ?? document.createElement('div');
        resultEl.className = 'tool-result';
        resultEl.textContent = rec.resultText;
        resultEl.dataset.filled = '1';
        linkifyPreviewPaths(resultEl); // paths in the result text become clickable
        rec.card.appendChild(resultEl);
        rec.resultEl = resultEl;
        scrollToBottom();
      }
      break;
    }
    case 'file_ready':
      addFileChip(event);
      break;
    case 'security_blocked': {
      // Unattended safety gate hard-blocked a dangerous operation — render a
      // prominent warning card (the block is also audited to the security log).
      const wrap = document.createElement('div');
      wrap.className = 'msg security-blocked';
      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      const title = document.createElement('div');
      title.className = 'security-blocked-title';
      const zhB = getUiLang() === 'zh-CN';
      title.textContent = `🚫 ${zhB ? '已阻断危险操作' : 'Dangerous operation blocked'} (${event.rule})`;
      const body = document.createElement('div');
      body.className = 'security-blocked-body';
      body.textContent = event.reason;
      bubble.appendChild(title);
      bubble.appendChild(body);
      wrap.appendChild(bubble);
      messagesEl.appendChild(wrap);
      scrollToBottom();
      break;
    }
    case 'state_delta':
      break;
    case 'turn_end': {
      // A turn_end can only come from a live turn — re-arm the live-turn hold
      // so a missed turn_start (event loss, batched restore) still keeps the
      // running indicator lit and the stop button reachable.
      activeTurnLive = true;
      clearStreamRender();
      // finalize markdown rendering of accumulated text
      if (curAssistant && curAssistant.buffer) {
        curAssistant.buffer = curAssistant.buffer.replace(/^[\s\u00a0]+/, '');
        renderAssistantStream(curAssistant, true);
        curAssistant.stream.classList.remove('streaming');
      }
      if (curThinking) {
        const t2 = curThinking;
        // Single final write (bounded) — keep `filled` in sync so a later
        // expand doesn't rewrite.  Leading whitespace is already stripped
        // once at stream time, so the raw buffer can be written as-is.
        t2.content.textContent = t2.buffer;
        t2.content.dataset.filled = '1';
        const toggle = t2.content.parentElement?.querySelector('.thinking-toggle');
        if (toggle) toggle.textContent = t('thought');
      }
      // A turn that ended WITHOUT completing carries a `notice` (all_failed /
      // turns_exhausted / unverified / aborted / arg_storm). The core emits it
      // on the event but writes no assistant message to the DB, so it lives
      // ONLY here — dropping it makes the turn look like a silent strike.
      // Surface it as a system line so every terminal path stays visible.
      if (event.notice) addSystem(event.notice);
      // The hard chunk-idle kill just landed: the stream died silently and
      // the core ended the cycle as `stalled`. Freeze the banner's counter
      // (the wait is over) and tell the user what happened — an auto-resume
      // event may follow immediately (it unfreezes and restarts the clock).
      if (event.stopReason === 'stalled' && stallBanner) {
        stallBanner.frozen = true;
        const zhS = getUiLang() === 'zh-CN';
        setStallNote(
          zhS
            ? stallBanner.autoResume
              ? `已超时中止（流无响应）— 自动重试即将开始…`
              : `已超时中止（流无响应）— 可点「重试」继续，或发新消息。`
            : stallBanner.autoResume
              ? `Aborted at the idle timeout (stream unresponsive) — auto-retry starting…`
              : `Aborted at the idle timeout (stream unresponsive) — click "Retry" to continue, or send a new message.`,
        );
      }
      // NOTE: Do NOT call setBusy(false) here.  The core's runLlmTurn loops
      // on tool calls — each intermediate turn emits turn_end, but busy stays
      // true until the outer finally block emits session_end.  Resetting busy
      // on turn_end causes a race where the renderer lets the user send a new
      // message while the core is still processing tool results.
      void refreshSessionStats();
      break;
    }
    case 'run_checkpoint': {
      // The per-cycle turn cap is a checkpoint, not the end of the task. Say so
      // once per cycle: a long unattended run otherwise looks like it restarted
      // from scratch (the step counter in the status bar goes back to 1).
      const minutes = Math.max(1, Math.round(event.runMs / 60_000));
      const text =
        event.action === 'resume'
          ? getUiLang() === 'zh-CN'
            ? `↻ 已到本段回合上限，自动进入第 ${event.cycle}/${event.maxCycles} 段（累计 ${event.runTurns} 步 · ${minutes} 分钟）`
            : `↻ Cycle turn cap reached — continuing in segment ${event.cycle}/${event.maxCycles} (${event.runTurns} steps · ${minutes} min)`
          : getUiLang() === 'zh-CN'
            ? `⏸ 已到本段回合上限（${event.cycle}/${event.maxCycles} 段）。工作已保存，发送新消息即可继续。`
            : `⏸ Cycle turn cap reached (segment ${event.cycle}/${event.maxCycles}). Work is saved — send a new message to continue.`;
      addEventSystem('run_checkpoint', text);
      break;
    }
    case 'repetition_stall': {
      // The desktop repetition guard decided the model is spinning. Phase 2:
      // the first time it injects a corrective steer and the turn continues;
      // only a second storm with no progress stops the turn.
      const zh = getUiLang() === 'zh-CN';
      addEventSystem(
        'repetition_stall',
        (event.recovering
          ? zh
            ? `↻ 检测到 ${event.kind} 重复 ${event.repeatCount} 次，已注入纠偏提示后继续（不中止本轮）。`
            : `↻ Detected ${event.kind} repetition ${event.repeatCount}× — injected a corrective steer and continued.`
          : zh
            ? `⚠️ 检测到 ${event.kind} 重复 ${event.repeatCount} 次且纠偏后仍无进展，已中止本轮以避免空转。`
            : `⚠️ Detected ${event.kind} repetition ${event.repeatCount}× and no progress after the steer — aborted this turn to stop the spin.`) +
          (event.repr ? ` (repr: ${event.repr})` : ''),
      );
      break;
    }
    case 'guard_recover': {
      // Recover-first: a guard tripped and we steered instead of killing the
      // turn. Shown so the reason for the extra step is visible.
      addEventSystem(
        'guard_recover',
        getUiLang() === 'zh-CN'
          ? `↻ 检测到「${event.reason}」，已注入纠偏提示并继续（第 ${event.attempt} 次）。`
          : `↻ Guard tripped (${event.reason}) — injected a corrective steer and continued (attempt ${event.attempt}).`,
      );
      break;
    }
    case 'auto_resume': {
      addEventSystem(
        'auto_resume',
        getUiLang() === 'zh-CN'
          ? `↻ 本轮暂停后可恢复：自动续跑 ${event.attempt}/${event.maxAttempts}（原因：${event.reason}）。已完成的工作保留。`
          : `↻ Resumable stop — auto-resuming ${event.attempt}/${event.maxAttempts} (reason: ${event.reason}). Work so far is kept.`,
      );
      // A stalled stream that just got auto-retried: the banner stays on
      // screen but restarts its clock — the user sees "retried, waiting…"
      // instead of the old count, and a new warning episode starts on the
      // retried step's own turn_start.
      if (event.reason === 'stalled' && stallBanner) {
        stallBanner.frozen = false;
        stallBanner.startedAt = Date.now();
        setStallNote(
          getUiLang() === 'zh-CN'
            ? `已自动重试 ${event.attempt}/${event.maxAttempts}，等待输出…`
            : `Auto-retry ${event.attempt}/${event.maxAttempts} in flight — waiting for output…`,
        );
      }
      break;
    }
    case 'turn_verdict': {
      // The verdict is the terminal truth of the turn. `unclaimed` stays quiet
      // (a plain informational turn asserts nothing); everything else is shown
      // so "looks done" and "is verified" cannot diverge again.
      const zh = getUiLang() === 'zh-CN';
      if (event.status === 'unclaimed') break;
      if (event.status === 'passed') {
        if (event.claimed) addSystem(zh ? '✅ 本轮完成声明已由可复核证据支持。' : '✅ Completion claim backed by verifiable evidence.', 'noise');
        break;
      }
      if (event.status === 'unverified') {
        addSystem(
          zh
            ? '⚠️ 模型声称完成，但本轮没有可机器复核的证据——已标记为“未验证”，不要当作成功。'
            : '⚠️ Completion was claimed but no machine-checkable evidence exists — marked UNVERIFIED, not a success.',
        );
        break;
      }
      if (event.status === 'blocked') {
        addSystem(
          zh
            ? '⛔ 本轮有操作被策略拦截：被拦截动作所产生的结果并不存在，模型对它的“已完成”描述一律无效。等待你决定如何处理。'
            : '⛔ A capability action was blocked this turn: whatever it would have produced does not exist, so any "done" narration about it is void. Your decision is needed.',
        );
        break;
      }
      // failed
      const lines = (event.failed ?? []).slice(0, 3).map((f) => `• ${f}`);
      addSystem(
        (zh ? '❌ 本轮完成校验失败：' : '❌ Completion check failed:') +
          (lines.length ? `\n${lines.join('\n')}` : '') +
          (event.reason ? `\n(${event.reason})` : ''),
      );
      break;
    }
    case 'correction': {
      const zh = getUiLang() === 'zh-CN';
      const level = typeof event.level === 'number' ? event.level : '?';
      const kind = typeof event.kind === 'string' ? event.kind : 'correction';
      const reason = typeof event.reason === 'string' ? event.reason : '';
      const head = zh
        ? `↩ 纠偏 L${level}（${kind}）`
        : `↩ Correction L${level} (${kind})`;
      const parts = [head];
      if (reason) parts.push(zh ? `原因：${reason}` : `Reason: ${reason}`);
      const ev = Array.isArray(event.evidence) ? (event.evidence as unknown[]).slice(0, 3).map((e) => `- ${String(e)}`) : [];
      if (ev.length) parts.push((zh ? '证据：\n' : 'Evidence:\n') + ev.join('\n'));
      parts.push(zh ? '下一步：模型将按纠偏提示继续修正。' : 'Next: the model will continue with the correction hint.');
      if (event.aborted) parts.push(zh ? '（已中止本轮输出）' : '(this turn output was aborted)');
      addEventSystem('correction', parts.join('\n'));
      break;
    }
    case 'contract_verdict': {
      if (event.passed) break;
      const zh = getUiLang() === 'zh-CN';
      const failed = Array.isArray(event.failed) ? (event.failed as unknown[]).slice(0, 3).map((f) => `- ${String(f)}`) : [];
      const parts = [
        zh ? '⚠️ 交付物校验未通过' : '⚠️ Deliverable check failed',
      ];
      if (failed.length) parts.push((zh ? '缺失/未通过：\n' : 'Missing/failed:\n') + failed.join('\n'));
      parts.push(zh ? '下一步：补齐上述交付物或给出可核验证据。' : 'Next: provide the missing deliverables or verifiable evidence.');
      addEventSystem('contract_verdict', parts.join('\n'));
      break;
    }
    case 'security_probe': {
      const blocked = event.blocked === true || event.fatal === true;
      // Only surface blocked/fatal probes to avoid noisy warnings.
      if (!blocked && event.severity !== 'high') break;
      const zh = getUiLang() === 'zh-CN';
      const kind = event.kind || event.category || 'unknown';
      const detail = event.detail || event.reason || event.probe || '';
      const parts = [zh ? `🛡️ 已拦截一次高风险工具参数（${kind}）` : `🛡️ Blocked a high-risk tool argument (${kind})`];
      if (detail) parts.push(zh ? `详情：${detail}` : `Detail: ${detail}`);
      parts.push(zh ? '下一步：请改用安全参数，或在需要时手动确认。' : 'Next: use safer arguments, or confirm manually if needed.');
      addSystem(parts.join('\n'));
      break;
    }
    case 'completion_gate': {
      const zh = getUiLang() === 'zh-CN';
      const gate = event.gate || 'completion';
      const reason = event.reason || '';
      const attempt = event.attempt;
      const exhausted = event.exhausted === true;
      const parts = [zh ? `🚧 完成闸门拦截（${gate}）` : `🚧 Completion gate blocked (${gate})`];
      if (attempt !== undefined) parts.push(zh ? `尝试：${attempt}` : `Attempt: ${attempt}`);
      if (reason) parts.push(zh ? `原因：${reason}` : `Reason: ${reason}`);
      parts.push(exhausted
        ? (zh ? '结果：已达拦截上限，本次放行（请人工确认结果）。' : 'Result: gate limit reached; released this time (please verify manually).')
        : (zh ? '下一步：补齐证据/交付物后再声明完成。' : 'Next: provide evidence/deliverables before claiming completion.'));
      addEventSystem('completion_gate', parts.join('\n'));
      break;
    }
    case 'decision_request': {
      // Render as a prominent card (same visual weight as a hard security
      // block) so a policy denial is not lost among subtle system messages
      // (session 47f9e6c7, §5 item 5). Display-only — the mode/policy decision
      // that produced this event is unchanged.
      const zh = getUiLang() === 'zh-CN';
      const wrap = document.createElement('div');
      wrap.className = 'msg security-blocked';
      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      const title = document.createElement('div');
      title.className = 'security-blocked-title';
      title.textContent = `⛔ ${zh ? '需要你决定' : 'Decision needed'}: ${event.tool}${event.command ? ` (${event.command})` : ''}`;
      const body = document.createElement('div');
      body.className = 'security-blocked-body';
      const opts = (event.options ?? []).map((o) => o.label).join(' / ');
      const grantHintText = event.grant_hint
        ? `\n${zh ? '🔓 授权路径' : '🔓 Grant path'}: ${event.grant_hint.instruction}`
        : '';
      body.textContent =
        (zh ? '该操作被策略拦截。' : 'was blocked by policy.') +
        (opts ? `\n${zh ? '可选' : 'Options'}: ${opts}` : '') +
        (event.reason ? `\n${event.reason}` : '') +
        (event.note ? `\n${event.note}` : '') +
        grantHintText;
      bubble.appendChild(title);
      bubble.appendChild(body);
      wrap.appendChild(bubble);
      messagesEl.appendChild(wrap);
      scrollToBottom();
      break;
    }
    case 'spin_break': {
      const zh = getUiLang() === 'zh-CN';
      addEventSystem(
        'spin_break',
        zh
          ? `⏱ 会话级空转熔断（${event.kind} / ${event.severity}）：已停止继续试错。`
          : `⏱ Session-level spin brake (${event.kind} / ${event.severity}): stopped further trial-and-error.`,
      );
      break;
    }
    case 'wake_skipped': {
      const zh = getUiLang() === 'zh-CN';
      addEventSystem(
        'wake_skipped',
        zh
          ? `⏸ 后台任务已结束，但上一轮结论未被验证，自动续跑已跳过：${event.reason}`
          : `⏸ Background job finished, but the previous turn was unverified — auto-continue skipped: ${event.reason}`,
      );
      break;
    }
    case 'job_notification': {
      const zh = getUiLang() === 'zh-CN';
      const jobId = String(event.jobId ?? '');
      const route = String(event.route ?? 'unknown');
      const detail = String(event.detail ?? '');
      addEventSystem(
        'job_notification',
        zh
          ? `✅ 后台任务 ${jobId} 已推送至 ${route}${detail ? ` (${detail})` : ''}`
          : `✅ Background job ${jobId} pushed to ${route}${detail ? ` (${detail})` : ''}`,
      );
      break;
    }
    case 'job_notification_unavailable': {
      const zh = getUiLang() === 'zh-CN';
      const jobId = String(event.jobId ?? '');
      const reason = String(event.reason ?? 'no usable route');
      addEventSystem(
        'job_notification_unavailable',
        zh
          ? `⚠️ 后台任务 ${jobId} 通知渠道不可用：${reason}`
          : `⚠️ Background job ${jobId} notification unavailable: ${reason}`,
      );
      break;
    }
    case 'job_notification_suppressed': {
      // Deliberate suppression (notifyOnProduct silenced a succeeded job with no
      // deliverable, or route is off). NOT a channel failure — use a neutral
      // "notified in-session only" notice, not the red "unavailable" alert.
      const zh = getUiLang() === 'zh-CN';
      const jobId = String(event.jobId ?? '');
      const reason = String(event.reason ?? '');
      addEventSystem(
        'job_notification_suppressed',
        zh
          ? `ℹ️ 后台任务 ${jobId} 未推送外部通知（仅在会话内提示）：${reason || '已静默'}`
          : `ℹ️ Background job ${jobId} not pushed externally (in-session notice only): ${reason || 'suppressed'}`,
      );
      break;
    }
    case 'contract_manifest_error': {
      const zh = getUiLang() === 'zh-CN';
      addEventSystem('contract_manifest_error', zh ? `⚠️ 检查清单无法解析：${event.error}` : `⚠️ Check manifest unreadable: ${event.error}`);
      break;
    }
    case 'steer_applied': {
      // The running turn absorbed these follow-ups; they must not run again as
      // a separate turn. Anything not listed stays queued for this session.
      const removed = outbox.applySteer(currentSessionId, event.texts);
      if (removed.length > 0) {
        finalizeSteerBubbles(removed);
        addEventSystem('steer_applied', t('steerCommitted', { n: removed.length }));
      }
      syncSchedulerMirrors();
      refreshQueuedStatus();
      break;
    }
    case 'rollback_applied':
      // The interrupted attempt is gone from context + DB. Force a full resync:
      // a rollback shifts userMessageSeq, so any incremental DOM edit would
      // leave every later 撤回/重新生成 pointing at the wrong message.
      addRollbackNotice(
        t('rolledBack', { n: event.removedMessages }) +
          (event.backupPath ? '' : t('rollbackNoBackup')),
        event.backupPath,
      );
      void resyncAfterTranscriptChange();
      break;
    case 'rollback_restored':
      addSystem(t('rollbackRestored', { n: event.restored }));
      void resyncAfterTranscriptChange();
      break;
    case 'session_end':
      // A session span ended. Never clear busy directly: settle through the
      // scheduler, which runs queued follow-ups next and keeps the running
      // hold lit while this session still has non-terminal background jobs —
      // waiting on a bg_ job is a running state, not a dead conversation.
      // Intermediate sub-task spans of a fan-out batch keep the batch hold.
      if (fanoutBatches.has(currentSessionId)) break;
      activeTurnLive = false;
      // A steer accepted by the turn but never applied cannot still be waiting
      // in the core; run it as this session's next turn instead of dropping it.
      const reverted = outbox.revertSteerPending(currentSessionId);
      outbox.setDrainHold(currentSessionId, false);
      if (reverted.length > 0) syncPendingBubbles(currentSessionId);
      syncSchedulerMirrors();
      drain(currentSessionId);
      break;
    case 'fanout_start':
      handleFanoutStart(event.sessionId, event.prompt, event.tasks);
      break;
    case 'fanout_end':
      handleFanoutEnd(event.sessionId, event.tasks);
      break;
    case 'fanout_error':
      handleFanoutError(event.sessionId, event.error);
      break;
    case 'fanout_task_progress':
      handleFanoutTaskProgress(currentSessionId, event.taskId, event.status);
      break;
  }
}

// ---------- status / busy ----------
// Send button visibility is decoupled from the busy flag: while a turn is
// running the user may still draft a prompt, and typing reveals the send button
// next to the Stop control (opencode-style send-while-running). Idle always
// shows send. A jobs-only hold sets busy without any live turn/Stop control:
// keep Send visible there so the running status readout can never crowd out the
// composer's primary action (it truncates instead).
function updateSendButtonVisibility(): void {
  const liveTurn =
    busy &&
    (activeTurnLive ||
      running ||
      outbox.isRunning(currentSessionId) ||
      outbox.isDrainHold(currentSessionId) ||
      outbox.hasPending(currentSessionId) ||
      fanoutBatches.has(currentSessionId));
  if (!liveTurn) {
    sendBtn.classList.remove('hidden');
    return;
  }
  sendBtn.classList.toggle('hidden', !inputEl.value.trim());
}

function setBusy(value: boolean): void {
  busy = value;
  busyIndicator.classList.toggle('hidden', !value);
  updateSendButtonVisibility();
  updateRollbackButtonVisibility();
  updateCompactButton();
  stopBtn.classList.toggle('hidden', !value);
  document.querySelectorAll('.regen-btn').forEach((b) => {
    (b as HTMLButtonElement).disabled = value;
  });
  if (value) {
    inputStatus.classList.add('running');
    inputStatus.classList.remove('stopped');
    jobsStatusShown = false;
    // Combine the running readout with this session's queue/steer state instead
    // of overwriting it with a bare "Running…". A tab switch lands here too, so
    // the queued hint survives activation.
    refreshQueuedStatus();
  } else {
    jobsStatusShown = false;
    queueStatusShown = false;
    inputStatus.classList.remove('running');
    inputStatus.classList.remove('stopping');
    // If a stop was requested, surface the completion feedback once — the core
    // always emits session_end in its chat() finally, so any path that leaves
    // busy state funnels through here and resets the stop request.
    if (stopRequested) {
      inputStatus.textContent = t('stopped');
      inputStatus.classList.add('stopped');
    } else {
      inputStatus.textContent = '';
      inputStatus.classList.remove('stopped');
    }
  }
  if (!value) {
    stopRequested = false;
    // The turn is over: there is nothing left to roll back, so an armed
    // destructive action must not silently apply to the next send.
    rollbackArmed = false;
    (stopBtn as HTMLButtonElement).disabled = false;
    // Jobs-wait is NOT re-applied here: settleBusy() is the single release
    // point and has already decided whether background jobs hold the
    // running indicator before calling setBusy(false).
  }
}

/** Toggle the viewport freeze (auto-scroll lock). Safe by design: content keeps
 *  streaming below, only the scroll position stays put. The lock spans the whole
 *  session — turn end / new messages don't release it; only the user (or a
 *  session switch) does. */
function setFrozen(value: boolean): void {
  if (frozen === value) return;
  frozen = value;
  freezeBtn.classList.toggle('active', value);
  const label = freezeBtn.querySelector<HTMLElement>('.btn-label');
  if (label) label.textContent = value ? t('unfreeze') : t('freeze');
  if (!value) scrollToBottom();
}

/** Request an interrupt of the current turn. Idempotent; busy is left to the
 *  core (session_end) to release so the UI never desyncs from the agent. */
function requestStop(): void {
  if (!busy || stopRequested) return;
  // A jobs-only hold has no live turn: abort() would be a no-op and the
  // "stopping" readout would hang until some job happened to complete. Only
  // interruptible work (a live core turn, the renderer's serial chain, or a
  // fan-out batch) arms the stop.
  if (!activeTurnLive && !running && !fanoutBatches.has(currentSessionId)) return;
  stopRequested = true;
  (stopBtn as HTMLButtonElement).disabled = true;
  inputStatus.textContent = t('stopping');
  inputStatus.classList.add('stopping');
  void window.nexusDesktop.abort({ sessionId: currentSessionId || undefined });
}

/** Append `delta` to the last text node if possible, else create one — avoids
 *  both a full-content textContent rewrite and a node-per-token explosion. */
function appendTextDelta(el: HTMLElement, delta: string): void {
  const last = el.lastChild;
  if (last && last.nodeType === Node.TEXT_NODE) {
    last.textContent += delta;
  } else {
    el.appendChild(document.createTextNode(delta));
  }
}

const SCROLL_STICKY_THRESHOLD = 120;
function isNearBottom(el: HTMLElement = messagesEl): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < SCROLL_STICKY_THRESHOLD;
}
function updateScrollBottomBtn(): void {
  if (!scrollBottomBtn) return;
  const show = !stickToBottom && !frozen && messagesEl.scrollHeight > messagesEl.clientHeight + 40;
  scrollBottomBtn.classList.toggle('hidden', !show);
  if (scrollBottomCountEl) {
    scrollBottomCountEl.textContent = unseenBottomCount > 99 ? '99+' : String(unseenBottomCount);
    scrollBottomCountEl.classList.toggle('hidden', unseenBottomCount <= 0);
  }
}
let _scrollRafPending = false;
function scrollToBottom(force = false): void {
  if (frozen) return;
  if (!force && !stickToBottom) {
    if (unseenBottomCount < 999) unseenBottomCount++;
    updateScrollBottomBtn();
    return;
  }
  unseenBottomCount = 0;
  if (_scrollRafPending) return;
  _scrollRafPending = true;
  requestAnimationFrame(() => {
    _scrollRafPending = false;
    messagesEl.scrollTop = messagesEl.scrollHeight;
    stickToBottom = true;
    updateScrollBottomBtn();
  });
}
function bindScrollBottom(): void {
  scrollBottomBtn?.addEventListener('click', () => {
    stickToBottom = true;
    unseenBottomCount = 0;
    scrollToBottom(true);
  });
  messagesEl.addEventListener('scroll', () => {
    const near = isNearBottom();
    if (near) { stickToBottom = true; unseenBottomCount = 0; }
    else { stickToBottom = false; }
    updateScrollBottomBtn();
  }, { passive: true });
}
function bindExternalLinks(): void {
  messagesEl.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    const a = target?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!a) return;
    const href = a.getAttribute('href') || '';
    if (!/^https?:|^mailto:/i.test(href)) return;
    e.preventDefault();
    e.stopPropagation();
    void window.nexusDesktop.openExternalUrl(href).catch((err) => {
      console.warn('[openExternalUrl] failed', err);
      showToast(errText(err), 'warning');
    });
  });
}

/** Localize a thrown value's message for display (common core/network errors). */
function errText(e: unknown): string {
  return localizeError(e instanceof Error ? e.message : String(e));
}

// ---------- streaming markdown preview ----------
// While a turn streams we append raw text deltas (fast), but every 300ms we
// opportunistically re-render the accumulated buffer as markdown so headings /
// lists / code appear progressively. Bounded to the first STREAM_MD_MAX chars —
// beyond that we fall back to raw streaming and finalize at turn_end.
let streamRenderTimer: ReturnType<typeof setTimeout> | null = null;
const STREAM_MD_MAX = 12000;

// ---------- inline preview cards (dedupe + token hygiene) ----------
//
// One live card per file path: re-clicking the same file scrolls to the
// existing card instead of stacking duplicates, and every transcript
// re-render disposes the cards so their preview tokens are revoked (the
// kernel's token map is capped at 32; undisposed cards would silently evict
// each other once the user clicks through a handful of files).

const liveInlineCards = new Map<string, InlinePreviewCard>();

/** Open (or reveal) the inline preview card for `path` below `after`. */
function openInlinePreviewCard(
  after: HTMLElement,
  path: string,
  opts: { aiGenerated?: boolean; scrollIntoView?: boolean } = {},
): void {
  // Register the path's directory as a live preview root BEFORE the card
  // issues its previewOpen — this covers every entry point (link click, file
  // chip, eager media, history restore) in one place, and the IPC reaches the
  // main process ahead of the token request on the same sender channel.
  registerPreviewPaths([path]);
  const existing = liveInlineCards.get(path);
  if (existing && existing.root.isConnected) {
    // Reveal the live card instead of stacking a duplicate. Only user
    // actions (scrollIntoView: true) page to it — history restoration must
    // not yank the transcript while it is rendering.
    if (opts.scrollIntoView) {
      existing.root.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    return;
  }
  const card = createInlinePreviewCard(path, getUiLang(), {
    after,
    aiGenerated: opts.aiGenerated,
    scrollIntoView: opts.scrollIntoView,
  });
  liveInlineCards.set(path, card);
  card.root.addEventListener(
    'ipc:disposed',
    () => {
      if (liveInlineCards.get(path) === card) liveInlineCards.delete(path);
    },
    { once: true },
  );
}

/** Dispose every live inline card. Call BEFORE `#messages` is wiped. */
function disposeAllInlineCards(): void {
  for (const card of liveInlineCards.values()) card.dispose();
  liveInlineCards.clear();
}

// Chat images (hydrated local refs, `data-preview-path`) open an inline
// preview card below the triggering message. One delegated listener covers
// streamed, history and re-rendered nodes alike; data:/blob: images carry no
// path and stay inert.
messagesEl.addEventListener('click', (e) => {
  const target = (e.target as HTMLElement | null)?.closest?.('img[data-preview-path]') as HTMLElement | null;
  if (!target || target.closest('.inline-preview-card')) return; // never nest a card in a card
  const path = target.dataset.previewPath!;
  if (!isPreviewable(classify(path))) return;
  e.preventDefault();
  const anchor =
    target.closest<HTMLElement>('.msg') ??
    target.closest<HTMLElement>('.file-chip') ??
    target.closest<HTMLElement>('.tool-card') ??
    target.parentElement;
  if (!anchor) return;
  openInlinePreviewCard(anchor, path, { scrollIntoView: true });
});

/**
 * Record deferred preview paths on a tool card so they can be mounted lazily on
 * first expand. The paths are kept on `dataset.previewPaths` (machine-readable)
 * plus a visible `👁` hint in the header (no i18n — the tooltip is the raw path
 * list, which needs no translation). A no-op when there is nothing deferred.
 */
function stampDeferredPreviews(card: HTMLElement, deferred: string[]): void {
  if (!deferred.length) return;
  card.dataset.previewPaths = JSON.stringify(deferred);
  const header = card.querySelector<HTMLElement>('.tool-header');
  if (!header || card.querySelector('.tool-preview-hint')) return;
  const hint = document.createElement('span');
  hint.className = 'tool-preview-hint';
  hint.textContent = deferred.length > 1 ? `👁 ${deferred.length}` : '👁';
  hint.title = deferred.join('\n');
  header.appendChild(hint);
}

/**
 * Mount the deferred preview cards recorded on an expanded tool card.
 *
 * One delegated listener covers both live cards (which may store deferred
 * paths while collapsed) and history-restored cards (which always start
 * collapsed). The bubble order guarantees this runs AFTER the card's own
 * toggle handler, so it only ever sees the post-toggle `collapsed` state and
 * therefore only mounts when the card is expanded. The
 * `.tool-preview-strip` guard makes it idempotent against repeated toggles
 * and against cards that already mounted their previews eagerly.
 */
messagesEl.addEventListener('click', (e) => {
  const header = (e.target as HTMLElement | null)?.closest?.('.tool-header');
  const card = header?.closest<HTMLElement>('.tool-card');
  if (!card || card.classList.contains('collapsed')) return;
  if (card.querySelector('.tool-preview-strip')) return;
  const raw = card.dataset.previewPaths;
  if (!raw) return;
  let paths: string[];
  try {
    paths = JSON.parse(raw) as string[];
  } catch {
    delete card.dataset.previewPaths;
    return;
  }
  const strip = document.createElement('div');
  strip.className = 'tool-preview-strip';
  card.appendChild(strip);
  for (const p of paths) openInlinePreviewCard(strip, p);
  delete card.dataset.previewPaths;
  // The hint badge's job was to advertise the hidden previews; now that they
  // are visible, drop it so the header doesn't keep showing "👁 N".
  card.querySelector('.tool-preview-hint')?.remove();
});

/**
 * Build a clickable span for a previewable path. Clicking mounts (or reveals)
 * the inline preview card below the host `.msg` / `.tool-card` / `.file-chip`
 * — one card per path, deduped globally. `scrollIntoView` pages to it so a
 * re-click on an already-open card doesn't silently do nothing.
 */
function makePathLinkSpan(path: string): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = 'preview-path-link';
  span.textContent = path;
  span.title = path;
  span.addEventListener('click', (e) => {
    e.stopPropagation();
    const anchor =
      span.closest<HTMLElement>('.msg') ??
      span.closest<HTMLElement>('.file-chip') ??
      span.closest<HTMLElement>('.tool-card') ??
      span.parentElement;
    if (anchor) openInlinePreviewCard(anchor, path, { scrollIntoView: true });
  });
  return span;
}

/**
 * Post-render pass: make absolute local paths that are previewable into
 * clickable `.preview-path-link` spans that open an inline preview card below
 * the host message / tool card. Two shapes are covered:
 *   1. backticked paths — a `code` element whose entire text is a path;
 *   2. raw paths in plain text (Windows drive / UNC / POSIX) — only when
 *      classify() says the path is previewable, so prose stays inert.
 *
 * Raw-text linkification is idempotent: text already wrapped in
 * `.preview-path-link` or sitting inside `code`/`pre` is skipped, so repeated
 * calls on the same container never double-wrap.
 */
function linkifyPreviewPaths(container: HTMLElement): void {
  // Collect the paths we linkify this pass; registering their containing
  // directories with the main process makes a later click able to issue a
  // preview token even when the folder is not one of the static project roots
  // (e.g. agent-written output next to a file the user only attached from).
  const toRegister: string[] = [];
  // 1) Backticked full path: the whole <code> element is one path.
  const codeEls = container.querySelectorAll('code:not(.code-block code)');
  for (const el of codeEls) {
    const text = el.textContent ?? '';
    if (!isPreviewable(classify(text))) continue;
    toRegister.push(text);
    el.replaceWith(makePathLinkSpan(text));
  }
  // 2) Raw absolute local paths in plain text nodes.
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode as Text);
  for (const node of textNodes) {
    const parent = node.parentElement;
    if (!parent) continue;
    if (parent.closest('.preview-path-link')) continue; // already linked
    if (parent.closest('code, pre, .code-block')) continue; // inline code / blocks
    const text = node.nodeValue ?? '';
    const hits = findRawPathHits(text);
    if (hits.length === 0) continue;
    const doc = node.ownerDocument;
    const frag = doc.createDocumentFragment();
    let pos = 0;
    for (const hit of hits) {
      toRegister.push(hit.path);
      if (hit.start > pos) frag.appendChild(doc.createTextNode(text.slice(pos, hit.start)));
      frag.appendChild(makePathLinkSpan(hit.path));
      pos = hit.end;
    }
    if (pos < text.length) frag.appendChild(doc.createTextNode(text.slice(pos)));
    node.replaceWith(frag);
  }
  if (toRegister.length > 0) registerPreviewPaths(toRegister);
}

let __streamRenderCount = 0;
let __streamRenderMs = 0;
function renderAssistantStream(asst: { stream: HTMLElement; buffer: string }, force = false): void {
  if (frozen && !force) return;
  const __t0 = (import.meta as any).env?.DEV ? performance.now() : 0;
  try {
    asst.stream.innerHTML = renderBlocks(asst.buffer);
    attachCodeCopy(asst.stream, (text) => window.nexusDesktop.writeClipboard(text));
    hydrateImages(asst.stream);
    attachMath(asst.stream);
    linkifyPreviewPaths(asst.stream);
  } catch (err) {
    console.error('Markdown render error:', err);
    asst.stream.textContent = asst.buffer;
    showToast('渲染出错，已切换到纯文本模式', 'warning');
  } finally {
    if ((import.meta as any).env?.DEV) {
      __streamRenderCount++;
      __streamRenderMs += performance.now() - __t0;
      if (__streamRenderCount % 20 === 0) {
        console.debug('[perf] stream markdown renders', { count: __streamRenderCount, totalMs: Math.round(__streamRenderMs), avgMs: +(__streamRenderMs / __streamRenderCount).toFixed(2), buf: asst.buffer.length });
      }
    }
  }
}
let _lastStreamRenderLen = 0;
let _lastStreamRenderAt = 0;
function scheduleStreamRender(asst: { stream: HTMLElement; buffer: string }): void {
  if (streamRenderTimer) return;
  if (asst.buffer.length > STREAM_MD_MAX) return;
  if (frozen) return; // render on unfreeze/turn_end
  const now = Date.now();
  const deltaChars = asst.buffer.length - _lastStreamRenderLen;
  const deltaMs = now - _lastStreamRenderAt;
  if (_lastStreamRenderLen > 0 && deltaChars < 120 && deltaMs < 500) return;
  const delay = asst.buffer.length > 6000 ? 800 : asst.buffer.length > 2000 ? 450 : 250;
  streamRenderTimer = setTimeout(() => {
    streamRenderTimer = null;
    if (curAssistant === asst && asst.buffer && !frozen) {
      _lastStreamRenderLen = asst.buffer.length;
      _lastStreamRenderAt = Date.now();
      renderAssistantStream(asst);
    }
  }, delay);
}
function clearStreamRender(): void {
  if (streamRenderTimer) {
    clearTimeout(streamRenderTimer);
    streamRenderTimer = null;
  }
}

// ---------- attachments ----------
interface AttachInfo {
  path: string;
  name: string;
  size: number;
  isImage: boolean;
  preview?: string;
}
const attachInfos = new Map<string, AttachInfo>();

function basename(p: string): string {
  return p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? p;
}

function fmtFileSize(n: number): string {
  if (n < 1024) return t('fileSizeBytes', { n });
  if (n < 1024 * 1024) return t('fileSizeKb', { n: Math.round(n / 1024) });
  return t('fileSizeMb', { n: (n / (1024 * 1024)).toFixed(1) });
}

function renderAttachments(): void {
  attachmentsEl.innerHTML = '';
  attachmentsEl.classList.toggle('hidden', attachments.length === 0);
  for (const p of attachments) {
    const chip = document.createElement('span');
    chip.className = 'attach-chip';
    const info = attachInfos.get(p);
    if (info?.preview) {
      const img = document.createElement('img');
      img.className = 'attach-thumb';
      img.src = info.preview;
      img.alt = info.name;
      chip.appendChild(img);
    }
    const name = document.createElement('span');
    name.className = 'attach-name';
    name.textContent = info?.name ?? basename(p);
    name.title = p;
    chip.appendChild(name);
    if (info && info.size > 0) {
      const size = document.createElement('span');
      size.className = 'attach-size';
      size.textContent = fmtFileSize(info.size);
      chip.appendChild(size);
    }
    const rm = document.createElement('button');
    rm.className = 'chip-remove';
    rm.textContent = '✕';
    rm.addEventListener('click', (e) => {
      e.stopPropagation();
      attachments = attachments.filter((x) => x !== p);
      attachInfos.delete(p);
      renderAttachments();
    });
    chip.appendChild(rm);
    chip.addEventListener('click', () => {
      // Previewable types open the built-in preview panel (images expand to
      // fullscreen). Non-previewable types fall back to revealFile.
      if (isPreviewable(classify(p))) {
        void previewOpenPath(p).then((ok) => {
          if (!ok) void window.nexusDesktop.revealFile(p);
        });
      } else {
        void window.nexusDesktop.revealFile(p);
      }
    });
    chip.title = t('revealFile');
    attachmentsEl.appendChild(chip);
  }
}

async function attachFiles(paths: string[]): Promise<void> {
  const added: string[] = [];
  for (const p of paths) {
    if (p && !attachments.includes(p)) {
      attachments.push(p);
      added.push(p);
    }
  }
  if (added.length > 0) {
    // A folder the user attached a file from is as much a working directory
    // as an opened project — register it so agent output written next to it
    // previews on click instead of failing the containment check.
    registerPreviewPaths(added);
    try {
      const infos = await window.nexusDesktop.getFileInfos(added);
      for (const info of infos) attachInfos.set(info.path, info);
    } catch {}
  }
  renderAttachments();
}

// ---------- one-time attachment RAG ----------
// Independent from the common `+` attach flow above: these files are never
// turned into `@path` text in the prompt. The worker extracts and indexes them
// into a per-session transient store, and retrieval happens on send.

function ragSessionId(): string {
  return currentSessionId || '';
}

function renderRagAttachments(): void {
  if (!ragAttachmentsEl) return;
  ragAttachmentsEl.innerHTML = '';
  ragAttachmentsEl.classList.toggle('hidden', ragAttachments.length === 0);
  for (const a of ragAttachments) {
    const chip = document.createElement('span');
    chip.className = 'attach-chip';
    const name = document.createElement('span');
    name.className = 'attach-name';
    name.textContent = `◈ ${a.name}`;
    name.title = a.path;
    chip.appendChild(name);
    const size = document.createElement('span');
    size.className = 'attach-size';
    size.textContent = a.chunkCount
      ? `${fmtFileSize(a.size)} · ${a.chunkCount}块`
      : fmtFileSize(a.size);
    chip.appendChild(size);
    const rm = document.createElement('button');
    rm.className = 'chip-remove';
    rm.textContent = '✕';
    rm.title = t('ragRemove');
    rm.addEventListener('click', (e) => {
      e.stopPropagation();
      void removeRagAttachment(a.path);
    });
    chip.appendChild(rm);
    chip.addEventListener('click', () => {
      void window.nexusDesktop.revealFile(a.path);
    });
    chip.title = a.path;
    ragAttachmentsEl.appendChild(chip);
  }

  // Over the auto-inject budget the model can no longer be handed passages with
  // the message — it has to call attachments_search. Say so, or the user reads
  // an unexplained retrieval miss as a broken feature.
  if (!ragAutoInject) {
    const hint = document.createElement('span');
    hint.className = 'attach-chip rag-budget-hint';
    hint.textContent = t('ragAutoInjectOff');
    hint.title = t('ragAutoInjectOffTitle');
    ragAttachmentsEl.appendChild(hint);
  }

  if (ragAttachments.length > 1) {
    const clear = document.createElement('button');
    clear.className = 'rag-clear-btn';
    clear.type = 'button';
    clear.textContent = t('ragClear');
    clear.addEventListener('click', (e) => {
      e.stopPropagation();
      void clearRagAttachments();
    });
    ragAttachmentsEl.appendChild(clear);
  }
}

async function refreshRagAttachments(): Promise<void> {
  const sid = ragSessionId();
  if (!sid) {
    ragAttachments = [];
    ragAutoInject = true;
    renderRagAttachments();
    return;
  }
  try {
    const st = await window.nexusDesktop.ragStatus(sid);
    ragAttachments = (st.attachments ?? []).map((m: {
      path: string; name: string; size: number; chunkCount: number;
    }) => ({ path: m.path, name: m.name, size: m.size, chunkCount: m.chunkCount ?? 0 }));
    ragAutoInject = st.autoInject !== false;
  } catch {
    ragAttachments = [];
    ragAutoInject = true;
  }
  renderRagAttachments();
}

async function clearRagAttachments(): Promise<void> {
  const sid = ragSessionId();
  if (!sid || ragAttachments.length === 0) return;
  if (!(await confirmDialog(t('ragClearConfirm')))) return;
  try {
    await window.nexusDesktop.ragClear(sid);
  } catch {}
  await refreshRagAttachments();
}

async function removeRagAttachment(path: string): Promise<void> {
  const sid = ragSessionId();
  if (!sid) return;
  try {
    await window.nexusDesktop.ragRemove(sid, path);
  } catch {}
  await refreshRagAttachments();
}

interface RagIngestOutcome {
  path: string;
  name: string;
  ok: boolean;
  reason?: string;
  package?: string;
}

async function addRagFiles(): Promise<void> {
  const sid = ragSessionId();
  if (!sid) return;
  const res = await window.nexusDesktop.ragPickFile();
  if (res.canceled || !res.paths.length) return;
  try {
    const out = (await window.nexusDesktop.ragIngest(sid, res.paths)) as { results?: RagIngestOutcome[] };
    await refreshRagAttachments();
    const failed = (out.results ?? []).filter((r) => !r.ok);
    if (failed.length) {
      const detail = failed
        .map((r) => `${r.name}(${ragReasonLabel(r.reason, r.package)})`)
        .join(', ');
      // One actionable follow-up beats a bare list of failures: when the only
      // thing that went wrong was a missing extractor package, say which one
      // and where to install it.
      const pkg = failed.find((r) => r.package)?.package;
      showToast(pkg ? `${detail} — ${t('ragInstallExtractor', { pkg })}` : detail, 'warning', 8000);
    }
  } catch (err) {
    showToast(`${t('ragIngestFailed')}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

ragAttachBtn?.addEventListener('click', () => {
  void addRagFiles();
});

// ---------- sessions ----------
// Electron renderers don't implement window.prompt/confirm; provide modal ones.
function confirmDialog(msg: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const overlay = $('#confirm-overlay') as HTMLElement;
    const msgEl = $('#confirm-msg') as HTMLElement;
    msgEl.textContent = msg;
    overlay.classList.remove('hidden');
    positionOverlayToRenderArea(overlay);
    trapFocus(overlay.querySelector('.modal')!);
    const cleanup = (val: boolean) => {
      overlay.classList.add('hidden');
      overlay.querySelectorAll('button').forEach((b) => b.replaceWith(b.cloneNode(true)));
      resolve(val);
    };
    const ok = overlay.querySelector('#confirm-ok') as HTMLElement;
    const cancel = overlay.querySelector('#confirm-cancel') as HTMLElement;
    ok.addEventListener('click', () => cleanup(true));
    cancel.addEventListener('click', () => cleanup(false));
  });
}

function promptDialog(title: string, initial: string): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    const overlay = $('#rename-overlay') as HTMLElement;
    const h3 = overlay.querySelector('h3') as HTMLElement;
    const input = $('#rename-input') as HTMLInputElement;
    h3.textContent = title;
    input.value = initial;
    overlay.classList.remove('hidden');
    positionOverlayToRenderArea(overlay);
    trapFocus(overlay.querySelector('.modal')!);
    input.focus();
    input.select();
    const cleanup = (val: string | null) => {
      overlay.classList.add('hidden');
      overlay.removeEventListener('click', onOverlay);
      overlay.querySelectorAll('button').forEach((b) => b.replaceWith(b.cloneNode(true)));
      resolve(val);
    };
    const ok = overlay.querySelector('#rename-ok') as HTMLElement;
    const cancel = overlay.querySelector('#rename-cancel') as HTMLElement;
    const onOk = () => cleanup(input.value.trim() || null);
    const onCancel = () => cleanup(null);
    const onOverlay = (ev: MouseEvent) => {
      if (ev.target === overlay) onCancel();
    };
    ok.addEventListener('click', onOk);
    cancel.addEventListener('click', onCancel);
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') onOk();
      else if (ev.key === 'Escape') onCancel();
    });
    overlay.addEventListener('click', onOverlay);
  });
}

let searchQuery = '';
let pinnedIds: string[] = [];

async function togglePin(id: string): Promise<void> {
  const wasPinned = pinnedIds.includes(id);
  pinnedIds = pinnedIds.filter((x) => x !== id);
  if (!wasPinned) pinnedIds.push(id);
  try {
    await window.nexusDesktop.setPinned(pinnedIds);
  } catch {}
  await refreshSessions();
}

function addSessionRow(s: SessionInfo, pinned: boolean, activeId?: string): void {
  const li = document.createElement('li');
  li.classList.toggle('active', s.id === (activeId ?? currentSessionId));
  li.classList.toggle('pinned', pinned);
  const name = document.createElement('span');
  name.className = 'session-name';
  name.textContent = s.name || s.id;
  name.addEventListener('click', () => void openTab(s.id, s.name));
  const meta = document.createElement('span');
  meta.className = 'session-meta';
  meta.textContent = `${s.provider} · ${s.model ?? ''}`;
  const actions = document.createElement('div');
  actions.className = 'session-actions';
  const pinBtn = document.createElement('button');
  pinBtn.className = 'session-action sa-pin' + (pinned ? ' active' : '');
  pinBtn.replaceChildren(iconEl('pin', 'icon icon-sm'));
  pinBtn.title = pinned ? t('unpin') : t('pin');
  pinBtn.setAttribute('aria-label', pinBtn.title);
  pinBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    void togglePin(s.id);
  });
  const renameBtn = document.createElement('button');
  renameBtn.className = 'session-action sa-rename';
  renameBtn.replaceChildren(iconEl('pencil', 'icon icon-sm'));
  renameBtn.title = t('rename');
  renameBtn.setAttribute('aria-label', t('rename'));
  renameBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const newName = await promptDialog(t('renameSession'), s.name);
    if (newName) {
      await window.nexusDesktop.renameSession(s.id, newName);
      await refreshSessions();
    }
  });
  const delBtn = document.createElement('button');
  delBtn.className = 'session-action sa-delete';
  delBtn.replaceChildren(iconEl('trash', 'icon icon-sm'));
  delBtn.title = t('delete');
  delBtn.setAttribute('aria-label', t('delete'));
  delBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const ok = await confirmDialog(t('deleteConfirm', { name: s.name }));
    if (!ok) return;
    try {
      await window.nexusDesktop.deleteSession(s.id);
      delete mcpPrefs[s.id];
      saveMcpPrefs();
      clearMsgCache(s.id);
      fullyLoadedSessions.delete(s.id);
      pinnedIds = pinnedIds.filter((x) => x !== s.id);
      showToast(`会话「${s.name}」已删除`, 'success');
      if (currentSessionId === s.id) {
        // Deleting the active session must NOT create a new one. Clear the
        // view; the core agent's current session is unset by deleteSession,
        // so the next message lazily starts a fresh session (chat()).
        currentSessionId = '';
        disposeAllInlineCards();
        messagesEl.innerHTML = '';
        toolCards.clear();
        tasks.clear();
        renderTasks();
        curAssistant = null;
        curThinking = null;
        msgItems = [];
        msgOffset = 0;
        msgTotal = 0;
        msgUserBefore = 0;
        msgWindowStart = 0;
        rsideToken.textContent = '—';
        rsideToken.title = '';
      }
      await refreshSessions();
      if (currentSessionId === '') await refreshSidebarSession();
    } catch (err) {
      showToast('删除会话失败', 'error');
      console.error('Delete session error:', err);
    }
  });
  actions.appendChild(pinBtn);
  actions.appendChild(renameBtn);
  actions.appendChild(delBtn);
  li.appendChild(name);
  li.appendChild(meta);
  li.appendChild(actions);
  sessionListEl.appendChild(li);
}

/** Monotonic token so a superseded refresh (both were already in flight)
 *  never overwrites the newer list with stale rows. */
let refreshSessionsSeq = 0;

async function refreshSessions(activeId?: string): Promise<void> {
  // Show skeleton loading state
  sessionListEl.innerHTML = '';
  for (let i = 0; i < 5; i++) {
    sessionListEl.appendChild(createSkeleton('session'));
  }
  const seq = ++refreshSessionsSeq;

  // `includeAcp` is filled in by the main process from the shared
  // `includeAcpSessions` config switch, so the sidebar follows the core flag.
  const opts = { excludeMock: true, search: searchQuery || undefined };
  // Pinned lookup + both page reads run concurrently: listSessions is served
  // straight from the DB by the main process, so these are three independent
  // ~ms reads rather than a serial chain behind worker init.
  const [pinned, pinnedRes, pageRes] = await Promise.all([
    window.nexusDesktop.getPinned().catch(() => pinnedIds),
    window.nexusDesktop.listSessions({ limit: 500, ...opts }).catch(() => null),
    window.nexusDesktop.listSessions({
      limit: SESSION_PAGE_SIZE,
      offset: sessionPage * SESSION_PAGE_SIZE,
      ...opts,
    }),
  ]);
  if (seq !== refreshSessionsSeq) return;
  pinnedIds = pinned;
  const pinnedSet = new Set(pinnedIds);
  const pinnedItems: SessionInfo[] = pinnedRes ? pinnedRes.items.filter((s) => pinnedSet.has(s.id)) : [];
  const { items: sessions, total } = pageRes;
  sessionTotal = total;
  for (const s of [...pinnedItems, ...sessions]) {
    if (s.name) tabNames.set(s.id, s.name);
  }
  sessionListEl.innerHTML = '';
  if (pinnedItems.length > 0) {
    const grp = document.createElement('li');
    grp.className = 'session-group';
    grp.textContent = t('pinnedSessions');
    sessionListEl.appendChild(grp);
    for (const s of pinnedItems) addSessionRow(s, true, activeId);
  }
  const rest = sessions.filter((s) => !pinnedSet.has(s.id));
  if (rest.length === 0 && pinnedItems.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'session-empty';
    empty.textContent = searchQuery ? t('noSearchResults') : '—';
    sessionListEl.appendChild(empty);
  } else {
    for (const s of rest) addSessionRow(s, false, activeId);
  }
  const pages = Math.max(1, Math.ceil(total / SESSION_PAGE_SIZE));
  if (sessionPage >= pages) sessionPage = pages - 1;
  pagerPrevEl.disabled = sessionPage <= 0;
  pagerNextEl.disabled = sessionPage >= pages - 1;
  pagerInfoEl.textContent = t('pagerInfo', { page: sessionPage + 1, pages, total });
  sessionPagerEl.classList.toggle('hidden', total === 0);
}

// ---------- history windowing + cache helpers ----------
/** Displayable user rows only — worker blocks are skipped everywhere so the
 *  regenerate() user index matches AgentService (same markers). */
let _curUserRowsRef: StoredMsg[] | null = null;
let _curUserRowsCount = 0;
function countUserRows(rows: StoredMsg[]): number {
  if (rows === _curUserRowsRef) return _curUserRowsCount;
  _curUserRowsRef = rows;
  _curUserRowsCount = rows.filter((r) => r.role === 'user' && !isWorkerBlockText(String(r.content ?? ''))).length;
  return _curUserRowsCount;
}

interface ToolCallInfo {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/** Parse toolCalls JSON from an assistant row into id→name→args triples. */
function parseToolCalls(json: string | undefined): ToolCallInfo[] {
  if (!json) return [];
  try {
    const arr = JSON.parse(json);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((tc: any) => tc?.id && (tc?.function?.name || tc?.name))
      .map((tc: any) => {
        const rawArgs = tc.function?.args ?? tc.input ?? {};
        const args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;
        return {
          id: tc.id,
          name: tc.function?.name ?? tc.name ?? 'unknown',
          args: args ?? {}
        };
      });
  } catch {
    return [];
  }
}

/** Render one persisted message row into the history view. */
function renderHistoryRow(m: StoredMsg, toolCallInfoMap?: Map<string, ToolCallInfo>): void {
  if (m.role === 'user') {
    const raw = String(m.content ?? '');
    // Harness-synthesized user rows (bg-job wake, auto-continue/recovery,
    // checkpoints, raw corrections) are never authored by the user — tag them
    // as noise so the switch can hide them without touching real messages.
    if (isHarnessPromptText(raw)) {
      addUser(raw, m.id, { noise: true });
      return;
    }
    // A persisted mid-turn follow-up is wrapped in <user_steer>. Show the
    // speaker's original text plus a tag instead of leaking the raw XML.
    // Harness corrections share that wrapper; keep them out of the human
    // bubble (and behind the noise filter) while preserving mixed user text.
    const steered = parseUserSteerBlock(raw);
    if (steered !== null) {
      const { userText, corrections } = splitHarnessCorrections(steered);
      if (corrections.length === 0) {
        addUser(steered, m.id, { tag: t('steerHistoryTag') });
      } else if (!userText) {
        addUser(steered, m.id, { tag: t('steerHistoryTag'), noise: true });
      } else {
        addUser(userText, m.id, { tag: t('steerHistoryTag') });
        for (const correction of corrections) addSystem(correction, 'noise');
      }
    } else {
      addUser(raw, m.id);
    }
  } else if (m.role === 'assistant') {
    if (m.thinking) addThinkingBlock(String(m.thinking));
    const toolCalls = parseToolCalls(m.toolCalls);
    if (toolCalls.length > 0) {
      for (const tc of toolCalls) {
        const card = document.createElement('div');
        card.className = 'tool-card collapsed';
        card.dataset.toolCallId = tc.id;
        const header = document.createElement('button');
        header.className = 'tool-header';
        const chevron = document.createElement('span');
        chevron.className = 'tool-chevron';
        chevron.textContent = '▸';
        const name = document.createElement('span');
        name.className = 'tool-name';
        name.textContent = `🔧 ${tc.name}`;
        header.appendChild(chevron);
        header.appendChild(name);
        const args = document.createElement('div');
        args.className = 'tool-args hidden';
        args.textContent = JSON.stringify(tc.args ?? {}, null, 2);
        linkifyPreviewPaths(args); // paths in the restored args JSON become clickable
        card.appendChild(header);
        card.appendChild(args);
        messagesEl.appendChild(card);
        header.addEventListener('click', () => {
          const collapsed = card.classList.toggle('collapsed');
          chevron.textContent = collapsed ? '▸' : '▾';
          args.classList.toggle('hidden', collapsed);
          const resultEl = card.querySelector('.tool-result');
          if (resultEl) resultEl.classList.toggle('hidden', collapsed);
        });
      }
    }
    if (m.content) {
      const asst = ensureAssistant();
      asst.buffer = stripProtocolXml(String(m.content)).replace(/^[\s\u00a0]+/, '');
      renderAssistantStream(asst);
      asst.stream.classList.remove('streaming');
      curAssistant = null;
    }
  } else if (m.role === 'tool' && m.content) {
    const tcId = String(m.toolCallId ?? '');
    const content = String(m.content);
    // The tool-call args (name + args) live on the assistant row, keyed by the
    // same tool_call_id. Some tools (get_file_info, read_text_file, …) return
    // ONLY metadata and never echo the path in the result text, so the path is
    // recoverable solely from `args`. Always look up the args, not just the
    // name, so inspection-style tools restore their preview too.
    const tcInfo = toolCallInfoMap?.get(tcId);
    const existingCard = tcId ? messagesEl.querySelector(`[data-tool-call-id="${tcId}"]`) : null;
    let anchorEl: HTMLElement;
    if (existingCard) {
      const resultEl = document.createElement('div');
      resultEl.className = 'tool-result hidden';
      resultEl.textContent = content;
      linkifyPreviewPaths(resultEl); // paths in the restored result text become clickable
      existingCard.appendChild(resultEl);
      anchorEl = existingCard as HTMLElement;
    } else {
      anchorEl = addToolResultBlock(content, tcInfo?.name);
    }
    // Restore generated-media previews in history: file_ready only lives for
    // the live turn, so without this the produced file disappears on reload and
    // only the backticked path text is left behind. Pass the original args so
    // tools whose result text omits the path (get_file_info & friends) still
    // restore. Images mount eagerly (their thumbnail is the content); every
    // other previewable kind is recorded on the card and mounted lazily on
    // first expand, so a result listing many files never requests a token for
    // all of them at render time.
    const plan = partitionPreviewPaths(findPreviewablePaths(tcInfo?.args, content));
    for (const p of plan.eager) openInlinePreviewCard(anchorEl, p);
    if (plan.deferred.length && anchorEl.classList.contains('tool-card')) {
      stampDeferredPreviews(anchorEl, plan.deferred);
    }
  }
}

/** Collapsed tool-result card for restored history rows.
 *  Content hydrates on first expand.
 *  Artifact envelopes skip the collapse entirely and render the preview card.
 *  Returns the element the caller can anchor further content (preview cards)
 *  after. */
function addToolResultBlock(content: string, toolName?: string): HTMLElement {
  const artifactEl = tryMountArtifact(content);
  if (artifactEl) {
    messagesEl.appendChild(artifactEl);
    return artifactEl;
  }
  const card = document.createElement('div');
  card.className = 'tool-card collapsed';
  const header = document.createElement('button');
  header.className = 'tool-header';
  const chevron = document.createElement('span');
  chevron.className = 'tool-chevron';
  chevron.textContent = '▸';
  const name = document.createElement('span');
  name.className = 'tool-name';
  name.textContent = toolName ? `🔧 ${toolName}` : '🔧 tool result';
  header.appendChild(chevron);
  header.appendChild(name);
  const result = document.createElement('div');
  result.className = 'tool-result hidden';
  card.appendChild(header);
  card.appendChild(result);
  messagesEl.appendChild(card);
  let filled = false;
  header.addEventListener('click', () => {
    const collapsed = card.classList.toggle('collapsed');
    chevron.textContent = collapsed ? '▸' : '▾';
    if (!collapsed) {
      if (!filled) {
        result.textContent = content;
        linkifyPreviewPaths(result); // paths in the restored result text become clickable
        filled = true;
      }
      result.classList.remove('hidden');
    } else {
      result.classList.add('hidden');
    }
  });
  return card;
}

/** Largeness threshold: above this we render the slash card collapsed by default
 *  so a huge /plan or /tasks dump doesn't dominate the screen. */
const SLASH_AUTO_COLLAPSE_CHARS = 2000;
const SLASH_AUTO_COLLAPSE_LINES = 50;

function slashShouldCollapse(content: string): boolean {
  return content.length > SLASH_AUTO_COLLAPSE_CHARS || content.split('\n').length > SLASH_AUTO_COLLAPSE_LINES;
}

/** Build a collapsible slash-output card DOM. Returns the card plus its body
 *  and chevron so live streaming can append to `body` and toggle collapse. */
function makeSlashCardEl(command: string, content: string): SlashCardRec {
  const card = document.createElement('div');
  card.className = 'slash-card';
  const header = document.createElement('button');
  header.className = 'slash-header';
  const chevron = document.createElement('span');
  chevron.className = 'slash-chevron';
  const name = document.createElement('span');
  name.className = 'slash-name';
  name.textContent = `⌨ ${command}`;
  header.appendChild(chevron);
  header.appendChild(name);

  const openBtn = document.createElement('button');
  openBtn.className = 'slash-open-btn';
  openBtn.textContent = '📄';
  openBtn.title = t('openLog');
  openBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    void window.nexusDesktop.getSlashLogPath(currentSessionId).then((p) => {
      if (p) void window.nexusDesktop.revealFile(p);
    }).catch(() => {});
  });
  header.appendChild(openBtn);

  const body = document.createElement('div');
  body.className = 'slash-body hidden';
  body.textContent = content;

  const setCollapsed = (collapsed: boolean) => {
    card.classList.toggle('collapsed', collapsed);
    chevron.textContent = collapsed ? '▸' : '▾';
    body.classList.toggle('hidden', collapsed);
  };
  header.addEventListener('click', () => setCollapsed(!card.classList.contains('collapsed')));

  card.appendChild(header);
  card.appendChild(body);
  // Start collapsed only when the content is already known to be large (history
  // cards). Live cards start empty → expanded so streaming is visible; the
  // slash_end handler collapses them once if they grow large.
  setCollapsed(slashShouldCollapse(content));
  return { card, body, chevron };
}

/** Re-insert slash-log cards after a history re-render. Each card renders only
 *  while its slash-input message (matched by data-mid) is present in the loaded
 *  message window, and is placed right after it. Cards whose anchor isn't loaded
 *  are skipped — they surface naturally once paging loads their anchor, so they
 *  never pile up at the top or get dumped at the conversation tail. `slashLog`
 *  comes from the per-session in-memory cache (refreshSlashLog), so repeated
 *  re-renders produce the same stable layout. Call after any
 *  renderMessageWindow() so reloads / load-earlier don't drop them. */
function insertSlashCards(): void {
  if (slashLog.length === 0) return;
  for (const e of slashLog) {
    // /clear entries have no anchorId and must never render as a card — they
    // are pure state mutations. Old log files may still contain them; skip.
    if (/^\/clear(?:\s|$)/i.test(e.command)) continue;
    if (e.anchorId == null) continue;
    const anchor = messagesEl.querySelector(`[data-mid="${e.anchorId}"]`);
    if (!anchor) continue;
    const rec = makeSlashCardEl(e.command, e.content);
    if (anchor.nextSibling) messagesEl.insertBefore(rec.card, anchor.nextSibling);
    else messagesEl.appendChild(rec.card);
  }
}

/** Bind the active session to its cached slash log, fetching from disk only on
 *  the first restore of the session in this app run. Later tab switches, worker
 *  restarts and load-earlier re-renders reuse the cache. */
async function refreshSlashLog(sessionId: string): Promise<void> {
  if (!slashLogFetched.has(sessionId)) {
    try {
      slashLogCache.set(sessionId, await window.nexusDesktop.getSlashLog(sessionId));
    } catch {
      slashLogCache.set(sessionId, []);
    }
    slashLogFetched.add(sessionId);
  }
  slashLog = slashLogCache.get(sessionId) ?? [];
  insertSlashCards();
}

/** Rebuild the visible history window from the loaded rows. `scroll=false`
 *  preserves the caller's scroll position (used when prepending older rows). */
function renderMessageWindow(scroll = true): void {
  disposeAllInlineCards();
  messagesEl.innerHTML = '';
  stickToBottom = !!scroll;
  unseenBottomCount = 0;
  updateScrollBottomBtn();
  toolCards.clear();
  tasks.clear();
  renderTasks();
  curAssistant = null;
  curThinking = null;
  userMessageSeq = msgUserBefore + countUserRows(msgItems.slice(0, msgWindowStart));
  // Show the "load earlier" button whenever there are unloaded older rows
  // (msgOffset > 0), regardless of where the current window starts.
  if (msgOffset > 0) {
    const bar = document.createElement('div');
    bar.className = 'load-earlier';
    const btn = document.createElement('button');
    btn.className = 'btn ghost small';
    btn.textContent = t('loadEarlier');
    btn.addEventListener('click', () => void loadEarlier());
    // Hover hint + right-click bulk load live ONLY on this control. Do not bind
    // them to the message list: a tooltip/context menu anywhere else would be
    // an unrelated affordance and would fire while reading the transcript.
    bar.title = t('loadEarlierHint');
    btn.title = t('loadEarlierHint');
    bar.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      void loadAllEarlier();
    });
    bar.appendChild(btn);
    messagesEl.appendChild(bar);
  }
  const toolCallInfoMap = new Map<string, ToolCallInfo>();
  for (const row of msgItems) {
    if (row.role === 'assistant') {
      for (const tc of parseToolCalls(row.toolCalls)) {
        toolCallInfoMap.set(tc.id, tc);
      }
    }
  }
  for (let i = msgWindowStart; i < msgItems.length; i++) renderHistoryRow(msgItems[i], toolCallInfoMap);
  if (scroll) scrollToBottom(true);
}

/** Load the previous window of history above the currently visible region. */
async function loadEarlier(): Promise<void> {
  if (msgOffset <= 0 || busy) return;
  const prev = await window.nexusDesktop.getMessages(currentSessionId, {
    limit: MSG_WINDOW,
    offset: Math.max(0, msgOffset - MSG_WINDOW),
  });
  const distFromBottom = messagesEl.scrollHeight - messagesEl.scrollTop;
  msgItems = [...prev.items, ...msgItems];
  msgOffset = Math.max(0, msgOffset - MSG_WINDOW);
  msgUserBefore = prev.userBefore;
  msgWindowStart = 0;
  renderMessageWindow(false);
  insertSlashCards();
  messagesEl.scrollTop = messagesEl.scrollHeight - distFromBottom;
}

/** Read every message row for a session. The DB clamps a single page to 500
 *  rows, so walk it in pages rather than asking for one oversized window. */
async function fetchAllHistory(sessionId: string): Promise<{
  items: StoredMsg[];
  total: number;
  userBefore: number;
}> {
  const first = await window.nexusDesktop.getMessages(sessionId, {
    limit: HISTORY_PAGE,
    offset: 0,
  });
  let items = first.items;
  let total = first.total;
  while (items.length < total) {
    const next = await window.nexusDesktop.getMessages(sessionId, {
      limit: HISTORY_PAGE,
      offset: items.length,
    });
    if (next.items.length === 0) break;
    items = items.concat(next.items);
    total = next.total;
  }
  return { items, total, userBefore: first.userBefore };
}

/** Right-click action on the "load earlier" control: replace the windowed
 *  transcript with the session's entire history in one pass. Kept out of the
 *  busy path for the same reason as loadEarlier() — re-rendering detaches the
 *  live streaming nodes. */
async function loadAllEarlier(): Promise<void> {
  if (!currentSessionId || msgOffset <= 0 || busy || loadingAllHistory) return;
  const sessionId = currentSessionId;
  const bar = messagesEl.querySelector('.load-earlier');
  const btn = bar?.querySelector<HTMLButtonElement>('button');
  loadingAllHistory = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = t('loadingAllHistory');
  }
  const distFromBottom = messagesEl.scrollHeight - messagesEl.scrollTop;
  try {
    const fresh = await fetchAllHistory(sessionId);
    // The user switched tabs while the pages were in flight: the result no
    // longer describes the visible conversation.
    if (sessionId !== currentSessionId) return;
    fullyLoadedSessions.add(sessionId);
    msgItems = fresh.items;
    msgTotal = fresh.total;
    msgOffset = 0;
    msgUserBefore = fresh.userBefore;
    msgWindowStart = 0;
    renderMessageWindow(false);
    insertSlashCards();
    messagesEl.scrollTop = messagesEl.scrollHeight - distFromBottom;
  } catch (err) {
    showToast(t('loadAllFailed'), 'error');
    console.error('Load all history error:', err);
    if (btn) {
      btn.disabled = false;
      btn.textContent = t('loadEarlier');
    }
  } finally {
    loadingAllHistory = false;
  }
}

// localStorage cache of the latest loaded history window, so resuming a session
// paints instantly and reconciles with fresh data in the background.
const MAX_MSG_CACHE_SESSIONS = 5;
interface MsgCache {
  items: StoredMsg[];
  total: number;
  userBefore: number;
  ts: number;
}
function msgCacheKey(id: string): string {
  return `nexus.msgCache.${id}`;
}
function loadMsgCache(id: string): MsgCache | null {
  try {
    const raw = localStorage.getItem(msgCacheKey(id));
    if (!raw) return null;
    const c = JSON.parse(raw) as MsgCache;
    if (!Array.isArray(c.items) || typeof c.total !== 'number') return null;
    return c;
  } catch {
    return null;
  }
}
function saveMsgCache(id: string, fresh: { items: StoredMsg[]; total: number; userBefore: number }): void {
  try {
    // Only the tail is persisted: the cache is for instant first paint, and a
    // fully-expanded history window would blow the localStorage quota.
    const items = fresh.items.length > MSG_WINDOW ? fresh.items.slice(-MSG_WINDOW) : fresh.items;
    const dropped = fresh.items.length - items.length;
    const userBefore =
      fresh.userBefore + (dropped > 0 ? countUserRows(fresh.items.slice(0, dropped)) : 0);
    localStorage.setItem(
      msgCacheKey(id),
      JSON.stringify({ items, total: fresh.total, userBefore, ts: Date.now() }),
    );
    // Prune stale entries so the cache never grows unbounded.
    const keys: Array<{ key: string; ts: number }> = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)!;
      if (key.startsWith('nexus.msgCache.')) {
        let ts = 0;
        try {
          ts = (JSON.parse(localStorage.getItem(key) ?? '{}') as MsgCache).ts ?? 0;
        } catch {}
        keys.push({ key, ts });
      }
    }
    keys.sort((a, b) => b.ts - a.ts);
    for (const k of keys.slice(MAX_MSG_CACHE_SESSIONS)) localStorage.removeItem(k.key);
  } catch {}
}
function clearMsgCache(id: string): void {
  try {
    localStorage.removeItem(msgCacheKey(id));
  } catch {}
}
function sameTail(a: StoredMsg[], b: StoredMsg[]): boolean {
  if (a.length !== b.length) return false;
  const la = a[a.length - 1];
  const lb = b[b.length - 1];
  if (!la || !lb) return a.length === b.length;
  return la.content === lb.content && (la.thinking ?? '') === (lb.thinking ?? '') && (la.toolCalls ?? '') === (lb.toolCalls ?? '');
}

function applyMsgWindow(fresh: { items: StoredMsg[]; total: number; userBefore: number }): void {
  msgItems = fresh.items;
  msgTotal = fresh.total;
  msgOffset = fresh.total - fresh.items.length;
  msgUserBefore = fresh.userBefore;
  msgWindowStart = 0;
}

/** Refetch the session's latest window into msgItems + cache (no re-render). */
async function syncMsgCache(sessionId: string): Promise<void> {
  if (!sessionId) return;
  try {
    // A session explicitly expanded via right-click stays fully loaded across
    // turns and transcript edits; anything else keeps the bounded window.
    const fresh = fullyLoadedSessions.has(sessionId)
      ? await fetchAllHistory(sessionId)
      : await window.nexusDesktop.getMessages(sessionId, { last: MSG_WINDOW });
    applyMsgWindow(fresh);
    saveMsgCache(sessionId, fresh);
  } catch {}
}

async function startNewSession(): Promise<void> {
  // A background-job hold on the current session must NOT block a new session
  // (jobs keep running in the background); only renderer-owned work does.
  if (ownsWork()) return;
  disposeAllInlineCards();
  messagesEl.innerHTML = '';
  toolCards.clear();
  tasks.clear();
  renderTasks();
  curAssistant = null;
  curThinking = null;
  await openNewTab();
}

/** Show the blank-slate hint when no session/tab is active (no auto-create). */
function showChatEmpty(): void {
  chatEmptyEl.textContent = t('chatEmptyHint');
  chatEmptyEl.classList.remove('hidden');
  // No session → nothing to freeze; hide the lock and release any stale one.
  freezeBtn.classList.add('hidden');
  setFrozen(false);
}

function hideChatEmpty(): void {
  chatEmptyEl.classList.add('hidden');
  freezeBtn.classList.remove('hidden');
}

async function startOrResumeLatestSession(): Promise<void> {
  // Resume the latest session that actually has content — empty-context
  // sessions (CLI scratch / AI-intermediary noise) are excluded, and inner-test
  // sessions (model contains "mock") never surface at all.
  const { items: sessions } = await window.nexusDesktop.listSessions({
    limit: SESSION_PAGE_SIZE,
    offset: 0,
    excludeMock: true,
    excludeEmpty: true,
  });
  const latest = sessions[0];
  if (latest) {
    // Open as a tab (session worker) so it doesn't share the global worker.
    await openTab(latest.id, latest.name);
    return;
  }
  showChatEmpty();
}

// ---------- multi-tab: per-session worker tabs ----------
// Each open tab maps to an independent agent worker process (main-side
// SessionWorkers). Chat/abort/provider/model calls are routed to the active
// tab's session id; events stream in on the tab channel and are only rendered
// when they belong to the currently visible tab, so a background tab can keep
// running without corrupting the focused conversation.

function resetViewState(): void {
  setFrozen(false); // the per-session freeze lives and dies with the session
  if (curAssistant) curAssistant.stream.classList.remove('streaming');
  disposeAllInlineCards();
  messagesEl.innerHTML = '';
  hideFanoutDock(); // the dock belongs to the tab being left; the next switch repaints it
  toolCards.clear();
  tasks.clear();
  renderTasks();
  curAssistant = null;
  curThinking = null;
  curSlash = null;
  curSlashAnchorId = undefined;
  slashLog = [];
  userMessageSeq = 0;
  msgItems = [];
  msgOffset = 0;
  msgTotal = 0;
  msgUserBefore = 0;
  msgWindowStart = 0;
}

function tabName(sessionId: string): string {
  return tabNames.get(sessionId) || sessionId.slice(0, 14);
}

function tabAddButton(): HTMLElement {
  const btn = document.createElement('button');
  btn.className = 'tab-add';
  btn.replaceChildren(iconEl('plus', 'icon icon-sm'));
  btn.title = t('tabsAddHint');
  btn.setAttribute('aria-label', t('tabsAddHint'));
  btn.addEventListener('click', () => void openNewTab());
  return btn;
}

function tabChip(tab: TabInfo): HTMLElement {
  const chip = document.createElement('div');
  chip.className = 'tab' + (tab.sessionId === activeTabId ? ' active' : '') + (tab.loading ? ' loading' : '');
  const busy = document.createElement('span');
  busy.className = 'tab-busy' + (tab.busy ? ' on' : '');
  busy.title = tab.busy ? t('tabsBusy') : '';
  const name = document.createElement('span');
  name.className = 'tab-name';
  name.textContent = tabName(tab.sessionId);
  const close = document.createElement('button');
  close.className = 'tab-close';
  close.replaceChildren(iconEl('x', 'icon icon-sm'));
  close.title = t('tabsCloseHint');
  close.setAttribute('aria-label', t('tabsCloseHint'));
  close.disabled = !!tab.loading;
  close.addEventListener('click', (e) => {
    e.stopPropagation();
    void closeTabs([tab.sessionId]);
  });
  chip.append(busy, name, close);
  chip.addEventListener('click', () => {
    if (!tab.loading) void switchTab(tab.sessionId);
  });
  chip.addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    openTabContextMenu(tab.sessionId, ev);
  });
  chip.title = tab.sessionId;
  return chip;
}

function renderTabBar(): void {
  tabBarEl.innerHTML = '';
  if (tabs.size === 0) {
    const empty = document.createElement('span');
    empty.className = 'tab-bar-empty';
    empty.textContent = t('tabsEmpty');
    empty.title = t('tabsAddHint');
    tabBarEl.append(empty, tabAddButton());
    return;
  }
  for (const tab of tabs.values()) tabBarEl.appendChild(tabChip(tab));
  tabBarEl.appendChild(tabAddButton());
}

// ---------- tab right-click menu ----------
// Same dismissal model as the file browser's row menu: listeners attach on the
// next tick so the opening gesture can't immediately dismiss the menu.
let tabMenuEl: HTMLDivElement | null = null;
let tabMenuOff: (() => void) | null = null;

function closeTabMenu(): void {
  if (tabMenuOff) {
    tabMenuOff();
    tabMenuOff = null;
  }
  if (tabMenuEl) {
    tabMenuEl.remove();
    tabMenuEl = null;
  }
}

function tabMenuItem(label: string, run: () => void): HTMLButtonElement {
  const item = document.createElement('button');
  item.type = 'button';
  item.className = 'tab-menu-item';
  item.setAttribute('role', 'menuitem');
  item.textContent = label;
  item.addEventListener('click', () => {
    closeTabMenu();
    run();
  });
  return item;
}

function tabMenuSeparator(): HTMLElement {
  const sep = document.createElement('div');
  sep.className = 'tab-menu-sep';
  sep.setAttribute('role', 'separator');
  return sep;
}

// ---------- T2-3: git worktree task isolation ----------
/** Resolve a tab's working directory for git/worktree operations. */
async function worktreeTabCwd(sessionId: string): Promise<string> {
  const known = tabs.get(sessionId)?.cwd;
  if (known) return known;
  try {
    const st = await window.nexusDesktop.getTabStatus(sessionId);
    if (st?.cwd) return st.cwd;
  } catch { /* fall through to the active project dir */ }
  return currentProjectDir();
}

/** "Open in New Worktree": create a worktree from the tab's repo, then branch a
 *  new tab whose cwd is the worktree while inheriting project memory (FR-3.4). */
async function createWorktreeFromTab(sessionId: string): Promise<void> {
  const cwd = await worktreeTabCwd(sessionId);
  if (!cwd) { showToast(t('fbNoProject'), 'warning'); return; }
  const name = await promptDialog(t('worktreeNamePrompt'), '');
  if (!name) return;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)
      || name.includes('..') || name.endsWith('.') || name.endsWith('.lock') || name.length > 80) {
    showToast(t('worktreeExists'), 'error');
    return;
  }
  // AC-4: creating from HEAD is safe with a dirty tree, but surface a hint.
  try {
    const st = await window.nexusDesktop.getGitStatus(cwd);
    if (st.isRepo && (st.statuses?.length ?? 0) > 0) showToast(t('worktreeDirtyHint'), 'warning', 6000);
  } catch { /* non-fatal */ }
  const res = await window.nexusDesktop.worktreeCreate(cwd, name);
  if (!res.ok || !res.path) {
    showToast(res.code === 'exists' ? t('worktreeExists') : `${t('worktreeCreateFailed')}${res.error ?? ''}`, 'error');
    return;
  }
  const opened = await window.nexusDesktop.openNewSession({ cwd: res.path, prevSessionId: sessionId });
  if (!opened.ok || !opened.sessionId) {
    showToast(`${t('tabsOpenFailed')}${opened.reason ?? ''}`, 'error');
    return;
  }
  // startSession() inherits the parent's projectDir; override it with the
  // worktree path so openTab binds the worker to the isolated workspace.
  try { await window.nexusDesktop.setSessionMetadata(opened.sessionId, { projectDir: res.path }); } catch { /* best effort */ }
  tabs.set(opened.sessionId, {
    sessionId: opened.sessionId, provider: status.provider, model: status.model,
    busy: false, cwd: res.path,
  });
  await openTab(opened.sessionId);
  showToast(t('worktreeCreated'), 'success');
}

/** "Manage Worktrees": list the repo's worktrees and allow removing ones that
 *  are no longer open in any tab (FR-3.5 / AC-5). */
async function manageWorktreesForTab(sessionId: string): Promise<void> {
  const cwd = await worktreeTabCwd(sessionId);
  if (!cwd) { showToast(t('fbNoProject'), 'warning'); return; }
  const res = await window.nexusDesktop.worktreeList(cwd);
  if (!res.ok) { showToast(res.error ?? t('worktreeCreateFailed'), 'error'); return; }

  const overlay = $('#worktree-overlay') as HTMLElement;
  const list = $('#worktree-list') as HTMLElement;
  const closeBtn = $('#worktree-close') as HTMLButtonElement;
  const render = (entries: typeof res.worktrees): void => {
    list.replaceChildren();
    if (entries.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'worktree-empty';
      empty.textContent = t('worktreeEmpty');
      list.appendChild(empty);
      return;
    }
    const openCwds = new Set([...tabs.values()].map((tb) => tb.cwd).filter(Boolean) as string[]);
    for (const wt of entries) {
      const row = document.createElement('div');
      row.className = 'worktree-row';
      const info = document.createElement('div');
      info.className = 'worktree-info';
      const name = wt.branch ? wt.branch.replace(/^refs\/heads\//, '') : wt.path;
      info.textContent = `${name} — ${wt.path}`;
      info.title = wt.path;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn ghost small';
      remove.textContent = t('worktreeRemoveBtn');
      const inUse = [...openCwds].some((c) => c === wt.path || c.startsWith(wt.path.replace(/[\\/]+$/, '') + (wt.path.includes('\\') ? '\\' : '/')));
      remove.disabled = inUse;
      remove.title = inUse ? t('worktreeInUse') : '';
      remove.addEventListener('click', () => {
        void (async () => {
          const r = await window.nexusDesktop.worktreeRemove(cwd, name);
          if (!r.ok) {
            showToast(r.code === 'in-use' ? t('worktreeInUse') : `${t('worktreeRemoveFailed')}${r.error ?? ''}`, 'error');
            return;
          }
          showToast(t('worktreeRemoved'), 'success');
          void manageWorktreesForTab(sessionId);
        })();
      });
      row.appendChild(info);
      row.appendChild(remove);
      list.appendChild(row);
    }
  };
  render(res.worktrees);
  overlay.classList.remove('hidden');
  positionOverlayToRenderArea(overlay);
  trapFocus(overlay.querySelector('.modal') as HTMLElement);
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') cleanup();
  };
  const cleanup = (): void => {
    overlay.classList.add('hidden');
    document.removeEventListener('keydown', onKey, true);
    const btn = overlay.querySelector('#worktree-close') as HTMLButtonElement | null;
    if (btn) btn.replaceWith(btn.cloneNode(true));
  };
  closeBtn.addEventListener('click', cleanup, { once: true });
  setTimeout(() => { if (!overlay.classList.contains('hidden')) document.addEventListener('keydown', onKey, true); }, 0);
}

/** Right-click menu for a session tab. "Close current" is an explicit single
 *  action and ignores the busy guard; the bulk items only ever touch idle tabs
 *  so a running turn is never silently hard-stopped (the worker dies with the
 *  tab and cannot be resumed). */
function openTabContextMenu(sessionId: string, ev: MouseEvent): void {
  closeTabMenu();
  const order = [...tabs.keys()];
  const at = order.indexOf(sessionId);
  if (at < 0) return;
  const menu = document.createElement('div');
  menu.className = 'tab-menu';
  menu.setAttribute('role', 'menu');

  const runBulk = (ids: string[], keepId?: string): void => {
    const targets = ids.filter((id) => !isTabBusy(id));
    const skipped = ids.length - targets.length;
    if (targets.length > 0) void closeTabs(targets, keepId);
    if (skipped > 0) showToast(t('tabsCloseSkippedBusy', { n: skipped }), 'warning');
  };
  const addBulk = (label: string, ids: string[], keepId?: string): void => {
    const item = tabMenuItem(label, () => runBulk(ids, keepId));
    // An empty side is a structural no-op (e.g. leftmost tab has no left side);
    // a side holding only busy tabs stays clickable so the toast can explain.
    item.disabled = ids.length === 0;
    menu.appendChild(item);
  };

  // T2-3: worktree isolation lives at the top of the tab menu.
  menu.appendChild(tabMenuItem(t('worktreeNew'), () => void createWorktreeFromTab(sessionId)));
  menu.appendChild(tabMenuItem(t('worktreeManage'), () => void manageWorktreesForTab(sessionId)));
  menu.appendChild(tabMenuSeparator());
  menu.appendChild(tabMenuItem(t('tabsMenuClose'), () => void closeTabs([sessionId])));
  menu.appendChild(tabMenuSeparator());
  // "Close others" always lands on the right-clicked tab (it is the only
  // survivor by definition). Left/right sweeps keep whatever tab is active and
  // only move focus when the active tab itself was swept away.
  addBulk(t('tabsMenuCloseOthers'), [...order.slice(0, at), ...order.slice(at + 1)], sessionId);
  addBulk(t('tabsMenuCloseLeft'), order.slice(0, at));
  addBulk(t('tabsMenuCloseRight'), order.slice(at + 1));
  menu.appendChild(tabMenuSeparator());
  // "Close all" focuses nothing: when every tab goes the view falls back to the
  // empty state (no session is auto-created). Busy tabs survive the sweep.
  const all = tabMenuItem(t('tabsMenuCloseAll'), () => runBulk(order));
  menu.appendChild(all);

  (document.body ?? tabBarEl).appendChild(menu);
  tabMenuEl = menu;
  // Fixed-position menu, kept inside the viewport near the bottom/right edges.
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(0, Math.min(ev.clientX, window.innerWidth - rect.width - 4))}px`;
  menu.style.top = `${Math.max(0, Math.min(ev.clientY, window.innerHeight - rect.height - 4))}px`;

  const onPointerDown = (e: Event): void => {
    if (menu.contains(e.target as Node)) return;
    closeTabMenu();
  };
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeTabMenu();
    }
  };
  const onContextMenu = (e: Event): void => {
    if (menu.contains(e.target as Node)) return;
    closeTabMenu();
  };
  const onScrollOrResize = (): void => closeTabMenu();
  tabMenuOff = () => {
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('contextmenu', onContextMenu, true);
    document.removeEventListener('scroll', onScrollOrResize, true);
    window.removeEventListener('resize', onScrollOrResize);
  };
  setTimeout(() => {
    if (tabMenuEl !== menu) return;
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('contextmenu', onContextMenu, true);
    document.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
  }, 0);
}

/** Create a fresh session and open it in its own tab/worker. */
async function openNewTab(): Promise<void> {
  if (busy && activeTabId) {
    // A new tab is still fine while another tab streams — don't block on busy.
  }
  // Continue on what the current tab is running, not on the global default the
  // new tab's worker will boot with (see openTab's `inherit`).
  const inherit = currentSessionId ? { provider: status.provider, model: status.model } : undefined;
  let sid = '';
  try {
    sid = await window.nexusDesktop.startSession();
  } catch (err) {
    addSystem(`${t('tabsOpenFailed')}${errText(err)}`);
    return;
  }
  tabNames.set(sid, sid);
  await openTab(sid, undefined, inherit);
}

/** Resolve the project directory a tab's worker process should run in: ONLY the
 *  session's recorded projectDir is authoritative. A session WITHOUT a project
 *  binding gets the default project dir — it must never silently inherit another
 *  session's project folder (before, status.cwd leaked the parent project in). */
async function resolveProjectDir(sessionId?: string): Promise<string | undefined> {
  let cwd: string | undefined;
  if (sessionId) {
    try {
      const meta = (await withRpcTimeout(
        window.nexusDesktop.getSessionMetadata(sessionId),
        10_000,
        'getSessionMetadata',
      )) as Record<string, unknown>;
      const projectDir = (meta.projectDir ?? '') as string;
      if (projectDir) cwd = projectDir;
    } catch {}
  }
  if (!cwd) {
    try {
      const def = (await withRpcTimeout(
        window.nexusDesktop.getDefaultProjectDir(),
        10_000,
        'getDefaultProjectDir',
      )) as { dir?: string };
      if (def && def.dir) cwd = def.dir;
    } catch {}
  }
  return cwd;
}

/**
 * Session ids whose openSession RPC is still in flight. P0: a click must show
 * feedback immediately, so we insert an optimistic chip before any IPC; this
 * set (a) makes repeat clicks no-ops and (b) keeps the pending chip alive if a
 * main-side tabsChanged sweep happens to fire mid-open.
 */
const openingSessions = new Set<string>();

/** Hard ceiling for the foreground open IPC; the worker's own steps are bounded
 *  too, this is the last-resort guard so a click can never hang the UI forever. */
const OPEN_SESSION_TIMEOUT_MS = 60_000;

const openingBannerEl = $('#session-opening');
let openingSlowTimer: ReturnType<typeof setTimeout> | undefined;
function showOpeningBanner(): void {
  const label = openingBannerEl?.querySelector<HTMLElement>('[data-i18n]');
  if (label) label.textContent = t('sessionOpening');
  openingBannerEl?.classList.remove('hidden');
  if (openingSlowTimer) clearTimeout(openingSlowTimer);
  // A hard failure timeout would false-positive on a legitimately slow cold
  // start; instead escalate the copy after 8s so the wait stays legible.
  openingSlowTimer = setTimeout(() => {
    if (openingBannerEl?.classList.contains('hidden')) return;
    const l = openingBannerEl?.querySelector<HTMLElement>('[data-i18n]');
    if (l) l.textContent = t('sessionOpeningSlow');
  }, 8_000);
}
function hideOpeningBanner(): void {
  if (openingSlowTimer) {
    clearTimeout(openingSlowTimer);
    openingSlowTimer = undefined;
  }
  openingBannerEl?.classList.add('hidden');
}

/** Open `sessionId` in its own worker process (or focus it if already open). */
async function openTab(
  sessionId: string,
  name?: string,
  inherit?: { provider: string; model: string },
): Promise<void> {
  if (name) tabNames.set(sessionId, name);
  if (tabs.has(sessionId) && !openingSessions.has(sessionId)) {
    await switchTab(sessionId);
    return;
  }
  if (openingSessions.has(sessionId)) return; // duplicate click — already opening

  // Immediate feedback: pending chip + pane banner, before resolveProjectDir()
  // (which itself waits on the global worker). The user sees a response on the
  // very next frame instead of wondering whether the click registered.
  const prevActive = activeTabId;
  openingSessions.add(sessionId);
  tabs.set(sessionId, { sessionId, provider: '', model: '', busy: false, loading: true });
  activeTabId = sessionId;
  renderTabBar();
  showOpeningBanner();

  const rollback = (): void => {
    openingSessions.delete(sessionId);
    // A real tab from main's tabsChanged may already have replaced the pending
    // one — never delete that.
    if (tabs.get(sessionId)?.loading) tabs.delete(sessionId);
    if (activeTabId === sessionId) activeTabId = prevActive;
    hideOpeningBanner();
    renderTabBar();
  };

  let res: { ok: boolean; tab?: TabInfo; reason?: string };
  try {
    // Bind the session's recorded project directory to its worker process so a
    // tab's chat runs in the session's project dir. For sessions without a
    // saved project dir (e.g. a brand-new tab), inherit the currently-open
    // folder as the worker cwd so the agent can run; but do NOT persist it as
    // projectDir — a new session stays projectDir-less until the user
    // explicitly sets one via Open Project or /setdir.
    let cwd = await resolveProjectDir(sessionId);
    res = await withRpcTimeout(
      window.nexusDesktop.openSession(sessionId, cwd),
      OPEN_SESSION_TIMEOUT_MS,
      'openSession',
    );
  } catch (err) {
    rollback();
    addSystem(`${t('tabsOpenFailed')}${errText(err)}`);
    return;
  }
  if (!res.ok) {
    rollback();
    if (res.reason === 'max-tabs') addSystem(t('tabsMaxReached'));
    else if (res.reason === 'overloaded') addSystem(t('tabsOverloaded'));
    else if (res.reason === 'session-gone') addSystem(t('tabsSessionGone'));
    else addSystem(`${t('tabsOpenFailed')}${res.reason ?? ''}`);
    return;
  }
  openingSessions.delete(sessionId);
  hideOpeningBanner();
  const tinfo = res.tab!;
  let provider = tinfo.provider;
  let model = tinfo.model;
  // A tab branched off another continues on the pair that tab is running, not
  // on the global default its fresh worker just booted with. The override path
  // is in-memory only — it never writes the shared config.json.
  if (inherit && inherit.provider && inherit.model
    && (inherit.provider !== provider || inherit.model !== model)) {
    try {
      await window.nexusDesktop.switchProvider(inherit.provider, { sessionId });
      await window.nexusDesktop.switchModel(inherit.model, { sessionId });
      // Re-read rather than assume: switching provider resolves the model from
      // that provider's own config, so the pair is only known once the worker
      // reports it back.
      const st = await window.nexusDesktop.getStatus({ sessionId });
      provider = st.provider || inherit.provider;
      model = st.model || inherit.model;
    } catch {
      // keep whatever the worker booted with
    }
  }
  tabs.set(sessionId, { sessionId, provider, model, busy: tinfo.busy, cwd: tinfo.cwd });
  // Same seeding as syncOpenTabs: main's lit chip is a live-turn candidate
  // (its mirror tracks turns + fan-out batches, not jobs).
  if (tinfo.busy) tabTurnLive.add(sessionId);
  renderTabBar();
  await switchTab(sessionId);
}

/** Refresh the "打开项目" cwd label next to the open-folder button. It reflects
 *  ONLY the active session's persisted projectDir (canonical per-session project
 *  field); a session without a binding shows "无项目" instead of inheriting the
 *  live worker cwd / default dir, so a brand-new session is visibly project-less. */
async function syncCwdLabel(): Promise<void> {
  let dir = '';
  if (currentSessionId) {
    try {
      const meta = (await window.nexusDesktop.getSessionMetadata(currentSessionId)) as Record<string, unknown>;
      dir = (meta.projectDir ?? '') as string;
    } catch {}
  }
  cwdLabel.textContent = dir || t('noProject');
  cwdLabel.title = dir || '';
}

/** Bound one renderer→main RPC so a wedged worker cannot freeze a pane forever. */
function withRpcTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** History restore deadline: a dead worker must show an error, not a blank pane. */
const HISTORY_LOAD_TIMEOUT_MS = 15_000;

// ---------- T2-1: session-scoped agent role ----------
/** Read the active session's role id (source of truth = session `agentId`).
 *  Mirrored in `activeRoleId` so the workbench Agents view renders in sync. */
async function refreshActiveRole(): Promise<void> {
  if (!currentSessionId) { activeRoleId = ''; return; }
  try {
    const meta = await window.nexusDesktop.getSessionMetadata(currentSessionId);
    activeRoleId = (typeof meta?.agentId === 'string' && meta.agentId) ? meta.agentId : '';
  } catch { activeRoleId = ''; }
}

/** Apply (or clear, with '') a role to the CURRENT session only. New sessions
 *  always start with no role — enabling is an explicit per-session action. */
function applyRoleToSession(id: string): void {
  activeRoleId = id;
  if (!currentSessionId) return;
  void window.nexusDesktop.setSessionMetadata(currentSessionId, { agentId: id })
    .catch(() => { /* best effort — the session still works without a role */ });
}

/** Dependency-injected bridge for the workbench Agents view. The renderer only
 *  supplies cwd/ids/fields; all filesystem paths are built main-side. */
function makeAgentsPageOptions() {
  return {
    listAgents: async (refresh = false) =>
      window.nexusDesktop.listCustomAgents(await currentProjectDir(), refresh),
    saveAgent: async (spec: {
      scope: 'user' | 'project'; id: string; name: string;
      description: string; tools: string[]; systemPrompt: string;
    }) => window.nexusDesktop.saveCustomAgent({
      cwd: await currentProjectDir(),
      scope: spec.scope, id: spec.id, name: spec.name,
      description: spec.description, tools: spec.tools.join(', '),
      systemPrompt: spec.systemPrompt,
    }),
    deleteAgent: async (id: string, scope: 'user' | 'project') =>
      window.nexusDesktop.deleteCustomAgent({ cwd: await currentProjectDir(), scope, id }),
    applyRole: applyRoleToSession,
    getActiveRole: () => activeRoleId,
  };
}

/** Activate `sessionId`, rendering its transcript as the visible conversation. */
async function switchTab(sessionId: string): Promise<void> {
  // Any successful tab activation ends the pending-open visual (also safe for
  // a plain switch where the banner was already hidden).
  hideOpeningBanner();
  activeTabId = sessionId;
  currentSessionId = sessionId;
  // Scheduler mirrors belong to the session being activated, not the one left.
  syncSchedulerMirrors(sessionId);
  // Refresh the session-scoped role before notifying pages so the Agents view
  // re-renders with the correct active role for this session.
  await refreshActiveRole();
  // Scoped sidebar pages (e.g. Sub-Agents) re-bind to the new session now —
  // no need to wait for the next agent event.
  notifyActiveSessionChanged(sessionId);
  // The one-time RAG store is per-session: rebind the attachment chips.
  void refreshRagAttachments();
  hideChatEmpty();
  resetViewState();
  let historyError: unknown = null;
  try {
    // Keep an explicitly expanded session expanded when its worker tab is
    // reactivated; first restores (and sessions never expanded) stay windowed.
    const load = fullyLoadedSessions.has(sessionId)
      ? fetchAllHistory(sessionId)
      : window.nexusDesktop.getMessages(sessionId, { last: MSG_WINDOW });
    const fresh = await withRpcTimeout(load, HISTORY_LOAD_TIMEOUT_MS, 'getMessages');
    applyMsgWindow(fresh);
    renderMessageWindow();
    saveMsgCache(sessionId, fresh);
  } catch (err) {
    // Previously swallowed: a hung/dead worker left the pane blank with no
    // indication anything failed, which read as the app freezing.
    historyError = err;
  }
  if (historyError) {
    addSystem(`${t('historyLoadFailed')}${errText(historyError)}`);
  }
  // Queued/steered prompts have no DB row yet. Repaint them over the freshly
  // loaded window so they survive the tab switch, and re-align the scheduler
  // mirrors (resetViewState() cleared the visible ones).
  renderPendingOutbox(sessionId);
  syncSchedulerMirrors(sessionId);
  await refreshSlashLog(sessionId);
  // Restore fan-out execution state from session metadata
  await restoreFanoutState(sessionId);
  renderFanoutDock(); // paints a live batch that was already in memory for this tab
  const tab = tabs.get(sessionId);
  if (tab) {
    status = { cwd: status.cwd, busy: tab.busy, provider: tab.provider, model: tab.model };
  } else {
    try {
      status = await window.nexusDesktop.getStatus({ sessionId });
    } catch {}
  }
  // Restore the running hold for the newly visible session from its holders:
  // a live core turn keeps the running look with Stop reachable; otherwise
  // non-terminal background jobs keep the jobs-wait hold (Stop hidden —
  // abort() has nothing to interrupt); only then release to fully idle.
  activeTurnLive = tab ? tabTurnLive.has(sessionId) : Boolean(status.busy);
  // The parked head belongs to THIS session now: its hold is per-session state,
  // not something the tab switch should clear.
  syncSchedulerMirrors(sessionId);
  const n = activeBgJobCount(sessionId);
  if (
    activeTurnLive ||
    outbox.isRunning(sessionId) ||
    outbox.isDrainHold(sessionId) ||
    outbox.hasPending(sessionId)
  ) {
    setBusy(true);
  } else if (n > 0) paintJobsWaitState(n);
  else setBusy(false);
  // setBusy(false) clears the readout; repaint this tab's queue hint (a parked
  // head or queued follow-ups can exist with no live turn).
  refreshQueuedStatus();
  await syncCwdLabel();
  loadDraft(sessionId);
  refreshProviderSelect();
  refreshModelSelect();
  renderTabBar();
  // Re-apply this tab's bound permission mode before the sidebar reads back its
  // effective value: a reopened/respawned worker boots from the global default,
  // so without the replay the picker + sidebar would briefly show the wrong mode.
  await refreshPermMode(sessionId);
  void refreshSidebarSession();
  void refreshSessionStats();
  void refreshSessions(sessionId);
  // Re-broadcast after the async restore lands so the panel's session scope
  // reflects a freshly restored fan-out batch too.
  notifyActiveSessionChanged(sessionId);
}

/** Close one or more tabs/workers in one batch. Callers filter busy tabs for
 *  bulk actions; a single explicit close passes through and hard-stops the
 *  worker. `keepId` forces the focus back onto a surviving tab (used by the
 *  bulk menu items, which always keep the right-clicked tab). */
async function closeTabs(sessionIds: string[], keepId?: string): Promise<void> {
  const order = [...tabs.keys()];
  const closing = sessionIds.filter((id) => tabs.has(id));
  if (closing.length === 0) return;
  const activeClosed = !!activeTabId && closing.includes(activeTabId);

  for (const sessionId of closing) {
    tabs.delete(sessionId);
    // Closing a tab ends its worker: queued prompts cannot run there anymore.
    // Preserve them as that session's draft (reopening restores the text) and
    // drop the queue so it can never drain into another tab.
    const leftover = outbox.takeAll(sessionId);
    if (leftover) appendDraftText(sessionId, leftover);
    outbox.clearSession(sessionId);
    // A fully closed session is forgotten: reopening is a fresh "first restore",
    // so its slash log is re-read from disk instead of a stale cache.
    slashLogFetched.delete(sessionId);
    slashLogCache.delete(sessionId);
    // Closing the tab ends the explicitly-expanded history mode: reopening the
    // session is a fresh restore that starts back at the bounded window.
    fullyLoadedSessions.delete(sessionId);
    // A closed worker's background jobs, batch, and live turn will never emit
    // release events, so drop its holders here — otherwise the running hold
    // pins itself on a dead session forever.
    tabTurnLive.delete(sessionId);
    fanoutBatches.delete(sessionId);
    for (const [jobId, sid] of activeBgJobSessions) if (sid === sessionId) activeBgJobSessions.delete(jobId);
  }
  renderTabBar();

  // One IPC per worker, in parallel: closing several tabs must not serialize on
  // process teardown (each stop can take a beat).
  await Promise.all(closing.map((id) => window.nexusDesktop.closeSession(id).catch(() => {})));

  // Focus: the caller's keep tab wins; otherwise keep whatever is active; when
  // the active tab was closed, fall back to the nearest survivor on the right,
  // then the left. Nothing left = the empty view (no session is auto-created).
  let focus = '';
  if (keepId && tabs.has(keepId)) focus = keepId;
  else if (activeTabId && tabs.has(activeTabId)) focus = activeTabId;
  else if (activeClosed) {
    const at = order.indexOf(activeTabId);
    for (let i = at + 1; i < order.length; i++) {
      if (tabs.has(order[i])) { focus = order[i]; break; }
    }
    if (!focus) {
      for (let i = at - 1; i >= 0; i--) {
        if (tabs.has(order[i])) { focus = order[i]; break; }
      }
    }
  }
  if (!focus && tabs.size > 0) focus = [...tabs.keys()][0];

  if (focus) {
    if (focus === activeTabId) renderTabBar();
    else await switchTab(focus);
    return;
  }

  activeTabId = '';
  currentSessionId = '';
  activeTurnLive = false;
  syncSchedulerMirrors('');
  notifyActiveSessionChanged('');
  disposeAllInlineCards();
  messagesEl.innerHTML = '';
  toolCards.clear();
  tasks.clear();
  renderTasks();
  curAssistant = null;
  curThinking = null;
  showChatEmpty();
  settleBusy();
  renderTabBar();
}

/** Keep the tab's busy indicator + status in sync from worker events. */
function applyTabEvent(sessionId: string, event: AgentEvent): void {
  const tab = tabs.get(sessionId);
  if (!tab) return;
  if (event.type === 'fanout_start') {
    fanoutBatches.add(sessionId);
    syncTabBusy(sessionId);
  } else if (event.type === 'fanout_end' || event.type === 'fanout_error') {
    // The batch is over: release its holders (the last sub-task span's live
    // turn dies with the batch), then settle the chip to a jobs-only hold if
    // one remains.
    fanoutBatches.delete(sessionId);
    tabTurnLive.delete(sessionId);
    syncTabBusy(sessionId);
  } else if (event.type === 'turn_start') {
    tabTurnLive.add(sessionId);
    syncTabBusy(sessionId);
  } else if (event.type === 'session_end') {
    // A sub-task span ended, not necessarily the whole batch — an in-flight
    // fan-out batch keeps the hold. Otherwise the live turn is over;
    // non-terminal background jobs keep the chip lit the same way (the turn
    // may have ended while its work is still in flight).
    if (!fanoutBatches.has(sessionId)) tabTurnLive.delete(sessionId);
    syncTabBusy(sessionId);
  } else if (event.type === 'fanout_task_progress') {
    // Per-sub-task heartbeat: keep the batch's stuck-detector alive and flip
    // the shared task status so scoped sidebar cards track progress live.
    handleFanoutTaskProgress(sessionId, event.taskId, event.status);
  } else if (event.type === 'turn_lost') {
    // H6: the tab's worker died mid-turn. Release the live-turn + fan-out
    // holds so the chip doesn't stay stuck on "running" (the respawned
    // worker's next turn_start re-lights it). An accepted steer died with that
    // turn and must not stay `steer_pending` forever.
    fanoutBatches.delete(sessionId);
    tabTurnLive.delete(sessionId);
    outbox.revertSteerPending(sessionId);
    outbox.setDrainHold(sessionId, false);
    syncTabBusy(sessionId);
  }
  // Fan out EVERY tab event to sidebar pages (Jobs/Sub-Agents) so background
  // tabs' job lifecycle still updates the panel — handleEvent stays active-tab
  // only below.
  notifySidebarSubscribers(event);
  if (event.type === 'bg_job_event') {
    // Status-line tracking for all tabs (idempotent vs the active-tab path).
    trackBgJobForStatusLine(event);
    if (sessionId !== activeTabId) {
      // Inactive tab: the chat stream won't show the core text summary — toast
      // terminal completions / stalls so they aren't silent.
      if (event.kind === 'stalled') {
        toastBgJobTerminal(event.job?.label || event.job?.id || 'bg', event.job?.status || 'running', undefined, 'stalled');
      } else if (
        event.kind === 'completed' &&
        CORE_TERMINAL_JOB_STATUSES.has(String(event.job?.status))
      ) {
        toastBgJobTerminal(event.job?.label || event.job?.id || 'bg', event.job?.status || 'failed', event.job?.error);
      }
    }
  }
  // Background-tab queue maintenance: the active tab's transcript is the only
  // one that can paint a notice, and handleEvent() below owns its outbox. A
  // background session must still consume `steer_applied` and drain its own
  // queue when its turn ends — otherwise A's prompt would later fire into B.
  if (event.type === 'steer_applied' && sessionId !== activeTabId) {
    outbox.applySteer(sessionId, event.texts);
  }
  if (event.type === 'session_end' && sessionId !== activeTabId && !fanoutBatches.has(sessionId)) {
    outbox.revertSteerPending(sessionId);
    outbox.setDrainHold(sessionId, false);
  }
  const touchesBusy = event.type === 'turn_start' || event.type === 'session_end'
    || event.type === 'fanout_start' || event.type === 'fanout_end' || event.type === 'fanout_error'
    || event.type === 'turn_lost';
  if (sessionId === activeTabId) {
    handleEvent(event);
  } else if (touchesBusy) {
    renderTabBar();
  }
  if (
    sessionId !== activeTabId &&
    event.type === 'session_end' &&
    !fanoutBatches.has(sessionId)
  ) {
    // The tab the user left finishes its turn: send its own queued prompts as
    // that session's next turn (never the visible session's).
    drain(sessionId);
  }
}

/** Restore the tab bar from any workers that are still open (e.g. renderer
 *  reloaded while the main-process session workers kept running). */
async function syncOpenTabs(): Promise<void> {
  let open: TabInfo[] = [];
  try {
    open = await window.nexusDesktop.getOpenTabs();
  } catch {}
  tabs.clear();
  tabTurnLive.clear();
  for (const t of open) if (t.sessionId) {
    tabs.set(t.sessionId, t);
    // Main's busy mirror tracks live turns + fan-out batches (not jobs): a lit
    // chip is a live-turn candidate until that tab's own events recompute it.
    if (t.busy) tabTurnLive.add(t.sessionId);
  }
  if (currentSessionId && tabs.has(currentSessionId)) activeTabId = currentSessionId;
  renderTabBar();
}

// ---------- right sidebar: session info + task progress ----------
/** Resolve the current project directory ('' if unset): the session's recorded
 *  projectDir is canonical (same source as the rsideCwd row); fall back to the
 *  worker's live cwd for sessions opened without an explicit project. */
async function currentProjectDir(): Promise<string> {
  if (currentSessionId) {
    try {
      const meta = (await window.nexusDesktop.getSessionMetadata(currentSessionId)) as Record<string, unknown>;
      const dir = (meta.projectDir ?? '') as string;
      if (dir) return dir;
    } catch {}
  }
  return status?.cwd ?? '';
}

/** True while any task is running/pending — the "must monitor progress" window
 *  that auto-collapses the right-panel file browser. */
function isTaskMonitorNeeded(): boolean {
  for (const t of tasks.values()) {
    if (t.status === 'running' || t.status === 'pending') return true;
  }
  return false;
}

/** Context handed to the right-panel file browser (live renderer state). */
function makeFileBrowserContext(): FileBrowserContext {
  return {
    getProjectDir: () => currentProjectDir(),
    getUiLang: () => getUiLang(),
    subscribe: (fn) => {
      const wrapped = (event: AgentEvent) => fn(event);
      eventSubscribers.add(wrapped);
      return () => eventSubscribers.delete(wrapped);
    },
    isMonitorNeeded: () => isTaskMonitorNeeded(),
    addFileToChat: (path) => {
      void attachFiles([path]);
    },
    previewPath: async (path: string) => {
      // PR2 routing: html → 浏览器 tab iframe; other previewable kinds →
      // document dock (文件 tab). Both return the real success flag, so the
      // external-open fallback is reachable on failure / unsupported types.
      return openPreviewPath(path);
    },
    // T2-2: AI Git actions — fixed, bilingual prompts through the normal chat
    // composer (no separate AI panel); diff opens in a stable doc tab.
    onAiCommit: () => sendFixedPrompt(t('aiCommitPrompt')),
    onAiReview: () => sendFixedPrompt(t('aiReviewPrompt')),
    onViewDiff: () => { void viewGitDiff(); },
  };
}

/** Put a fixed prompt in the composer and send it via the normal chat path. */
function sendFixedPrompt(text: string): void {
  inputEl.value = text;
  autoGrowInput();
  inputEl.focus();
  void sendMessage();
}

/** Fetch the working-tree diff through the controlled IPC and render it in a
 *  stable "文件" doc tab so it can be toggled/fullscreened like any preview. */
async function viewGitDiff(): Promise<void> {
  const cwd = await currentProjectDir();
  if (!cwd) { showToast(t('fbNoProject'), 'warning'); return; }
  let res: Awaited<ReturnType<typeof window.nexusDesktop.gitDiff>>;
  try {
    res = await window.nexusDesktop.gitDiff(cwd, false);
  } catch (e) {
    showToast(`${t('notGitRepo')} ${errText(e)}`, 'error');
    return;
  }
  if (!res.ok) { showToast(res.error ?? t('notGitRepo'), 'error'); return; }
  // t(...) strings are our own static translations (trusted); the diff body is
  // escaped by renderBlocks' fenced-code renderer.
  const notice = res.truncated ? `<div class="diff-truncated">⚠ ${t('diffTruncated')}</div>` : '';
  const body = res.text
    ? renderBlocks('```diff\n' + res.text + '\n```')
    : `<div class="diff-empty">${t('diffEmpty')}</div>`;
  previewOpenContent(`gitdiff-${res.root ?? cwd}`, t('diffTitle'), notice + body);
  rsideTabs?.set('files');
}

function truncateId(id: string, maxLen = 8): string {
  return id.length > maxLen ? id.slice(0, maxLen) + '…' : id;
}

function abbreviatePath(p: string, segments = 2): string {
  if (!p) return '';
  const sep = p.includes('\\') ? '\\' : '/';
  const parts = p.split(sep).filter(Boolean);
  if (parts.length <= segments) return p;
  return '…' + sep + parts.slice(-segments).join(sep);
}

let toastEl: HTMLDivElement | null = null;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
function showToast(msg: string, type?: 'success' | 'error' | 'warning', duration = 3000): void {
  if (!toastEl) {
    toastEl = document.createElement('div');
    toastEl.className = 'nexus-toast';
    document.body.appendChild(toastEl);
  }
  toastEl.textContent = msg;
  toastEl.className = 'nexus-toast';
  if (type) toastEl.classList.add(type);
  toastEl.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl?.classList.remove('show');
  }, duration);
}

let lastCompressNoticeKey = '';
/** Show a system notice when context compression pauses the session. */
function renderCompressNotice(strategy: 'summarizing' | 'truncating' | 'snapshotting', round: number): void {
  const key = `${strategy}:${round}`;
  if (key === lastCompressNoticeKey) return;
  lastCompressNoticeKey = key;
  const text =
    strategy === 'summarizing'
      ? t('compressNoticeSummarize', { round })
      : strategy === 'truncating'
        ? t('compressNoticeTruncate', { round })
        : t('compressNoticeSnapshot', { round });
  const wrap = document.createElement('div');
  wrap.className = 'msg system compress-notice';
  markNoise(wrap);
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  wrap.appendChild(bubble);
  messagesEl.appendChild(wrap);
  scrollToBottom();
  showToast(text, 'warning', 4000);
}

function wireCopy(el: HTMLElement, getText: () => string, msg: () => string): void {
  el.addEventListener('click', async () => {
    const text = getText();
    if (!text) return;
    try {
      const res = await window.nexusDesktop.writeClipboard(text);
      if (res?.ok) {
        showToast(msg(), 'success');
      } else {
        console.warn('[wireCopy] writeClipboard returned', res, 'for text length', text.length);
        showToast(t('copyFailedToast'));
      }
    } catch (e) {
      console.error('[wireCopy] writeClipboard threw:', e);
      showToast(t('copyFailedToast'));
    }
  });
}

function makeMsgCopyBtn(getText: string | (() => string)): HTMLElement {
  const btn = document.createElement('button');
  btn.className = 'msg-copy-btn';
  btn.type = 'button';
  btn.title = t('copy');
  btn.textContent = t('copy');
  btn.addEventListener('click', async () => {
    const text = typeof getText === 'function' ? getText() : getText;
    if (!text) return;
    try {
      const res = await window.nexusDesktop.writeClipboard(text);
      if (res?.ok) {
        btn.textContent = t('copied');
        showToast(t('copiedToast'));
        setTimeout(() => { btn.textContent = t('copy'); }, 1200);
      } else {
        console.warn('[copy] writeClipboard returned', res, 'for text length', text.length);
        showToast(t('copyFailedToast'));
      }
    } catch (e) {
      console.error('[copy] writeClipboard threw:', e);
      showToast(t('copyFailedToast'));
    }
  });
  return btn;
}

function permLabel(mode: string): string {
  const zh = getUiLang() === 'zh-CN';
  if (mode === 'basic') return zh ? 'basic（按规则授权）' : 'basic (rule-based)';
  if (mode === 'auto') return zh ? 'auto（自动放行）' : 'auto (auto-approve)';
  if (mode === 'unattended') return zh ? 'unattended（无人值守·安全门）' : 'unattended (auto + guard)';
  if (mode === 'prompt') return zh ? 'prompt（每次询问）' : 'prompt (ask each time)';
  return mode || '—';
}

/** ---- Session-scoped permission-mode picker (input toolbar, next to MCP) ---- */

function permPopoverOpen(): boolean {
  return !!permPopoverEl && !permPopoverEl.classList.contains('hidden');
}

function setPermPopover(open: boolean): void {
  if (!permPopoverEl || !permTriggerEl) return;
  permPopoverEl.classList.toggle('hidden', !open);
  permTriggerEl.classList.toggle('open', open);
  permTriggerEl.setAttribute('aria-expanded', String(open));
}

/**
 * Paint every surface that reflects the session's effective permission mode:
 * the toolbar trigger (mode tint + name), the popover's selected option and the
 * sidebar permission row. Purely presentational — callers decide where the value
 * came from (a worker event, a bound-metadata replay, or an explicit pick).
 */
function applyPermModeUI(mode: string): void {
  const valid = mode === 'basic' || mode === 'prompt' || mode === 'auto' || mode === 'unattended'
    ? mode
    : 'basic';
  if (permBoxEl) permBoxEl.dataset.mode = valid;
  if (permNameEl) permNameEl.textContent = valid;
  permPopoverEl?.querySelectorAll<HTMLElement>('.perm-option').forEach((opt) => {
    const selected = opt.dataset.mode === valid;
    opt.classList.toggle('selected', selected);
    opt.setAttribute('aria-selected', String(selected));
  });
  rsidePerm.textContent = permLabel(valid);
}

/**
 * Show the effective mode for `sessionId` and re-apply its session bind when the
 * worker's in-memory overlay diverged — a fresh worker / reopened tab / crash
 * respawn all boot from the global config default and lose the overlay.
 *
 * `session.metadata.permissionMode` is the "last bind" and the source of truth;
 * a session with no bind simply shows the worker's current active mode, i.e. it
 * inherits the global setting — no metadata is written for such sessions. A
 * A bound mode is applied explicitly even when it differs from the global
 * default, so an explicit session override is never silently dropped.
 */
async function refreshPermMode(sessionId: string): Promise<void> {
  if (!sessionId) {
    applyPermModeUI(await window.nexusDesktop.getActiveMode().catch(() => 'basic'));
    return;
  }
  let bound = '';
  try {
    const meta = (await window.nexusDesktop.getSessionMetadata(sessionId)) as Record<string, unknown>;
    const raw = meta?.permissionMode;
    if (raw === 'basic' || raw === 'prompt' || raw === 'auto' || raw === 'unattended') bound = raw;
  } catch { /* no metadata / no bind → inherit the worker's global default */ }
  let active = '';
  try {
    active = await window.nexusDesktop.getActiveMode({ sessionId });
  } catch { /* fall back to bound or basic below */ }
  if (bound && bound !== active) {
    try {
      await window.nexusDesktop.setPermissionsOverride(bound, { sessionId });
      applyPermModeUI(bound);
      return;
    } catch { /* replay failed — display whatever the worker reports */ }
  }
  applyPermModeUI(active || bound || 'basic');
}

/** Handle a user pick from the toolbar popover. Session-scoped, never global. */
async function choosePermMode(mode: string): Promise<void> {
  setPermPopover(false);
  try {
    await window.nexusDesktop.setPermissionsOverride(mode, {
      sessionId: currentSessionId || undefined,
    });
    applyPermModeUI(mode);
    showToast(t('permChanged', { mode }), 'success');
  } catch (err) {
    showToast(t('permSetFailed', { error: errText(err) }), 'error');
  }
}

/**
 * Repaint every surface that shows the session's (provider, model) pair from a
 * `model_changed` event: the two sidebar rows, the toolbar dropdowns, and the
 * per-tab mirror the tab bar and `switchTab` read from.
 *
 * Driven by the event payload rather than a fresh getStatus() so the UI updates
 * on the same tick the switch happened. The provider dropdown is rebuilt because
 * a provider switch can also change the model list; the model list itself is
 * force-refetched only on an actual provider change (a model-only switch keeps
 * the cached list for the same provider).
 */
function applyModelChanged(provider: string, model: string): void {
  const providerChanged = provider !== status.provider;
  status = { ...status, provider, model };
  rsideProvider.textContent = provider || '—';
  rsideModel.textContent = model || '—';
  const tab = tabs.get(currentSessionId);
  if (tab) {
    tab.provider = provider;
    tab.model = model;
  }
  refreshProviderSelect();
  // NOTE: deliberately does NOT re-arm the auto-remediation ledger. This event
  // also fires for remediation's own switch, and re-arming here would delete the
  // claim remediation just made, so the next refreshModelSelect would re-claim
  // the same dead pair and re-trigger it forever. The re-arm belongs at the
  // user's intent instead — see the /model + /provider check in sendMessage().
  refreshModelSelect(providerChanged);
}

async function refreshSidebarSession(): Promise<void> {
  // The permission row shows this SESSION's effective mode, not the global
  // config value: a tab bound to auto/unattended (or an explicit prompt override)
  // must read back what its worker actually runs, while an unbound session reads
  // the global default through getActiveMode(). getPermissions() stays global-only.
  const [st, activeMode, mcp] = await Promise.all([
    window.nexusDesktop.getStatus({ sessionId: currentSessionId || undefined }),
    window.nexusDesktop.getActiveMode({ sessionId: currentSessionId || undefined }),
    window.nexusDesktop.getMcpStatus(),
  ]);
  status = st;
  rsideProvider.textContent = st.provider || '—';
  rsideModel.textContent = st.model || '—';
  rsideSessionId.textContent = currentSessionId ? truncateId(currentSessionId) : '—';
  rsideSessionId.title = currentSessionId || '';
  updateCompactButton();
  // Project Directory row reflects the session's recorded projectDir (the
  // canonical project field), left blank when the session has none.
  let projDir = '';
  try {
    const meta = (await window.nexusDesktop.getSessionMetadata(currentSessionId)) as Record<string, unknown>;
    projDir = (meta.projectDir ?? '') as string;
  } catch {
    projDir = '';
  }
  rsideCwd.textContent = projDir ? abbreviatePath(projDir) : '';
  rsideCwd.title = projDir || '';
  rsidePerm.textContent = permLabel(activeMode);
  const connected = mcp.servers.filter((s) => s.status !== 'disconnected');
  rsideMcp.innerHTML = '';
  if (connected.length === 0) {
    rsideMcp.textContent = t('none');
  } else {
    for (const s of connected) {
      const row = document.createElement('div');
      row.className = 'mcp-line';
      const nm = document.createElement('span');
      nm.className = 'mcp-line-name';
      nm.textContent = s.name;
      nm.title = s.name;
      const cnt = document.createElement('span');
      cnt.className = 'mcp-line-count';
      cnt.textContent = t('toolsCount', { n: s.toolCount });
      row.appendChild(nm);
      row.appendChild(cnt);
      rsideMcp.appendChild(row);
    }
  }
  await refreshSidebarModels();
  const sCnt = st.strategyCounts?.summarize ?? 0;
  const tCnt = st.strategyCounts?.truncate ?? 0;
  const nCnt = st.strategyCounts?.snapshot ?? 0;
  rsideSummaryCount.textContent = `${t('compressSummarize')}: ${sCnt} · ${t('compressTruncate')}: ${tCnt} · ${t('compressSnapshot')}: ${nCnt}`;
  rsideSummaryCount.title = [
    `${t('compressSummarize')}: ${sCnt}`,
    `${t('compressTruncate')}: ${tCnt}`,
    `${t('compressSnapshot')}: ${nCnt}`,
    `${t('compressTotal')}: ${sCnt + tCnt + nCnt}`,
  ].join('\n');
  // Rate-limit status (per-session; aggregated cross-session is refreshed via event).
  renderRateLimit(st.rateLimit);
}

/** Normalized host for a baseUrl (no scheme/port/path; '' when absent). Mirrors the worker's hostOf() so a chip fallback matches what /billing reports. */
function hostOfBaseUrl(baseUrl?: string): string {
  if (!baseUrl) return '';
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return baseUrl.trim().toLowerCase();
  }
}

/**
 * Refresh the sidebar spend-mode chip for the active provider. Reads the
 * desktop.json store (getSpendMode) and applies the same host-mismatch
 * fallback the worker uses: an entry whose host no longer matches shows the
 * global default, not the stale entry.
 */
function refreshSpendModeChip(): void {
  if (!rsideSpendMode) return;
  const provider = status.provider;
  if (!provider) {
    rsideSpendMode.textContent = '—';
    rsideSpendMode.className = 'info-value rside-spend';
    return;
  }
  void window.nexusDesktop.getSpendMode().then((st) => {
    const p = providers.find((x) => x.name === provider);
    const entry = st.providers?.[provider];
    const curHost = hostOfBaseUrl(p?.baseUrl);
    const entryHost = entry?.host ? hostOfBaseUrl(entry.host) : '';
    const manual = t('spendManual');
    const def = t('spendDefault');
    if (entry && entryHost && curHost && entryHost !== curHost) {
      rsideSpendMode.textContent = t('spendHostChanged', { mode: st.default, def });
      rsideSpendMode.title = t('spendHostChangedTitle', { provider, mode: st.default });
    } else if (entry) {
      rsideSpendMode.textContent = `${entry.mode} · ${manual}`;
      rsideSpendMode.title = t('spendManualTitle', { provider, manual });
    } else {
      rsideSpendMode.textContent = `${st.default} · ${def}`;
      rsideSpendMode.title = t('spendGlobalTitle', { provider });
    }
    rsideSpendMode.className = 'info-value rside-spend';
  }).catch(() => {});
}

/** One-time dismissible chip for a spend-mode suggestion after saveProvider. */
function showSpendSuggest(ev: { provider: string; host?: string; suggested: string }): void {
  const key = `${ev.provider}:${ev.suggested}`;
  if (spendSuggestDismissed.has(key)) return;
  document.querySelector('#spend-suggest-chip')?.remove();
  const chip = document.createElement('div');
  chip.id = 'spend-suggest-chip';
  chip.className = 'spend-suggest-chip';
  const text = document.createElement('span');
  text.className = 'spend-suggest-text';
  text.textContent = t('spendSuggestText', { provider: ev.provider, mode: ev.suggested });
  const apply = document.createElement('button');
  apply.className = 'spend-suggest-apply';
  apply.textContent = t('spendSuggestApply', { mode: ev.suggested });
  apply.addEventListener('click', () => {
    void window.nexusDesktop.setProviderSpendMode(ev.provider, ev.host ?? '', ev.suggested).then(() => {
      spendSuggestDismissed.add(key);
      chip.remove();
      showToast(t('spendSuggestApplied', { provider: ev.provider, mode: ev.suggested }), 'success');
      refreshSpendModeChip();
    });
  });
  const dismiss = document.createElement('button');
  dismiss.className = 'spend-suggest-dismiss';
  dismiss.textContent = '×';
  dismiss.setAttribute('aria-label', t('spendSuggestDismiss'));
  dismiss.addEventListener('click', () => {
    spendSuggestDismissed.add(key);
    chip.remove();
  });
  chip.append(text, apply, dismiss);
  document.body.appendChild(chip);
}

// Dismissed spend-mode suggestions for this app run (provider:mode keys).
const spendSuggestDismissed = new Set<string>();

/** One aggregated pool as delivered by the main process. */
type RateLimitPool = NonNullable<StatusInfo['rateLimit']>;

/**
 * Pick which aggregated pool the RPM row displays: the ACTIVE provider's
 * pool (matched by normalized baseUrl), falling back to the first pool. The
 * registry orders pools by Map insertion order, so `providers[0]` can be
 * some OTHER tab's provider — with several providers open the row would
 * then show a foreign pool's numbers instead of the one the user is running.
 */
function pickActiveRatePool(pools: readonly RateLimitPool[]): RateLimitPool | undefined {
  if (pools.length <= 1) return pools[0];
  const active = providers.find((p) => p.name === (status?.provider ?? ''));
  if (active) {
    const host = hostOfBaseUrl(active.baseUrl);
    const hit = pools.find((s) => hostOfBaseUrl(s.baseUrl) === host);
    if (hit) return hit;
  }
  return pools[0];
}

function renderRateLimit(rl: StatusInfo['rateLimit']): void {
  if (!rl) {
    rsideRateLimit.textContent = '—';
    rsideRateLimit.className = 'info-value';
    return;
  }
  if (rl.backoffMs > 0) {
    rsideRateLimit.textContent = `${t('rateBackoff')} ${Math.round(rl.backoffMs / 1000)}s`;
    rsideRateLimit.title = `${rl.family} · ${rl.baseUrl}`;
  } else if ((rl.queuedMs ?? 0) > 0) {
    // M9: requests are waiting in the rate-limiter queue — show how long the
    // cumulative wait has been so a slow start isn't mistaken for a hang.
    rsideRateLimit.textContent = `${t('rateQueued')} ${Math.round((rl.queuedMs ?? 0) / 1000)}s`;
    rsideRateLimit.title = `${rl.family} · ${rl.baseUrl}`;
  } else if (rl.recentRequests >= rl.rpm) {
    rsideRateLimit.textContent = t('rateFull429');
    rsideRateLimit.title = `${rl.providerName} · ${rl.rpm} RPM`;
  } else {
    rsideRateLimit.textContent = `${rl.recentRequests}/${rl.rpm}`;
    rsideRateLimit.title = `${rl.providerName} · ${rl.baseUrl}`;
  }
  rsideRateLimit.className = `info-value rside-rpm-${rl.status}`;
}

wireCopy(rsideSessionId, () => currentSessionId, () => t('copiedSessionId'));
wireCopy(rsideCwd, () => rsideCwd.title || '', () => t('copiedProjectDir'));

// Compact context (T1-5): reuse the normal composer/send path so /compact
// behaves exactly as if the user typed it (same error feedback in chat).
btnCompact?.addEventListener('click', () => {
  if (!currentSessionId || ownsWork()) return;
  inputEl.value = '/compact';
  autoGrowInput();
  void sendMessage();
});

let svConfig: SpeechVisionConfig = {
  activeSpeech: '',
  activeTts: '',
  activeVision: '',
  speechProviders: [],
  visionProviders: [],
};

// Declared before refreshSidebarModels() so the config-refresh path can update
// the mic button's disabled state without a temporal-dead-zone reference.
let voiceInput: VoiceInputController | null = null;

/** The active STT provider, if one is configured. Voice input is unavailable
 *  without it — transcribeAudio() has nothing to route the WAV to. */
function activeSpeechProvider(): SpeechProviderSettings | undefined {
  return svConfig.speechProviders.find(
    (p) => p.name === svConfig.activeSpeech && (p.category === 'stt' || !p.category),
  );
}

function syncVoiceAvailability(): void {
  voiceInput?.setAvailable(!!activeSpeechProvider());
}

/** Coerce the IPC result to a complete shape so downstream .filter/.find never
 *  hit undefined. The main process returns {} before agent config is ready; a
 *  bare undefined/absent field here would crash the settings panel. */
function normalizeSpeechVision(raw: unknown): SpeechVisionConfig {
  const c = (raw ?? {}) as Partial<SpeechVisionConfig>;
  return {
    activeSpeech: c.activeSpeech ?? '',
    activeTts: c.activeTts ?? '',
    activeVision: c.activeVision ?? '',
    speechProviders: c.speechProviders ?? [],
    visionProviders: c.visionProviders ?? [],
  };
}

async function refreshSidebarModels(): Promise<void> {
  try {
    svConfig = normalizeSpeechVision(await window.nexusDesktop.getSpeechVisionConfig());
  } catch {
    svConfig = { activeSpeech: '', activeTts: '', activeVision: '', speechProviders: [], visionProviders: [] };
  }
  const sp = svConfig.speechProviders.find((p) => p.name === svConfig.activeSpeech);
  const tts = svConfig.speechProviders.find((p) => p.name === svConfig.activeTts);
  const vp = svConfig.visionProviders.find((p) => p.name === svConfig.activeVision);
  syncVoiceAvailability();
  rsideSpeech.textContent = sp
    ? `${sp.name} · ${sp.model}`
    : `${tts ? tts.name : ''}${tts ? ' · ' + tts.model : ''}` || t('none');
  rsideSpeech.title = [sp && sp.category === 'stt' ? `STT: ${sp.name} (${sp.model})` : '', tts ? `TTS: ${tts.name} (${tts.model})` : ''].filter(Boolean).join('\n');
  rsideVision.textContent = vp ? `${vp.name} · ${vp.model}` : t('none');
  rsideVision.title = vp ? `${vp.name} (${vp.model})` : '';
}

async function refreshSessionStats(): Promise<void> {
  if (!currentSessionId) return;
  try {
    const stats = await window.nexusDesktop.getSessionStats(currentSessionId);
    rsideToken.textContent = t('tokenEstimated', { n: fmtNum(stats.tokenEstimate) });
    rsideToken.title = t('tokenMsgHint', { n: stats.messageCount });
  } catch {
    rsideToken.textContent = '—';
  }
}

function renderTasks(): void {
  const items = [...tasks.values()];
  const hasTasks = items.length > 0;
  taskEmptyEl.classList.toggle('hidden', hasTasks);
  if (!hasTasks) {
    taskListEl.innerHTML = '';
    return;
  }

  // Incremental update: reuse existing DOM nodes where possible
  const existing = taskListEl.querySelectorAll('.task-item');
  const existingMap = new Map<string, HTMLDivElement>();
  for (let i = 0; i < existing.length; i++) {
    const el = existing[i] as HTMLDivElement;
    if (el.dataset.taskId) existingMap.set(el.dataset.taskId, el);
  }

  const fragment = document.createDocumentFragment();
  const usedIds = new Set<string>();

  for (const item of items) {
    usedIds.add(item.id);
    let li = existingMap.get(item.id);

    if (!li) {
      // New task: create node structure
      li = document.createElement('div');
      li.className = 'task-item';
      li.dataset.taskId = item.id;
      const badge = document.createElement('span');
      badge.className = 'task-badge';
      const body = document.createElement('div');
      body.className = 'task-body';
      const title = document.createElement('div');
      title.className = 'task-title';
      const meta = document.createElement('div');
      meta.className = 'task-meta';
      body.appendChild(title);
      body.appendChild(meta);
      li.appendChild(badge);
      li.appendChild(body);
    }

    // Update content (always, since status may change)
    const badge = li.querySelector('.task-badge')!;
    badge.className = `task-badge ${item.status}`;
    badge.textContent = item.status === 'running'
      ? '⏳'
      : item.status === 'completed'
        ? '✓'
        : item.status === 'failed'
          ? '✗'
          : item.status === 'cancelled'
            ? '−'
            : '○';

    const title = li.querySelector('.task-title') as HTMLDivElement;
    title.textContent = item.description || item.id;
    title.title = item.description || '';

    const meta = li.querySelector('.task-meta') as HTMLDivElement;
    meta.className = `task-meta ${item.status}`;
    meta.textContent = item.status === 'running'
      ? t('running', { role: item.role })
      : item.status === 'completed'
        ? t('completed')
        : item.status === 'failed'
          ? t('failed', { error: item.error ?? '' })
          : item.status === 'cancelled'
            ? t('cancelled')
            : t('pending');

    fragment.appendChild(li);
  }

  // Remove tasks that no longer exist
  for (const [id, el] of existingMap) {
    if (!usedIds.has(id)) el.remove();
  }

  taskListEl.innerHTML = '';
  taskListEl.appendChild(fragment);
}

/** Refresh the Compact button's enabled state from ownsWork()/session (AC-4). */
function updateCompactButton(): void {
  if (!btnCompact) return;
  const noSession = !currentSessionId;
  const busy = ownsWork();
  btnCompact.disabled = noSession || busy;
  btnCompact.title = noSession ? t('compactNoSession') : busy ? t('compactBusy') : t('compactHint');
}

function handleTaskEvent(event: Extract<AgentEvent, { type: `task_${string}` }>): void {
  if (event.type === 'task_started') {
    // Full-list resets are now handled by task_graph; here we only flip the
    // individual task to running (and backfill it if the graph event never
    // arrived, e.g. an older core build).
    tasks.set(event.taskId, {
      id: event.taskId,
      description: event.description,
      role: event.role,
      status: 'running',
    });
  } else if (event.type === 'task_completed') {
    const t = tasks.get(event.taskId);
    if (t) {
      t.status = 'completed';
      t.error = undefined;
    }
  } else if (event.type === 'task_failed') {
    const t = tasks.get(event.taskId);
    if (t) {
      t.status = 'failed';
      t.error = event.error;
    }
  } else if (event.type === 'task_interrupted') {
    const t = tasks.get(event.taskId);
    if (t) {
      t.status = 'cancelled';
      t.error = event.error;
    }
  }
  renderTasks();
}

// ---------- fan-out execution rendering ----------
/**
 * Mirror a core sub-agent run into the shared run registry.
 *
 * Three core event families land here and each is filed under the run it
 * actually belongs to: `task_graph` / `subagent_status` carry a graphId, while
 * bare `task_*` events do not — those are attributed to the session's current
 * graph, or to a `standalone` run when the session has no graph at all.
 * Terminal states are never downgraded by a late heartbeat.
 */
const CORE_TO_RUN_STATUS: Record<string, string> = {
  pending: 'pending',
  assigned: 'pending',
  in_progress: 'running',
  running: 'running',
  completed: 'succeeded',
  failed: 'failed',
  interrupted: 'cancelled',
  cancelled: 'cancelled',
  timeout: 'timeout',
};

function mirrorCoreRun(update: {
  sessionId: string;
  taskId: string;
  description?: string;
  status: string;
  error?: string;
  durationMs?: number;
  output?: string;
  /** Graph id when the source event carries one. */
  graphId?: string;
  /** DAG topological task order, straight from the task_graph event. */
  taskOrder?: string[];
}): void {
  const { sessionId, taskId } = update;
  if (!sessionId || !taskId) return;
  const status = CORE_TO_RUN_STATUS[update.status] ?? update.status;
  const now = Date.now();

  const key = declareCoreRun(sessionId, update.graphId, update.taskOrder);
  const run = subAgentRuns.get(key);
  if (!run) return;
  // A bare run's head reads best as its own task description.
  if (run.kind === 'standalone' && update.description && run.tasks.size === 0) run.prompt = update.description;

  const prev = run.tasks.get(taskId);
  if (prev && isTerminalTask(prev) && !TERMINAL_TASK_STATUS.has(status)) return;

  // Standalone retry: when a fresh non-terminal task lands and the run currently
  // holds only terminal tasks, wipe the old completed/failed slate so the panel
  // shows the retry start rather than a stale failed card stuck next to a new
  // running one. DAG runs keep their history because a graph may span multiple
  // /go rounds.
  if (run.kind === 'standalone' && !isTerminalTask({ status }) && [...run.tasks.values()].every(isTerminalTask)) {
    run.tasks.clear();
  }

  run.lastActivityAt = now;
  run.tasks.set(taskId, {
    description: update.description ?? prev?.description,
    status,
    // When a task transitions TO a terminal state, clear any prior error
    // (retry-after-failure). When transitioning AWAY from terminal, carry
    // forward the previous description but drop the old error/output.
    output: !TERMINAL_TASK_STATUS.has(status) ? undefined : (update.output ?? prev?.output),
    error: !TERMINAL_TASK_STATUS.has(status) ? undefined : (update.error ?? prev?.error),
    durationMs: update.durationMs ?? prev?.durationMs,
    updatedAt: now,
  });

  // A finished graph stops claiming the session: a later bare spawn_subagent
  // must open a `standalone` run instead of appending to a closed graph.
  if (run.graphId && [...run.tasks.values()].every(isTerminalTask)) {
    if (sessionGraphId.get(sessionId) === run.graphId) sessionGraphId.delete(sessionId);
  }

  notifySidebarSubscribers({
    type: 'subagent_task_progress',
    taskId,
    status,
    description: update.description,
    error: update.error,
  });
}

/**
 * Create (or refresh) the run shell a core event belongs to, WITHOUT touching
 * task state — the caller fills the tasks in afterwards. Returns the run key.
 *
 * A `task_graph` event is exactly this: it declares "this graph exists, in
 * this topological order" before its individual task states arrive.
 */
function declareCoreRun(sessionId: string, graphId?: string, taskOrder?: string[]): string {
  let resolved = graphId;
  if (resolved) sessionGraphId.set(sessionId, resolved);
  else resolved = sessionGraphId.get(sessionId);
  const key = resolved ? dagRunKey(resolved) : standaloneRunKey(sessionId);

  const existing = subAgentRuns.get(key);
  if (existing) {
    if (taskOrder) existing.taskOrder = taskOrder;
    return key;
  }
  // Prune FIRST: the max-size eviction prefers the newest entry, so pruning
  // after inserting would be able to drop the run we just created.
  pruneSubAgentRuns();
  // When a fresh run is declared for this session, evict any already-finished
  // runs from the same session so retries (which get a fresh graphId / node.id
  // each time) don't leave ghost cards behind. DAG history for the SAME graph
  // is preserved by the early-return above (existing check).
  for (const [k, run] of subAgentRuns) {
    if (run.sessionId === sessionId && k !== key && run.tasks.size > 0 && [...run.tasks.values()].every(isTerminalTask)) {
      subAgentRuns.delete(k);
    }
  }
  subAgentRuns.set(key, {
    key,
    kind: resolved ? 'dag' : 'standalone',
    sessionId,
    graphId: resolved,
    prompt: resolved ?? sessionId,
    startTime: Date.now(),
    lastActivityAt: Date.now(),
    taskOrder,
    tasks: new Map(),
  });
  return key;
}

function hideFanoutDock(): void {
  fanoutDockEl?.remove();
  fanoutDockEl = null;
}

/**
 * Paints the fan-out dock for the ACTIVE tab's batch only. Background tabs keep
 * their run in `subAgentRuns` and are painted when the user switches to them.
 * The dock is body-level and fixed, so the transcript never receives progress
 * chrome and nothing can be stranded at the bottom of the conversation.
 */
function renderFanoutDock(): void {
  const run = subAgentRuns.get(fanoutRunKey(currentSessionId));
  if (!run || run.kind !== 'fanout') {
    hideFanoutDock();
    return;
  }
  if (!fanoutDockEl || !fanoutDockEl.isConnected) {
    fanoutDockEl = document.createElement('div');
    fanoutDockEl.className = 'fanout-dock';
    document.body.appendChild(fanoutDockEl);
  }
  const dock = fanoutDockEl;
  const zh = getUiLang() === 'zh-CN';
  const total = run.tasks.size;
  const done = [...run.tasks.values()].filter(isTerminalTask).length;
  const interrupted = [...run.tasks.values()].some((t) => t.status === 'cancelled');
  const tone = !run.ended ? 'running' : run.endError !== undefined ? 'failed' : interrupted ? 'interrupted' : 'done';
  const icon = { running: '🔄', failed: '❌', interrupted: '⏹', done: '✅' }[tone];
  const label = {
    running: zh ? '分步执行中...' : 'Running tasks...',
    failed: zh ? '分步执行失败' : 'Tasks failed',
    interrupted: zh ? '分步执行已中断' : 'Tasks interrupted',
    done: zh ? '分步执行完成' : 'Tasks completed',
  }[tone];

  dock.className = `fanout-dock tone-${tone}${run.collapsed ? ' is-pill' : ''}`;
  dock.replaceChildren();

  if (run.collapsed) {
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'fanout-dock-pill';
    pill.title = zh ? '展开分步执行面板' : 'Expand task progress';
    pill.innerHTML = `<span class="fanout-dock-icon">${icon}</span><span>${zh ? '分步执行' : 'Tasks'}</span><span class="fanout-dock-count">${done}/${total}</span><span class="fanout-dock-caret">▴</span>`;
    pill.addEventListener('click', () => {
      run.collapsed = false;
      renderFanoutDock();
    });
    dock.appendChild(pill);
    return;
  }

  const head = document.createElement('div');
  head.className = 'fanout-dock-head';
  head.innerHTML = `<span class="fanout-dock-icon">${icon}</span><span class="fanout-dock-title">${label}</span>`;
  const collapseBtn = document.createElement('button');
  collapseBtn.type = 'button';
  collapseBtn.className = 'fanout-dock-btn';
  collapseBtn.title = zh ? '折叠' : 'Collapse';
  collapseBtn.textContent = '▾';
  collapseBtn.addEventListener('click', () => {
    run.collapsed = true;
    renderFanoutDock();
  });
  head.appendChild(collapseBtn);
  if (run.ended) {
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'fanout-dock-btn';
    closeBtn.title = zh ? '关闭' : 'Close';
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', () => {
      subAgentRuns.delete(run.key);
      renderFanoutDock();
    });
    head.appendChild(closeBtn);
  }
  dock.appendChild(head);

  if (run.endError) {
    const err = document.createElement('div');
    err.className = 'fanout-dock-error';
    err.textContent = run.endError;
    dock.appendChild(err);
  }

  const list = document.createElement('div');
  list.className = 'fanout-dock-list';
  for (const [taskId, taskData] of run.tasks) {
    const card = document.createElement('div');
    card.innerHTML = TaskStatusCard({
      taskId,
      description: taskData.description,
      status: taskData.status as any,
      output: taskData.output,
      durationMs: taskData.durationMs,
      error: taskData.error,
      lang: getUiLang(),
    });
    list.appendChild(card.firstElementChild!);
  }
  dock.appendChild(list);

  const foot = document.createElement('div');
  foot.className = 'fanout-dock-foot';
  foot.innerHTML = `<span>${zh ? '仅显示当前标签页' : 'Current tab only'}</span><span>${done}/${total}</span>`;
  dock.appendChild(foot);
}

/**
 * Restore fan-out execution state from session metadata.
 * Called when switching to a session that has an in-progress fan-out.
 */
async function restoreFanoutState(sessionId: string): Promise<void> {
  try {
    const meta = (await window.nexusDesktop.getSessionMetadata(sessionId)) as Record<string, unknown>;
    // Sessions persisted before the fan-out rename carry `parallelExecution`.
    const fanoutState = (meta.fanoutExecution ?? meta.parallelExecution) as {
      prompt: string;
      tasks: Array<{ id: string; description: string; status: string; prompt: string }>;
      startTime: number;
    } | undefined;
    
    if (fanoutState?.tasks && fanoutState.tasks.length > 0) {
      const batchAge = fanoutState.startTime == null ? 0 : Date.now() - fanoutState.startTime;
      const hasInFlight = fanoutState.tasks.some((t) => t.status === 'pending' || t.status === 'running');
      // A batch whose metadata still claims in-flight tasks but that started far
      // longer ago than the stuck TTL is a ZOMBIE (dead worker, abandoned run).
      // Close its loop NOW: mark the stragglers terminal and never re-arm the
      // in-flight marker or a fresh heartbeat — otherwise each restore keeps
      // feeding the sweep a brand-new timestamp and the "running" card survives
      // forever (§ force-closed loops).
      const zombie = hasInFlight && fanoutState.startTime != null && batchAge >= RUN_STUCK_TTL_MS;

      // Create the fan-out run from metadata
      const run: SubAgentRun = {
        key: fanoutRunKey(sessionId),
        kind: 'fanout',
        sessionId,
        prompt: fanoutState.prompt,
        startTime: fanoutState.startTime,
        lastActivityAt: Date.now(),
        tasks: new Map(),
        ended: !hasInFlight,
      };

      for (const task of fanoutState.tasks) {
        const isStraggler = zombie && (task.status === 'pending' || task.status === 'running');
        run.tasks.set(task.id, {
          description: task.description,
          status: isStraggler ? 'timeout' : task.status,
          error: isStraggler
            ? (getUiLang() === 'zh-CN' ? '超过时限无进展，已强制闭环' : 'Force-closed: no progress within the time limit')
            : undefined,
          updatedAt: Date.now(),
        });
      }

      // If the batch is genuinely still in flight (metadata lags the real
      // worker), re-arm the in-flight marker so intermediate session_end events
      // don't clear the running indicator while the tab is open. Completed
      // batches (all succeeded/failed) are historical — no marker, just the card.
      // Zombie batches must NOT re-arm: their loop is being force-closed.
      if (hasInFlight && !zombie) {
        fanoutBatches.add(sessionId);
      }

      subAgentRuns.set(run.key, run);
      if (zombie) {
        // Surface a visible force-closed closure and reconcile the persisted
        // metadata so the stale run stops resurrecting on every reopen.
        handleFanoutError(sessionId, getUiLang() === 'zh-CN' ? '超时未闭环，已强制取消' : 'Stale run force-closed after timeout');
        void reconcileStaleFanoutMetadata(sessionId);
      } else {
        renderFanoutDock();
      }
    }
  } catch (err) {
    // Ignore metadata read errors
  }
}

function handleFanoutStart(
  sessionId: string, 
  prompt: string, 
  taskList?: Array<{ id: string; description: string; status: string }>
): void {
  // Recycle long-finished runs before adding the fresh batch.
  pruneSubAgentRuns();
  // Force-cancel runs that died silently long ago (missing fanout_end).
  sweepStuckSubAgentRuns();
  // A fan-out batch is genuinely executing — hold the running indicator across
  // the whole batch (see the session_end handler; intermediate sub-task spans
  // must not clear it) and keep the Stop affordance available.
  fanoutBatches.add(sessionId);
  setBusy(true);

  const run: SubAgentRun = {
    key: fanoutRunKey(sessionId),
    kind: 'fanout',
    sessionId,
    prompt,
    startTime: Date.now(),
    lastActivityAt: Date.now(),
    tasks: new Map(),
  };
  
  // Store task descriptions if provided
  if (taskList) {
    for (const task of taskList) {
      run.tasks.set(task.id, {
        description: task.description,
        status: task.status,
        updatedAt: Date.now(),
      });
    }
  }
  
  subAgentRuns.set(run.key, run);
  renderFanoutDock();
}

function handleFanoutEnd(sessionId: string, tasks: SubTaskResult[]): void {
  touchFanoutRun(sessionId);
  // The batch is over: release its holders on the current session (the last
  // sub-task span's live turn dies with the batch; a parked head can now
  // settle instead of holding forever), then settle through the scheduler.
  // drain() keeps the running hold lit while queued follow-ups, a parked
  // head, or the session's background jobs remain, and rescues edge paths
  // (restored state, errors) where no serial turn is driving the busy
  // transition any more.
  fanoutBatches.delete(sessionId);
  tabTurnLive.delete(sessionId);
  if (sessionId === currentSessionId) activeTurnLive = false;
  outbox.setDrainHold(sessionId, false);
  if (sessionId === currentSessionId) syncSchedulerMirrors(sessionId);
  drain(sessionId);

  const run = subAgentRuns.get(fanoutRunKey(sessionId));
  if (!run) return;

  for (const task of tasks) {
    run.tasks.set(task.taskId, {
      status: task.status,
      output: task.output,
      error: task.error,
      durationMs: task.durationMs,
      updatedAt: Date.now(),
    });
  }

  run.ended = true;
  renderFanoutDock();
}

function handleFanoutError(sessionId: string, error: string): void {
  touchFanoutRun(sessionId);
  // Release the in-flight marker even when the run was never registered (e.g. it
  // died before a card existed), and release the current session's live-turn /
  // parked-head holds the same way a successful end does; then settle through
  // the scheduler so a parked head, queued follow-up, or the session's
  // background jobs keep the hold lit.
  fanoutBatches.delete(sessionId);
  tabTurnLive.delete(sessionId);
  if (sessionId === currentSessionId) activeTurnLive = false;
  outbox.setDrainHold(sessionId, false);
  if (sessionId === currentSessionId) syncSchedulerMirrors(sessionId);
  drain(sessionId);

  const run = subAgentRuns.get(fanoutRunKey(sessionId));
  if (!run) return;

  run.ended = true;
  run.endError = error;
  renderFanoutDock();
}

// ---------- MCP per-session toggle ----------
// Prefs shape: { [sessionId]: { __master?: boolean, [serverName]: boolean } }
const mcpPrefs: Record<string, Record<string, boolean>> = loadMcpPrefs();
function loadMcpPrefs(): Record<string, Record<string, boolean>> {
  try {
    return JSON.parse(localStorage.getItem('nexus.mcpPrefs') ?? '{}') as Record<
      string,
      Record<string, boolean>
    >;
  } catch {
    return {};
  }
}
function saveMcpPrefs(): void {
  try {
    localStorage.setItem('nexus.mcpPrefs', JSON.stringify(mcpPrefs));
  } catch {}
}
function sessionPrefs(sessionId: string): Record<string, boolean> {
  if (!mcpPrefs[sessionId]) mcpPrefs[sessionId] = {};
  return mcpPrefs[sessionId];
}
async function applyMcpPref(sessionId: string): Promise<void> {
  if (!sessionId) return;
  const prefs = sessionPrefs(sessionId);
  // Migrate away from the retired master switch: an old `__master: false`
  // (from the misleading toggle that disconnected external servers while
  // built-in MCP tools stayed active) must not pin this session off.
  if ('__master' in prefs) {
    delete prefs.__master;
    saveMcpPrefs();
  }
  try {
    const status = await window.nexusDesktop.getMcpStatus();
    if (status && status.enabled === false) {
      await window.nexusDesktop.setMcpEnabled(true);
    }
    await applyServerPrefs(prefs);
  } catch {
    mcpStatusEl.textContent = '✗';
  }
  await refreshMcpStatus();
  await loadMcpServersList();
}
async function applyServerPrefs(prefs: Record<string, boolean>): Promise<void> {
  const servers = await window.nexusDesktop.getMcpServers();
  for (const s of servers) {
    const target = prefs[s.name] ?? s.autoStart;
    const res = await window.nexusDesktop.setMcpServer(s.name, target);
    if (res && res.ok === false) addSystem(`⚠️ MCP "${s.name}": ${res.error}`);
  }
}
async function refreshMcpStatus(): Promise<void> {
  try {
    const s = await window.nexusDesktop.getMcpStatus();
    // MCP has no global off state: built-in servers are always mounted and
    // external servers are toggled individually in the picker. Show the live
    // server count instead of a misleading "Disabled" label.
    mcpStatusEl.textContent = t('mcpCount', { n: s.servers.length });
    const label = $('#mcp-toggle');
    label.classList.add('on');
    label.classList.remove('off');
  } catch {}
}
function mcpPopoverOpen(): boolean {
  return !mcpPopoverEl.classList.contains('hidden');
}
function setMcpPopover(open: boolean): void {
  mcpPopoverEl.classList.toggle('hidden', !open);
  mcpServersBtn.classList.toggle('open', open);
  mcpServersBtn.setAttribute('aria-expanded', String(open));
  mcpToggle.setAttribute('aria-expanded', String(open));
}
async function loadMcpServersList(): Promise<void> {
  try {
    const servers = await window.nexusDesktop.getMcpServers();
    if (servers.length === 0) {
      mcpServersEl.innerHTML = `<div class="mcp-empty">${t('noMcpServers')}</div>`;
      return;
    }
    mcpServersEl.innerHTML = '';
    // Built-in (in-process) servers are grouped into their own area so they
    // read as one coherent block instead of being scattered among external ones.
    const builtin = servers.filter((s) => s.internal === true).sort((a, b) => a.name.localeCompare(b.name));
    const external = servers.filter((s) => s.internal !== true).sort((a, b) => a.name.localeCompare(b.name));
    const renderSection = (label: string, list: typeof servers, maybeBg = false) => {
      if (list.length === 0) return;
      const head = document.createElement('div');
      head.className = 'mcp-section' + (maybeBg ? ' mcp-section--shaded' : '');
      head.textContent = label;
      mcpServersEl.appendChild(head);
      for (const s of list) mcpServersEl.appendChild(renderMcpServerRow(s));
    };
    renderSection(t('builtinMcp'), builtin);
    renderSection(t('mcpSection'), external, true);
  } catch {
    mcpServersEl.innerHTML = `<div class="mcp-loading">${t('mcpLoadFailed')}</div>`;
  }
}

function renderMcpServerRow(s: NonNullable<Awaited<ReturnType<typeof window.nexusDesktop.getMcpServers>>>[number]): HTMLElement {
  const internal = s.internal === true;
  const prefs = currentSessionId ? sessionPrefs(currentSessionId) : {};
  const row = document.createElement('label');
  row.className = 'mcp-server-row' + (internal ? ' mcp-server-row--internal' : '');
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = internal ? true : prefs[s.name] ?? s.autoStart;
  // Built-in servers are always active and cannot be disabled; render them
  // as a permanently-checked, non-interactive row.
  cb.disabled = internal;
  cb.addEventListener('change', async () => {
    prefs[s.name] = cb.checked;
    saveMcpPrefs();
    const res = await window.nexusDesktop.setMcpServer(s.name, cb.checked);
    if (res && res.ok === false) {
      addSystem(`⚠️ MCP "${s.name}": ${res.error}`);
      cb.checked = !cb.checked;
    }
    await refreshMcpStatus();
    await loadMcpServersList();
    void refreshSidebarSession();
  });
  const name = document.createElement('span');
  name.className = 'mcp-server-name';
  name.textContent = s.name;
  if (internal) {
    const badge = document.createElement('span');
    badge.className = 'mcp-badge';
    badge.textContent = t('builtinMcp');
    name.appendChild(badge);
  }
  const meta = document.createElement('span');
  meta.className = 'mcp-server-meta';
  if (s.connected) {
    meta.textContent = t('toolsCount', { n: s.toolCount });
  } else if (s.error) {
    meta.textContent = t('mcpFailed');
    meta.style.color = 'var(--danger)';
    meta.title = `${s.error}${s.stderr ? `\n${s.stderr}` : ''}`;
  } else {
    meta.textContent = t('mcpNotConnected');
  }
  row.appendChild(cb);
  row.appendChild(name);
  row.appendChild(meta);
  return row;
}
mcpServersBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  setMcpPopover(!mcpPopoverOpen());
  if (mcpPopoverOpen()) void loadMcpServersList();
});
mcpToggle.addEventListener('click', (e) => {
  e.stopPropagation();
  setMcpPopover(!mcpPopoverOpen());
  if (mcpPopoverOpen()) void loadMcpServersList();
});

// Permission-mode picker: the trigger toggles the popover; each option switches
// the mode for the session currently in view (keyboard included for a11y).
permTriggerEl?.addEventListener('click', (e) => {
  e.stopPropagation();
  setPermPopover(!permPopoverOpen());
});
permPopoverEl?.querySelectorAll<HTMLElement>('.perm-option').forEach((opt) => {
  const mode = opt.dataset.mode;
  if (!mode) return;
  opt.addEventListener('click', (e) => {
    e.stopPropagation();
    void choosePermMode(mode);
  });
  opt.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      void choosePermMode(mode);
    }
  });
});
document.addEventListener('click', (e) => {
  const target = e.target as Node;
  if (mcpPopoverOpen() && !mcpBoxEl.contains(target)) setMcpPopover(false);
  if (permPopoverOpen() && permBoxEl && !permBoxEl.contains(target)) setPermPopover(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (mcpPopoverOpen()) setMcpPopover(false);
  if (permPopoverOpen()) setPermPopover(false);
});

// ---------- send ----------
// Serial scheduler: while a chat is in flight (`running`), further messages are
// handed to the live turn via `steer()` and only fall back to the local queue
// when the turn cannot absorb them. This replaces the old single "pending flag"
// that fired on the turn_end event — which raced the worker (chat() had not
// resolved yet) and could crash it with a concurrent dispatch.
//
// When the core's "Intent Recognition" toggle is ON (default), a message sent
// mid-turn is a live instruction, not a note for later: it is merged into the
// running turn's context (core Agent.enqueueSteer) so the agent can course-
// correct itself.
//
// There is deliberately NO keyword classifier deciding whether to also hard-abort
// the turn. A hand-written CJK marker list cannot be correct on both sides: the
// un-anchored version matched 别 inside 识别 (and 别名/别人/告别), 即 inside
// 即将, 不要 inside 不要紧 — while missing the actual abort phrasings
// (中止/停止/终止/停). Since a wrong hard-abort DESTROYS the running turn and a
// missed one only costs latency, the model (which now sees the instruction)
// owns that decision. See docs/intent-recognition-rollback.md.

// Set when the user armed "作废上一条并重发" for the message currently being
// composed, so the next send mid-turn also asks the core to roll back.
let rollbackArmed = false;

/**
 * Show the destructive rollback entry point only when it is actually available:
 * a turn is running, the core toggle is on, and there is something typed to send.
 * When the toggle is off the button is never rendered, so it cannot be hit by
 * accident. Once armed it stays visible (highlighted) and acts as a toggle, so
 * the user can see — and cancel — the pending destructive action.
 */
function updateRollbackButtonVisibility(): void {
  if (!rollbackBtn) return;
  const visible = intentRollbackEnabled && running && inputEl.value.trim().length > 0;
  rollbackBtn.classList.toggle('hidden', !visible);
  rollbackBtn.classList.toggle('armed', rollbackArmed);
}

/** Pull both core intent toggles and re-evaluate the rollback entry point. */
async function refreshIntentToggles(): Promise<void> {
  try {
    const v = await window.nexusDesktop.getIntentRecognition();
    intentRecognitionEnabled = v.intentRecognition;
    intentRollbackEnabled = v.intentRollback;
  } catch {
    intentRecognitionEnabled = true;
    intentRollbackEnabled = false;
  }
  if (!intentRollbackEnabled) rollbackArmed = false;
  updateRollbackButtonVisibility();
}

function enqueue(text: string, opts?: { rollback?: boolean }): void {
  if (!text) return;
  const sid = currentSessionId;
  const entry = outbox.enqueue(sid, text, opts?.rollback === true);
  addUser(text, undefined, { pendingId: entry.id });
  inputEl.value = '';
  voiceInput?.hideClear();
  autoGrowInput();
  maybeHandleIterativeIntent(entry);
  updateSendButtonVisibility();
  updateRollbackButtonVisibility();
  // While a turn is live the prompt waits as `queued`/`steer_pending`; firing
  // chat() now would only bounce off the core's busy guard. session_end (for
  // THIS session) drains it when the live turn does not absorb it.
  const liveTurn = outbox.isRunning(sid)
    || tabTurnLive.has(sid)
    || (sid === currentSessionId && activeTurnLive);
  if (!liveTurn) drain(sid);
}

/**
 * Intent recognition for messages sent mid-turn (core toggle gated).
 *
 * The message always tries to reach the live turn via steer(), which merges it
 * into the running context at the next turn boundary — that is the proactive
 * probe. With `contextWindow.intentRollback` on, the send additionally checks
 * the armed rollback flag; the service re-checks the core toggles.
 *
 * The entry stays in the outbox until the core confirms consumption
 * (`steer_applied`); if the turn ends first it is reverted to `queued` and runs
 * as the next turn for this same session.
 */
function maybeHandleIterativeIntent(entry: PendingPrompt): void {
  let rollback = entry.rollback;
  if (rollbackArmed) {
    rollbackArmed = false;
    rollback = true;
  }
  // `activeTurnLive` covers a turn that started outside the renderer's serial
  // chain (post-reload, model probe, bg-job wake) — those are still steerable.
  // `tabTurnLive` is the cross-tab view of the same fact.
  const liveTurn = outbox.isRunning(entry.sessionId)
    || tabTurnLive.has(entry.sessionId)
    || (entry.sessionId === currentSessionId && activeTurnLive);
  if (!liveTurn || !intentRecognitionEnabled) return;
  void window.nexusDesktop
    .steer(entry.text, { sessionId: entry.sessionId || undefined, rollback })
    .then((accepted) => {
      if (accepted) {
        // Sitting in the live turn's queue; it leaves the outbox only once the
        // core reports `steer_applied`, so an abort in between still runs it.
        outbox.markSteerAccepted(entry.sessionId, entry.id);
        if (entry.sessionId === currentSessionId) {
          syncSchedulerMirrors(entry.sessionId);
          syncPendingBubbles(entry.sessionId);
          refreshQueuedStatus();
        }
        return;
      }
      // Not accepted (the turn just ended) — leave it queued and let drain() run.
      drain(entry.sessionId);
    })
    .catch(() => drain(entry.sessionId));
}

/** Repaint the input status line from this session's scheduler state. Unlike
 *  the old version it does not require a live turn: a parked/queued prompt is a
 *  meaningful state on its own, and a `steer_applied` with nothing left clears
 *  the stale "queued" text. */
function refreshQueuedStatus(): void {
  const sid = currentSessionId;
  const { queued, steerPending } = outbox.counts(sid);
  if (stopRequested) {
    inputStatus.textContent = t('stopping');
    inputStatus.classList.add('stopping');
    inputStatus.classList.remove('running');
    queueStatusShown = false;
    jobsStatusShown = false;
    return;
  }
  inputStatus.classList.remove('stopping');
  const runningNow = outbox.isRunning(sid) || activeTurnLive;
  if (queued === 0 && steerPending === 0) {
    if (runningNow) {
      // The jobs readout is richer than a bare "Running…": leave it in place.
      if (!jobsStatusShown) inputStatus.textContent = t('runningEllipsis');
      inputStatus.classList.add('running');
      queueStatusShown = false;
    } else if (queueStatusShown) {
      // Our own stale queue caption: clear it instead of leaving
      // "↪ handed to the live turn" on an idle composer.
      inputStatus.textContent = '';
      inputStatus.classList.remove('running');
      queueStatusShown = false;
    }
    return;
  }
  inputStatus.classList.add('running');
  queueStatusShown = true;
  jobsStatusShown = false;
  const head = runningNow ? `${t('runningEllipsis')} · ` : '';
  if (queued > 0 && steerPending > 0) {
    inputStatus.textContent =
      `${head}${t('queuedShort', { n: queued })} · ${t('steerPendingShort', { n: steerPending })}`;
  } else if (queued > 0) {
    inputStatus.textContent = runningNow
      ? `${head}${t('queuedShort', { n: queued })}`
      : t('queuedWaiting', { n: queued });
  } else {
    inputStatus.textContent = `${t('steerPendingShort', { n: steerPending })}`;
    if (runningNow) inputStatus.textContent = `${head}${t('steerPendingShort', { n: steerPending })}`;
  }
}

function drain(sessionId: string = currentSessionId): void {
  const sid = sessionId;
  if (!sid) {
    settleBusy();
    return;
  }
  const visible = sid === currentSessionId;
  if (outbox.isRunning(sid)) {
    if (visible) {
      syncSchedulerMirrors(sid);
      setBusy(true);
      refreshQueuedStatus();
    }
    return;
  }
  if (outbox.isDrainHold(sid)) {
    // The head message was just rejected as 'Agent is busy': the owning core
    // turn must finish first. Do NOT re-fire chat() into the same rejection;
    // that session's session_end clears the hold and drains this head next.
    if (visible) {
      syncSchedulerMirrors(sid);
      settleBusy();
    }
    return;
  }
  const entry = outbox.takeNext(sid);
  if (!entry) {
    if (visible) {
      syncSchedulerMirrors(sid);
      settleBusy();
    }
    return;
  }
  outbox.setRunning(sid, true);
  if (visible) {
    syncSchedulerMirrors(sid);
    setBusy(true);
    syncPendingBubbles(sid);
    curAssistant = null;
    curThinking = null;
    toolCards.clear();
  }
  void (async () => {
    // Snapshot the attempt's provider/model: a model the gateway rejects at call
    // time (list up, model down) must be retired from the model list cache.
    // Read them from the DRAINING tab, not from `status` — a background tab's
    // queue drains while another session is visible, and `status` describes the
    // visible one. Retiring the visible model for a background failure would
    // blacklist the wrong pair.
    const attemptTab = tabs.get(sid);
    const attemptProvider = attemptTab?.provider ?? status.provider;
    const attemptModel = attemptTab?.model ?? status.model;
    try {
      await window.nexusDesktop.chat(entry.text, { sessionId: sid });
      // Chat succeeded — the model is actually available. Remove from blacklist
      // if it was previously retired (provider restored access).
      const bl = modelBlacklist.get(attemptProvider);
      if (bl?.has(attemptModel)) {
        bl.delete(attemptModel);
        void persistBlacklist();
      }
      // The user may have switched away while this ran: only touch the DOM /
      // session list of the tab that is visible RIGHT NOW.
      if (sid === currentSessionId) {
        await refreshSessions(sid);
        await syncMsgCache(sid);
      }
    } catch (err) {
      // The core rejects with the RAW string 'Agent is busy' (AgentService.chat)
      // when its session span is still held — an in-flight turn after a
      // renderer reload, a model probe, a bg-job wake turn. That is expected
      // contention, not a failure: park the message back at the queue head and
      // hold the scheduler instead of printing an error line and dropping it.
      const rawError = err instanceof Error ? err.message : String(err);
      if (/agent is busy/i.test(rawError)) {
        outbox.requeue(sid, entry.id);
        outbox.setDrainHold(sid, true);
        if (sid === currentSessionId) {
          syncSchedulerMirrors(sid);
          setBusy(true);
          refreshQueuedStatus();
        }
        return;
      }
      if (sid === currentSessionId) {
        addSystem(`${t('error')}${errText(err)}`);
        // Remediation matches the RAW provider message: errText() localizes and
        // truncates it, which would hide both the real "model unavailable" wording
        // and the difference between it and a plain auth failure.
        void remediateUnavailableModel(attemptProvider, attemptModel, rawError);
      }
    } finally {
      // `finishDispatch` is false when the busy path requeued the entry: then
      // the bubble must go back to "queued" instead of losing its caption.
      const settled = outbox.finishDispatch(sid, entry.id);
      if (settled) settlePendingBubble(entry);
      else syncPendingBubbles(sid);
      outbox.setRunning(sid, false);
      if (sid === currentSessionId) syncSchedulerMirrors(sid);
      // Defer drain() to the next microtask so that session_end events
      // (which arrive via IPC in the same tick) have a chance to call
      // setBusy(false) first. Without this, drain() fires synchronously
      // and can reset busy before the session_end handler runs, causing
      // the send button to reappear while the agent is still streaming.
      void Promise.resolve().then(() => drain(sid));
    }
  })();
}

/** Does the renderer itself own work on the VISIBLE session (serial turn,
 *  parked head, queued follow-ups, in-flight fan-out batch)? Unlike `busy`,
 *  it excludes background-job holds: a jobs-only session must still allow
 *  opening a new session and editing the transcript (undo/regenerate). */
function ownsWork(): boolean {
  const sid = currentSessionId;
  return outbox.isRunning(sid) || outbox.isDrainHold(sid) || outbox.hasPending(sid) || fanoutBatches.has(sid);
}

async function sendMessage(): Promise<void> {
  const text = inputEl.value.trim();
  if (!text && attachments.length === 0) return;
  voiceInput?.hideClear(); // a sent transcript can no longer be undone
  // /new — desktop shortcut equal to the core command: open a brand-new empty
  // tab that inherits the current session's project dir + project memory.
  // /next — the explicit variant: same new-tab flow, but the memory carry-over
  // is requested by name, so the core skips the ambient 6-hour freshness
  // window and inherits even a stale session.
  // Both are intercepted locally so the fresh session gets its own worker/tab
  // and the tab ceiling is checked before anything is created (CLI /new is
  // untouched).
  const nextCmd = /^\/next\s*$/i.test(text);
  if (/^\/new\s*$/i.test(text) || nextCmd) {
    inputEl.value = '';
    autoGrowInput();
    if (currentSessionId) clearDraft(currentSessionId);
    attachments = [];
    renderAttachments();
    await handleNewCommand(nextCmd);
    return;
  }
  // With no active session/tab (blank slate), the user's first message starts a
  // real session — creation is still user-triggered, never automatic on boot/close.
  if (!currentSessionId || tabs.size === 0) {
    await startNewSession();
    if (!currentSessionId) return;
  }
  const attrs = attachments;
  attachments = [];
  renderAttachments();
  // A typed `/model <id>` or `/provider switch|set <name>` is as much a deliberate
  // choice as a dropdown pick, so it must re-arm the once-only auto-remediation
  // ledger the same way — otherwise a pair the user explicitly re-selects stays
  // permanently shielded from evaluation. Done here, at the user's intent, and
  // NOT in the model_changed handler: that event also fires for remediation's
  // own switch, and re-arming there would delete the claim remediation just made
  // and let it re-trigger on every refresh.
  if (isProviderOrModelSwitch(text) && currentSessionId) {
    clearFallbackGuard(currentSessionId);
  }
  const composed = attrs.map((p) => `@${p}`).concat(text ? [text] : []).join('\n');
  clearDraft(currentSessionId);
  enqueue(composed);
}

/** True when a typed slash line actually SWITCHES the session's provider/model —
 *  not the read-only forms (`/model`, `/provider`, `/provider list`) and not a
 *  non-chat category switch (`/provider switch|set vision x`), which leaves the
 *  per-session pair alone. */
function isProviderOrModelSwitch(text: string): boolean {
  const t = text.trim();
  let m = /^\/models?(?:\s+(switch|set)\s+|\s+)(\S+)/i.exec(t);
  if (m) return true;
  m = /^\/providers?\s+(?:switch|set)\s+(\S+)(?:\s+(\S+))?/i.exec(t);
  if (!m) return false;
  const first = m[1].toLowerCase();
  // `/provider switch|set <cat> <name>` — only `chat` moves the session pair.
  if (PROVIDER_CATEGORIES.includes(first)) return first === 'chat' && !!m[2];
  return true;
}

/** Desktop handling for "/new" (and its explicit variant "/next"): create a
 *  brand-new session in its own worker via openNewSession (which inherits the
 *  current session's projectDir + project memory in the new worker process),
 *  then open it as a fresh tab. explicitInherit (/next) forces the memory
 *  carry-over past the core's ambient 6-hour window. When the tab ceiling is
 *  reached, tell the user to close idle tabs instead of creating. */
async function handleNewCommand(explicitInherit = false): Promise<void> {
  let max = 5;
  try {
    max = await window.nexusDesktop.getMaxTabs();
  } catch {}
  if (tabs.size >= max) {
    addSystem(t('tabsMaxReachedCloseIdle', { max }));
    return;
  }
  const prevSessionId = currentSessionId || undefined;
  const cwd = await resolveProjectDir(prevSessionId);
  let res: { ok: boolean; sessionId?: string; reason?: string };
  try {
    res = await window.nexusDesktop.openNewSession({ cwd, prevSessionId, explicitInherit });
  } catch (err) {
    addSystem(`${t('tabsOpenFailed')}${errText(err)}`);
    return;
  }
  if (!res.ok || !res.sessionId) {
    if (res.reason === 'max-tabs') addSystem(t('tabsMaxReachedCloseIdle', { max }));
    else if (res.reason === 'overloaded') addSystem(t('tabsOverloaded'));
    else addSystem(`${t('tabsOpenFailed')}${res.reason ?? ''}`);
    return;
  }
  // New sessions intentionally start with no role; a role is enabled explicitly
  // per session from the workbench Agents view.
  // openTab resolves the new session to the worker that openNewSession just
  // bound, so no second worker is spawned — it just focuses the new tab.
  tabNames.set(res.sessionId, res.sessionId);
  await openTab(res.sessionId);
}

/** Resolve the persisted `messages.id` of the user message behind a rendered
 *  bubble. History bubbles already carry `data-mid`. A live bubble is created by
 *  `enqueue()` before `chat()` writes its row, so it has no id yet — re-pull the
 *  freshest window and match its text from the tail (the just-sent prompt is the
 *  newest user row). Never fall back to `userIndex` here: DB-only user rows
 *  (background-job wake prompts, injected `<user_steer>` follow-ups) shift that
 *  index, which used to make 撤回/重新生成 hit an earlier prompt and delete its
 *  whole tail of turns. */
async function resolveUserMessageId(wrap: HTMLElement): Promise<number | null> {
  const mid = Number(wrap.dataset.mid);
  if (Number.isFinite(mid) && mid > 0) return mid;
  const content = wrap.querySelector('.bubble')?.textContent ?? '';
  if (!content) return null;
  await syncMsgCache(currentSessionId);
  const needle = content.trim();
  if (!needle) return null;
  // Exact match first; then a prefix match for prompts whose `@`-mention
  // expansion suffix was stripped when the row was persisted by the core.
  for (let pass = 0; pass < 2; pass++) {
    for (let i = msgItems.length - 1; i >= 0; i--) {
      const m = msgItems[i];
      if (m.role !== 'user' || isWorkerBlockText(needle)) continue;
      const rowText = String(m.content ?? '').trim();
      const hit = pass === 0
        ? rowText === needle
        : rowText.startsWith(needle.slice(0, 120)) || needle.startsWith(rowText.slice(0, 120));
      if (hit && m.id != null) return m.id;
    }
  }
  return null;
}

/** Undo a past user message: delete it and everything after it from the core
 *  context (no re-run), then paste the original prompt back into the input box
 *  so the user can fix typos/homophones and resubmit manually. */
async function undoAt(wrap: HTMLElement): Promise<void> {
  // A jobs-only hold on this session must NOT block transcript editing; only
  // renderer-owned work (a serial turn, a parked head, queued follow-ups, or a
  // fan-out batch) does.
  if (ownsWork()) return;
  const messageId = await resolveUserMessageId(wrap);
  if (messageId == null) {
    addSystem(`${t('error')}Withdraw: could not resolve the message id`);
    return;
  }
  const ok = await confirmDialog(t('undoAsk'));
  if (!ok) return;
  try {
    const text = await window.nexusDesktop.withdraw(currentSessionId, messageId);
    // Rebuild the history window from the truncated DB so the regenerate/undo
    // user indices and message ordering stay consistent.
    await syncMsgCache(currentSessionId);
    renderMessageWindow();
    inputEl.value = text;
    autoGrowInput();
    inputEl.focus();
    await refreshSessions(currentSessionId);
    await refreshSessionStats();
  } catch (err) {
    addSystem(`${t('error')}${errText(err)}`);
  }
}

/** Re-run the assistant turn that follows a past user message. Pure desktop:
 *  drops the target user message and everything after it, then asks the core to
 *  re-run that prompt (AgentService.regenerate reloads context from the DB).
 *  Runs through the same busy/serial scheduler as a normal send so Stop works
 *  and the queue stays consistent. */
async function regenerateAt(wrap: HTMLElement): Promise<void> {
  // A jobs-only hold on this session must NOT block a transcript re-run; only
  // renderer-owned work (a serial turn, a parked head, queued follow-ups, or a
  // fan-out batch) does.
  if (ownsWork()) return;
  const messageId = await resolveUserMessageId(wrap);
  if (messageId == null) {
    addSystem(`${t('error')}Regenerate: could not resolve the message id`);
    return;
  }
  // Remove the stale assistant/thinking/tool cards after the target message.
  let el = wrap.nextElementSibling;
  while (el) {
    const next = el.nextElementSibling;
    el.remove();
    el = next;
  }
  curAssistant = null;
  curThinking = null;
  toolCards.clear();
  const sid = currentSessionId;
  outbox.setRunning(sid, true);
  syncSchedulerMirrors(sid);
  setBusy(true);
  try {
    await window.nexusDesktop.regenerate(currentSessionId, messageId);
    await refreshSessions(currentSessionId);
    await syncMsgCache(currentSessionId);
  } catch (err) {
    addSystem(`${t('error')}${errText(err)}`);
  } finally {
    outbox.setRunning(sid, false);
    syncSchedulerMirrors(sid);
    // Same deferred drain as in drain() — wait for session_end to arrive.
    void Promise.resolve().then(() => drain(sid));
  }
}

attachBtn.addEventListener('click', async () => {
  try {
    const res = await window.nexusDesktop.openFile();
    if (!res.canceled && res.paths) attachFiles(res.paths);
  } catch (err) {
    inputStatus.textContent = `${t('attachFailed')}${errText(err)}`;
  }
});

// ---------- permission modal (batch coalescing) ----------
const BATCH_WINDOW_MS = 300;
const permOverlay = $('#perm-overlay');
const permCount = $('#perm-count');
const permQuestion = $('#perm-question');
const permBatch: { id: string; question: string; sessionId?: string }[] = [];
let permTimer: ReturnType<typeof setTimeout> | null = null;

/** Visible chat/rendering area rect (excludes sidebars when they overlay). */
function getRenderAreaRect(): { left: number; top: number; width: number; height: number } | null {
  const chatEl = document.getElementById('chat-panel') ?? document.getElementById('layout');
  if (!chatEl) return null;
  const cr = chatEl.getBoundingClientRect();
  let left = Math.max(0, cr.left);
  let top = Math.max(0, cr.top);
  let right = Math.min(window.innerWidth, cr.right);
  let bottom = Math.min(window.innerHeight, cr.bottom);
  // Narrow breakpoints promote sidebars to absolute overlays above the chat;
  // clip them out so the card sits center of what is actually visible. When
  // they are in the flex flow the chat rect already excludes them.
  const rs = document.getElementById('right-sidebar');
  if (rs) {
    const r = rs.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && r.left >= left + 1 && r.left < right) {
      right = Math.min(right, r.left);
    }
  }
  const ls = document.getElementById('sidebar');
  if (ls) {
    const l = ls.getBoundingClientRect();
    if (l.width > 0 && l.height > 0 && l.right > left + 1 && l.right <= right) {
      left = Math.max(left, l.right);
    }
  }
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  if (width < 1 || height < 1) return null;
  return { left, top, width, height };
}

/** Position a modal overlay so it covers the real rendering area (not the full
 *  viewport), keeping the modal card centered within that area. */
function positionOverlayToRenderArea(overlay: HTMLElement): void {
  if (overlay.classList.contains('hidden')) return;
  const rect = getRenderAreaRect();
  if (!rect) return;
  overlay.style.left = `${rect.left}px`;
  overlay.style.top = `${rect.top}px`;
  overlay.style.width = `${rect.width}px`;
  overlay.style.height = `${rect.height}px`;
  overlay.style.right = 'auto';
  overlay.style.bottom = 'auto';
}

function positionPermOverlay(): void {
  positionOverlayToRenderArea(permOverlay);
}

function positionVisibleModalOverlays(): void {
  document.querySelectorAll<HTMLElement>('.overlay[aria-modal="true"]:not(.hidden), .automation-form-overlay').forEach((el) => {
    positionOverlayToRenderArea(el);
  });
}

function showPermission(req: { id: string; question: string; sessionId?: string }): void {
  permBatch.push(req);
  // AUDIT: record every card at ingress so the count is reconcilable against
  // the answer log (a card that never flushes still shows up here).
  console.log(`showPermission: [id=${req.id}] ${req.question.slice(0, 200)}`);
  if (permOverlay.classList.contains('hidden')) {
    permOverlay.classList.remove('hidden');
    positionPermOverlay();
    trapFocus(permOverlay.querySelector('.modal')!);
  }
  if (permTimer !== null) clearTimeout(permTimer);
  permTimer = setTimeout(flushPermBatch, BATCH_WINDOW_MS);
}

function flushPermBatch(): void {
  if (permTimer !== null) { clearTimeout(permTimer); permTimer = null; }
  if (permBatch.length === 0) return;
  positionPermOverlay();
  const count = permBatch.length;
  if (count > 1) {
    permCount.classList.remove('hidden');
    permCount.textContent = t('permBatchTitle') + ` (${count})`;
    permQuestion.textContent = t('permBatchPrompt', { count }) + '\n' + permBatch[permBatch.length - 1].question;
  } else {
    permCount.classList.add('hidden');
    permQuestion.textContent = permBatch[0].question;
  }
  // AUDIT: log each card's question so a run's permission traffic is replayable
  // (not just "N cards, all y"). The question carries the tool name + args
  // summary + rule reason, which is the only field that ties a card back to
  // the tool call that triggered it.
  for (const p of permBatch) {
    console.log(`flushPermBatch: [id=${p.id}] ${p.question.slice(0, 200)}`);
  }
  console.log(`flushPermBatch: ${count} pending request(s)`);
}

async function answerPermission(answer: string): Promise<void> {
  if (permTimer !== null) { clearTimeout(permTimer); permTimer = null; }
  if (permBatch.length === 0) {
    console.warn('answerPermission: no pending permission');
    return;
  }
  const batch = permBatch.splice(0);
  permOverlay.classList.add('hidden');
  // AUDIT: log the answer WITH each card's question so a run is replayable:
  // which tool call, what it asked, and what the user clicked.
  for (const p of batch) {
    console.log(`answerPermission: [id=${p.id}] answer=${answer} | ${p.question.slice(0, 200)}`);
  }
  console.log(`answerPermission: batch of ${batch.length} id(s) answer=${answer}`);
  for (const p of batch) {
    try {
      await window.nexusDesktop.respondPermission(p.id, answer, p.sessionId);
    } catch (e) {
      console.error(`respondPermission id=${p.id} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

$('#perm-allow').addEventListener('click', () => void answerPermission('y'));
$('#perm-always').addEventListener('click', () => void answerPermission('a'));
$('#perm-deny').addEventListener('click', () => void answerPermission('n'));

// Keep modal cards centered in the visible chat/rendering area while the window
// resizes, the right/left sidebar is dragged, or a sidebar collapses/expands.
window.addEventListener('resize', positionVisibleModalOverlays);
if (typeof ResizeObserver !== 'undefined') {
  const modalLayoutObserver = new ResizeObserver(() => positionVisibleModalOverlays());
  for (const id of ['chat-panel', 'layout', 'right-sidebar', 'sidebar']) {
    const node = document.getElementById(id);
    if (node) modalLayoutObserver.observe(node);
  }
}

// Position modal overlays into the real rendering area when they appear/show.
// Covers static overlays toggled via class and dynamic overlays appended to body.
if (typeof MutationObserver !== 'undefined') {
  const modalOverlayObserver = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'childList') {
        r.addedNodes.forEach((n) => {
          if (!(n instanceof HTMLElement)) return;
          if ((n.classList.contains('overlay') && n.getAttribute('aria-modal') === 'true') || n.classList.contains('automation-form-overlay')) {
            if (!n.classList.contains('hidden')) positionOverlayToRenderArea(n);
          }
          n.querySelectorAll<HTMLElement>('.overlay[aria-modal="true"], .automation-form-overlay').forEach((el) => {
            if (!el.classList.contains('hidden')) positionOverlayToRenderArea(el);
          });
        });
      } else if (r.type === 'attributes') {
        const el = r.target as HTMLElement;
        if ((el.classList.contains('overlay') && el.getAttribute('aria-modal') === 'true') || el.classList.contains('automation-form-overlay')) {
          if (!el.classList.contains('hidden')) positionOverlayToRenderArea(el);
        }
      }
    }
  });
  modalOverlayObserver.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
}

// ---------- settings modal ----------
const settingsOverlay = $('#settings-overlay');
const settingsBody = $('#settings-body');
const settingsMsg = $('#settings-msg');
let settingsDirty = false;

function buildProviderRow(p: ProviderInfo): void {
  const row = document.createElement('div');
  row.className = 'provider-row';
  row.dataset.name = p.name;
  const head = document.createElement('div');
  head.className = 'row-head';
  const title = document.createElement('b');
  title.textContent = `${p.name} (${p.type})`;
  const active = document.createElement('span');
  active.style.color = p.name === status.provider ? 'var(--ok)' : 'var(--text-dim)';
  active.textContent = p.name === status.provider ? t('activeNow') : '';
  head.appendChild(title);
  head.appendChild(active);
  row.appendChild(head);

  const grid = document.createElement('div');
  grid.className = 'row-grid';

  const apiKeyField = document.createElement('input');
  apiKeyField.placeholder = p.hasKey ? t('apiKeyKeep') : t('apiKeyEnter');
  apiKeyField.dataset.field = 'apiKey';
  const apiKeyLbl = document.createElement('label');
  apiKeyLbl.textContent = t('apiKey');
  apiKeyLbl.appendChild(apiKeyField);
  grid.appendChild(apiKeyLbl);

  const modelField = document.createElement('input');
  modelField.value = p.model;
  modelField.dataset.field = 'model';
  const modelLbl = document.createElement('label');
  modelLbl.textContent = t('model');
  modelLbl.appendChild(modelField);
  grid.appendChild(modelLbl);

  const baseUrlField = document.createElement('input');
  baseUrlField.value = p.baseUrl ?? '';
  baseUrlField.placeholder = 'https://api.example.com/v1';
  baseUrlField.dataset.field = 'baseUrl';
  const baseUrlLbl = document.createElement('label');
  baseUrlLbl.textContent = t('baseUrlOptional');
  baseUrlLbl.appendChild(baseUrlField);
  grid.appendChild(baseUrlLbl);

  const typeField = document.createElement('input');
  typeField.value = p.type;
  typeField.dataset.field = 'type';
  const typeLbl = document.createElement('label');
  typeLbl.textContent = t('type');
  typeLbl.appendChild(typeField);
  grid.appendChild(typeLbl);

  row.appendChild(grid);
  grid.querySelectorAll('input').forEach((el) => {
    el.addEventListener('input', () => {
      settingsDirty = true;
      settingsMsg.textContent = '';
    });
  });
  settingsBody.appendChild(row);
}

interface ModelRowOptions {
  className: string;
  dataKind: 'speech' | 'vision';
  dataRole: 'stt' | 'tts' | 'vision';
  title: string;
  icon: IconName;
  providers: Array<{ name: string; model: string; baseUrl: string; hasKey: boolean }>;
  activeName: string;
  container?: HTMLElement;
}

/**
 * Compact speech/vision roster: names + an active badge, same visual language
 * as the chat-provider list. Clicking a name switches the active provider for
 * that role immediately (no base URL / key fields to edit here — those live in
 * the full config Web UI).
 */
function buildModelRow(opts: ModelRowOptions): void {
  const block = document.createElement('div');
  block.className = `settings-card compact-model-card ${opts.className}`;

  const head = document.createElement('div');
  head.className = 'settings-card-head';
  const headIcon = document.createElement('span');
  headIcon.className = 'settings-card-icon';
  headIcon.appendChild(iconEl(opts.icon, 'icon icon-sm'));
  const title = document.createElement('div');
  title.className = 'settings-card-title';
  title.textContent = opts.title;
  head.appendChild(headIcon);
  head.appendChild(title);
  block.appendChild(head);

  const list = document.createElement('div');
  list.className = 'settings-name-list';
  if (opts.providers.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'settings-name-empty';
    empty.textContent = t('providersEmpty');
    list.appendChild(empty);
  }

  let activeName = opts.activeName;
  const rows = new Map<string, { row: HTMLElement; badge: HTMLElement }>();
  const paint = (name: string): void => {
    for (const [entry, ui] of rows) {
      const on = entry === name;
      ui.row.classList.toggle('active', on);
      ui.badge.hidden = !on;
      ui.badge.textContent = on ? t('active') : '';
    }
  };

  for (const p of opts.providers) {
    const row = document.createElement('div');
    row.className = 'settings-name-row clickable';
    row.title = t('providerActivateHint');
    const name = document.createElement('span');
    name.className = 'settings-name';
    name.textContent = p.name;
    const badge = document.createElement('span');
    badge.className = 'settings-active-badge';
    row.appendChild(name);
    row.appendChild(badge);
    row.addEventListener('click', () => void activate(p.name));
    list.appendChild(row);
    rows.set(p.name, { row, badge });
  }
  paint(activeName);
  block.appendChild(list);
  (opts.container || settingsBody).appendChild(block);

  async function activate(name: string): Promise<void> {
    if (name === activeName) return;
    try {
      if (opts.dataKind === 'speech') {
        if (opts.dataRole === 'stt') {
          await window.nexusDesktop.setActiveSpeechProvider(name);
          svConfig.activeSpeech = name;
        } else {
          await window.nexusDesktop.setActiveTtsProvider(name);
          svConfig.activeTts = name;
        }
      } else {
        await window.nexusDesktop.setActiveVisionProvider(name);
        svConfig.activeVision = name;
      }
      activeName = name;
      paint(name);
      syncVoiceAvailability();
      void refreshSidebarModels();
      settingsMsg.style.color = 'var(--ok)';
      settingsMsg.textContent = t('saved');
    } catch (err) {
      settingsMsg.style.color = 'var(--danger)';
      settingsMsg.textContent = errText(err);
    }
  }
}

function buildSettings(providersList: ProviderInfo[]): void {
  settingsBody.innerHTML = '';

  // Create settings navigation tabs. Six grouped tabs replace the old 11-item
  // flat list (which lost hierarchy as sections accumulated): each tab stacks
  // its sub-sections in a scroll panel; the sub-section builders below are
  // unchanged — they still target the per-subsection containers by id.
  const nav = document.createElement('div');
  nav.className = 'settings-nav';
  nav.setAttribute('role', 'tablist');
  nav.setAttribute('aria-label', t('settingsNavAria'));

  const GROUPS: Array<{ id: string; labelKey: string; subIds: string[] }> = [
    { id: 'model', labelKey: 'navGroupModel', subIds: ['providers', 'speech', 'vision', 'stall', 'proxy'] },
    { id: 'general', labelKey: 'navGroupGeneral', subIds: ['startup', 'editing', 'appearance'] },
    { id: 'sessions', labelKey: 'navGroupSessions', subIds: ['resource'] },
    { id: 'security', labelKey: 'navGroupSecurity', subIds: ['permissions'] },
    { id: 'plugins', labelKey: 'navGroupPlugins', subIds: ['nativePackages'] },
    { id: 'update', labelKey: 'navGroupUpdate', subIds: ['update'] },
  ];

  const contentArea = document.createElement('div');
  contentArea.className = 'settings-content';
  contentArea.style.flex = '1';

  const sectionElements: Record<string, HTMLElement> = {};

  GROUPS.forEach((group, index) => {
    const navItem = document.createElement('button');
    navItem.className = `settings-nav-item ${index === 0 ? 'active' : ''}`;
    navItem.textContent = t(group.labelKey);
    navItem.setAttribute('role', 'tab');
    navItem.setAttribute('aria-selected', index === 0 ? 'true' : 'false');
    navItem.dataset.section = group.id;

    // Group panel: one tabpanel per group, its sub-sections stacked inside.
    const groupEl = document.createElement('div');
    groupEl.className = 'settings-section settings-group';
    groupEl.id = `settings-section-${group.id}`;
    groupEl.setAttribute('role', 'tabpanel');
    groupEl.style.display = index === 0 ? 'flex' : 'none';

    for (const subId of group.subIds) {
      const subEl = document.createElement('div');
      subEl.className = 'settings-section settings-subsection';
      subEl.id = `settings-section-${subId}`;
      groupEl.appendChild(subEl);
      sectionElements[subId] = subEl;
    }

    navItem.addEventListener('click', () => {
      nav.querySelectorAll('.settings-nav-item').forEach((item) => {
        item.classList.remove('active');
        item.setAttribute('aria-selected', 'false');
      });
      // Group panels live in contentArea (nav's sibling), not under nav —
      // hiding them from `nav` would find nothing and stack the panels.
      contentArea.querySelectorAll<HTMLElement>('.settings-group').forEach((el) => (el.style.display = 'none'));
      navItem.classList.add('active');
      navItem.setAttribute('aria-selected', 'true');
      groupEl.style.display = 'flex';
    });

    nav.appendChild(navItem);
    contentArea.appendChild(groupEl);
  });

  settingsBody.appendChild(nav);
  settingsBody.appendChild(contentArea);

  // Build providers section. Endpoint/key editing moved to the full config Web
  // UI, so this is a compact, read-only roster: name + an "active" badge only.
  // Deliberately NOT `.provider-row` — the Save button only collects editable
  // provider rows by that class, so opening Settings can never rewrite config.
  const providersSection = sectionElements['providers'];
  const providersCard = document.createElement('div');
  providersCard.className = 'settings-card providers-card';
  const providersHead = document.createElement('div');
  providersHead.className = 'settings-card-head';
  const providersIcon = document.createElement('span');
  providersIcon.className = 'settings-card-icon';
  providersIcon.appendChild(iconEl('server', 'icon icon-sm'));
  const providersTitle = document.createElement('div');
  providersTitle.className = 'settings-card-title';
  providersTitle.textContent = t('providersSection');
  providersHead.appendChild(providersIcon);
  providersHead.appendChild(providersTitle);
  providersCard.appendChild(providersHead);

  const providersHint = document.createElement('div');
  providersHint.className = 'startup-hint settings-card-hint';
  providersHint.textContent = t('providersHint');
  providersCard.appendChild(providersHint);

  const providersListEl = document.createElement('div');
  providersListEl.className = 'settings-name-list';
  if (providersList.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'settings-name-empty';
    empty.textContent = t('providersEmpty');
    providersListEl.appendChild(empty);
  }
  for (const p of providersList) {
    const row = document.createElement('div');
    const isActive = p.name === status.provider;
    row.className = `settings-name-row${isActive ? ' active' : ''}`;
    const name = document.createElement('span');
    name.className = 'settings-name';
    name.textContent = p.name;
    row.appendChild(name);
    if (isActive) {
      const badge = document.createElement('span');
      badge.className = 'settings-active-badge';
      badge.textContent = t('active');
      row.appendChild(badge);
    }
    providersListEl.appendChild(row);
  }
  providersCard.appendChild(providersListEl);
  providersSection.appendChild(providersCard);

  // Build speech section
  const speechSection = sectionElements['speech'];
  const speechTitle = document.createElement('div');
  speechTitle.className = 'settings-section-title';
  speechTitle.textContent = t('speechSection');
  speechSection.appendChild(speechTitle);

  const sttProviders = svConfig.speechProviders.filter((p) => p.category === 'stt');
  const ttsProviders = svConfig.speechProviders.filter((p) => p.category === 'tts');
  if (sttProviders.length > 0) {
    buildModelRow({
      className: 'speech-row',
      dataKind: 'speech',
      dataRole: 'stt',
      title: t('sttLabel'),
      icon: 'mic',
      providers: sttProviders,
      activeName: svConfig.activeSpeech,
      container: speechSection,
    });
  }
  if (ttsProviders.length > 0) {
    buildModelRow({
      className: 'speech-row',
      dataKind: 'speech',
      dataRole: 'tts',
      title: t('ttsLabel'),
      icon: 'volume',
      providers: ttsProviders,
      activeName: svConfig.activeTts,
      container: speechSection,
    });
  }

  // Build vision section
  const visionSection = sectionElements['vision'];
  const visionTitle = document.createElement('div');
  visionTitle.className = 'settings-section-title';
  visionTitle.textContent = t('visionSection');
  visionSection.appendChild(visionTitle);
  if (svConfig.visionProviders.length > 0) {
    buildModelRow({
      className: 'vision-row',
      dataKind: 'vision',
      dataRole: 'vision',
      title: t('visionLabel'),
      icon: 'eye',
      providers: svConfig.visionProviders,
      activeName: svConfig.activeVision,
      container: visionSection,
    });
  }

  // Build startup section
  const startupSection = sectionElements['startup'];
  buildStartupSection(startupSection);

  // Build editing section (clipboard behaviour)
  const editingSection = sectionElements['editing'];
  buildEditingSection(editingSection);

  // User-level global rules are intentionally NOT shown in settings: they are a
  // power-user surface (edit the global rules file directly); only permissions
  // are exposed in the UI. buildRulesSection stays available for that path.

  // Build security & permissions section (T1-4)
  const permissionsSection = sectionElements['permissions'];
  void buildPermissionsSection(permissionsSection);

  // Resource & session settings live on the Sessions tab (the Plugins tab
  // is reserved for packages / marketplace content).
  const resourceSection = sectionElements['resource'];
  buildResourceSection(resourceSection);
  buildSpendModeSection(resourceSection);

  // LLM stall-warning threshold (desktop.json `runContinuity.stallWarnMs`),
  // shown on the first settings page (model tab, after vision).
  void buildStallWarnSection(sectionElements['stall']);

  // Model-provider egress proxy (desktop.json `proxy`): the default proxy URL
  // + a per-provider checkbox list; the workers' fetch wrapper applies it
  // mtime-cached, so a save routes the selected providers on the next request.
  void buildProxySection(sectionElements['proxy'], providersList);

  // Build native packages section (pdf-qa install + enable toggle)
  const nativePackagesSection = sectionElements['nativePackages'];
  void buildNativePackagesSection(nativePackagesSection);

  // Build appearance section
  const appearanceSection = sectionElements['appearance'];
  buildAppearanceSection(appearanceSection);

  // Build update section
  const updateSection = sectionElements['update'];
  buildUpdateSection(updateSection);
  // Core update section sits below the app update section in the same container.
  buildCoreUpdateSection(updateSection);
}

function buildStartupSection(container?: HTMLElement): void {
  const target = container || settingsBody;
  const title = document.createElement('div');
  title.className = 'settings-section-title';
  title.textContent = t('startupSection');
  target.appendChild(title);

  buildToggle(t('deferMcpLabel'), t('deferMcpHint'), window.nexusDesktop.getDeferMcp(), (v) => {
    settingsMsg.textContent = v ? t('deferMcpEnabled') : t('deferMcpDisabled');
    return window.nexusDesktop.setDeferMcp(v);
  }, target);
  buildToggle(t('minimizeToTrayLabel'), t('minimizeToTrayHint'), window.nexusDesktop.getMinimizeToTray(), (v) => {
    return window.nexusDesktop.setMinimizeToTray(v);
  }, target);
  buildToggle(t('restoreSessionLabel'), t('restoreSessionHint'), window.nexusDesktop.getRestoreSessionOnLaunch(), (v) => {
    settingsMsg.textContent = v ? t('restoreSessionEnabled') : t('restoreSessionDisabled');
    return window.nexusDesktop.setRestoreSessionOnLaunch(v);
  }, target);
}

/**
 * Editing behaviour. Currently the Linux-style clipboard affordances:
 * select-to-copy / Ctrl+C / middle-click in the transcript and right-click
 * paste in the composer. Persisted to ~/.nexus/desktop.json and applied live
 * (no restart) so Windows-heavy users can switch back and forth safely.
 */
function buildEditingSection(container?: HTMLElement): void {
  const target = container || settingsBody;
  const title = document.createElement('div');
  title.className = 'settings-section-title';
  title.textContent = t('editingSection');
  target.appendChild(title);

  buildToggle(
    t('linuxClipboardLabel'),
    t('linuxClipboardHint'),
    window.nexusDesktop.getLinuxClipboard().catch(() => true),
    (v) =>
      window.nexusDesktop.setLinuxClipboard(v).then((res) => {
        if (!res.ok) throw new Error(t('linuxClipboardSaveFailed'));
        applyLinuxClipboard(v);
        // buildToggle clears settingsMsg once this promise settles, so defer
        // the confirmation by a tick to keep it visible.
        setTimeout(() => {
          settingsMsg.textContent = v ? t('linuxClipboardEnabled') : t('linuxClipboardDisabled');
        }, 0);
      }),
    target,
  );
}

/**
 * Native packages — desktop-owned installers. `pdf-qa` is the first: one-click
 * install (offline-first, no CLI/npm) + the `renderPdfQa` enable toggle. This is
 * the GUI entry point for users who never touch the coder CLI.
 */
async function buildNativePackagesSection(container?: HTMLElement): Promise<void> {
  const target = container || settingsBody;
  const title = document.createElement('div');
  title.className = 'settings-section-title';
  title.textContent = t('nativePackagesSection');
  target.appendChild(title);

  const hint = document.createElement('div');
  hint.className = 'startup-hint';
  hint.textContent = t('nativePackagesHint');
  target.appendChild(hint);

  // The main process owns the package catalogue + live status; the renderer maps
  // each machine `name` to localised label/description and each `kind` to a short
  // capability tag, so the cards render in the active UI language without the
  // main process leaking any strings. Unknown names still get a bare card.
  const COPY: Record<string, { labelKey: string; descKey: string; kindKey: string }> = {
    'pdf-qa': { labelKey: 'pdfQaLabel', descKey: 'pdfQaHint', kindKey: 'nativePkgKindDesktop' },
    'doc-extract': { labelKey: 'docExtractLabel', descKey: 'docExtractDesc', kindKey: 'nativePkgKindExtractor' },
    'office-write': { labelKey: 'officeWriteLabel', descKey: 'officeWriteDesc', kindKey: 'nativePkgKindPlugin' },
  };

  let packages: Array<{
    name: string;
    kind: 'extractor' | 'plugin' | 'desktop';
    installable: boolean;
    installed: boolean;
    source?: string;
  }>;
  try {
    packages = await window.nexusDesktop.listNativePackages();
  } catch (err) {
    const errBox = document.createElement('div');
    errBox.className = 'pkg-msg err';
    errBox.textContent = t('nativePkgListFailed') + errText(err);
    target.appendChild(errBox);
    return;
  }

  for (const pkg of packages) {
    buildNativePackageCard(target, pkg, COPY[pkg.name]);
  }

  // ── One-click MCP catalog (core NativeManager CATALOG, type mcp) ───────
  const mcpBlock = document.createElement('div');
  mcpBlock.className = 'pkg-install-block';
  target.appendChild(mcpBlock);
  buildMcpCatalogBlock(mcpBlock);

  // ── Skills / plugins from registered marketplaces (name@marketplace) ──
  const mpBlock = document.createElement('div');
  mpBlock.className = 'pkg-install-block';
  target.appendChild(mpBlock);
  buildMarketplaceBlock(mpBlock);
}

/**
 * MCP catalog cards: one per CATALOG mcp entry, live install status, one-click
 * install (the main process routes through the core NativeManager and
 * hot-reloads the mcp-hub afterwards, so a fresh server connects without a
 * restart). Catalog entries with option flags (github --token, filesystem
 * --dir) get a single prompt field pre-filled with the option label.
 */
async function buildMcpCatalogBlock(host: HTMLElement): Promise<void> {
  const head = document.createElement('div');
  head.className = 'pkg-block-title';
  head.textContent = t('mcpCatalogTitle');
  host.appendChild(head);

  const hint = document.createElement('div');
  hint.className = 'startup-hint';
  hint.textContent = t('mcpCatalogHint');
  host.appendChild(hint);

  let entries: Array<{
    name: string;
    description: string;
    homepage?: string;
    installed: boolean;
    options?: Array<{ flag: string; label: string; default?: string }>;
  }>;
  try {
    entries = await window.nexusDesktop.listMcpCatalog();
  } catch (err) {
    const errBox = document.createElement('div');
    errBox.className = 'pkg-msg err';
    errBox.textContent = t('mcpCatalogListFailed') + errText(err);
    host.appendChild(errBox);
    return;
  }
  for (const entry of entries) host.appendChild(buildMcpCatalogCard(entry));
}

function buildMcpCatalogCard(entry: {
  name: string;
  description: string;
  homepage?: string;
  installed: boolean;
  options?: Array<{ flag: string; label: string; default?: string }>;
}): HTMLElement {
  const card = document.createElement('div');
  card.className = 'pkg-card mcp-catalog-card';

  const head = document.createElement('div');
  head.className = 'pkg-head';
  const kindTag = document.createElement('span');
  kindTag.className = 'pkg-kind';
  kindTag.textContent = t('mcpCatalogKind');
  const title = document.createElement('span');
  title.className = 'pkg-title';
  title.textContent = entry.name;
  title.title = entry.homepage || entry.name;
  const badge = document.createElement('span');
  badge.className = 'pkg-badge ' + (entry.installed ? 'pkg-badge-on' : 'pkg-badge-off');
  badge.textContent = entry.installed ? t('mcpCatalogInstalled') : t('mcpCatalogNotInstalled');
  head.appendChild(kindTag);
  head.appendChild(title);
  head.appendChild(badge);
  card.appendChild(head);

  const desc = document.createElement('div');
  desc.className = 'pkg-desc';
  desc.textContent = entry.description;
  card.appendChild(desc);

  const actions = document.createElement('div');
  actions.className = 'pkg-actions';
  card.appendChild(actions);
  const msg = document.createElement('div');
  msg.className = 'pkg-msg';
  card.appendChild(msg);

  if (entry.installed) {
    const done = document.createElement('span');
    done.className = 'pkg-msg';
    done.textContent = t('mcpCatalogInstalled');
    actions.appendChild(done);
    return card;
  }

  // Optional option-flag prompt (github --token, filesystem --dir): one text
  // input for the single leading option, left blank when the user is fine
  // with the built-in default.
  let optionInput: HTMLInputElement | null = null;
  if (entry.options && entry.options.length > 0) {
    const opt = entry.options[0]!;
    const label = document.createElement('label');
    label.className = 'pkg-opt-label';
    label.textContent = opt.label;
    optionInput = document.createElement('input');
    optionInput.type = 'text';
    optionInput.className = 'pkg-field pkg-opt-input';
    optionInput.placeholder = opt.default ? `${opt.default}` : t('mcpCatalogOptionOptional');
    const paramKey = opt.flag.replace(/^[.-]/, '');
    optionInput.dataset.paramKey = paramKey;
    actions.appendChild(label);
    actions.appendChild(optionInput);
  }

  const installBtn = document.createElement('button');
  installBtn.className = 'btn primary small';
  installBtn.textContent = t('nativePkgInstall');
  installBtn.addEventListener('click', async () => {
    installBtn.disabled = true;
    msg.textContent = t('mcpCatalogInstalling');
    const params = optionInput
      ? { [optionInput.dataset.paramKey!]: optionInput.value.trim() }
      : undefined;
    const cleanParams =
      params && Object.values(params).every((v) => !v) ? undefined : params;
    try {
      const res = await window.nexusDesktop.installNativeSpec(entry.name, cleanParams);
      if (res.ok) {
        msg.textContent = t('mcpCatalogInstalled');
        if (res.mcpReloaded) {
          // The hub picked the new server up live; refresh the MCP popover
          // so it shows connected instead of "not configured".
          void loadMcpServersList();
          void refreshMcpStatus();
        }
      } else {
        msg.classList.add('err');
        msg.textContent = t('mcpCatalogInstallFailed') + (res.error || '');
      }
    } catch (err) {
      msg.classList.add('err');
      msg.textContent = t('mcpCatalogInstallFailed') + errText(err);
    } finally {
      installBtn.disabled = false;
    }
  });
  actions.appendChild(installBtn);
  return card;
}

/**
 * Marketplace skills/plugins: the registered-marketplace plugin list (each
 * row installs via its `name@marketplace` spec) plus a free-form spec input
 * and a market-registration input.
 *
 * The free-form input is VALIDATED BEFORE the IPC call: the core's fallback
 * for unknown names runs multi-second GitHub scans per registered market,
 * which reads as a hung UI. So the panel only lets through specs that are
 * well-formed AND reference a known target (a CATALOG name, a listed plugin,
 * or a REGISTERED market). "仅支持已有 market?" — yes: install specs can
 * only name markets already registered in ~/.nexus/native/marketplaces.json;
 * the registration row below extends that set from the panel.
 */
const SPEC_FORMAT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}(@[a-zA-Z0-9][a-zA-Z0-9._-]{0,63})?$/;

async function buildMarketplaceBlock(host: HTMLElement): Promise<void> {
  const head = document.createElement('div');
  head.className = 'pkg-block-title';
  head.textContent = t('marketplaceTitle');
  host.appendChild(head);

  const hint = document.createElement('div');
  hint.className = 'startup-hint';
  hint.textContent = t('marketplaceHint');
  host.appendChild(hint);

  const [markets, plugins, catalog] = await Promise.all([
    window.nexusDesktop.listMarketplaces().catch(() => [] as Array<{ name: string; source: string; pluginCount: number }>),
    window.nexusDesktop.listMarketplacePlugins().catch(() => [] as Array<{
      name: string; description: string; marketplace: string; category?: string; installed: boolean; spec: string;
    }>),
    window.nexusDesktop.listMcpCatalog().catch(() => [] as Array<{ name: string }>),
  ]);

  // Known targets for spec validation: CATALOG mcp names + listed plugins.
  const knownNames = new Set<string>([
    ...catalog.map((c) => c.name),
    ...plugins.map((p) => p.name),
  ]);
  const marketNames = new Set(markets.map((m) => m.name));

  const markList = document.createElement('div');
  markList.className = 'pkg-markets-list startup-hint';
  const renderMarketList = (): void => {
    markList.textContent = markets.length
      ? t('marketplaceRegistered') + markets.map((m) => `${m.name} (${m.source})`).join(' · ')
      : t('marketplaceRegistered') + ' (none)';
  };
  renderMarketList();
  host.appendChild(markList);

  for (const p of plugins) host.appendChild(buildMarketplaceRow(p));

  // Free-form install: validated against the known sets above.
  const row = document.createElement('div');
  row.className = 'pkg-marketplace-spec';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'pkg-field';
  input.placeholder = t('marketplaceSpecPlaceholder');
  const btn = document.createElement('button');
  btn.className = 'btn primary small';
  btn.textContent = t('marketplaceInstallBtn');
  const msg = document.createElement('div');
  msg.className = 'pkg-msg';

  const specError = (spec: string): string | null => {
    if (!SPEC_FORMAT_RE.test(spec)) return t('marketplaceSpecInvalid');
    const at = spec.lastIndexOf('@');
    if (at > 0) {
      // `name@market`: the market must be registered; the core reports a
      // clean "not found in marketplace … Available: …" for unknown names.
      if (!marketNames.has(spec.slice(at + 1))) return t('marketplaceNotRegistered');
      return null;
    }
    // Bare name: must be a known catalog/plugin target (anything else would
    // trigger the core's slow multi-market GitHub scan).
    if (!knownNames.has(spec)) return t('marketplaceNameUnknown');
    return null;
  };

  const runSpec = async (): Promise<void> => {
    const spec = input.value.trim();
    if (!spec) return;
    const pre = specError(spec);
    if (pre) {
      msg.classList.add('err');
      msg.textContent = pre;
      return;
    }
    btn.disabled = true;
    msg.classList.remove('err');
    msg.textContent = t('mcpCatalogInstalling');
    try {
      const res = await window.nexusDesktop.installNativeSpec(spec);
      if (res.ok) {
        msg.textContent = (res.message || t('marketplaceInstalled') + spec).split('\n')[0] || '';
      } else {
        msg.classList.add('err');
        msg.textContent = t('marketplaceInstallFailed') + (res.error || '');
      }
    } catch (err) {
      msg.classList.add('err');
      msg.textContent = t('marketplaceInstallFailed') + errText(err);
    } finally {
      btn.disabled = false;
    }
  };
  btn.addEventListener('click', () => void runSpec());
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void runSpec();
  });
  row.appendChild(input);
  row.appendChild(btn);
  row.appendChild(msg);
  host.appendChild(row);

  // Register a new market (owner/repo or git URL) so its plugins become
  // installable by spec. Re-fetches the market + plugin lists on success.
  const addRow = document.createElement('div');
  addRow.className = 'pkg-marketplace-spec';
  const addInput = document.createElement('input');
  addInput.type = 'text';
  addInput.className = 'pkg-field';
  addInput.placeholder = t('marketplaceAddPlaceholder');
  const addBtn = document.createElement('button');
  addBtn.className = 'btn small';
  addBtn.textContent = t('marketplaceAddBtn');
  const addMsg = document.createElement('div');
  addMsg.className = 'pkg-msg';
  addBtn.addEventListener('click', async () => {
    const source = addInput.value.trim();
    if (!source) return;
    addBtn.disabled = true;
    addMsg.classList.remove('err');
    addMsg.textContent = t('mcpCatalogInstalling');
    try {
      const res = await window.nexusDesktop.addMarketplace(source);
      if (res.ok) {
        addMsg.textContent = (res.message || '').split('\n')[0] || t('marketplaceAddOk');
        const fresh = await window.nexusDesktop.listMarketplaces();
        markets.length = 0;
        markets.push(...fresh);
        fresh.forEach((m) => marketNames.add(m.name));
        renderMarketList();
      } else {
        addMsg.classList.add('err');
        addMsg.textContent = t('marketplaceAddFailed') + (res.error || '');
      }
    } catch (err) {
      addMsg.classList.add('err');
      addMsg.textContent = t('marketplaceAddFailed') + errText(err);
    } finally {
      addBtn.disabled = false;
    }
  });
  addRow.appendChild(addInput);
  addRow.appendChild(addBtn);
  addRow.appendChild(addMsg);
  host.appendChild(addRow);
}

function buildMarketplaceRow(p: {
  name: string;
  description: string;
  marketplace: string;
  category?: string;
  installed: boolean;
  spec: string;
}): HTMLElement {
  const row = document.createElement('div');
  row.className = 'pkg-marketplace-row';
  const head = document.createElement('div');
  head.className = 'pkg-marketplace-head';
  const left = document.createElement('div');
  left.className = 'pkg-marketplace-info';
  const name = document.createElement('span');
  name.className = 'pkg-title';
  name.textContent = p.name + (p.category ? ` (${p.category})` : '');
  const mp = document.createElement('span');
  mp.className = 'pkg-marketplace-mp';
  mp.textContent = '@' + p.marketplace;
  left.appendChild(name);
  left.appendChild(mp);
  const actions = document.createElement('div');
  actions.className = 'pkg-marketplace-actions';
  const badge = document.createElement('span');
  badge.className = 'pkg-badge ' + (p.installed ? 'pkg-badge-on' : 'pkg-badge-off');
  badge.textContent = p.installed ? t('mcpCatalogInstalled') : t('mcpCatalogNotInstalled');
  actions.appendChild(badge);
  head.appendChild(left);
  head.appendChild(actions);
  row.appendChild(head);
  const desc = document.createElement('div');
  desc.className = 'pkg-desc';
  desc.textContent = p.description;
  row.appendChild(desc);
  const rowMsg = document.createElement('div');
  rowMsg.className = 'pkg-msg pkg-row-msg';
  row.appendChild(rowMsg);
  if (!p.installed) {
    const btn = document.createElement('button');
    btn.className = 'btn primary small';
    btn.textContent = t('marketplaceInstallBtn');
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = t('mcpCatalogInstalling');
      rowMsg.classList.remove('err');
      rowMsg.textContent = '';
      try {
        const res = await window.nexusDesktop.installNativeSpec(p.spec);
        if (res.ok) {
          badge.className = 'pkg-badge pkg-badge-on';
          badge.textContent = t('mcpCatalogInstalled');
          btn.remove();
          rowMsg.textContent = (res.message || '').split('\n')[0] || '';
        } else {
          btn.disabled = false;
          btn.textContent = t('marketplaceInstallBtn');
          rowMsg.classList.add('err');
          rowMsg.textContent = t('marketplaceInstallFailed') + (res.error || '');
        }
      } catch {
        btn.disabled = false;
        btn.textContent = t('marketplaceInstallBtn');
      }
    });
    actions.appendChild(btn);
  }
  return row;
}

function buildNativePackageCard(
  target: HTMLElement,
  pkg: {
    name: string;
    kind: 'extractor' | 'plugin' | 'desktop';
    installable: boolean;
    installed: boolean;
    source?: string;
  },
  copy?: { labelKey: string; descKey: string; kindKey: string },
): void {
  const c = copy ?? {
    labelKey: '',
    descKey: '',
    kindKey: pkg.kind === 'desktop' ? 'nativePkgKindDesktop' : pkg.kind === 'plugin' ? 'nativePkgKindPlugin' : 'nativePkgKindExtractor',
  };

  const card = document.createElement('div');
  card.className = 'pkg-card';
  target.appendChild(card);

  const head = document.createElement('div');
  head.className = 'pkg-head';
  const kindTag = document.createElement('span');
  kindTag.className = 'pkg-kind';
  kindTag.textContent = t(c.kindKey);
  const pkgTitle = document.createElement('span');
  pkgTitle.className = 'pkg-title';
  pkgTitle.textContent = c.labelKey ? t(c.labelKey) : pkg.name;
  const badge = document.createElement('span');
  badge.className = 'pkg-badge pkg-badge-off';
  head.appendChild(kindTag);
  head.appendChild(pkgTitle);
  head.appendChild(badge);
  card.appendChild(head);

  const desc = document.createElement('div');
  desc.className = 'pkg-desc';
  desc.textContent = c.descKey ? t(c.descKey) : '';
  card.appendChild(desc);

  const actions = document.createElement('div');
  actions.className = 'pkg-actions';
  card.appendChild(actions);

  const msg = document.createElement('div');
  msg.className = 'pkg-msg';
  card.appendChild(msg);

  let toggleHost: HTMLElement | null = null;

  const setBadge = (installed: boolean, source?: string): void => {
    badge.className = installed ? 'pkg-badge pkg-badge-on' : 'pkg-badge pkg-badge-off';
    badge.textContent = !installed
      ? t('nativePkgNotInstalled')
      : source === 'npm'
        ? t('nativePkgSourceNpm')
        : source === 'vendored'
          ? t('nativePkgSourceVendored')
          : t('nativePkgSourceExtractors');
  };

  const buildActions = (installed: boolean): void => {
    actions.innerHTML = '';
    if (toggleHost) {
      toggleHost.remove();
      toggleHost = null;
    }
    if (!installed) {
      if (!pkg.installable) {
        const na = document.createElement('span');
        na.className = 'pkg-msg';
        na.textContent = t('nativePkgNotInstalled');
        actions.appendChild(na);
        return;
      }
      const installBtn = document.createElement('button');
      installBtn.className = 'btn primary small';
      installBtn.textContent = t('nativePkgInstall');
      installBtn.addEventListener('click', () => void runInstall(installBtn));
      actions.appendChild(installBtn);
    } else {
      // pdf-qa additionally exposes its render-feature toggle; the other
      // capabilities have no on/off switch — their toolset is available as
      // soon as the package is installed.
      if (pkg.name === 'pdf-qa') {
        toggleHost = document.createElement('div');
        toggleHost.className = 'pkg-toggle';
        buildToggle(
          t('pdfQaEnabledLabel'),
          t('pdfQaEnabledHint'),
          window.nexusDesktop.getRenderPdfQa(),
          (v) => window.nexusDesktop.setRenderPdfQa(v),
          toggleHost,
        );
        card.insertBefore(toggleHost, actions);
      }
      const refreshBtn = document.createElement('button');
      refreshBtn.className = 'btn ghost small';
      refreshBtn.textContent = t('nativePkgReinstall');
      refreshBtn.addEventListener('click', () => void runInstall(refreshBtn));
      actions.appendChild(refreshBtn);
    }
  };

  const runInstall = async (btn: HTMLButtonElement): Promise<void> => {
    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = t('nativePkgInstallBusy');
    msg.className = 'pkg-msg';
    msg.textContent = '';
    try {
      const res = await window.nexusDesktop.installNativePackage(pkg.name);
      if (res.ok) {
        msg.textContent = t('nativePkgInstallOk');
        setBadge(true, pkg.source);
        buildActions(true);
      } else {
        msg.className = 'pkg-msg err';
        msg.textContent = t('nativePkgInstallFailed') + (res.error ?? '');
      }
    } catch (err) {
      msg.className = 'pkg-msg err';
      msg.textContent = t('nativePkgInstallFailed') + errText(err);
    } finally {
      btn.disabled = false;
      btn.textContent = prev;
    }
  };

  setBadge(pkg.installed, pkg.source);
  buildActions(pkg.installed);
}

/**
 * User-level (global) rules — `~/.nexus/baseline/GLOBAL.md`. Applies to EVERY
 * session regardless of the active project. Exposes the file location, an
 * "open in folder" action, and a reset-to-default (with backup).
 */
function buildRulesSection(container?: HTMLElement): void {
  const target = container || settingsBody;
  const title = document.createElement('div');
  title.className = 'settings-section-title';
  title.textContent = t('rulesSection');
  target.appendChild(title);

  const hint = document.createElement('div');
  hint.className = 'startup-hint';
  hint.textContent = t('rulesGlobalHint');
  target.appendChild(hint);

  const pathRow = document.createElement('div');
  pathRow.className = 'startup-row';
  const pathLabel = document.createElement('span');
  pathLabel.className = 'update-info';
  pathLabel.textContent = t('rulesPathLabel');
  const pathValue = document.createElement('code');
  pathValue.className = 'rules-path';
  pathValue.textContent = '…';
  pathRow.appendChild(pathLabel);
  pathRow.appendChild(pathValue);
  target.appendChild(pathRow);

  const refreshPath = () => {
    void window.nexusDesktop
      .getGlobalRulesPath()
      .then((r) => {
        pathValue.textContent = r.path;
      })
      .catch(() => {
        pathValue.textContent = t('rulesUnavailable');
      });
  };
  refreshPath();

  const actions = document.createElement('div');
  actions.className = 'startup-row rules-actions';
  const openBtn = document.createElement('button');
  openBtn.className = 'btn ghost small';
  openBtn.textContent = t('rulesOpenFile');
  openBtn.addEventListener('click', () => {
    openBtn.disabled = true;
    void window.nexusDesktop
      .getGlobalRulesPath()
      .then((r) => window.nexusDesktop.revealFile(r.path))
      .catch((err: unknown) => {
        settingsMsg.textContent = `⚠️ ${errText(err)}`;
      })
      .finally(() => {
        openBtn.disabled = false;
      });
  });
  const resetBtn = document.createElement('button');
  resetBtn.className = 'btn ghost small';
  resetBtn.textContent = t('rulesReset');
  resetBtn.addEventListener('click', () => {
    if (!window.confirm(t('rulesResetConfirm'))) return;
    resetBtn.disabled = true;
    void window.nexusDesktop
      .resetGlobalRules()
      .then((r) => {
        settingsMsg.textContent = r.ok ? t('rulesResetDone') : t('rulesUnavailable');
        refreshPath();
      })
      .catch((err: unknown) => {
        settingsMsg.textContent = `⚠️ ${errText(err)}`;
      })
      .finally(() => {
        resetBtn.disabled = false;
      });
  });
  actions.appendChild(openBtn);
  actions.appendChild(resetBtn);
  target.appendChild(actions);
}

/**
 * Security & Permissions settings (T1-4). Only boolean (switch-style) safety
 * rules are surfaced here; list/JSON fields stay in the full config Web UI.
 * Toggles persist immediately through the whitelisting IPC.
 */
async function buildPermissionsSection(container?: HTMLElement): Promise<void> {
  const target = container || settingsBody;

  let perms: Record<string, unknown> = {};
  try {
    const cfg = await window.nexusDesktop.getConfig();
    if (cfg?.permissions && typeof cfg.permissions === 'object' && !Array.isArray(cfg.permissions)) {
      perms = cfg.permissions as Record<string, unknown>;
    }
  } catch {
    // keep defaults — the switches still render and can be saved
  }

  const modeValue = typeof perms.mode === 'string' && perms.mode ? perms.mode : 'prompt';
  const rules = perms.safetyRules && typeof perms.safetyRules === 'object' && !Array.isArray(perms.safetyRules)
    ? (perms.safetyRules as Record<string, unknown>)
    : {};

  const card = document.createElement('div');
  card.className = 'settings-card permissions-card';

  // Header: shield + title + current global mode pill.
  const head = document.createElement('div');
  head.className = 'settings-card-head';
  const headIcon = document.createElement('span');
  headIcon.className = 'settings-card-icon';
  headIcon.appendChild(iconEl('shield', 'icon icon-sm'));
  const title = document.createElement('div');
  title.className = 'settings-card-title';
  title.textContent = t('permissionsSection');
  const modeBadge = document.createElement('span');
  modeBadge.className = 'permissions-mode-badge';
  modeBadge.textContent = modeValue;
  modeBadge.title = t('permissionsGlobalMode');
  head.appendChild(headIcon);
  head.appendChild(title);
  head.appendChild(modeBadge);
  card.appendChild(head);

  const list = document.createElement('div');
  list.className = 'permissions-switches';

  const addSwitch = (labelKey: string, ruleKey: 'requireGitCheckpoint' | 'autoCheckpoint'): void => {
    const row = document.createElement('label');
    row.className = 'permissions-switch-row';
    const text = document.createElement('span');
    text.className = 'permissions-switch-label';
    text.textContent = t(labelKey);
    const control = document.createElement('span');
    control.className = 'permissions-switch';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.setAttribute('role', 'switch');
    cb.checked = rules[ruleKey] === true;
    const track = document.createElement('span');
    track.className = 'permissions-switch-track';
    control.appendChild(cb);
    control.appendChild(track);
    row.appendChild(text);
    row.appendChild(control);
    cb.addEventListener('change', () => {
      const v = cb.checked;
      cb.disabled = true;
      void window.nexusDesktop.updatePermissionsConfig({ safetyRules: { [ruleKey]: v } })
        .then((res) => {
          if (!res.ok) {
            cb.checked = !v;
            settingsMsg.textContent = `⚠️ ${res.error || t('permissionsSaveFailed')}`;
          } else {
            settingsMsg.textContent = '';
          }
        })
        .catch((err: unknown) => {
          cb.checked = !v;
          settingsMsg.textContent = `⚠️ ${errText(err)}`;
        })
        .finally(() => {
          cb.disabled = false;
        });
    });
    list.appendChild(row);
  };

  addSwitch('permissionsRequireGitCheckpoint', 'requireGitCheckpoint');
  addSwitch('permissionsAutoCheckpoint', 'autoCheckpoint');
  card.appendChild(list);

  target.appendChild(card);
}

/** Render a labeled checkbox settings row that persists immediately on change. */
function buildToggle(
  labelText: string,
  hintText: string,
  initial: Promise<boolean> | boolean,
  onToggle: (v: boolean) => Promise<unknown> | void,
  container?: HTMLElement,
): void {
  const row = document.createElement('div');
  row.className = 'startup-row';
  const label = document.createElement('label');
  label.className = 'startup-toggle';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  const text = document.createElement('span');
  text.textContent = labelText;
  const hint = document.createElement('div');
  hint.className = 'startup-hint';
  hint.textContent = hintText;
  Promise.resolve(initial).then((v) => {
    cb.checked = v === true;
  }).catch(() => {});
  cb.addEventListener('change', () => {
    const v = cb.checked;
    cb.disabled = true;
    Promise.resolve(onToggle(v))
      .then(() => {
        settingsMsg.textContent = '';
      })
      .catch((err: unknown) => {
        settingsMsg.textContent = `⚠️ ${errText(err)}`;
        cb.checked = !v;
      })
      .finally(() => {
        cb.disabled = false;
      });
  });
  label.appendChild(cb);
  label.appendChild(text);
  row.appendChild(label);
  row.appendChild(hint);
  (container || settingsBody).appendChild(row);
}

/** Resource & session governance (desktop.json — see main/index.ts). Values are
 *  applied immediately on change (like deferMcp/inputRows), not on Save. */

/** Status text + class suffix for the live readout; also computes a load color
 *  that shifts mem/cpu value tints toward warning/danger when overloaded. */
function resourceStatusInfo(s: ResourceStateInfo): { key: string; cls: 'paused' | 'normal' | 'warning' | 'overloaded' } {
  if (!s.running) return { key: 'resourceStatusPaused', cls: 'paused' };
  if (s.status === 'overloaded') return { key: 'resourceStatusOverloaded', cls: 'overloaded' };
  if (s.status === 'warning') return { key: 'resourceStatusWarning', cls: 'warning' };
  return { key: 'resourceStatusNormal', cls: 'normal' };
}

function buildResourceSection(container?: HTMLElement): void {
  const target = container || settingsBody;

  const card = document.createElement('div');
  card.className = 'settings-card sessions-card';

  const head = document.createElement('div');
  head.className = 'settings-card-head';
  const headIcon = document.createElement('span');
  headIcon.className = 'settings-card-icon';
  headIcon.appendChild(iconEl('activity', 'icon icon-sm'));
  const title = document.createElement('div');
  title.className = 'settings-card-title';
  title.textContent = t('resourceSection');
  head.appendChild(headIcon);
  head.appendChild(title);
  card.appendChild(head);

  const list = document.createElement('div');
  list.className = 'sessions-list';
  card.appendChild(list);

  const addRow = (labelText: string, hintText: string, control: HTMLElement): void => {
    const row = document.createElement('div');
    row.className = 'sessions-row';
    const text = document.createElement('div');
    text.className = 'sessions-row-text';
    const label = document.createElement('div');
    label.className = 'sessions-row-label';
    label.textContent = labelText;
    const hint = document.createElement('div');
    hint.className = 'sessions-row-hint';
    hint.textContent = hintText;
    text.appendChild(label);
    text.appendChild(hint);
    row.appendChild(text);
    row.appendChild(control);
    list.appendChild(row);
  };

  const makeSwitch = (
    initial: Promise<boolean> | boolean,
    onToggle: (v: boolean) => Promise<{ ok: boolean }>,
  ): HTMLElement => {
    const wrap = document.createElement('span');
    wrap.className = 'permissions-switch sessions-switch';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.setAttribute('role', 'switch');
    const track = document.createElement('span');
    track.className = 'permissions-switch-track';
    wrap.appendChild(cb);
    wrap.appendChild(track);
    Promise.resolve(initial).then((v) => { cb.checked = v === true; }).catch(() => {});
    cb.addEventListener('change', () => {
      const v = cb.checked;
      cb.disabled = true;
      Promise.resolve(onToggle(v))
        .then((res) => {
          if (res && res.ok === false) {
            cb.checked = !v;
            settingsMsg.textContent = `⚠️ ${t('permissionsSaveFailed')}`;
          } else {
            settingsMsg.textContent = '';
          }
        })
        .catch((err: unknown) => {
          cb.checked = !v;
          settingsMsg.textContent = `⚠️ ${errText(err)}`;
        })
        .finally(() => {
          cb.disabled = false;
        });
    });
    return wrap;
  };

  const makeNumber = (
    initial: Promise<number>,
    min: number,
    max: number,
    onCommit: (v: number) => Promise<{ ok: boolean }>,
  ): HTMLElement => {
    const input = document.createElement('input');
    input.type = 'number';
    input.className = 'sessions-number';
    input.min = String(min);
    input.max = String(max);
    Promise.resolve(initial).then((v) => { input.value = String(v); }).catch(() => {});
    input.addEventListener('change', () => {
      const parsed = Number(input.value);
      if (!Number.isFinite(parsed)) return;
      const val = Math.max(min, Math.min(max, Math.round(parsed)));
      input.value = String(val);
      input.disabled = true;
      Promise.resolve(onCommit(val))
        .then((res) => {
          if (res && res.ok === false) {
            settingsMsg.textContent = `⚠️ ${t('permissionsSaveFailed')}`;
          } else {
            settingsMsg.textContent = '';
          }
        })
        .catch((err: unknown) => {
          settingsMsg.textContent = `⚠️ ${errText(err)}`;
        })
        .finally(() => {
          input.disabled = false;
        });
    });
    return input;
  };

  addRow(
    t('monitorEnabledLabel'),
    t('monitorEnabledHint'),
    makeSwitch(window.nexusDesktop.getMonitorEnabled(), (v) => window.nexusDesktop.setMonitorEnabled(v)),
  );

  addRow(
    t('maxTabsLabel'),
    t('maxTabsHint'),
    makeNumber(window.nexusDesktop.getMaxTabs(), 1, 20, (v) => window.nexusDesktop.setMaxTabs(v)),
  );

  addRow(
    t('lazyWorkerLabel'),
    t('lazyWorkerHint'),
    makeSwitch(window.nexusDesktop.getLazyWorker(), (v) => window.nexusDesktop.setLazyWorker(v)),
  );

  // Idle auto-collapse delay for the sidebar + file-browser panels (seconds).
  addRow(
    t('panelIdleLabel'),
    t('panelIdleHint'),
    makeNumber(
      window.nexusDesktop.getPanelIdleMs().then((ms) => Math.round(ms / 1000)),
      5,
      300,
      (v) => {
        applyPanelIdleMs(v * 1000);
        return window.nexusDesktop.setPanelIdleMs(v * 1000);
      },
    ),
  );

  // H2: how long a permission card may wait before it auto-denies (minutes,
  // 1–60; absent/invalid → the 10-minute default). Applies to the NEXT card.
  addRow(
    t('permTimeoutLabel'),
    t('permTimeoutHint'),
    makeNumber(
      window.nexusDesktop.getPermissionTimeoutMs().then((ms) => Math.round(ms / 60000)),
      1,
      60,
      (v) => window.nexusDesktop.setPermissionTimeoutMs(v * 60000),
    ),
  );

  target.appendChild(card);
}

/**
 * Spend-mode control (desktop.json `spendMode`). Global default + per-provider
 * memory. Labels are bilingual inline (not t()) so no new i18n keys are needed;
 * the in-session `/billing` command writes the same store.
 */
function buildSpendModeSection(container: HTMLElement): void {
  container.querySelector('#spend-mode-block')?.remove();
  const block = document.createElement('div');
  block.id = 'spend-mode-block';
  block.className = 'settings-card spend-card';

  const MODES: Array<{ value: string; label: string }> = [
    { value: 'token', label: t('spendModeToken') },
    { value: 'coding', label: t('spendModeCoding') },
    { value: 'free', label: t('spendModeFree') },
  ];

  const head = document.createElement('div');
  head.className = 'settings-card-head';
  const headIcon = document.createElement('span');
  headIcon.className = 'settings-card-icon';
  headIcon.appendChild(iconEl('wallet', 'icon icon-sm'));
  const title = document.createElement('div');
  title.className = 'settings-card-title';
  title.textContent = t('spendMode');
  head.appendChild(headIcon);
  head.appendChild(title);
  block.appendChild(head);

  const hint = document.createElement('div');
  hint.className = 'startup-hint settings-card-hint';
  hint.textContent = t('spendModeHint');
  block.appendChild(hint);

  // Global default selector.
  const row = document.createElement('div');
  row.className = 'spend-default-row';
  const label = document.createElement('span');
  label.className = 'spend-default-label';
  label.textContent = t('spendGlobalDefault');
  const sel = document.createElement('select');
  sel.className = 'spend-select';
  for (const m of MODES) {
    const opt = document.createElement('option');
    opt.value = m.value;
    opt.textContent = m.label;
    sel.appendChild(opt);
  }
  sel.addEventListener('change', () => {
    void window.nexusDesktop.setSpendModeDefault(sel.value).then(() => {
      settingsMsg.textContent = '';
      buildSpendModeSection(container);
    });
  });
  row.appendChild(label);
  row.appendChild(sel);
  block.appendChild(row);

  // Per-provider memory.
  const list = document.createElement('div');
  list.className = 'spend-provider-list';
  block.appendChild(list);

  container.appendChild(block);

  // Idle-thinking warning override: a per-tier threshold + a master
  // off-switch, persisted to desktop.json `spendMode` and applied on the next
  // turn. Lives below the spend card as its own card.
  buildIdleThinkingBlock(container);

  void window.nexusDesktop.getSpendMode().then((st) => {
    sel.value = MODES.some((m) => m.value === st.default) ? st.default : 'token';
    const provs = Object.entries(st.providers ?? {});
    if (provs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'spend-empty';
      empty.textContent = t('spendNoProviders');
      list.appendChild(empty);
      return;
    }
    for (const [name, entry] of provs) {
      const prow = document.createElement('div');
      prow.className = 'spend-provider-row';
      const nameEl = document.createElement('span');
      nameEl.className = 'spend-provider-name';
      nameEl.textContent = name;
      const modeEl = document.createElement('span');
      modeEl.className = `spend-provider-mode mode-${entry.mode}`;
      modeEl.textContent = entry.mode;
      const clearBtn = document.createElement('button');
      clearBtn.className = 'spend-clear-btn';
      clearBtn.textContent = t('spendClear');
      clearBtn.addEventListener('click', () => {
        void window.nexusDesktop.setProviderSpendMode(name, entry.host ?? '', null).then(() => {
          prow.remove();
          if (list.childElementCount === 0) buildSpendModeSection(container);
        });
      });
      prow.appendChild(nameEl);
      prow.appendChild(modeEl);
      prow.appendChild(clearBtn);
      list.appendChild(prow);
    }
  }).catch(() => {});
}

/**
 * LLM stall-warning + re-remind thresholds (desktop.json
 * `runContinuity.stallWarnMs` / `stallRemindMs`).
 * Shown in seconds; the worker applies them on the next runTurn (mtime-cached
 * reads), clamps to their floors, and they can never exceed the tier's stream
 * idle timeout. Leaving an input empty restores its built-in default
 * (120 s warn / 180 s re-remind).
 */
async function buildStallWarnSection(container: HTMLElement): Promise<void> {
  container.querySelector('#stall-warn-block')?.remove();
  const block = document.createElement('div');
  block.id = 'stall-warn-block';
  block.className = 'settings-card stall-card';

  // Same card shell as the egress-proxy section, so the model tab reads as a
  // stack of bounded feature cards rather than loose rows.
  const head = document.createElement('div');
  head.className = 'settings-card-head';
  const headIcon = document.createElement('span');
  headIcon.className = 'settings-card-icon';
  headIcon.appendChild(iconEl('hourglass', 'icon icon-sm'));
  const title = document.createElement('div');
  title.className = 'settings-card-title';
  title.textContent = t('stallWarn');
  head.appendChild(headIcon);
  head.appendChild(title);
  block.appendChild(head);

  const hint = document.createElement('div');
  hint.className = 'startup-hint settings-card-hint';
  hint.textContent = t('stallWarnHint');
  block.appendChild(hint);

  const fields = document.createElement('div');
  fields.className = 'settings-card-fields';
  block.appendChild(fields);

  // Row builder shared by both knobs: label + seconds input (min/max/step/
  // placeholder) + a change handler that persists via the given setter and
  // reports through the shared i18n result keys.
  const addSecondsRow = (
    labelText: string,
    min: number,
    max: number,
    placeholder: string,
    savedMsg: () => string,
    resetMsg: () => string,
    invalidMsg: () => string,
    getSaved: () => Promise<number | null>,
    setSaved: (ms: number | null) => Promise<{ ok: boolean }>,
    validate: (secs: number) => string | null,
    target: HTMLElement,
  ): HTMLElement => {
    const row = document.createElement('div');
    row.className = 'startup-row';
    const label = document.createElement('label');
    label.className = 'startup-toggle';
    const text = document.createElement('span');
    text.textContent = labelText;
    const input = document.createElement('input');
    input.type = 'number';
    input.className = 'provider-field';
    input.min = String(min);
    input.max = String(max);
    input.step = '5';
    input.placeholder = placeholder;
    label.appendChild(text);
    label.appendChild(input);
    row.appendChild(label);
    target.appendChild(row);
    void (async () => {
      // Reflect the persisted value (null = built-in default → placeholder).
      const saved = await getSaved().catch(() => null);
      if (saved !== null && input.isConnected) input.value = String(Math.round(saved / 1000));
    })();
    input.addEventListener('change', () => {
      const raw = input.value.trim();
      if (raw === '') {
        void setSaved(null).then((r) => {
          settingsMsg.textContent = r.ok ? resetMsg() : invalidMsg();
        });
        return;
      }
      const secs = Number(raw);
      const bad = Number.isFinite(secs) ? validate(secs) : null;
      if (bad !== null) {
        settingsMsg.textContent = bad;
        return;
      }
      void setSaved(Math.round(secs * 1000)).then((r) => {
        settingsMsg.textContent = r.ok ? savedMsg() : invalidMsg();
      });
    });
    return row;
  };

  addSecondsRow(
    t('stallWarnLabel'),
    10,
    3600,
    '120',
    () => t('stallWarnSaved'),
    () => t('stallWarnReset'),
    () => t('stallWarnInvalid'),
    () => window.nexusDesktop.getStallWarnMs(),
    (ms) => window.nexusDesktop.setStallWarnMs(ms),
    (secs) => (secs < 10 || secs > 3600 ? t('stallWarnInvalid') : null),
    fields,
  );
  addSecondsRow(
    t('stallRemindLabel'),
    30,
    3600,
    '180',
    () => t('stallWarnSaved'),
    () => t('stallRemindReset'),
    () => t('stallRemindInvalid'),
    () => window.nexusDesktop.getStallRemindMs(),
    (ms) => window.nexusDesktop.setStallRemindMs(ms),
    (secs) => (secs < 30 || secs > 3600 ? t('stallRemindInvalid') : null),
    fields,
  );

  container.appendChild(block);
}

/**
 * Model egress proxy (settings ▸ model ▸ 代理, desktop.json `proxy`): one
 * default proxy URL + a checkbox per chat provider. Saving persists through
 * getProxy/setProxy IPC; each worker's global-fetch wrapper re-reads the file
 * mtime-cached, so the change routes the selected providers' model traffic on
 * the NEXT request — no worker restart. Providers without a baseUrl (or on
 * loopback, e.g. a local Ollama) are skipped by the resolver and stay direct.
 */
async function buildProxySection(container: HTMLElement, providersList: ProviderInfo[]): Promise<void> {
  container.querySelector('#proxy-block')?.remove();
  const block = document.createElement('div');
  block.id = 'proxy-block';
  block.className = 'proxy-block settings-card';

  // Header: icon + title + live status pill (how many providers are active).
  const head = document.createElement('div');
  head.className = 'proxy-head settings-card-head';
  const headIcon = document.createElement('span');
  headIcon.className = 'proxy-head-icon settings-card-icon';
  headIcon.appendChild(iconEl('route', 'icon icon-sm'));
  const title = document.createElement('div');
  title.className = 'proxy-title settings-card-title';
  title.textContent = t('proxySection');
  const badge = document.createElement('span');
  badge.className = 'proxy-badge settings-card-badge';
  head.appendChild(headIcon);
  head.appendChild(title);
  head.appendChild(badge);
  block.appendChild(head);

  const hint = document.createElement('div');
  hint.className = 'startup-hint proxy-hint settings-card-hint';
  hint.textContent = t('proxyHint');
  block.appendChild(hint);

  // Default proxy URL: label above a full-width field (its own inset group).
  const field = document.createElement('div');
  field.className = 'proxy-url-field settings-card-fields';
  const urlLabel = document.createElement('label');
  urlLabel.className = 'proxy-url-label';
  urlLabel.htmlFor = 'proxy-url-input';
  urlLabel.textContent = t('proxyUrlLabel');
  const urlInput = document.createElement('input');
  urlInput.id = 'proxy-url-input';
  urlInput.type = 'text';
  urlInput.className = 'proxy-url-input';
  urlInput.placeholder = t('proxyUrlPlaceholder');
  urlInput.spellcheck = false;
  urlInput.autocomplete = 'off';
  field.appendChild(urlLabel);
  field.appendChild(urlInput);
  block.appendChild(field);

  // Live validation hint. A scheme-less URL is valid (defaults to http://),
  // but non-HTTP(S) schemes (socks5://, vmess://, ...) are not supported —
  // point the user at v2rayN/Clash's HTTP (or mixed) inbound port instead.
  const urlHint = document.createElement('div');
  urlHint.className = 'startup-hint proxy-url-hint';
  urlHint.hidden = true;
  block.appendChild(urlHint);

  const urlProblem = (value: string): string | null => {
    const v = value.trim();
    if (!v) return null;
    if (parseProxyUrl(v)) return null;
    const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(v);
    if (scheme && !/^https?$/i.test(scheme[1])) return t('proxySchemeUnsupported');
    return t('proxyUrlInvalid');
  };
  const refreshUrlHint = (): void => {
    const msg = urlProblem(urlInput.value);
    urlHint.textContent = msg ?? '';
    urlHint.hidden = msg === null;
  };

  // Provider selection: caption + bordered list; checked rows get an accent
  // rail so the chosen set reads as one block.
  const listHead = document.createElement('div');
  listHead.className = 'proxy-list-head';
  listHead.textContent = t('proxyProvidersLabel');
  block.appendChild(listHead);

  const list = document.createElement('div');
  list.className = 'proxy-providers';
  const rowByName = new Map<string, { checkbox: HTMLInputElement; row: HTMLElement }>();
  /** Per-provider custom proxy URLs present in the stored config (hand-edited
   *  desktop.json); the UI only writes `true` overrides. */
  let customUrls: Record<string, string> = {};

  const activeCount = (): number => {
    const def = urlInput.value.trim();
    const defOk = parseProxyUrl(def) !== null;
    let n = 0;
    for (const [name, entry] of rowByName) {
      if (!entry.checkbox.checked) continue;
      const custom = customUrls[name];
      if (custom ? parseProxyUrl(custom) !== null : defOk) n += 1;
    }
    return n;
  };
  const refreshBadge = (): void => {
    const n = activeCount();
    badge.classList.toggle('on', n > 0);
    badge.textContent = n > 0 ? t('proxyBadgeOn', { n }) : t('proxyBadgeOff');
  };

  for (const p of providersList) {
    const row = document.createElement('label');
    row.className = 'proxy-provider-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    const name = document.createElement('span');
    name.className = 'proxy-provider-name';
    name.textContent = p.name;
    row.appendChild(cb);
    row.appendChild(name);
    if (p.baseUrl) {
      const host = document.createElement('span');
      host.className = 'proxy-provider-host';
      host.textContent = p.baseUrl;
      host.title = p.baseUrl;
      row.appendChild(host);
    }
    cb.addEventListener('change', () => {
      row.classList.toggle('checked', cb.checked);
      refreshBadge();
      const providers: Record<string, string | true> = {};
      for (const [n, entry] of rowByName) {
        if (entry.checkbox.checked) providers[n] = true;
      }
      void persist(providers);
    });
    list.appendChild(row);
    rowByName.set(p.name, { checkbox: cb, row });
  }
  block.appendChild(list);

  urlInput.addEventListener('input', () => {
    refreshUrlHint();
    refreshBadge();
  });

  // Load the persisted section, then reflect it in the UI. Bailing when the
  // block was already replaced (rebuild) keeps a slow getProxy() from writing
  // into a detached node tree.
  void window.nexusDesktop.getProxy().then((cfg) => {
    if (!block.isConnected) return;
    urlInput.value = cfg.url || '';
    customUrls = {};
    for (const [name, val] of Object.entries(cfg.providers ?? {})) {
      if (typeof val === 'string' && val.trim()) customUrls[name] = val;
    }
    refreshUrlHint();
    for (const [name, entry] of rowByName) {
      entry.checkbox.checked = cfg.providers?.[name] !== undefined;
      entry.row.classList.toggle('checked', entry.checkbox.checked);
    }
    refreshBadge();
  }).catch(() => {});

  async function persist(providers: Record<string, string | true>): Promise<void> {
    const r = await window.nexusDesktop.setProxy({
      url: urlInput.value.trim(),
      providers,
    }).catch(() => ({ ok: false } as { ok: boolean }));
    if (r.ok) customUrls = {}; // every checked provider is saved as `true`
    refreshUrlHint();
    refreshBadge();
    if (!r.ok) settingsMsg.textContent = t('proxyInvalid');
    else if (urlProblem(urlInput.value)) settingsMsg.textContent = t('proxySavedInert');
    else settingsMsg.textContent = t('proxySaved');
  }

  urlInput.addEventListener('change', () => {
    const providers: Record<string, string | true> = {};
    for (const [n, entry] of rowByName) {
      if (entry.checkbox.checked) providers[n] = true;
    }
    void persist(providers);
  });

  refreshBadge();
  container.appendChild(block);
}

/**
 * Idle-thinking warning override (desktop.json `spendMode`): a master off-switch
 * plus a per-tier threshold. Persisted via the idle-thinking IPC channels and
 * applied on the next turn by the worker's `getSpendContext`. The three tier
 * inputs are greyed (but keep their values) whenever the master switch is off,
 * so the user can re-enable without losing what they typed.
 */
function buildIdleThinkingBlock(container: HTMLElement): void {
  container.querySelector('#idle-thinking-block')?.remove();

  // One card for all three tiers: header + single reset-all action, a master
  // switch, then a compact slider + numeric value per tier.
  const TIERS: Array<{ value: string; labelKey: string; def: number }> = [
    { value: 'token', labelKey: 'idleThinkingTierToken', def: 2500 },
    { value: 'coding', labelKey: 'idleThinkingTierCoding', def: 4000 },
    { value: 'free', labelKey: 'idleThinkingTierFree', def: 4000 },
  ];
  // Keep in sync with shared/spend-policy MAX_IDLE_THINKING (the authoritative
  // clamp lives server-side; this is only the input's display ceiling).
  const MAX = 1_000_000;
  const RANGE_MAX = 20_000;

  const cfgPromise = window.nexusDesktop.getIdleThinkingConfig();

  const block = document.createElement('div');
  block.id = 'idle-thinking-block';
  block.className = 'settings-card idle-thinking-card';

  const head = document.createElement('div');
  head.className = 'settings-card-head';
  const headIcon = document.createElement('span');
  headIcon.className = 'settings-card-icon';
  headIcon.appendChild(iconEl('timer', 'icon icon-sm'));
  const title = document.createElement('div');
  title.className = 'settings-card-title';
  title.textContent = t('idleThinkingSection');
  const resetAll = document.createElement('button');
  resetAll.className = 'idle-reset-btn';
  resetAll.textContent = t('idleThinkingReset');
  resetAll.title = t('idleThinkingResetAllTitle');
  head.appendChild(headIcon);
  head.appendChild(title);
  head.appendChild(resetAll);
  block.appendChild(head);

  const masterRow = document.createElement('label');
  masterRow.className = 'idle-master-row';
  const masterText = document.createElement('span');
  masterText.className = 'idle-master-label';
  masterText.textContent = t('idleThinkingMaster');
  const switchWrap = document.createElement('span');
  switchWrap.className = 'permissions-switch';
  const masterCb = document.createElement('input');
  masterCb.type = 'checkbox';
  masterCb.setAttribute('role', 'switch');
  const masterTrack = document.createElement('span');
  masterTrack.className = 'permissions-switch-track';
  switchWrap.appendChild(masterCb);
  switchWrap.appendChild(masterTrack);
  masterRow.appendChild(masterText);
  masterRow.appendChild(switchWrap);
  block.appendChild(masterRow);

  const hint = document.createElement('div');
  hint.className = 'startup-hint idle-thinking-hint';
  hint.textContent = t('idleThinkingTiersHint');
  block.appendChild(hint);

  const list = document.createElement('div');
  list.className = 'idle-tier-list';
  block.appendChild(list);

  const tierControls: Array<{ range: HTMLInputElement; num: HTMLInputElement; def: number }> = [];
  const setControlsDisabled = (off: boolean): void => {
    for (const c of tierControls) {
      c.range.disabled = off;
      c.num.disabled = off;
    }
    block.classList.toggle('is-off', off);
  };

  const syncRangeFill = (range: HTMLInputElement): void => {
    const min = Number(range.min) || 0;
    const max = Number(range.max) || 1;
    const v = Number(range.value) || 0;
    const pct = max > min ? ((v - min) / (max - min)) * 100 : 0;
    range.style.setProperty('--fill', `${Math.max(0, Math.min(100, pct))}%`);
  };

  const saveTier = (tierValue: string, val: number): void => {
    void window.nexusDesktop.setIdleThinkingPerTier(tierValue, val)
      .then((res) => {
        if (!res.ok) settingsMsg.textContent = `⚠️ ${t('permissionsSaveFailed')}`;
        else settingsMsg.textContent = '';
      })
      .catch((err: unknown) => {
        settingsMsg.textContent = `⚠️ ${errText(err)}`;
      });
  };

  for (const tier of TIERS) {
    const row = document.createElement('div');
    row.className = 'idle-tier-row';
    const top = document.createElement('div');
    top.className = 'idle-tier-top';
    const label = document.createElement('span');
    label.className = 'idle-tier-label';
    label.textContent = t(tier.labelKey);
    const unit = document.createElement('span');
    unit.className = 'idle-tier-unit';
    unit.textContent = 'tokens';
    const num = document.createElement('input');
    num.type = 'number';
    num.className = 'idle-tier-number';
    num.min = '0';
    num.max = String(MAX);
    num.step = '100';
    const range = document.createElement('input');
    range.type = 'range';
    range.className = 'idle-tier-range';
    range.min = '0';
    range.max = String(RANGE_MAX);
    range.step = '100';
    top.appendChild(label);
    top.appendChild(num);
    top.appendChild(unit);
    row.appendChild(top);
    row.appendChild(range);
    list.appendChild(row);
    tierControls.push({ range, num, def: tier.def });

    const applyValue = (raw: number, syncNum: boolean, syncRange: boolean): number => {
      const val = Math.max(0, Math.min(MAX, Math.round(raw)));
      if (syncNum) num.value = String(val);
      if (syncRange) {
        // Grow the slider ceiling when an explicit value exceeds the default
        // display range so the thumb always reflects the stored value.
        if (val > RANGE_MAX) range.max = String(Math.ceil(val / 1000) * 1000);
        else range.max = String(RANGE_MAX);
        range.value = String(Math.min(val, Number(range.max)));
        syncRangeFill(range);
      }
      return val;
    };

    range.addEventListener('input', () => {
      const val = applyValue(Number(range.value), true, false);
      syncRangeFill(range);
      num.value = String(val);
    });
    range.addEventListener('change', () => {
      const val = applyValue(Number(range.value), true, true);
      saveTier(tier.value, val);
    });
    num.addEventListener('change', () => {
      const parsed = Number(num.value);
      if (!Number.isFinite(parsed)) {
        num.value = String(tier.def);
        applyValue(tier.def, true, true);
        return;
      }
      const val = applyValue(parsed, true, true);
      saveTier(tier.value, val);
    });

    void cfgPromise.then((c) => {
      const initial = c.perTier[tier.value] ?? tier.def;
      applyValue(initial, true, true);
    }).catch(() => {
      applyValue(tier.def, true, true);
    });
  }

  masterCb.addEventListener('change', () => {
    const v = masterCb.checked;
    masterCb.disabled = true;
    void window.nexusDesktop.setIdleWarningEnabled(v)
      .then((res) => {
        if (!res.ok) {
          masterCb.checked = !v;
          settingsMsg.textContent = `⚠️ ${t('permissionsSaveFailed')}`;
          return;
        }
        setControlsDisabled(!v);
        settingsMsg.textContent = '';
      })
      .catch((err: unknown) => {
        masterCb.checked = !v;
        settingsMsg.textContent = `⚠️ ${errText(err)}`;
      })
      .finally(() => {
        masterCb.disabled = false;
      });
  });

  resetAll.addEventListener('click', () => {
    resetAll.disabled = true;
    void Promise.all(TIERS.map((tier) => window.nexusDesktop.setIdleThinkingPerTier(tier.value, null)))
      .then((results) => {
        if (results.some((r) => !r.ok)) {
          settingsMsg.textContent = `⚠️ ${t('permissionsSaveFailed')}`;
          return;
        }
        TIERS.forEach((tier, i) => {
          const c = tierControls[i];
          if (!c) return;
          c.num.value = String(tier.def);
          c.range.max = String(RANGE_MAX);
          c.range.value = String(tier.def);
          syncRangeFill(c.range);
        });
        settingsMsg.textContent = '';
      })
      .catch((err: unknown) => {
        settingsMsg.textContent = `⚠️ ${errText(err)}`;
      })
      .finally(() => {
        resetAll.disabled = false;
      });
  });

  void cfgPromise.then((c) => {
    masterCb.checked = c.enabled;
    setControlsDisabled(!c.enabled);
  }).catch(() => {});

  container.appendChild(block);
}

/**
 * Render the live memory/CPU readout into an element (shared by settings + right
 * panel). Labels are dim-neutral; the Memory value is tinted accent (blue), the
 * CPU value ok (green), and the status shifts to warn/danger when load is high.
 * Built with createElement/textContent (no innerHTML) to stay injection-safe.
 */
function renderResourceInto(el: HTMLElement, s: ResourceStateInfo): void {
  const mem = Math.round(s.memoryPct * 100);
  const cpu = Math.round(s.cpuPct * 100);
  const hasValues = Number.isFinite(mem) && Number.isFinite(cpu);
  const status = resourceStatusInfo(s);
  const loadCls = status.cls === 'overloaded' ? 'is-overloaded' : status.cls === 'warning' ? 'is-warning' : '';

  el.textContent = '';
  el.style.color = '';

  const span = (cls: string, text: string): HTMLSpanElement => {
    const sEl = document.createElement('span');
    sEl.className = cls;
    sEl.textContent = text;
    return sEl;
  };

  if (hasValues) {
    const memLabel = span('rres-label', t('resourceMemoryLabel'));
    const memVal = span(`rres-val rres-val-mem ${loadCls}`, `${Math.max(0, Math.min(100, mem))}%`);
    const cpuLabel = span('rres-label', t('resourceCpuLabel'));
    const cpuVal = span(`rres-val rres-val-cpu ${loadCls}`, `${Math.max(0, Math.min(100, cpu))}%`);
    const sep = span('rres-sep', '·');
    el.append(memLabel, memVal, sep, cpuLabel, cpuVal);

    // Process-level metrics (optional)
    if (typeof s.processMemoryMb === 'number' && s.processMemoryMb > 0) {
      const procLabel = span('rres-label', 'Proc');
      const procVal = span('rres-val', `${s.processMemoryMb} MB`);
      el.append(span('rres-sep', '·'), procLabel, procVal);
    }
    if (typeof s.workerCount === 'number' && s.workerCount > 1) {
      const workerLabel = span('rres-label', 'Workers');
      const workerVal = span('rres-val', String(s.workerCount));
      el.append(span('rres-sep', '·'), workerLabel, workerVal);
    }
  } else {
    el.append(span('rres-val rres-invalid', t('resourceStateUnavailable')));
  }

  const statusEl = span(`rres-status ${status.cls}`, t(status.key));
  el.append(span('rres-sep', '·'), statusEl);
}

function renderResourcePanel(s: ResourceStateInfo): void {
  if (rsideResourceEl) renderResourceInto(rsideResourceEl, s);
}

/** Build a labeled number-input settings row that persists immediately on change. */
function buildNumberRow(
  labelText: string,
  hintText: string,
  min: number,
  max: number,
  initial: Promise<number>,
  onCommit: (v: number) => Promise<unknown>,
): HTMLElement {
  const row = document.createElement('div');
  row.className = 'startup-row';
  const label = document.createElement('label');
  label.className = 'startup-toggle';
  const numInput = document.createElement('input');
  numInput.type = 'number';
  numInput.min = String(min);
  numInput.max = String(max);
  const text = document.createElement('span');
  text.textContent = labelText;
  const hint = document.createElement('div');
  hint.className = 'startup-hint';
  hint.textContent = hintText;
  initial.then((v) => { numInput.value = String(v); }).catch(() => {});
  numInput.addEventListener('change', () => {
    const val = parseInt(numInput.value, 10);
    if (isNaN(val)) return;
    numInput.disabled = true;
    onCommit(val)
      .then(() => { settingsMsg.textContent = ''; })
      .catch((err: unknown) => { settingsMsg.textContent = `⚠️ ${errText(err)}`; })
      .finally(() => { numInput.disabled = false; });
  });
  label.appendChild(numInput);
  label.appendChild(text);
  row.appendChild(label);
  row.appendChild(hint);
  return row;
}

function autoGrowInput(): void {
  const max = 168;
  inputEl.style.height = 'auto';
  const next = Math.min(inputEl.scrollHeight, max);
  inputEl.style.height = `${next}px`;
  inputEl.style.overflowY = inputEl.scrollHeight > max ? 'auto' : 'hidden';
}

function applyInputRows(rows: number): void {
  const clamped = Math.max(1, Math.min(20, Math.round(rows)));
  inputEl.rows = clamped;
  const lineHeight = 20;
  const padding = 22;
  inputEl.style.setProperty('--input-min-h', `${clamped * lineHeight + padding}px`);
  requestAnimationFrame(autoGrowInput);
}

function applyReduceEffects(enabled: boolean, persist = false): void {
  reduceEffects = !!enabled;
  document.documentElement.dataset.perf = reduceEffects ? 'low' : 'normal';
  // Use manualDisabled so the choice survives visibility/theme changes.
  setFxManualDisabled(reduceEffects);
  if (persist) void window.nexusDesktop.setReduceEffects(reduceEffects).catch(() => {});
}
async function initReduceEffects(): Promise<void> {
  let stored = false;
  try { stored = await window.nexusDesktop.getReduceEffects(); } catch { stored = false; }
  // Only the explicit user setting controls the global perf mode (data-perf / heavy CSS reductions).
  // OS reduced-motion is respected independently by fx.ts for canvas animation.
  applyReduceEffects(stored, false);
  try { reduceEffectsMql = window.matchMedia('(prefers-reduced-motion: reduce)'); } catch { reduceEffectsMql = null; }
  if (reduceEffectsMql) {
    reduceEffectsMql.addEventListener('change', () => {
      // No-op for global perf mode; explicit toggle owns it. FX follows OS setting internally.
    });
  }
}

function buildAppearanceSection(container?: HTMLElement): void {
  const target = container || settingsBody;
  const title = document.createElement('div');
  title.className = 'settings-section-title';
  title.textContent = t('appearanceSection');
  target.appendChild(title);

  const row = document.createElement('div');
  row.className = 'startup-row';
  const label = document.createElement('label');
  label.className = 'startup-toggle';
  const numInput = document.createElement('input');
  numInput.type = 'number';
  numInput.min = '1';
  numInput.max = '20';
  const text = document.createElement('span');
  text.textContent = t('inputRowsLabel');
  const hint = document.createElement('div');
  hint.className = 'startup-hint';
  hint.textContent = t('inputRowsHint');

  void window.nexusDesktop.getInputRows().then((v) => {
    numInput.value = String(v);
    applyInputRows(v);
  }).catch(() => {});

  numInput.addEventListener('change', () => {
    const val = parseInt(numInput.value, 10);
    if (isNaN(val)) return;
    numInput.disabled = true;
    void window.nexusDesktop.setInputRows(val)
      .then(() => {
        settingsMsg.textContent = '';
        applyInputRows(val);
      })
      .catch((err: unknown) => {
        settingsMsg.textContent = `⚠️ ${errText(err)}`;
      })
      .finally(() => {
        numInput.disabled = false;
      });
  });

  label.appendChild(numInput);
  label.appendChild(text);
  row.appendChild(label);
  row.appendChild(hint);
  target.appendChild(row);

  buildToggle(
    t('reduceEffectsLabel'),
    t('reduceEffectsHint'),
    window.nexusDesktop.getReduceEffects().catch(() => false),
    (v) => {
      applyReduceEffects(v, false);
      return window.nexusDesktop.setReduceEffects(v);
    },
    target,
  );

  // Root-sidebar initial widths (desktop.json). Values are clamped to the safe
  // fallback range so a too-small setting can never squash a panel; the
  // responsive cap still shrinks them on narrow windows.
  const widthsHint = document.createElement('div');
  widthsHint.className = 'startup-hint';
  widthsHint.textContent = t('panelWidthsHint');
  target.appendChild(widthsHint);

  const buildWidthRow = (labelText: string, side: 'left' | 'right', apply: () => void, key: string): void => {
    const widthRow = document.createElement('div');
    widthRow.className = 'startup-row';
    const widthLabel = document.createElement('label');
    widthLabel.className = 'startup-toggle';
    const widthInput = document.createElement('input');
    widthInput.type = 'number';
    widthInput.min = String(sidebarMinPx());
    widthInput.max = String(sidebarMaxPx());
    widthInput.step = '1';
    widthInput.value = String(defaultSidebarWidthPx());
    const widthText = document.createElement('span');
    widthText.textContent = labelText;
    widthLabel.appendChild(widthInput);
    widthLabel.appendChild(widthText);
    widthRow.appendChild(widthLabel);
    target.appendChild(widthRow);

    void window.nexusDesktop
      .getSidebarWidths()
      .then((w) => {
        const v = side === 'left' ? w.left : w.right;
        widthInput.value = String(v ?? defaultSidebarWidthPx());
      })
      .catch(() => { /* keep the fallback preview */ });

    widthInput.addEventListener('change', () => {
      const val = clampSidebarWidthPx(parseInt(widthInput.value, 10));
      widthInput.value = String(val);
      try { localStorage.setItem(key, String(val)); } catch { /* storage unavailable */ }
      apply();
      const patch = side === 'left' ? { left: val } : { right: val };
      void window.nexusDesktop
        .setSidebarWidths(patch)
        .then(() => { settingsMsg.textContent = t('panelWidthsSaved'); })
        .catch((err: unknown) => { settingsMsg.textContent = `⚠️ ${errText(err)}`; });
    });
  };
  buildWidthRow(t('leftPanelWidthLabel'), 'left', applyLsideWidth, LSIDE_W_KEY);
  buildWidthRow(t('rightPanelWidthLabel'), 'right', applyRsideWidth, RSIDE_W_KEY);

  // Sidebar max-width ratio (percentage of viewport width).
  const ratioRow = document.createElement('div');
  ratioRow.className = 'startup-row';
  const ratioLabel = document.createElement('label');
  ratioLabel.className = 'startup-toggle';
  const ratioInput = document.createElement('input');
  ratioInput.type = 'range';
  ratioInput.min = '2.5';
  ratioInput.max = '8.0';
  ratioInput.step = '0.1';
  ratioInput.value = String(Math.min(0.8, sidebarMaxRatio) * 10);
  const ratioText = document.createElement('span');
  ratioText.textContent = t('sidebarMaxWidthRatioLabel');
  const ratioValue = document.createElement('span');
  ratioValue.className = 'startup-value';
  ratioValue.textContent = `${Math.round(Math.min(0.8, sidebarMaxRatio) * 100)}%`;
  ratioLabel.appendChild(ratioInput);
  ratioLabel.appendChild(ratioText);
  ratioLabel.appendChild(ratioValue);
  ratioRow.appendChild(ratioLabel);
  target.appendChild(ratioRow);

  const syncRatioUi = (r: number): void => {
    sidebarMaxRatio = Math.max(0.25, Math.min(0.8, r));
    ratioInput.value = String(sidebarMaxRatio * 10);
    ratioValue.textContent = `${Math.round(sidebarMaxRatio * 100)}%`;
  };

  void window.nexusDesktop
    .getSidebarWidthMaxRatio()
    .then((r) => {
      syncRatioUi(r);
      applyLsideWidth();
      applyRsideWidth();
    })
    .catch(() => { syncRatioUi(sidebarMaxRatio); });

  ratioInput.addEventListener('input', () => {
    syncRatioUi(Number(ratioInput.value) / 10);
    applyLsideWidth();
    applyRsideWidth();
  });
  ratioInput.addEventListener('change', () => {
    syncRatioUi(Number(ratioInput.value) / 10);
    applyLsideWidth();
    applyRsideWidth();
    void window.nexusDesktop
      .setSidebarWidthMaxRatio(sidebarMaxRatio)
      .then(() => { settingsMsg.textContent = t('panelWidthsSaved'); })
      .catch((err: unknown) => { settingsMsg.textContent = `⚠️ ${errText(err)}`; });
  });

  // Lower-left workbench panel height share. Only the free vertical space is
  // divided, so the fixed header/search/pager rows keep their height; 100%
  // collapses the session list and gives the panel the whole area.
  const shareRow = document.createElement('div');
  shareRow.className = 'startup-row';
  const shareLabel = document.createElement('label');
  shareLabel.className = 'startup-toggle';
  const shareSelect = document.createElement('select');
  shareSelect.className = 'workbench-share-select';
  const setShareOption = (pct: number): void => {
    const value = String(pct);
    if (!Array.from(shareSelect.options).some((o) => o.value === value)) {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = `${pct}%`;
      shareSelect.appendChild(opt);
    }
    shareSelect.value = value;
  };
  for (const pct of [50, WORKBENCH_SHARE_DEFAULT, 100]) setShareOption(pct);
  const shareText = document.createElement('span');
  shareText.textContent = t('workbenchShareLabel');
  shareLabel.appendChild(shareSelect);
  shareLabel.appendChild(shareText);
  shareRow.appendChild(shareLabel);
  const shareHint = document.createElement('div');
  shareHint.className = 'startup-hint';
  shareHint.textContent = t('workbenchShareHint');
  shareRow.appendChild(shareHint);
  target.appendChild(shareRow);

  void window.nexusDesktop
    .getWorkbenchShare()
    .then((v) => {
      const pct = clampWorkbenchShare(v);
      setShareOption(pct);
      applyWorkbenchShare(pct);
    })
    .catch(() => { /* keep the default preview */ });

  shareSelect.addEventListener('change', () => {
    const pct = clampWorkbenchShare(parseInt(shareSelect.value, 10));
    setShareOption(pct);
    try { localStorage.setItem(WORKBENCH_SHARE_KEY, String(pct)); } catch { /* storage unavailable */ }
    applyWorkbenchShare(pct);
    void window.nexusDesktop
      .setWorkbenchShare(pct)
      .then(() => { settingsMsg.textContent = t('workbenchShareSaved'); })
      .catch((err: unknown) => { settingsMsg.textContent = `⚠️ ${errText(err)}`; });
  });
}

function buildLogSection(): void {
  const title = document.createElement('div');
  title.className = 'settings-section-title';
  title.textContent = t('logSection');
  settingsBody.appendChild(title);

  const wrap = document.createElement('div');
  wrap.className = 'log-row';
  const pre = document.createElement('pre');
  pre.className = 'log-viewer hidden';
  pre.textContent = t('logsEmpty');
  const btn = document.createElement('button');
  btn.className = 'btn ghost small';
  btn.textContent = t('viewLogs');
  const load = async () => {
    btn.disabled = true;
    try {
      const lines = await window.nexusDesktop.readRecentLogs(300);
      if (lines.length === 0) {
        pre.textContent = t('logsEmpty');
      } else {
        pre.textContent = lines.join('\n');
      }
      pre.classList.remove('hidden');
    } catch {
      pre.textContent = t('logsEmpty');
      pre.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  };
  btn.addEventListener('click', () => {
    void load();
  });
  wrap.appendChild(btn);
  wrap.appendChild(pre);
  settingsBody.appendChild(wrap);
}

type UpdateSourceInfo = { label: string; url: string } | null;
type UpdateStateType = (
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'available'; version?: string; releaseNotes?: string }
  | { status: 'not-available'; version?: string }
  | {
      status: 'downloading';
      percent?: number;
      transferred?: number;
      total?: number;
      bytesPerSecond?: number;
      /** True when the bytes on the wire are a diff, not the full installer. */
      differential?: boolean;
    }
  | { status: 'downloaded'; version?: string }
  | { status: 'error'; message?: string }
  | { status: 'unsupported' }
) & { source?: UpdateSourceInfo; devMode?: boolean };

let updateVersion = '';
// Live status lines must render inside the active settings tab, not at the
// settings root (the pre-refactor layout bug: the status line was appended to
// #settings-body, outside the visible "Update" panel, so clicking
// "Check for Updates" appeared to do nothing).
let updateStatusSlot: HTMLElement | null = null;
let coreStatusSlot: HTMLElement | null = null;
function statusHost(slot: HTMLElement | null): HTMLElement {
  return slot ?? settingsBody;
}
function buildUpdateSection(container?: HTMLElement): void {
  const target = container || settingsBody;
  const title = document.createElement('div');
  title.className = 'settings-section-title';
  title.textContent = t('updateSection');
  target.appendChild(title);

  const wrap = document.createElement('div');
  wrap.className = 'update-row';
  const info = document.createElement('span');
  info.className = 'update-info';
  updateVersion = '';
  info.textContent = t('updateVersion', { version: '…' });
  void window.nexusDesktop.getCurrentVersion().then((v: string) => {
    updateVersion = String(v).replace(/^v/i, '');
    info.textContent = t('updateVersion', { version: updateVersion });
  }).catch(() => {
    info.textContent = t('updateVersion', { version: '?' });
  });
  const btn = document.createElement('button');
  btn.className = 'btn ghost small';
  btn.textContent = t('updateCheck');
  btn.addEventListener('click', () => void runUpdateCheck(btn));
  wrap.appendChild(info);
  wrap.appendChild(btn);
  target.appendChild(wrap);
  // Beta-channel toggle: when on, update discovery also probes the newest
  // GitHub prerelease so stable installs can move to a same-baseline beta
  // build. Persisted to ~/.nexus/desktop.json; default ON (opt-out).
  buildToggle(
    t('updateBetaLabel'),
    t('updateBetaHint'),
    window.nexusDesktop.getAllowBetaUpdates(),
    (v) => window.nexusDesktop.setAllowBetaUpdates(v),
    target,
  );
  // Dedicated slot so the status line always lands inside the active tab
  // panel, right below the version row.
  const slot = document.createElement('div');
  slot.className = 'update-status-slot';
  target.appendChild(slot);
  updateStatusSlot = slot;
  // Backfill the live state so a download that finished while the settings
  // modal was closed still shows its "Restart & Install" button (and a deb
  // install hint) when the panel is opened — without this, every open would
  // reset the panel to 'idle' and the in-progress state would vanish.
  void window.nexusDesktop.getUpdateState().then((state) => {
    const s = (state ?? { status: 'idle' }) as UpdateStateType & { source?: { label: string; url: string } | null };
    // The section may have been rebuilt (language change) after the IPC
    // resolved; render into the current slot, not a stale one.
    renderUpdateStatus(s);
    if (s.source) renderUpdateSource(s.source);
  }).catch(() => {
    renderUpdateStatus({ status: 'idle' });
  });
}

/** True when the running app is a Linux deb install (the state is tagged by the main process). */
function isDebInstall(state: UpdateStateType): boolean {
  // The main process tags 'available' / 'downloaded' states with
  // `packageKind` when it is a deb install; absent = non-deb.
  return (state as Record<string, unknown>).packageKind === 'deb';
}

function appendUpdateDebHint(line: HTMLElement, key: 'updateDebHint' | 'updateInstallDebHint'): void {
  const hint = document.createElement('div');
  hint.className = 'update-hint';
  hint.textContent = t(key);
  line.appendChild(hint);
}

function renderUpdateStatus(state: UpdateStateType): void {
  const host = statusHost(updateStatusSlot);
  const existing = host.querySelector<HTMLElement>('.update-status');
  if (existing) existing.remove();
  if (state.status === 'idle' || state.status === 'not-available') {
    if (state.status === 'not-available') showUpdateMsg(t('updateNotAvailable'));
    return;
  }
  const line = document.createElement('div');
  line.className = 'update-status';
  if (state.status === 'checking') {
    line.textContent = t('updateChecking');
  } else if (state.status === 'available') {
    line.textContent = t('updateAvailable', { version: state.version ?? '' });
    const dl = document.createElement('button');
    dl.className = 'btn primary small';
    dl.textContent = t('updateDownload');
    dl.addEventListener('click', () => void window.nexusDesktop.downloadUpdate());
    line.appendChild(dl);
    if (isDebInstall(state)) appendUpdateDebHint(line, 'updateDebHint');
  } else if (state.status === 'downloading') {
    const speed = formatSpeed(state.bytesPerSecond ?? 0);
    line.textContent = speed
      ? t('updateDownloadingSpeed', { percent: state.percent ?? 0, speed })
      : t('updateDownloading', { percent: state.percent ?? 0 });
    if (state.differential === true) appendUpdateModeBadge(line, t('updateDifferential'));
    else if (state.differential === false) appendUpdateModeBadge(line, t('updateFullDownload'));
  } else if (state.status === 'downloaded') {
    line.textContent = t('updateReady');
    const inst = document.createElement('button');
    inst.className = 'btn primary small';
    inst.textContent = t('updateInstall');
    inst.addEventListener('click', () => void window.nexusDesktop.installUpdate());
    line.appendChild(inst);
    if (isDebInstall(state)) appendUpdateDebHint(line, 'updateInstallDebHint');
  } else if (state.status === 'error') {
    line.textContent = t('updateError', { message: state.message ?? '' });
  } else if (state.status === 'unsupported') {
    line.textContent = t('updateUnsupported');
  }
  host.appendChild(line);
}

function showUpdateMsg(msg: string): void {
  const host = statusHost(updateStatusSlot);
  const existing = host.querySelector<HTMLElement>('.update-status');
  if (existing) existing.remove();
  const line = document.createElement('div');
  line.className = 'update-status';
  line.textContent = msg;
  host.appendChild(line);
}

/** Small pill appended to the download line: differential vs full download. */
function appendUpdateModeBadge(line: HTMLElement, label: string): void {
  const badge = document.createElement('span');
  badge.className = 'update-mode-badge';
  badge.textContent = label;
  line.appendChild(badge);
}

type CoreUpdateStateType =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'available'; version?: string; latest?: { version?: string } | null }
  | { status: 'incompatible'; version?: string; latest?: { version?: string } | null }
  | { status: 'not-available'; version?: string }
  | {
      status: 'downloading';
      percent?: number;
      transferred?: number;
      total?: number;
      bytesPerSecond?: number;
      source?: string;
    }
  | { status: 'downloaded'; version?: string }
  | { status: 'error'; message?: string; error?: string };

let coreUpdateVersion = '';
let coreOverlayDiagEl: HTMLElement | null = null;

interface DisabledCoreDetail {
  version: string;
  prerelease: boolean;
  present: boolean;
  usable: boolean;
}

/** Accept the structured main-process payload, or degrade to bare version strings. */
function readDisabledCoreDetails(raw: Record<string, unknown>): DisabledCoreDetail[] {
  const out: DisabledCoreDetail[] = [];
  const details = raw.disabledDetails;
  if (Array.isArray(details)) {
    for (const d of details) {
      if (!d || typeof d !== 'object') continue;
      const o = d as Record<string, unknown>;
      if (typeof o.version !== 'string') continue;
      out.push({
        version: o.version,
        prerelease: o.prerelease === true,
        present: o.present === true,
        usable: o.usable === true,
      });
    }
    if (out.length > 0) return out;
  }
  // Older main process (or a partial payload): show the versions unannotated.
  const bare = raw.disabledCores;
  if (Array.isArray(bare)) {
    for (const v of bare) {
      if (typeof v === 'string') out.push({ version: v, prerelease: v.includes('-'), present: false, usable: false });
    }
  }
  return out;
}

function formatCoreVersion(d: DisabledCoreDetail): string {
  return `v${d.version}${d.prerelease ? ' (beta)' : ''}`;
}

function renderCoreOverlayDiag(target: HTMLElement): void {
  if (coreOverlayDiagEl) coreOverlayDiagEl.remove();
  const box = document.createElement('div');
  box.className = 'update-hint core-overlay-diag';
  coreOverlayDiagEl = box;
  target.appendChild(box);
  void window.nexusDesktop.getCoreOverlayState().then((raw) => {
    const s = raw as Record<string, unknown>;
    if (s.error) {
      box.remove();
      return;
    }
    const active = typeof s.activeCore === 'string' ? s.activeCore : null;
    const baseVersion = typeof s.activeCoreVersion === 'string' ? s.activeCoreVersion : null;
    const disabled = readDisabledCoreDetails(s);
    const lastRollback = typeof s.lastRollback === 'string' ? s.lastRollback : null;

    // Naming the bundled version next to the overlay list is what stops
    // "current core v1.2.12 / disabled 1.2.12" from reading as a contradiction:
    // the running copy is the bundle, the disabled entry is an overlay copy.
    const running = document.createElement('div');
    running.className = 'cod-running';
    running.textContent = active
      ? t('coreUpdateOverlayActive', { version: active })
      : (baseVersion
        ? t('coreUpdateOverlayBaseVersion', { version: baseVersion })
        : t('coreUpdateOverlayBase'));
    box.appendChild(running);

    // Per-version breakdown lives behind a collapsed <details>: each status
    // group (incomplete / failed / pruned) lists every disabled version
    // exactly once, so nothing is repeated like the old flat text block.
    if (disabled.length > 0) {
      const groups: Array<[string, DisabledCoreDetail[]]> = [
        ['coreUpdateOverlayIncomplete', disabled.filter((d) => d.present && !d.usable)],
        ['coreUpdateOverlayFailed', disabled.filter((d) => d.usable)],
        ['coreUpdateOverlayPruned', disabled.filter((d) => !d.present)],
      ];
      const details = document.createElement('details');
      details.className = 'cod-details';
      const summary = document.createElement('summary');
      summary.textContent = t('coreUpdateOverlayDisabledSummary', { count: disabled.length });
      details.appendChild(summary);
      for (const [key, list] of groups) {
        if (list.length === 0) continue;
        const group = document.createElement('div');
        group.className = 'cod-group';
        group.textContent = t(key, { versions: list.map(formatCoreVersion).join(', ') });
        details.appendChild(group);
      }
      box.appendChild(details);
      box.appendChild(lastRollback
        ? makeTextLine('cod-running', t('coreUpdateOverlayRollback', { reason: lastRollback }))
        : makeTextLine('cod-running', t('coreUpdateOverlayNoRollbackRecord')));
    } else if (lastRollback) {
      box.appendChild(makeTextLine('cod-running', t('coreUpdateOverlayRollback', { reason: lastRollback })));
    } else {
      box.appendChild(makeTextLine('cod-running', t('coreUpdateOverlayNoRollback')));
    }

    if (!active && (disabled.length > 0 || lastRollback)) {
      box.appendChild(makeTextLine('cod-running', t('coreUpdateOverlayAction')));
    }
  }).catch(() => { box.remove(); });
}

function makeTextLine(className: string, text: string): HTMLElement {
  const el = document.createElement('div');
  el.className = className;
  el.textContent = text;
  return el;
}

function buildCoreUpdateSection(container?: HTMLElement): void {
  const target = container || settingsBody;
  const title = document.createElement('div');
  title.className = 'settings-section-title';
  title.textContent = t('coreUpdateSection');
  target.appendChild(title);

  const wrap = document.createElement('div');
  wrap.className = 'update-row';
  const info = document.createElement('span');
  info.className = 'update-info';
  coreUpdateVersion = '';
  info.textContent = t('coreUpdateCurrent', { version: '…' });
  void window.nexusDesktop.getCoreOverlayState().then((raw) => {
    const s = raw as Record<string, unknown>;
    const active = typeof s.activeCore === 'string' && s.activeCore ? s.activeCore : null;
    const base = typeof s.activeCoreVersion === 'string' && s.activeCoreVersion ? s.activeCoreVersion : null;
    if (active) {
      coreUpdateVersion = active;
      info.textContent = t('coreUpdateCurrent', { version: active });
    } else if (base) {
      // No overlay: the version shown is the copy bundled in app.asar. Say so,
      // otherwise a same-numbered overlay in the disabled list below looks like
      // "the current version was disabled".
      coreUpdateVersion = base;
      info.textContent = t('coreUpdateCurrentBundled', { version: base });
    }
  }).catch(() => {
    void window.nexusDesktop.getCoreVersion().then((v) => {
      coreUpdateVersion = String(v || '?');
      info.textContent = t('coreUpdateCurrent', { version: coreUpdateVersion });
    }).catch(() => {});
  });
  const btn = document.createElement('button');
  btn.className = 'btn ghost small';
  btn.textContent = t('coreUpdateCheck');
  btn.addEventListener('click', () => void runCoreUpdateCheck(btn));
  wrap.appendChild(info);
  wrap.appendChild(btn);
  target.appendChild(wrap);
  renderCoreOverlayDiag(target);
  const slot = document.createElement('div');
  slot.className = 'core-update-status-slot';
  target.appendChild(slot);
  coreStatusSlot = slot;
  renderCoreUpdateStatus({ status: 'idle' });
}

function renderCoreUpdateStatus(state: CoreUpdateStateType): void {
  const host = statusHost(coreStatusSlot);
  const existing = host.querySelector<HTMLElement>('.core-update-status');
  if (existing) existing.remove();
  if (state.status === 'idle' || state.status === 'not-available') {
    if (state.status === 'not-available') showCoreUpdateMsg(t('coreUpdateNotAvailable'));
    return;
  }
  const line = document.createElement('div');
  line.className = 'core-update-status';
  if (state.status === 'checking') {
    line.textContent = t('coreUpdateChecking');
  } else if (state.status === 'available') {
    line.textContent = t('coreUpdateAvailable', { version: state.version ?? state.latest?.version ?? '' });
    const dl = document.createElement('button');
    dl.className = 'btn primary small';
    dl.textContent = t('coreUpdateDownload');
    dl.addEventListener('click', () => void runCoreUpdateDownload(dl, line));
    line.appendChild(dl);
  } else if (state.status === 'downloading') {
    const speed = formatSpeed(state.bytesPerSecond ?? 0);
    line.textContent = speed
      ? t('coreUpdateDownloadingSpeed', { percent: state.percent ?? 0, speed })
      : t('coreUpdateDownloading', { percent: state.percent ?? 0 });
    if (state.source) {
      const src = document.createElement('span');
      src.className = 'core-update-source';
      src.textContent = t('coreUpdateSource', { source: state.source });
      line.appendChild(src);
    }
    const cancel = document.createElement('button');
    cancel.className = 'btn ghost small';
    cancel.textContent = t('coreUpdateCancel');
    cancel.addEventListener('click', () => {
      void window.nexusDesktop.cancelCoreDownload().then(() => renderCoreUpdateStatus({ status: 'idle' }));
    });
    line.appendChild(cancel);
  } else if (state.status === 'downloaded') {
    line.textContent = t('coreUpdateReady');
    const inst = document.createElement('button');
    inst.className = 'btn primary small';
    inst.textContent = t('coreUpdateInstall');
    inst.addEventListener('click', () => void runCoreUpdateInstall(inst, line));
    line.appendChild(inst);
  } else if (state.status === 'error') {
    line.textContent = t('coreUpdateError', { message: state.message ?? state.error ?? '' });
  } else if (state.status === 'incompatible') {
    line.textContent = t('coreUpdateIncompatible', { version: state.version ?? state.latest?.version ?? '' });
    const check = document.createElement('button');
    check.className = 'btn primary small';
    check.textContent = t('updateCheck');
    check.addEventListener('click', () => void runUpdateCheck(check));
    line.appendChild(check);
  }
  host.appendChild(line);
}

function showCoreUpdateMsg(msg: string): void {
  const host = statusHost(coreStatusSlot);
  const existing = host.querySelector<HTMLElement>('.core-update-status');
  if (existing) existing.remove();
  const line = document.createElement('div');
  line.className = 'core-update-status';
  line.textContent = msg;
  host.appendChild(line);
}

async function runCoreUpdateCheck(btn: HTMLButtonElement): Promise<void> {
  btn.disabled = true;
  renderCoreUpdateStatus({ status: 'checking' });
  try {
    const state = await window.nexusDesktop.checkCoreUpdate();
    renderCoreUpdateStatus(state as CoreUpdateStateType);
  } catch (err) {
    renderCoreUpdateStatus({ status: 'error', message: errText(err) });
  } finally {
    btn.disabled = false;
  }
}

async function runCoreUpdateDownload(dl: HTMLButtonElement, line: HTMLElement): Promise<void> {
  dl.disabled = true;
  try {
    const state = await window.nexusDesktop.downloadCoreUpdate();
    renderCoreUpdateStatus(state as CoreUpdateStateType);
  } catch (err) {
    renderCoreUpdateStatus({ status: 'error', message: errText(err) });
  }
}

async function runCoreUpdateInstall(inst: HTMLButtonElement, line: HTMLElement): Promise<void> {
  inst.disabled = true;
  inst.textContent = t('coreUpdateInstalling');
  try {
    await window.nexusDesktop.activateCoreUpdate();
    // Trigger app restart after a short delay so the IPC settles.
    setTimeout(() => {
      if (window.location && window.opener) {
        window.close();
      } else {
        location.reload();
      }
    }, 1500);
  } catch (err) {
    renderCoreUpdateStatus({ status: 'error', message: errText(err) });
    inst.disabled = false;
    inst.textContent = t('coreUpdateInstall');
  }
}

function renderUpdateSource(source: { label: string; url: string } | null | undefined, opts?: { preserveExisting?: boolean }): void {
  const host = statusHost(updateStatusSlot);
  const existing = host.querySelector<HTMLElement>('.update-source');
  if (!source) {
    if (opts?.preserveExisting && existing) return;
    if (existing) existing.remove();
    const line = document.createElement('div');
    line.className = 'update-source';
    line.textContent = t('updateSourceNone');
    host.appendChild(line);
    return;
  }
  if (existing) existing.remove();
  const line = document.createElement('div');
  line.className = 'update-source';
  line.textContent = t('updateSource', { source: source.label });
  line.title = source.url;
  host.appendChild(line);
}

async function runUpdateCheck(btn: HTMLButtonElement): Promise<void> {
  btn.disabled = true;
  renderUpdateStatus({ status: 'checking' });
  try {
    const result = (await window.nexusDesktop.checkForUpdate()) as UpdateStateType & {
      source?: { label: string; url: string } | null;
      devMode?: boolean;
    };
    renderUpdateStatus(result);
    // devMode: no feed probe ran at all (unpackaged build) — the source line
    // would claim "all sources unreachable", which is false.
    if (!result.devMode && result.source) {
      renderUpdateSource(result.source);
    } else if (!result.devMode && result.status === 'error') {
      renderUpdateSource(null);
    }
  } catch (err) {
    renderUpdateStatus({ status: 'error', message: errText(err) });
  } finally {
    btn.disabled = false;
  }
}

async function openSettings(): Promise<void> {
  settingsOverlay.classList.remove('hidden');
  positionOverlayToRenderArea(settingsOverlay);
  settingsMsg.textContent = '';
  trapFocus(settingsOverlay.querySelector('.modal')!);
  try {
    providers = await window.nexusDesktop.getProviders();
    svConfig = normalizeSpeechVision(await window.nexusDesktop.getSpeechVisionConfig());
    buildSettings(providers);
  } catch (err) {
    settingsMsg.textContent = errText(err);
  }
  // Subcribe to language changes so the modal re-builds in the new locale
  // without requiring the user to close and re-open the dialog.
  if (!settingsLangUnsub) settingsLangUnsub = subscribeSettingsLang();
}

// --- desktop settings modal language-reactivity ---
let settingsLangUnsub: (() => void) | null = null;
function subscribeSettingsLang(): () => void {
  const fn = (ev: AgentEvent) => {
    if (ev.type !== 'language_changed') return;
    if (!settingsOverlay.classList.contains('hidden')) buildSettings(providers);
  };
  eventSubscribers.add(fn);
  return () => { eventSubscribers.delete(fn); };
}
function closeSettingsOverlay(): void {
  if (settingsLangUnsub) {
    settingsLangUnsub();
    settingsLangUnsub = null;
  }
  settingsOverlay.classList.add('hidden');
}

$('#btn-settings').addEventListener('click', () => void openSettings());

/** Global keyboard shortcuts for preview. */
document.addEventListener('keydown', (e) => {
  // Ctrl/Cmd+W closes the active doc / browser tab of the 右栏 panel the
  // user is looking at (menu accelerators are disabled in this app).
  if ((e.ctrlKey || e.metaKey) && (e.key === 'w' || e.key === 'W')) {
    e.preventDefault();
    if (rsideTabs?.is('files')) previewClose();
    else if (rsideTabs?.is('browser')) browserTabs?.closeActive();
    return;
  }
  // Don't hijack typing in inputs / textareas.
  const tag = (e.target as HTMLElement | null)?.tagName;
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || (e.target as HTMLElement | null)?.isContentEditable;
  if (e.key === 'Escape') {
    // Fullscreen overlay Esc is consumed by the dock's overlay handler
    // (stopPropagation) — reaching this line means the overlay is closed.
    if (rsideTabs?.is('browser')) {
      // 浏览器 panel active: Esc closes the active browser tab.
      browserTabs?.closeActive();
      return;
    }
    void previewClose();
    return;
  }
  if (typing) return;
  const handle = getLiveHandle();
  if (!handle) return;
  switch (e.key) {
    case 'f':
    case 'F':
      e.preventDefault();
      toggleFullscreen();
      break;
    case '+':
    case '=':
      e.preventDefault();
      handle.zoomIn?.();
      break;
    case '-':
    case '_':
      e.preventDefault();
      handle.zoomOut?.();
      break;
  }
});

/** Dot badge on the settings entry when a core update is available. */
function markSettingsUpdateBadge(on: boolean): void {
  const btn = document.getElementById('btn-settings');
  if (!btn) return;
  const existing = btn.querySelector('.settings-update-badge');
  if (on && !existing) {
    const dot = document.createElement('span');
    dot.className = 'settings-update-badge';
    dot.setAttribute('aria-label', 'update available');
    btn.appendChild(dot);
  } else if (!on && existing) {
    existing.remove();
  }
}
$('#settings-close').addEventListener('click', () => closeSettingsOverlay());
// Backdrop-click close: a click whose press AND release both land on the
// backdrop itself. Recording the press point matters — pressing inside the
// panel and releasing on the backdrop (a drag out of the panel) also
// dispatches `click` on the common ancestor (the backdrop), which used to
// close the panel mid-interaction and read as a "crash".
let settingsBackdropPress = false;
settingsOverlay.addEventListener('mousedown', (e) => {
  settingsBackdropPress = e.target === settingsOverlay;
});
settingsOverlay.addEventListener('click', (e) => {
  if (settingsBackdropPress && e.target === settingsOverlay) closeSettingsOverlay();
  settingsBackdropPress = false;
});

// Live-update the settings update section from main-process events (progress,
// downloaded, errors) without re-opening the modal.
window.nexusDesktop.onUpdateState((state) => {
  const s = state as UpdateStateType;
  // Proactive notice when the settings modal is CLOSED: an auto-download
  // finishing (or a new release becoming available) is the only moment the
  // user would otherwise not notice. `unsupported` is silent — there is
  // nothing the user can do in-app, and a toast would be noise.
  if (s.status === 'downloaded' || s.status === 'available') {
    if (settingsOverlay.classList.contains('hidden')) {
      const v = s.version ?? '';
      showToast(
        s.status === 'downloaded'
          ? t('updateDownloadedToast', { version: v })
          : t('updateAvailable', { version: v }),
        'success',
        8000,
      );
    }
    markSettingsUpdateBadge(true);
  }
  if (settingsOverlay.classList.contains('hidden')) return;
  renderUpdateStatus(s);
  // Keep the "update source" line current while a download is in flight.
  if (s.status === 'downloading') {
    renderUpdateSource(s.source ?? null, { preserveExisting: true });
  } else if (s.status === 'error' && !s.source) {
    renderUpdateSource(null);
  } else if (s.source) {
    renderUpdateSource(s.source);
  }
});
window.nexusDesktop.onCoreUpdateState((state) => {
  const s = state as CoreUpdateStateType & { latest?: { version?: string } | null };
  // Proactive notice: surface availability even when the settings modal is closed.
  if (s.status === 'available') {
    const v = s.latest?.version ?? (s as Record<string, unknown>).version ?? '';
    markSettingsUpdateBadge(true);
    if (!settingsOverlay.classList.contains('hidden')) {
      renderCoreUpdateStatus(s);
    } else {
      showToast(t('coreUpdateAvailable', { version: String(v) }), 'warning', 8000);
    }
    return;
  }
  if (settingsOverlay.classList.contains('hidden')) return;
  renderCoreUpdateStatus(state as CoreUpdateStateType);
});

$('#settings-web').addEventListener('click', () => {
  window.nexusDesktop.openConfigWeb().then((r) => {
    if (!r.ok) inputStatus.textContent = `⚠️ ${r.error ?? ''}`;
  }).catch((err) => {
    inputStatus.textContent = `⚠️ ${err?.message ?? err}`;
  });
});

$('#settings-save').addEventListener('click', async () => {
  // Provider rosters are read-only / click-to-activate now; the only editable
  // `.provider-row` left is the legacy buildProviderRow() shape (data-name).
  // Speech/vision switches are persisted on click, so Save never rewrites them.
  const rows = settingsBody.querySelectorAll<HTMLElement>('.provider-row[data-name]');
  for (const row of rows) {
    const name = row.dataset.name!;
    const fields: Record<string, string> = {};
    row.querySelectorAll<HTMLInputElement>('input[data-field]').forEach((input) => {
      fields[input.dataset.field!] = input.value;
    });
    await window.nexusDesktop.saveProvider(name, fields);
  }
  providers = await window.nexusDesktop.getProviders();
  // Stay scoped to the active tab: an unscoped getStatus() reads the GLOBAL
  // worker, which would overwrite this tab's provider/model with the global
  // defaults and then feed that pair straight into refreshModelSelect() →
  // remediateDelistedModel() below.
  status = await window.nexusDesktop.getStatus({ sessionId: currentSessionId || undefined });
  refreshProviderSelect();
  modelsCache.clear();
  // A Settings edit changes what each provider's configured default IS, so the
  // per-session fallback guard has to be re-armed or a just-corrected mismatch
  // would stay latched.
  if (currentSessionId) clearFallbackGuard(currentSessionId);
  refreshModelSelect();
  await refreshSidebarModels();
  await refreshSidebarSession();
  settingsMsg.textContent = t('saved');
  settingsMsg.style.color = 'var(--ok)';
  settingsDirty = false;
});

// ---------- toolbar ----------
function refreshProviderSelect(): void {
  providerSelect.innerHTML = '';
  for (const p of providers) {
    const opt = document.createElement('option');
    opt.value = p.name;
    opt.textContent = `${p.name} · ${p.model}`;
    opt.selected = p.name === status.provider;
    providerSelect.appendChild(opt);
  }
}

/**
 * Populate the model dropdown for the active provider. Seeds with the current
 * model immediately, then asynchronously loads the provider's /models list
 * (cached per provider) and fills in the rest without disturbing the
 * selection. `force` bypasses the TTL cache and re-pulls the list (used when
 * the provider changes) so the fresh list re-validates / re-picks the model.
 */
function refreshModelSelect(force = false): void {
  const active = status.provider;
  const current = status.model;
  modelSelect.disabled = !active || !current;
  modelSelect.title = '';
  const seed = () => {
    modelSelect.innerHTML = '';
    if (current) {
      const opt = document.createElement('option');
      opt.value = current;
      opt.textContent = current;
      opt.selected = true;
      modelSelect.appendChild(opt);
    }
  };
  seed();
  if (!active) return;
  const cached = modelsCache.get(active);
  if (!force && cached && cached.ok && Date.now() - cached.ts < MODEL_LIST_TTL_MS) {
    if (cached.list.length > 0) populateModelOptions(cached.list, current, cached.separatorIndex);
    void remediateDelistedModel(active, cached.list, current);
    return;
  }
  void (async () => {
    try {
      const res = await window.nexusDesktop.getModels(active, { sessionId: currentSessionId || undefined });
      if (!active || active !== status.provider) return;
      const filtered = filterBlacklisted(active, res.models);
      modelsCache.set(active, { list: filtered, ts: Date.now(), ok: res.ok, error: res.error, separatorIndex: (res as any).separatorIndex });
      if (res.ok && filtered.length > 0) {
        populateModelOptions(filtered, current, (res as any).separatorIndex);
      } else {
        // Probe failed or came back empty: fall back to the provider's
        // configured default model so the dropdown isn't left with only the
        // seeded entry.
        const fallback = providers.find((p) => p.name === active)?.model;
        if (fallback) populateModelOptions([fallback], current);
        if (res.error) modelSelect.title = `models: ${res.error}`;
      }
      if (res.ok) await remediateDelistedModel(active, filtered, status.model);
    } catch (e) {
      modelSelect.title = 'models: fetch failed (will retry)';
      const fallback = providers.find((p) => p.name === active)?.model;
      if (fallback) populateModelOptions([fallback], current);
    }
  })();
}

/**
 * If the live /models list no longer contains the session's active model
 * (delisted/renamed on the provider side), fall back to the provider's
 * configured default model so subsequent turns stop retrying the dead id.
 *
 * Runs at most once per (session, provider, model): a pair the provider simply
 * does not advertise — a gateway-only or hand-entered id — is permanent, and
 * re-asserting the default on every tab switch, /models refetch and app restart
 * is what made the desktop look like it was constantly re-applying the global
 * setting. An explicit provider/model pick re-arms the check.
 */
async function remediateDelistedModel(active: string, models: string[], current: string): Promise<void> {
  if (models.length === 0 || !current || models.includes(current)) return;
  // The remediation target is always this provider's OWN configured model — the
  // desktop must never push a different provider's (or a stale global worker's)
  // model onto the active pair.
  const providerDefault = providers.find((p) => p.name === active)?.model;
  // Guard: skip auto-remediation when the provider has no configured default
  // model — passing an empty string to switchModel surfaces as a misleading
  // IPC authentication error ("Unable to authenticate data").
  if (!providerDefault || providerDefault === current) return;
  if (!modelFallbacked.claim(currentSessionId, active, current)) return;
  const sid = currentSessionId || undefined;
  try {
    // Re-check: `providerDefault` may have been mutated between the guard and
    // the call (e.g. providers array refreshed by a concurrent settings save).
    if (!providerDefault) return;
    await window.nexusDesktop.switchModel(providerDefault, { sessionId: sid });
    status = await window.nexusDesktop.getStatus({ sessionId: sid });
    addSystem(`${t('modelDeprecated')} (${current} → ${providerDefault})`);
    await refreshSessions();
    await refreshSidebarSession();
    refreshModelSelect();
  } catch {
    // leave the current model as-is
  }
}

/**
 * A chat invocation for `modelId` on `providerName` failed because the model is
 * unavailable at call time even though /models still lists it. Purge the id
 * from the provider's cached list (so the dropdown drops it until the next
 * periodic re-fetch) and, when it was the active session model, auto-switch to
 * the provider's configured default model.
 *
 * `rawError` is the untranslated provider message — see isModelUnavailableError.
 */
async function remediateUnavailableModel(providerName: string, modelId: string, rawError: string): Promise<void> {
  if (!isModelUnavailableError(rawError)) return;
  // Only the pair that actually failed may be retired. A snapshot taken before a
  // switch (or a failed turn on a model the user has since navigated away from)
  // must not purge a perfectly good id out of the provider's list.
  if (status.provider !== providerName || status.model !== modelId) return;
  if (!modelFallbacked.claim(currentSessionId, providerName, modelId)) return;
  retireUnavailableModel(providerName, modelId);
  addSystem(`${t('modelUnavailableRemoved', { name: providerName, model: modelId })}`);
  const providerDefault = providers.find((p) => p.name === providerName)?.model;
  // Guard: when the provider has no configured default model, skip the
  // auto-switch entirely. Passing an empty string to switchModel reaches the
  // service's setModelOverride which throws 'Model id must not be empty',
  // and that Error surfaces across the IPC boundary as 'Unable to
  // authenticate data'.
  if (!providerDefault || providerDefault === modelId) return;
  const sid = currentSessionId || undefined;
  try {
    if (!providerDefault) return; // re-check before IPC call
    await window.nexusDesktop.switchModel(providerDefault, { sessionId: sid });
    status = await window.nexusDesktop.getStatus({ sessionId: sid });
    addSystem(`${t('modelDeprecated')} (${modelId} → ${providerDefault})`);
    await refreshSessions();
    await refreshSidebarSession();
    // Re-render the dropdown from the (purged) cache so the new default model
    // becomes the selection — no force refetch (the API still lists the dead id).
    refreshModelSelect();
  } catch {
    // keep the failed model as-is (user can pick another from the dropdown)
  }
}

/** Remove `modelId` from the provider's cached list and re-render the dropdown. */
function retireUnavailableModel(providerName: string, modelId: string): void {
  if (!modelBlacklist.has(providerName)) modelBlacklist.set(providerName, new Map());
  modelBlacklist.get(providerName)!.set(modelId, Date.now());
  void persistBlacklist();
  const cached = modelsCache.get(providerName);
  if (!cached) return;
  const filtered = filterBlacklisted(providerName, cached.list);
  modelsCache.set(providerName, { ...cached, list: filtered });
  if (status.provider === providerName) {
    populateModelOptions(filtered, status.model);
  }
}

/** Filter `list` by removing every model id present in the provider's blacklist. */
function filterBlacklisted(providerName: string, list: string[]): string[] {
  const bl = modelBlacklist.get(providerName);
  if (!bl || bl.size === 0) return list;
  const out = list.filter((m) => !bl.has(m));
  return out;
}

function populateModelOptions(models: string[], current: string, separatorIndex?: number): void {
  const safe = filterBlacklisted(status.provider, models);
  const selected = safe.includes(current) ? current : safe[0] || '';
  modelSelect.innerHTML = '';
  for (let i = 0; i < safe.length; i++) {
    if (separatorIndex !== undefined && i === separatorIndex) {
      const sep = document.createElement('option');
      sep.disabled = true;
      sep.textContent = t('manualSpecified');
      sep.classList.add('model-divider');
      modelSelect.appendChild(sep);
    }
    const opt = document.createElement('option');
    opt.value = safe[i];
    opt.textContent = safe[i];
    opt.selected = safe[i] === selected;
    modelSelect.appendChild(opt);
  }
}

providerSelect.addEventListener('change', async () => {
  const name = providerSelect.value;
  if (!name || name === status.provider) return;
  let switchErr: unknown = null;
  try {
    await window.nexusDesktop.switchProvider(name, { sessionId: currentSessionId || undefined });
  } catch (err) {
    switchErr = err;
  }
  status = await window.nexusDesktop
    .getStatus({ sessionId: currentSessionId || undefined })
    .catch(() => status);
  if (switchErr || status.provider !== name) {
    // The switch did not take effect: re-sync both selects to the provider
    // that is actually active so the model list never shows another
    // provider's options.
    if (status.provider && status.provider !== name) providerSelect.value = status.provider;
    if (switchErr) addSystem(`${t('error')}${errText(switchErr)}`);
    refreshModelSelect();
    return;
  }
  addSystem(t('switchedProvider', { name, model: status.model }));
  // Re-arm auto-remediation for this session + force a fresh list re-pull so the
  // new provider's model id is re-validated immediately (not from TTL cache).
  if (currentSessionId) clearFallbackGuard(currentSessionId);
  refreshModelSelect(true);
  await refreshSessions();
  await refreshSidebarSession();
});

modelSelect.addEventListener('change', async () => {
  const modelId = modelSelect.value;
  if (!modelId || modelId === status.model) return;
  const from = status.model;
  const providerName = status.provider;
  try {
    await window.nexusDesktop.switchModel(modelId, { sessionId: currentSessionId || undefined });
    status = await window.nexusDesktop.getStatus({ sessionId: currentSessionId || undefined });
    addSystem(t('switchedModel', { name: providerName, from, to: status.model }));
    // An explicit pick is a fresh decision: re-arm auto-remediation so this new
    // (provider, model) pair gets one clean evaluation of its own.
    if (currentSessionId) clearFallbackGuard(currentSessionId);
    await refreshSessions();
    await refreshSidebarSession();
  } catch (err) {
    addSystem(`${t('error')}${errText(err)}`);
    refreshModelSelect();
  }
});

$('#btn-open-folder').addEventListener('click', async () => {
  const res = await window.nexusDesktop.openFolder();
  if (res.canceled || !res.path) return;
  // Apply to the active session's worker (not just the global worker) so the
  // agent's cwd immediately matches the opened project dir for the next turn.
  await window.nexusDesktop.setCwd(res.path, { sessionId: currentSessionId || undefined });
  // Persist the user-selected folder as the session's projectDir — but ONLY for
  // sessions that have no project binding yet. Once projectDir is set, the only
  // way to rebind is the explicit /setdir <path> command; a folder pick here
  // still switches the worker cwd now, but must not silently clobber the
  // session's canonical project binding.
  if (currentSessionId) {
    try {
      const meta = (await window.nexusDesktop.getSessionMetadata(currentSessionId)) as Record<string, unknown>;
      if (!meta.projectDir) {
        await window.nexusDesktop.setSessionMetadata(currentSessionId, { projectDir: res.path });
      }
    } catch {}
  }
  status = await window.nexusDesktop.getStatus({ sessionId: currentSessionId || undefined });
  cwdLabel.textContent = status.cwd;
  cwdLabel.title = status.cwd;
  addSystem(t('projectDir', { cwd: status.cwd }));
  // Force the right-side panel (project row rsideCwd) to refresh immediately;
  // without this the newly-bound projectDir only shows after switching workers.
  void refreshSidebarSession();
  void syncCwdLabel();
});

$('#btn-new-session').addEventListener('click', () => void openNewTab());

// ---------- sidebar collapse/expand ----------
const SIDEBAR_COLLAPSED_KEY = 'nexus.sidebar.collapsed';
function loadSidebarState(): void {
  try {
    const collapsed = localStorage.getItem(SIDEBAR_COLLAPSED_KEY) !== '0';
    if (collapsed) sidebarEl.classList.add('collapsed');
  } catch {}
}
function saveSidebarState(collapsed: boolean): void {
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0');
  } catch {}
}
collapseBtn.addEventListener('click', () => {
  const isCollapsed = sidebarEl.classList.toggle('collapsed');
  leftSidebarAutoCollapsed = false;
  saveSidebarState(isCollapsed);
  syncCollapseHints();
});
loadSidebarState();

// ---------- right sidebar collapse/expand ----------
const RIGHT_SIDEBAR_COLLAPSED_KEY = 'nexus.right-sidebar.collapsed';
const rightSidebarEl = $('#right-sidebar') as HTMLElement;
const rightCollapseBtn = $('#btn-collapse-right-sidebar') as HTMLButtonElement;
function loadRightSidebarState(): void {
  try {
    const collapsed = localStorage.getItem(RIGHT_SIDEBAR_COLLAPSED_KEY) !== '0';
    if (collapsed) rightSidebarEl.classList.add('collapsed');
  } catch {}
}
function saveRightSidebarState(collapsed: boolean): void {
  try {
    localStorage.setItem(RIGHT_SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0');
  } catch {}
}
rightCollapseBtn.addEventListener('click', () => {
  const isCollapsed = rightSidebarEl.classList.toggle('collapsed');
  rightSidebarAutoCollapsed = false;
  saveRightSidebarState(isCollapsed);
  syncCollapseHints();
  // PR2 E1: collapse/expand animates over 300ms (.collapsing).
  rightSidebarEl.classList.add('collapsing');
  window.setTimeout(() => rightSidebarEl.classList.remove('collapsing'), 320);
  // PR2: collapse hides the active panel — pause the browser's main-side
  // views and the FileBrowser idle countdown; re-arm on expand.
  syncRsideVisibilityForCollapse();
});
loadRightSidebarState();

// ---------- PR2: right-sidebar tab strip + document dock + browser panel ----------
//
// The legacy #preview-section accordion was retired: document previews now
// live in the 文件 tab's document strip (≤8 tabs, LRU), html routes to the
// 浏览器 tab, and side-chat moved into its own 侧边对话 panel.
let rsideTabs: RsideTabsHandle | null = null;
let browserTabs: BrowserTabs | null = null;

/** Programmatically surface the Browser panel (agent browser_open/activate):
 *  expand the right sidebar if collapsed, switch to the 浏览器 tab, and sync
 *  the main-side WebContentsView bounds. No collapse animation so layout
 *  coordinates are stable immediately for native clicks. */
function ensureBrowserPanelVisible(): void {
  if (rightSidebarEl.classList.contains('collapsed')) {
    rightSidebarEl.classList.remove('collapsed');
    rightSidebarAutoCollapsed = false;
    saveRightSidebarState(false);
    syncCollapseHints();
  }
  // Drop any in-flight collapse/expand transition class so the sidebar width
  // is final immediately (native click coordinates depend on the stage rect).
  rightSidebarEl.classList.remove('collapsing');
  rsideTabs?.set('browser');
  syncRsideVisibilityForCollapse();
  browserTabs?.syncBounds();
}

/** Route a preview request by kind: html → 浏览器 tab iframe, everything else
 *  previewable → document dock. Returns true when in-app preview mounted, so
 *  the caller's external-app fallback is only reachable on real failure. */
async function openPreviewPath(path: string): Promise<boolean> {
  const kind = classify(path);
  if (kind === 'html' && browserTabs) {
    const res = await browserTabs.openLocalFile(path);
    if (res.ok) rsideTabs?.set('browser');
    return res.ok;
  }
  // dock.open() rejects unsupported kinds (false) and keeps the caller's
  // external-open fallback reachable for 403 / cap / missing-file cases.
  return previewOpenPath(path);
}

// Document dock: up to 8 live doc tabs on the 文件 panel (LRU eviction,
// persistent viewer nodes — zoom/scroll/playback survive tab switches).
{
  const strip = $('#doc-tabs') as HTMLElement | null;
  const stage = $('#doc-tab-stage') as HTMLElement | null;
  const stashEl = $('#doc-tab-stash') as HTMLElement | null;
  const overlay = $('#preview-overlay-root') as HTMLElement | null;
  if (strip && stage && stashEl && overlay) {
    bindDock(mountDocDock({
      strip,
      stage,
      stash: stashEl,
      overlay,
      getLang: getUiLang,
      // Inline cards ("在侧栏打开") and chat-attachment clicks ask the dock to
      // surface a document — that needs the 文件 panel visible.
      onNeedPanel: () => { rsideTabs?.set('files'); },
    }));
    // Chip close tooltips are built at strip-render time; repaint them when the
    // UI language changes while documents are open.
    onI18nApplied(() => getDock()?.applyLanguage());
  }
}

// Browser panel: ≤4 tabs (LRU). Local files stream through the
// nexus-preview:// token protocol into a sandboxed iframe (no
// allow-same-origin); external URLs render in a main-process
// WebContentsView on an isolated session partition.
{
  const rootEl = $('#browser-tab-root') as HTMLElement | null;
  if (rootEl) {
    browserTabs = mountBrowserTabs({
      root: rootEl,
      getLang: getUiLang,
      notify: (msg) => showToast(msg),
      onActiveChanged: () => { browserTabs?.syncBounds(); },
      onNeedPanel: () => ensureBrowserPanelVisible(),
    });
  }
}

// Side chat moved from the left #sidebar-tabs into the right 侧边对话 panel
// (WP-C). Mounted once; the panel keeps its DOM while hidden, so the
// transcript survives panel switches. sideChat IPC isolation is unchanged.
{
  const sidechatPanelEl = $('#sidechat-panel') as HTMLElement | null;
  if (sidechatPanelEl) {
    mountSideChatPage(sidechatPanelEl, makeSidebarContext(currentSessionId));
  }
}

// Right-sidebar tabs: cross-fade switch between 信息/文件/浏览器/侧边对话,
// persisted choice, activation hooks re-arm the timers/visibility that
// were paused while the panel was off screen.
{
  const navEl = $('#rside-tabs') as HTMLElement | null;
  const panelsEl = $('#rside-panels') as HTMLElement | null;
  if (navEl && panelsEl) {
    rsideTabs = mountRsideTabs(navEl, panelsEl, {
      onActivate: (panel) => {
        // The FileBrowser idle countdown runs only while the 文件 panel is
        // on screen (paused on switch, re-armed on return).
        fileBrowserHandle?.setIdleArmed(panel === 'files');
        // Switching to the 文件 tab opens the tree (when collapsed) so the
        // user can pick files immediately; the idle timer still fires later
        // after inactivity. No-op at startup (handle not yet mounted).
        if (panel === 'files') fileBrowserHandle?.expand();
        // Hide the main-side WebContentsViews unless the browser panel is
        // active AND the right sidebar is expanded.
        const visible = panel === 'browser' && !rightSidebarEl.classList.contains('collapsed');
        browserTabs?.setPanelVisible(visible);
        browserTabs?.syncBounds();
      },
    });
    // Initial idle-armed sync happens where FileBrowser mounts (it starts
    // unmounted in the IIFE below).
  }
}

// ── PR2 E1/E2: right-sidebar width drag (274~720px, shared by every tab) ──
// The width lives in the --rside-w CSS variable (shared by the responsive
// media caps and the persistent preference); a drag on the inner edge updates
// it live, `.dragging` suspends the width transition so the panel tracks the
// pointer, and the value persists to localStorage across restarts.
const RSIDE_W_KEY = 'nexus.right-sidebar.width';
const RSIDE_W_MIN = SIDEBAR_WIDTH_FALLBACK;
let sidebarMaxRatio = SIDEBAR_WIDTH_RATIO_MAX;
function sidebarMaxPx(): number {
  return Math.floor(window.innerWidth * sidebarMaxRatio);
}
function sidebarMinPx(): number {
  // Enforce a 25% viewport-width floor (never below the safety floor).
  // Narrow-window responsive caps may be smaller; callers take min(floor, cap).
  return Math.max(SIDEBAR_WIDTH_FALLBACK, Math.round(window.innerWidth * 0.25));
}
function clampSidebarWidthPx(px: unknown): number {
  const cap = sidebarMaxPx();
  const floor = Math.min(sidebarMinPx(), cap);
  const n = typeof px === 'number' && Number.isFinite(px) ? px : floor;
  return Math.max(floor, Math.min(cap, Math.round(n)));
}
function defaultSidebarWidthPx(): number {
  // Default to 25% of window width, clamped to current max.
  return clampSidebarWidthPx(Math.round(window.innerWidth * 0.25));
}
const RSIDE_W_MAX = SIDEBAR_WIDTH_MAX;

/** Responsive cap on --rside-w, mirroring the CSS media rules: ≤1239 → 300
 *  (floating overlay), ≤1440 → 250, otherwise the drag ceiling. The stored
 *  preference is clamped down to it while the window stays narrow and
 *  restored when it widens again. */
function rsideWidthCap(): number {
  const maxPx = sidebarMaxPx();
  return window.innerWidth <= 1239 ? Math.min(300, maxPx) : window.innerWidth <= 1440 ? Math.min(250, maxPx) : maxPx;
}

function applyRsideWidth(): void {
  let stored = defaultSidebarWidthPx();
  try {
    const s = parseInt(localStorage.getItem(RSIDE_W_KEY) ?? '', 10);
    if (Number.isFinite(s) && s > 0) stored = s;
  } catch { /* storage unavailable */ }
  const cap = rsideWidthCap();
  // Enforce min 25% of viewport (or the safety floor), but never above the
  // responsive cap on narrow windows to avoid clamp-up-then-down jumps.
  const floor = Math.min(sidebarMinPx(), cap);
  rightSidebarEl.style.setProperty('--rside-w', `${Math.min(Math.max(stored, floor), cap)}px`);
}
applyRsideWidth();
window.addEventListener('resize', applyRsideWidth);

{
  const handle = rightSidebarEl.querySelector<HTMLElement>('.rsidebar-resize');
  if (handle) {
    handle.addEventListener('pointerdown', (e: PointerEvent) => {
      if (rightSidebarEl.classList.contains('collapsed')) return;
      e.preventDefault();
      const startX = e.clientX;
      const startW = rightSidebarEl.getBoundingClientRect().width;
      rightSidebarEl.classList.add('dragging');
      const onMove = (ev: PointerEvent) => {
        // Clamp to the same responsive range applyRsideWidth() would settle on,
        // so releasing the pointer never snaps the panel to a different width.
        const cap = rsideWidthCap();
        const floor = Math.min(sidebarMinPx(), cap);
        const w = Math.min(cap, Math.max(floor, startW + (startX - ev.clientX)));
        rightSidebarEl.style.setProperty('--rside-w', `${Math.round(w)}px`);
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        rightSidebarEl.classList.remove('dragging');
        try {
          const w = parseInt(rightSidebarEl.style.getPropertyValue('--rside-w'), 10);
          // Only persist a genuine user width. On the narrow breakpoints the
          // cap can fall below RSIDE_W_MIN; persisting that value would erase
          // the preference the user will want back on a wider window.
          if (Number.isFinite(w) && w >= Math.min(sidebarMinPx(), rsideWidthCap())) {
            localStorage.setItem(RSIDE_W_KEY, String(w));
            // desktop.json is the configurable initial width for the next
            // launch; localStorage stays the synchronous first-paint seed.
            void window.nexusDesktop.setSidebarWidths({ right: w }).catch(() => {});
          }
        } catch { /* storage unavailable */ }
        // The panel rect just moved — re-sync the main-side WebContentsViews.
        browserTabs?.syncBounds();
        applyRsideWidth(); // re-clamp to the responsive cap (no-op when wide)
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  }
}

// ── Left sidebar width drag (274~720px, same ceiling as the right sidebar) ──
// Mirrors the right-sidebar drag: the width is a CSS variable shared with the
// responsive rules, a drag on the inner (right) edge updates it live, and the
// value persists to localStorage across restarts.
const LSIDE_W_KEY = 'nexus.left-sidebar.width';
const LSIDE_W_MIN = SIDEBAR_WIDTH_FALLBACK;
const LSIDE_W_MAX = SIDEBAR_WIDTH_MAX;

/** Responsive cap on --sidebar-w (mirrors the right sidebar: ≤1440 → 250). */
function lsideWidthCap(): number {
  const maxPx = sidebarMaxPx();
  return window.innerWidth <= 1440 ? Math.min(250, maxPx) : maxPx;
}

function applyLsideWidth(): void {
  let stored = defaultSidebarWidthPx();
  try {
    const s = parseInt(localStorage.getItem(LSIDE_W_KEY) ?? '', 10);
    if (Number.isFinite(s) && s > 0) stored = s;
  } catch { /* storage unavailable */ }
  const cap = lsideWidthCap();
  // Enforce min 25% of viewport (or the safety floor), but never above the
  // responsive cap on narrow windows to avoid clamp-up-then-down jumps.
  const floor = Math.min(sidebarMinPx(), cap);
  sidebarEl.style.setProperty('--sidebar-w', `${Math.min(Math.max(stored, floor), cap)}px`);
}
applyLsideWidth();
window.addEventListener('resize', applyLsideWidth);

// ── Lower-left workbench panel height share ──
// The panel and the session list are the two growing rows of the sidebar flex
// column, so their share of the *free* vertical space is a flex-grow ratio.
// localStorage applies the last picked value on the synchronous first frame;
// desktop.json is then authoritative (same pattern as the sidebar widths).
const WORKBENCH_SHARE_KEY = 'nexus.workbench.share';

function applyWorkbenchShare(share?: number): void {
  let pct = WORKBENCH_SHARE_DEFAULT;
  if (typeof share === 'number') {
    pct = clampWorkbenchShare(share);
  } else {
    try {
      const s = parseInt(localStorage.getItem(WORKBENCH_SHARE_KEY) ?? '', 10);
      if (Number.isFinite(s)) pct = clampWorkbenchShare(s);
    } catch { /* storage unavailable */ }
  }
  sidebarEl.style.setProperty('--wb-grow', String(pct));
  sidebarEl.style.setProperty('--sess-grow', String(100 - pct));
  // 100% hides the session rows outright (see styles.css); below that they
  // share the free height by the flex-grow ratio.
  sidebarEl.classList.toggle('wb-full', pct >= 100);
}
applyWorkbenchShare();

{
  const handle = sidebarEl.querySelector<HTMLElement>('.sidebar-resize');
  if (handle) {
    handle.addEventListener('pointerdown', (e: PointerEvent) => {
      if (sidebarEl.classList.contains('collapsed')) return;
      e.preventDefault();
      const startX = e.clientX;
      const startW = sidebarEl.getBoundingClientRect().width;
      sidebarEl.classList.add('dragging');
      const onMove = (ev: PointerEvent) => {
        // Match applyLsideWidth()'s responsive range so pointer release never
        // snaps the sidebar to a different width.
        const cap = lsideWidthCap();
        const floor = Math.min(sidebarMinPx(), cap);
        const w = Math.min(cap, Math.max(floor, startW + (ev.clientX - startX)));
        sidebarEl.style.setProperty('--sidebar-w', `${Math.round(w)}px`);
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        sidebarEl.classList.remove('dragging');
        try {
          const w = parseInt(sidebarEl.style.getPropertyValue('--sidebar-w'), 10);
          // Never overwrite the stored preference with a cap-clamped width.
          if (Number.isFinite(w) && w >= Math.min(sidebarMinPx(), lsideWidthCap())) {
            localStorage.setItem(LSIDE_W_KEY, String(w));
            void window.nexusDesktop.setSidebarWidths({ left: w }).catch(() => {});
          }
        } catch { /* storage unavailable */ }
        applyLsideWidth(); // re-clamp to the responsive cap
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  }
}

// ── Persisted (desktop.json) initial width for the root sidebars ──
// localStorage paints the first frame synchronously; desktop.json then becomes
// authoritative so the width configured in 设置 › 外观 is what every launch
// starts from. On the first run after this setting was introduced (null), the
// localStorage seed is migrated into desktop.json instead of being lost.
void window.nexusDesktop
  .getSidebarWidthMaxRatio()
  .then((ratio) => {
    sidebarMaxRatio = ratio;
    return window.nexusDesktop.getSidebarWidths();
  })
  .then((w) => {
    const seed = (key: string): number => {
      try {
        const raw = parseInt(localStorage.getItem(key) ?? '', 10);
        if (Number.isFinite(raw) && raw > 0) return clampSidebarWidthPx(raw);
      } catch { /* storage unavailable */ }
      return defaultSidebarWidthPx();
    };
    const patch: { left?: number; right?: number } = {};
    if (w.left === null) {
      patch.left = seed(LSIDE_W_KEY);
    } else {
      const clamped = clampSidebarWidthPx(w.left);
      try { localStorage.setItem(LSIDE_W_KEY, String(clamped)); } catch { /* storage unavailable */ }
      if (clamped !== w.left) patch.left = clamped;
    }
    if (w.right === null) {
      patch.right = seed(RSIDE_W_KEY);
    } else {
      const clamped = clampSidebarWidthPx(w.right);
      try { localStorage.setItem(RSIDE_W_KEY, String(clamped)); } catch { /* storage unavailable */ }
      if (clamped !== w.right) patch.right = clamped;
    }
    if (patch.left !== undefined || patch.right !== undefined) {
      void window.nexusDesktop.setSidebarWidths(patch).catch(() => {});
    }
    applyLsideWidth();
    applyRsideWidth();
  })
  .catch(() => { /* keep the localStorage seed */ });

// Workbench height share: localStorage paints the first frame, desktop.json is
// authoritative so the value picked in 设置 › 外观 survives every launch.
void window.nexusDesktop
  .getWorkbenchShare()
  .then((pct) => {
    const share = clampWorkbenchShare(pct);
    try { localStorage.setItem(WORKBENCH_SHARE_KEY, String(share)); } catch { /* storage unavailable */ }
    applyWorkbenchShare(share);
  })
  .catch(() => { /* keep the localStorage seed */ });

// Inline preview cards dispatch this when the user picks "在侧栏打开".
window.addEventListener('nexus:open-preview-sidebar', (e) => {
  const path = (e as CustomEvent<{ path?: string }>).detail?.path;
  if (path) void openPreviewPath(path);
});

// Sync the visibility-dependent subsystems (browser WebContentsViews + the
// FileBrowser idle timer) with the right sidebar's collapsed state. Called
// from the collapse toggle and the responsive auto-collapse.
function syncRsideVisibilityForCollapse(): void {
  const collapsed = rightSidebarEl.classList.contains('collapsed');
  const panel = rsideTabs?.get() ?? 'info';
  fileBrowserHandle?.setIdleArmed(!collapsed && panel === 'files');
  browserTabs?.setPanelVisible(!collapsed && panel === 'browser');
  browserTabs?.syncBounds();
}

// Width-triggered auto-collapse keeps the chat column usable on smaller
// windows without overwriting the user's saved preference. Manual toggles
// clear the auto flag, so widening the window never fights a deliberate choice.
const RIGHT_AUTO_COLLAPSE_BP = 1240;
const LEFT_AUTO_COLLAPSE_BP = 1040;
let rightSidebarAutoCollapsed = false;
let leftSidebarAutoCollapsed = false;

function syncResponsiveCollapse(): void {
  const w = window.innerWidth;
  if (w < RIGHT_AUTO_COLLAPSE_BP && !rightSidebarEl.classList.contains('collapsed')) {
    rightSidebarEl.classList.add('collapsed');
    rightSidebarAutoCollapsed = true;
    rightSidebarEl.classList.add('collapsing'); // PR2 E1: 300ms auto-collapse
  } else if (w >= RIGHT_AUTO_COLLAPSE_BP && rightSidebarAutoCollapsed) {
    rightSidebarEl.classList.remove('collapsed');
    rightSidebarAutoCollapsed = false;
    rightSidebarEl.classList.add('collapsing');
  }
  if (rightSidebarEl.classList.contains('collapsing')) {
    window.setTimeout(() => rightSidebarEl.classList.remove('collapsing'), 320);
  }
  if (w < LEFT_AUTO_COLLAPSE_BP && !sidebarEl.classList.contains('collapsed')) {
    sidebarEl.classList.add('collapsed');
    leftSidebarAutoCollapsed = true;
  } else if (w >= LEFT_AUTO_COLLAPSE_BP && leftSidebarAutoCollapsed) {
    sidebarEl.classList.remove('collapsed');
    leftSidebarAutoCollapsed = false;
  }
  // PR2: the browser panel's main-side views + the FileBrowser idle timer
  // follow the right-sidebar collapsed state.
  syncRsideVisibilityForCollapse();
  syncCollapseHints();
}

let responsiveTimer: ReturnType<typeof setTimeout> | null = null;
window.addEventListener('resize', () => {
  if (responsiveTimer) clearTimeout(responsiveTimer);
  responsiveTimer = setTimeout(syncResponsiveCollapse, 140);
});
syncResponsiveCollapse();

// Hint = what a click does next: "unfold" while folded, "fold" while open.
function syncCollapseHints(): void {
  const leftCollapsed = sidebarEl.classList.contains('collapsed');
  const rightCollapsed = rightSidebarEl.classList.contains('collapsed');
  const leftHint = t(leftCollapsed ? 'expandSidebar' : 'collapseSidebar');
  const rightHint = t(rightCollapsed ? 'expandSidebar' : 'collapseSidebar');
  collapseBtn.title = leftHint;
  collapseBtn.setAttribute('aria-label', leftHint);
  collapseBtn.setAttribute('aria-expanded', String(!leftCollapsed));
  rightCollapseBtn.title = rightHint;
  rightCollapseBtn.setAttribute('aria-label', rightHint);
  rightCollapseBtn.setAttribute('aria-expanded', String(!rightCollapsed));
}
syncCollapseHints();
onI18nApplied(syncCollapseHints);
pagerPrevEl.addEventListener('click', () => {
  if (sessionPage <= 0) return;
  sessionPage--;
  void refreshSessions();
});
pagerNextEl.addEventListener('click', () => {
  if (sessionPage >= Math.ceil(sessionTotal / SESSION_PAGE_SIZE) - 1) return;
  sessionPage++;
  void refreshSessions();
});
sendBtn.addEventListener('click', () => void sendMessage());
stopBtn.addEventListener('click', () => requestStop());
freezeBtn.addEventListener('click', () => setFrozen(!frozen));

// Ctrl+. toggles the viewport freeze (Ctrl+Space is taken by IMEs, so avoid
// it). Works across the whole session — while streaming or idle, and the lock
// survives new messages/turns until toggled off or the session is switched.
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.key === '.') {
    e.preventDefault();
    if (currentSessionId) setFrozen(!frozen);
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && busy && !stopRequested) requestStop();
});

// ---------- @ mentions (T1-2) ----------
// Created before the composer keydown handlers so its consumed keys (arrows /
// Enter / Tab / Escape) never reach Enter-to-send or Escape-to-stop. Labels are
// getters so a runtime language switch updates the panel without a rebuild.
const atMention = new AtMentionController({
  input: inputEl,
  panel: atMentionPanel,
  getCwd: () => rsideCwd.title || '',
  listDirectory: async (root, path) => {
    const res = await window.nexusDesktop.listDirectory(root, path);
    return { ok: res.ok, entries: res.entries ?? [], error: res.error };
  },
  listProjectRules: async (cwd) => {
    const res = await window.nexusDesktop.listProjectRules(cwd);
    return { ok: res.ok, files: res.files ?? [], error: res.error };
  },
  // All three candidate kinds use the existing attachments bridge; the core
  // reads full file text from the `@path` line composed in sendMessage().
  onPick: (paths) => { void attachFiles(paths); },
  onFolderOverflow: (cap) => showToast(t('atMentionFolderOverflow', { n: cap }), 'warning', 5000),
  onError: (msg) => showToast(msg, 'error'),
  labels: {
    get file() { return t('atMentionFile'); },
    get directory() { return t('atMentionDirectory'); },
    get rule() { return t('atMentionRule'); },
    get invalidPath() { return t('atMentionInvalidPath'); },
    get genericError() { return t('atMentionGenericError'); },
  },
});

// ---------- slash command autocomplete ----------
// Also created before the composer keydown handlers so ↑↓/Enter/Tab/Esc are
// consumed before Enter-to-send / Escape-to-stop. Labels are getters so a
// runtime language switch updates an open panel via applyLanguage().
const slashMenu = new SlashMenuController({
  input: inputEl,
  panel: slashMenuPanel,
  commands: SLASH_COMMANDS,
  labels: {
    get panelAria() { return t('slashMenuPanelAria'); },
    get hint() { return t('slashMenuHint'); },
    categories: {
      get session() { return t('slashCategorySession'); },
      get model() { return t('slashCategoryModel'); },
      get tools() { return t('slashCategoryTools'); },
      get tasks() { return t('slashCategoryTasks'); },
      get other() { return t('slashCategoryOther'); },
    },
    desc: (descKey) => t(descKey),
  },
});
onI18nApplied(() => slashMenu.applyLanguage());

// `/spec` + `/base` are offered only while core config `orchestration.enabled`
// is on — the same gate the core registry uses for /manual and dispatch. The
// config Web UI owns the switch, so refresh on boot and after it closes.
async function refreshOrchestrationSlashCommands(): Promise<void> {
  let enabled = false;
  try {
    enabled = await window.nexusDesktop.getOrchestrationEnabled();
  } catch {
    enabled = false;
  }
  slashMenu.setCommands(slashCommandsFor(enabled));
}

// ---------- voice input picker ----------
// Read-only view of the configured STT provider: the panel never switches it.
// One click starts recording; trailing silence auto-transcribes and inserts the
// text at the caret (no confirm dialog, never auto-sent). transcribeVoice() may
// fall back to another stt provider, but the transcript is shown in the composer
// for the user to proofread before sending.
function activeSpeechLabel(): string {
  const sp = activeSpeechProvider();
  if (!sp) return svConfig.activeSpeech || '';
  return sp.model ? `${sp.name} / ${sp.model}` : sp.name;
}

voiceInput = new VoiceInputController({
  button: $('#btn-voice') as HTMLButtonElement,
  clearButton: $('#btn-voice-clear') as HTMLButtonElement,
  popover: $('#voice-popover') as HTMLElement,
  input: inputEl,
  statusEl: inputStatus,
  transcribe: (wav) => window.nexusDesktop.voiceTranscribe(wav),
  getProviderLabel: activeSpeechLabel,
  onError: (msg) => showToast(msg, 'error'),
  onNotice: (msg) => showToast(msg, 'warning'),
  onAfterFill: () => {
    autoGrowInput();
    updateSendButtonVisibility();
    updateRollbackButtonVisibility();
    saveDraft();
  },
});
onI18nApplied(() => voiceInput?.applyLanguage());
syncVoiceAvailability(); // reflect the config already loaded during init

inputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    if (atMention.isOpen()) return; // menu owns Enter while visible (AC-7)
    if (slashMenu.isOpen()) return; // slash menu owns Enter while visible
    if (voiceInput?.isOpen()) return; // voice picker owns the composer while open
    e.preventDefault();
    void sendMessage();
  }
});

// Alt+V (matches coder-core): paste the system clipboard image as an attachment.
// A keyboard shortcut — NOT a DOM paste event — so it needs its own keydown hook.
let lastImagePasteAt = 0;
const IMAGE_PASTE_DEBOUNCE_MS = 1500;

inputEl.addEventListener('keydown', (e) => {
  if (e.key.toLowerCase() !== 'v' || !e.altKey || e.ctrlKey || e.shiftKey) return;
  e.preventDefault();
  const now = Date.now();
  if (now - lastImagePasteAt < IMAGE_PASTE_DEBOUNCE_MS) return;
  lastImagePasteAt = now;
  void window.nexusDesktop
    .pasteImage()
    .then((result) => {
      if (result) {
        void attachFiles([result.path]);
        showToast(t('clipboardImageAdded'));
      } else {
        showToast(t('clipboardImageMissing'));
      }
    })
    .catch(() => {});
});

// ---------- session search (E3) ----------
let searchTimer: ReturnType<typeof setTimeout> | null = null;
searchEl.addEventListener('input', () => {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchQuery = searchEl.value.trim();
    sessionPage = 0;
    void refreshSessions();
  }, 250);
});
searchEl.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    searchEl.value = '';
    searchQuery = '';
    sessionPage = 0;
    void refreshSessions();
  }
});

// ---------- input draft persistence (E1) ----------
const draftKey = (id: string): string => `nexus.draft.${id}`;
function saveDraft(): void {
  try {
    if (currentSessionId) localStorage.setItem(draftKey(currentSessionId), inputEl.value);
  } catch {}
}
function loadDraft(id: string): void {
  voiceInput?.hideClear(); // a different session must not undo into this one
  try {
    const d = localStorage.getItem(draftKey(id));
    inputEl.value = d ?? '';
    autoGrowInput();
  } catch {}
}
function clearDraft(id: string): void {
  try {
    localStorage.removeItem(draftKey(id));
  } catch {}
}
/** Prepend rescued text (worker restart / tab close) to a session's draft. */
function appendDraftText(id: string, text: string): void {
  if (!id || !text) return;
  try {
    const existing = localStorage.getItem(draftKey(id)) ?? '';
    localStorage.setItem(draftKey(id), existing ? `${text}\n\n${existing}` : text);
  } catch {}
}
let draftTimer: ReturnType<typeof setTimeout> | null = null;
inputEl.addEventListener('input', () => {
  autoGrowInput();
  updateSendButtonVisibility();
  updateRollbackButtonVisibility();
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraft, 400);
});
window.addEventListener('resize', autoGrowInput);

// Arm (or disarm) the destructive path for the NEXT send: the button does not
// roll back by itself, it marks the message being composed so sending it mid-turn
// also discards the interrupted attempt. Confirming the first time because it
// deletes work; cancelling needs no confirmation.
rollbackBtn.addEventListener('click', async () => {
  if (!intentRollbackEnabled || !running) return;
  if (rollbackArmed) {
    rollbackArmed = false;
    updateRollbackButtonVisibility();
    return;
  }
  const ok = await confirmDialog(t('rollbackAsk'));
  if (!ok) return;
  rollbackArmed = true;
  updateSendButtonVisibility();
  updateRollbackButtonVisibility();
  addSystem(t('rollbackArmed'));
});

// ---------- drag & drop / paste attachments (E3) ----------
const dropZone = $('#input-area');
['dragover', 'dragenter'].forEach((ev) => {
  dropZone.addEventListener(ev, (e) => {
    e.preventDefault();
    dropZone.classList.add('drag-over');
  });
});
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropZone.classList.remove('drag-over');
  // A row dragged from the in-app file browser carries its absolute path.
  const internal = e.dataTransfer?.getData?.(FILE_DRAG_MIME);
  if (internal) {
    void attachFiles([internal]);
    return;
  }
  const files = Array.from(e.dataTransfer?.files ?? []);
  const paths = files.map((f) => window.nexusDesktop.getPathForFile(f)).filter(Boolean);
  if (paths.length > 0) void attachFiles(paths);
});
inputEl.addEventListener('paste', (e) => {
  const files = Array.from(e.clipboardData?.files ?? []);
  if (files.length > 0) {
    e.preventDefault();
    const paths = files.map((f) => window.nexusDesktop.getPathForFile(f)).filter(Boolean);
    if (paths.length > 0) void attachFiles(paths);
    return;
  }
  // Native clipboard image (e.g. screenshots via Win+Shift+S) isn't exposed as
  // clipboardData.files, so poll the clipboard via the main process. Matches
  // coder-core's ALT+V behavior. No preventDefault: an image-only clipboard has
  // no text to insert anyway, and a text paste must keep its default flow.
  const types = Array.from(e.clipboardData?.types ?? []);
  const looksLikeImage = types.length === 0 || types.some((t) => t.startsWith('image/'));
  if (looksLikeImage) {
    void window.nexusDesktop
      .pasteImage()
      .then((result) => {
        if (result) void attachFiles([result.path]);
      })
      .catch(() => {});
  }
});

// ---------- Linux-style clipboard affordances (toggleable) ----------
// History: a finished selection copies immediately (Linux "primary selection"
// feel), and Ctrl/Cmd+C + middle-click are explicit fallbacks. Only the
// transcript is observed, so editing the composer keeps its native shortcuts.
// Composer: right-click behaves like Ctrl+V. It replays the native paste
// command (not a direct clipboard read), so the paste handler above still
// attaches clipboard images/files exactly as Ctrl+V does. The `+` attach
// picker and the `◈` RAG picker are separate buttons outside the textarea and
// are not affected.
let historySelectionCopy: ReturnType<typeof installHistorySelectionCopy> | null = null;
let rightClickPaste: ReturnType<typeof installRightClickPaste> | null = null;

/** Install or remove the affordances live (Settings toggle, no reload). */
function applyLinuxClipboard(enabled: boolean): void {
  if (enabled) {
    if (!historySelectionCopy) {
      historySelectionCopy = installHistorySelectionCopy({
        root: messagesEl,
        writeText: (text) => window.nexusDesktop.writeClipboard(text),
        onCopied: (_text, source) => {
          if (source !== 'selection') showToast(t('selectionCopied'), 'success', 900);
        },
      });
    }
    if (!rightClickPaste) {
      rightClickPaste = installRightClickPaste({
        input: inputEl,
        paste: () => window.nexusDesktop.pasteClipboard(),
      });
    }
    return;
  }
  historySelectionCopy?.dispose();
  historySelectionCopy = null;
  rightClickPaste?.dispose();
  rightClickPaste = null;
}

// Opt-out persisted in ~/.nexus/desktop.json; default ON. Resolve before
// installing so an explicit "off" is honoured from the very first interaction.
void window.nexusDesktop
  .getLinuxClipboard()
  .then((enabled) => applyLinuxClipboard(enabled !== false))
  .catch(() => applyLinuxClipboard(true));

// ---------- wire events ----------
window.nexusDesktop.onEvent((event) => {
  handleEvent(event);
  notifySidebarSubscribers(event);
});
window.nexusDesktop.onEvents((events) => {
  for (const e of events) {
    handleEvent(e);
    notifySidebarSubscribers(e);
  }
});
window.nexusDesktop.onPermission(showPermission);
window.nexusDesktop.onLog((log) => {
  if (log.level === 'error') inputStatus.textContent = `⚠️ ${errText(log.message)}`;
});

// Right-side "Resources" panel: surface the live memory/CPU readout pushed by
// the main-process watchdog. Subscribe to the stream for continuous updates and
// pull once now so the panel has a value immediately (no 5s sampling lag).
// These must run after loadLanguage() so the first render uses the correct lang.
async function initResourcePanel(): Promise<void> {
  window.nexusDesktop.onResourceState((s) => renderResourcePanel(s as ResourceStateInfo));
  try {
    const s = await window.nexusDesktop.getResourceState();
    renderResourcePanel(s);
  } catch {}
  // Pull initial rate-limit state so the sidebar doesn't show "—" until the
  // first LLM call reports (onRateLimitUpdate event only fires after a call;
  // the main-process tick now re-seeds the pool with live 0-usage statuses,
  // so this pull is just the pre-tick fallback).
  try {
    const rl = await window.nexusDesktop.getRateLimitStatus();
    const primary = pickActiveRatePool(rl.providers as RateLimitPool[]);
    if (primary) renderRateLimit(primary);
  } catch {}
}

// Cross-session rate-limit status: push-based refresh when any worker reports
// (and on the main process's periodic tick, which keeps the pool decaying
// between calls instead of freezing at the last call's count).
window.nexusDesktop.onRateLimitUpdate((data) => {
  const primary = pickActiveRatePool(data.providers as RateLimitPool[]);
  if (!primary) return;
  // Use aggregated data to re-render the sidebar rate-limit indicator.
  renderRateLimit(primary);
  // M9: the queue cleared (cumulative wait reset to 0 after a success) — let
  // the next burst's 60s crossing fire the hint toast again.
  if ((primary.queuedMs ?? 0) === 0) rateQueuedLastMs = 0;
});

// ── Toolbar language selector ───────────────────────────────────────────────
// A quick switcher beside the theme/provider controls so the user does not have
// to open the settings window for a one-off language change. It writes the same
// ~/.nexus/config.json `language` field the settings UI uses, then re-runs the
// exact same repaint path as a settings-window language change.

/** Mirror the running UI language into the toolbar selector. */
function syncLanguageSelect(): void {
  const sel = document.getElementById('language-select') as HTMLSelectElement | null;
  if (sel) sel.value = getUiLang();
}

/** Persist a toolbar language choice and repaint the whole UI. */
async function changeLanguage(next: string): Promise<void> {
  const lang = next === 'en' ? 'en' : 'zh-CN';
  const res = await window.nexusDesktop.setLanguage(lang);
  if (!res?.ok) {
    syncLanguageSelect(); // revert the selector to the still-active language
    return;
  }
  await window.nexusDesktop.reloadConfig();
  await loadLanguage(); // re-read config from disk + applyI18n()
  syncLanguageSelect();
  notifyLanguageChanged();
  renderSidebarTabs();
  await refreshSidebarSession();
}

document.getElementById('language-select')?.addEventListener('change', (e) => {
  void changeLanguage((e.target as HTMLSelectElement).value);
});

// (language, providers, MCP, ...). Reload the core config so the long-lived
// in-memory copy matches disk, then re-apply i18n / sidebar state.
window.nexusDesktop.onConfigWindowClosed(async () => {
  await window.nexusDesktop.reloadConfig();
  await refreshIntentToggles();
  await refreshOrchestrationSlashCommands();
  // The config web UI owns `includeAcpSessions`; the main-process list read
  // picks the new value up on its next call, so repaint the sidebar here.
  void refreshSessions(currentSessionId).catch(() => {});
  await loadLanguage();
  syncLanguageSelect();
  // Re-paint any open sidebar panels (Sub-Agents / Side Chat) when the config
  // window changed the UI language.
  notifyLanguageChanged();
  renderSidebarTabs();
  await refreshSidebarSession();
  const provs = await window.nexusDesktop.getProviders();
  providers = provs;
  refreshProviderSelect();
  modelsCache.clear();
  refreshModelSelect();
});

// The core worker restarted (crash recovery or a core-overlay upgrade): the
// global worker AND every per-tab worker were replaced, so every renderer-side
// turn/busy holder now points at a process that no longer exists. Rebuild the
// view from disk and keep the tab the user was looking at.
window.nexusDesktop.onWorkerRestarted(async () => {
  // Stale holders made the restored tab paint "running" forever (Stop reachable,
  // send disabled) even though no turn was alive — the "still frozen" symptom
  // after an upgrade restart.
  const keepId = currentSessionId && tabs.has(currentSessionId) ? currentSessionId : '';
  tabTurnLive.clear();
  fanoutBatches.clear();
  outbox.resetScheduler();
  activeTurnLive = false;
  stopRequested = false;
  // Queued follow-ups belonged to dead turns. Hand each session's text back to
  // that session's draft instead of auto-sending it (the core may have already
  // consumed one) or letting it leak into whichever tab is focused now.
  const rescuedSessions = outbox.sessionIdsWithPending();
  for (const sid of rescuedSessions) {
    const leftover = outbox.takeAll(sid);
    if (!leftover) continue;
    appendDraftText(sid, leftover);
    if (sid === currentSessionId) {
      const draft = inputEl.value.trim();
      inputEl.value = draft ? `${leftover}\n\n${draft}` : leftover;
    }
  }
  if (rescuedSessions.includes(currentSessionId)) {
    voiceInput?.hideClear();
    autoGrowInput();
  }
  syncSchedulerMirrors();
  if (keepId && tabs.has(keepId)) {
    await switchTab(keepId);
  } else {
    currentSessionId = '';
    notifyActiveSessionChanged('');
    msgItems = [];
    setBusy(false);
    await startOrResumeLatestSession();
  }
  // Announce AFTER the restore: switchTab()/resetViewState() clears the pane,
  // so a notice added before it was immediately wiped.
  addSystem(t('workerRestarted'));
  await refreshSessions();
  await refreshSidebarSession();
});

// Per-session tab events: route to the focused tab's transcript, or just the
// busy badge for background tabs (they keep streaming in their own worker).
window.nexusDesktop.onTabEvent((payload) => applyTabEvent(payload.sessionId, payload.event));
window.nexusDesktop.onTabEvents((payloads) => {
  for (const p of payloads) applyTabEvent(p.sessionId, p.event);
});
// Main-side tab registry changed (open/close/exit): mirror it in the tab bar.
window.nexusDesktop.onTabsChanged((open) => {
  const keep = new Set(open.map((t) => t.sessionId));
  // Keep optimistic chips that are still opening: main's snapshot can race an
  // in-flight openSession and would otherwise make the pending chip blink out.
  for (const sid of [...tabs.keys()]) {
    if (!keep.has(sid) && !openingSessions.has(sid)) tabs.delete(sid);
  }
  for (const t of open) if (t.sessionId) tabs.set(t.sessionId, t);
  renderTabBar();
});

// ---------- boot ----------
(async function boot(): Promise<void> {
  try {
    hydrateIcons();
    loadTheme();
    initFx();
    void initReduceEffects();
    addSkipLink();
    initTaskStatusCardTooltips();
    await loadLanguage();
    syncLanguageSelect();
    showOnboarding();
    // Kick off the sidebar list first: nexus:listSessions is served straight
    // from the DB by the main process, so it renders without waiting on the
    // worker's earlyInit gate that blocks getStatus()/getProviders() below —
    // the list no longer queues behind boot's serial awaits (and behind the
    // per-tab restore that follows).
    void refreshSessions().catch(() => {});
    void window.nexusDesktop.getInputRows().then((r) => applyInputRows(r)).catch(() => {});
    void refreshIntentToggles();
    void refreshOrchestrationSlashCommands();
    status = await window.nexusDesktop.getStatus();
    providers = await window.nexusDesktop.getProviders();
    if (providers.length === 0) {
      addSystem(t('noProviderConfigured'));
      void openSettings();
    }
    refreshProviderSelect();
    refreshModelSelect();
    bindWorkbench();
    bindScrollBottom();
    bindExternalLinks();
    void refreshActiveRole().catch(() => {});
    cwdLabel.textContent = status.cwd || t('noProject');
    cwdLabel.title = status.cwd;
    const shouldRestore = await window.nexusDesktop.getRestoreSessionOnLaunch();
    if (shouldRestore) {
      const savedTabs = await window.nexusDesktop.getLastOpenTabs();
      if (savedTabs.length > 0) {
        for (let i = 0; i < savedTabs.length; i++) {
          await openTab(savedTabs[i]).catch(() => {});
        }
        const lastSid = savedTabs[savedTabs.length - 1];
        if (lastSid && tabs.has(lastSid)) await switchTab(lastSid);
        // Each restored tab carries its own bind in session.metadata.permissionMode.
        // Main's applySessionBinding already replays it onto the fresh worker, and
        // the active tab's refreshPermMode ran inside switchTab. Re-run for every
        // tab as a cheap, idempotent fallback so a worker that missed the replay
        // still converges to its bound mode (unbound tabs keep the global default).
        for (const sid of savedTabs) {
          if (tabs.has(sid)) await refreshPermMode(sid).catch(() => {});
        }
      }
    }
    // When no session/tab was restored or created (restore off, or on with no
    // saved tabs), show the blank-slate hint — never auto-create a session here.
    if (!currentSessionId || tabs.size === 0) showChatEmpty();
    // When shouldRestore is false, stay on blank slate — no session created.
    await refreshSessions();
    await refreshSidebarSession();
    // Seed the picker from the worker's authoritative mode even on a blank slate
    // (no tab restored): an unbound view simply reflects the global default.
    await refreshPermMode(currentSessionId || '');
    await syncOpenTabs();
    // Register workbench sections in display order: automation + roles first,
    // then background jobs / sub-agents / artifacts. Side chat moved to the
    // right 侧边对话 panel in PR2 (mountSideChatPage into #sidechat-panel, see
    // the PR2 block above) — the left workbench keeps session-scoped pages.
    // The registry stays the extension surface.
    sidebarRegistry.register({
      id: AutomationPage.id,
      title: AutomationPage.title,
      titleKey: AutomationPage.titleKey,
      icon: AutomationPage.icon,
      mount: (container, ctx) => mountAutomationPage(container, ctx, {
        // Default a new automation to the active session's project directory.
        getCurrentCwd: () => rsideCwd.title || '',
      }),
    });
    sidebarRegistry.register({
      id: AgentsPage.id,
      title: AgentsPage.title,
      titleKey: AgentsPage.titleKey,
      icon: AgentsPage.icon,
      mount: (container, ctx) => mountAgentsPage(container, ctx, makeAgentsPageOptions()),
    });
    sidebarRegistry.register({
      id: JobsPage.id,
      title: JobsPage.title,
      titleKey: JobsPage.titleKey,
      icon: JobsPage.icon,
      mount: mountJobsPage,
    });
    sidebarRegistry.register({
      id: SubAgentsPage.id,
      title: SubAgentsPage.title,
      titleKey: SubAgentsPage.titleKey,
      icon: SubAgentsPage.icon,
      mount: mountSubAgentsPage,
    });
    sidebarRegistry.register({
      id: ArtifactsPage.id,
      title: ArtifactsPage.title,
      titleKey: ArtifactsPage.titleKey,
      icon: ArtifactsPage.icon,
      mount: (container, ctx) => mountArtifactsPage(container, ctx, {
        // "Open session" focuses an existing tab or opens the source session.
        openSession: (sessionId) => { void openTab(sessionId); },
      }),
    });
    renderSidebarTabs();
    // Right-panel file browser: mounted once for the app lifetime; it handles
    // its own lazy tree, extension/hidden filters, session re-binding and the
    // task/idle auto-collapse rules. Container never needs re-mounting.
    const fileBrowserEl = $('#file-browser');
    const panelIdleMs = await window.nexusDesktop.getPanelIdleMs().catch(() => SIDEBAR_AUTO_HIDE_DEFAULT_MS);
    SIDEBAR_AUTO_HIDE_MS = panelIdleMs;
    if (fileBrowserEl) fileBrowserHandle = mountFileBrowser(fileBrowserEl, makeFileBrowserContext(), { idleMs: panelIdleMs });
    // PR2: the idle countdown runs only while the 文件 panel is actually on
    // screen — sync the armed state with the current rside tab + collapse.
    fileBrowserHandle?.setIdleArmed(rsideTabs ? rsideTabs.is('files') && !rightSidebarEl.classList.contains('collapsed') : true);
    // Idle auto-hide (configurable, default 10s): any interaction inside the
    // open page or on the tab strip — pointer activity, scrolling, typing —
    // resets the close timer so the panel only collapses back to the icon
    // strip once it goes quiet.
    sidebarPageEl.addEventListener('pointerdown', resetSidebarAutoHide, true);
    sidebarPageEl.addEventListener('pointermove', resetSidebarAutoHide, true);
    sidebarPageEl.addEventListener('wheel', resetSidebarAutoHide, { passive: true });
    sidebarPageEl.addEventListener('keydown', resetSidebarAutoHide, true);
    sidebarTabsEl.addEventListener('pointerdown', resetSidebarAutoHide);
    await initResourcePanel();
    // Open the resumed session in its own tab so it runs in a per-session worker.
    if (currentSessionId && !tabs.has(currentSessionId)) await openTab(currentSessionId);
    renderTabBar();
    // Periodic blacklist probe: test one stale blacklisted model per day.
    scheduleBlacklistProbe();
    // Periodic housekeeping: recycle finished runs by TTL and force-cancel
    // runs that hung silently, even when the Sub-Agents panel is closed.
    setInterval(() => {
      pruneSubAgentRuns();
      sweepStuckSubAgentRuns();
    }, 60_000);
  } catch (err) {
    addSystem(`${t('startFailed')}${errText(err)}`);
  }
})();
