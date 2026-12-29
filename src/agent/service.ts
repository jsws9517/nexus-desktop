/**
 * Headless bridge around the nexus CLI Agent.
 *
 * The desktop worker's core service. Extracted from the former
 * src/agent-service.ts monolith into src/agent/: shared types (types.ts),
 * auto-naming topics (topic.ts) and config redaction (config-read.ts) live in
 * their own modules here; this file keeps the AgentService class, which shares
 * one `agent`/session state and would only decompose further into per-concern
 * mixins. src/agent-service.ts is now a thin re-export facade so importers
 * (agent-worker, main, worker-host, tests) stay unchanged.
 */

import { isWorkerPrompt, KEY_MASK, PROVIDER_CATEGORIES, stripProtocolXml } from '../shared/constants.js';
import {
  classifyToolFailure,
  JobWatcher,
  buildWakePrompt,
  createProvider,
  createEmbeddingProvider,
  resolveBypassArg,
  applyPermissionMode,
  formatPermissionStatus,
  bypassSuccessMessage,
  BYPASS_USAGE,
  BYPASS_HELP_LINES,
  permissionStatusText,
  dispatchJobNotification,
  snapshotFromConfig,
} from 'nexus-coder/dist/src/desktop-api.js';
import { refreshLang } from 'nexus-coder/dist/src/i18n/index.js';
// Desktop-only voice input: reuse core's exported STT implementation without
// going through a core RPC (and without importing it into the main process).
import { transcribeAudio } from 'nexus-coder/dist/src/stt/index.js';
import { GLOBAL_SCOPE, preAuthorizeRoot } from 'nexus-coder/dist/src/security/path-authorizer.js';
import { resolveTempCaptureGrants } from './temp-image-auth.js';
import { preAuthorizeMediaCapturePaths } from './media-capture-exempt.js';
import { dataRoot, paths } from 'nexus-coder/dist/src/config/paths.js';
import { applyRuntimeTimeouts } from 'nexus-coder/dist/src/llm/timeout-config.js';
import type {
  Agent,
  JobWakePolicy,
  WakeTurnRequest,
  WakeKind,
  JobManager,
  JobNotificationResult,
  EmbeddingProvider,
  Config,
  ProviderConfig,
  Session,
} from 'nexus-coder/dist/src/desktop-api.js';
import type { StoredRow } from '../session-db.js';
import { deleteAllSessionMessages, getLastUserMessageId, setSessionBinding, updateTaskGraphProjectName } from '../session-db.js';
import { appendSlashLog, readSlashLog, slashLogPath } from '../slash-log.js';
import type { SlashLogEntry } from '../slash-log.js';
import { cleanupSessionCaches, registerCacheFile, toolResultSpillDir } from '../main/cache-cleanup.js';
import { homedir } from 'node:os';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import {
  INTERNAL_TOOLS,
  ALL_TOOL_DEFS,
  BUILTIN_TOOL_ALIASES,
  callBuiltinTool,
  mergeCoreAgentTools,
  selectTools,
  ESSENTIAL_TOOLS,
  skillHostFromAgent,
  skillToolNames,
  ToolRefreshQueue,
  AUTOMATION_OFFICE_PINS,
  OFFICE_AUTHORING_PINS,
  hasDocAuthoringIntent,
  parseSubagentFailureKind,
  subagentFailureKey,
  formatSubagentSteer,
} from '../tools/index.js';
import { applyRouting } from '../tools/routing.js';
import { aliasFamilyOf } from '../tools/tool-relevance.js';
import {
  scanCustomAgents,
  userAgentsDir,
  roleAllowsTool,
  injectAgentRoleBlock,
  stripAgentRoleBlock,
  type CustomAgent,
} from '../tools/custom-agents.js';
import { shouldHideVaultTools, inputNamesVaultTool, VAULT_TOOLS } from '../tools/attachment-rag.js';
import type { ToolDef, ToolResult, AttachmentSearchRequest } from '../tools/types.js';
import { loadConstitutionBundle, CONSTITUTION_MARKER, loadGlobalRules, ensureGlobalRules, GLOBAL_RULES_MARKER } from '../tools/agents.js';
import {
  readModelCapabilities,
  getModelCapability,
  shouldInjectVisionHint,
  buildVisionHint,
  VISION_HINT_MARKER,
  resolveContextLimit,
} from '../model-capabilities.js';
import { MEMORY_WRITE_TOOLS } from '../main/memory-kg.js';
import { GIT_WRITE_TOOLS } from '../main/git-internal.js';
import { logger } from '../shared/logger.js';
import type { AgentEvent, PermissionRequest, ProviderInfo, RateLimitStatus } from './types.js';
import { RateLimiter, inferProviderFamily } from './rate-limiter.js';
import {
  resolveSpendPolicy,
  resolveIdleThinking,
  SPEND_MODE_LABEL,
  describeSpendPolicy,
  type SpendMode,
  type SpendPolicy,
} from '../shared/spend-policy.js';
import {
  resolveRunPolicy as resolveRunBudgetPolicy,
  describeRunPolicy,
  DEFAULT_RUN_CONTINUITY,
  RUN_POLICY_LIMITS,
  DEFAULT_STALL_WARN_MS,
  LLM_STALL_REMIND_MS,
  STALL_AUTO_RETRY_CAP,
  type RunBudgetPolicy,
  type RunContinuitySettings,
  type RunOrigin,
  type RunStopKind,
} from '../shared/run-policy.js';
import {
  RecoveryController,
  GUARD_LINE,
  GUARD_STEER,
  buildResumePrompt,
  guardStopKind,
  type GuardKind,
} from './recovery-policy.js';
import { writeRunState, readRunState, clearRunState, RUN_STATE_TTL_MS } from './run-state.js';
import {
  readSpendModeState,
  resolveSpendMode,
  hostOf,
  suggestForHost,
  writeProviderMode,
  readRunContinuitySection,
  writeRunContinuity,
} from './spend-mode-store.js';
import {
  readPermissionTimeoutMs,
  readRunContinuity,
  readSpendModeOverride,
  readIdleThinkingOverride,
} from './desktop-config.js';
import type { SubTask } from './types.js';
import { extractTopic } from './topic.js';
import { planFanoutClauses, shouldUseFanout } from './fanout.js';
import {
  EMPTY_USAGE,
  TurnMonitor,
  type ThinkingStall,
  type TurnUsage,
} from './turn-monitor.js';
import { RepetitionMonitor } from './repetition-monitor.js';
import { ProgressLedger, type LedgerSignal, type Outcome, type ToolOutcome, hashText } from './progress-ledger.js';
import { CorrectionController, type CorrectionAction, type ToolPolicy } from './correction-controller.js';
import {
  SecuritySentinel,
  pathsIn,
  injectionFeatureHits,
  hitsLookLikeInjection,
  type SentinelDecision,
} from './security-sentinel.js';
import {
  antiCheatChecks,
  claimsCompletion,
  describeAcceptance,
  expectsDenialReport,
  extractMediaArtifactPaths,
  formatContractCorrection,
  parseContract,
  verifyContract,
  type CheatFinding,
  type ContractVerdict,
  type DeliverableContract,
  type ObservedRun,
  type TranscriptEntry,
} from './deliverable-contract.js';
import { loadManifest, manifestExists, type ContractManifest } from './contract-manifest.js';
import { deriveTurnVerdict, summarizeVerdict, type TurnVerdict, type VerdictStatus } from './task-verdict.js';
import { SessionBudget, formatBudgetSteer, type BudgetBreach } from './session-budget.js';
import {
  buildBlockedSteer,
  buildDecisionRequest,
  classifyToolResult,
  describeBlocked,
  type GrantHint,
} from './capability-gate.js';
import { configForTaskKind, loadCorrectionConfig, applySpendScale, type CorrectionConfig } from './correction-config.js';
import { redactConfig } from './config-read.js';
import {
  ingestAttachments as ragIngest,
  removeAttachment as ragRemove,
  clearAttachmentStore as ragClear,
  disposeAttachmentStore as ragDispose,
  hasAttachments as ragHasAttachments,
  withinAutoInjectBudget as ragWithinBudget,
  search as ragSearch,
  searchRanked as ragSearchRanked,
  attachmentIndex as ragIndex,
  attachmentOutline as ragOutline,
  formatOutline as ragFormatOutline,
  chunksByNumber as ragChunks,
  ragCapabilities as ragCaps,
  listAttachments as ragList,
  buildContextBlock as ragContextBlock,
  ATTACH_AUTO_INJECT_TOP_K,
} from './attachment-rag.js';
import type { AttachmentHit, AttachmentIngestResult, AttachmentMeta } from './attachment-rag.js';
let sessionDbPromise: Promise<typeof import('../session-db.js')> | null = null;
function loadSessionDb(): Promise<typeof import('../session-db.js')> {
  return (sessionDbPromise ??= import('../session-db.js'));
}


/** A tool definition surfaced by the MCP hub (MCP tools carry a `server` tag). */
interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: unknown;
  server?: string;
}

/** Structural subset of the core `ClientManager` we patch for MCP proxying. */
interface ClientManagerLike {
  getAllTools(): Promise<McpToolDef[]> | McpToolDef[];
  callTool(name: string, args: unknown): Promise<unknown>;
  builtinTools: Array<{ name: string }>;
}

/**
 * Cap the size of a single tool result before it enters the LLM context and the
 * session store. A bash/python/read command can legitimately return hundreds of
 * KB (the core exec_command tool has no output cap; a 10MB maxBuffer), and one
 * such message — e.g. 511k chars ≈ 128k tokens for CJK content — silently fills
 * the entire context window and re-triggers "Context too large" right after a
 * /clear. Truncating at the source keeps both the live context and the persisted
 * transcript lean, and prompts the model to use targeted tools for details.
 *
 * Media embeddings are left untouched (data: URIs carry binary images). Results
 * whose `content` is not a plain string (structured MCP payloads) pass through.
 */
const MAX_TOOL_RESULT_CHARS = 30_000;
const TOOL_RESULT_HEAD_CHARS = 24_000;
const TOOL_RESULT_TAIL_CHARS = 6_000;
const TOOL_RESULT_TRUNCATED =
  '\n… [output truncated: original %d chars; showing head %d + tail %d. Use targeted tools (grep/head/tail/SQL aggregation) for specific parts] …\n';

/**
 * L3: results above this many chars (~1MB of ASCII) are SPILLED to a temp
 * file instead of the lossy 30K truncation — the model gets the path plus a
 * head/tail preview, so the full output stays recoverable via read_file/grep
 * without re-running (and re-paying for) the tool call. Loose on purpose:
 * normal verbose results (bash logs, big diffs) still truncate at 30K as
 * before; only genuinely huge outputs change shape.
 */
const SPILL_TOOL_RESULT_CHARS = 1_000_000;
/** How much of a spilled result to inline as a preview around the path. */
const SPILL_PREVIEW_HEAD_CHARS = 4_000;
const SPILL_PREVIEW_TAIL_CHARS = 2_000;

/**
 * L3: write a large tool result to a file and return its path.
 * Best-effort: any I/O failure returns null so the caller falls back to the
 * normal 30K truncation — a broken data dir must never break the turn.
 * The dir itself (`~/.nexus/tool-results/`, always sandbox-allowed) and its
 * age-based reaping live in main/cache-cleanup.ts.
 */
export async function spillLargeToolResult(content: string): Promise<string | null> {
  try {
    const dir = toolResultSpillDir();
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${Date.now()}-${randomBytes(4).toString('hex')}.txt`);
    await writeFile(file, content, 'utf8');
    return file;
  } catch {
    return null;
  }
}

/**
 * Tools that leave the machine — spawn a process, open a socket, hand work to
 * another agent. Their outcome earns a log line even on success: a delegation
 * that silently failed looks identical to one that was never attempted, and
 * neither the tool-select nor the acp-init line can tell those apart.
 */
const DELEGATION_TOOLS: ReadonlySet<string> = new Set([
  'acp_route',
  'acp_router',
  'spawn_subagent',
  'spawn_tester',
  'spawn_committer',
  'spawn_skill_fixer',
  'spawn_office',
]);

/** Outcome log lines are truncated; the full text stays in the session transcript. */
const OUTCOME_LOG_CHARS = 240;

/** One-line body for an outcome log: never throws, never spans lines. */
function outcomeLine(res: unknown): string {
  const r = (res ?? {}) as { content?: unknown };
  let text: string;
  if (typeof r.content === 'string') {
    text = r.content;
  } else {
    try {
      text = JSON.stringify(r.content ?? null) ?? String(r.content);
    } catch {
      text = String(r.content);
    }
  }
  return text.slice(0, OUTCOME_LOG_CHARS).replace(/\s+/g, ' ').trim();
}

/**
 * A tool call "worked" if it returned content and did not flag an error. Used
 * to decide whether a tool earned a relevance prior — a tool that failed three
 * times in a row should not be kept alive by the usage-memory term.
 */
function isSuccessfulResult(res: unknown): boolean {
  if (!res || typeof res !== 'object') return false;
  const r = res as { content?: unknown; isError?: unknown };
  if (r.isError === true) return false;
  return typeof r.content === 'string' || typeof r.content === 'object';
}

/**
 * Coerce a tool result body to text for the ledger / transcript. Never throws:
 * results can be strings, objects, or undefined.
 */
function stringifyToolContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content === null || content === undefined) return '';
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

/**
 * M8: is this a git timeout (`git-slow`) result?
 *
 * Primary signal: the in-process git engine stamps `gitSlow:true` on its error
 * payload (git-internal.ts). Fallback (loose): a git tool whose error text is
 * the engine's own timeout message. Either way the class is ENVIRONMENT
 * slowness — the command is fine — so it must stay out of the fail_seq storm
 * counter and get a one-time hint instead.
 */
export function isGitSlowResult(name: string, content: string): boolean {
  const isGitTool = name.startsWith('git_') || name.startsWith('git__');
  if (!isGitTool) return false;
  if (content.includes('"gitSlow":true') || content.includes('"gitSlow": true')) return true;
  return /Git command timed out/i.test(content);
}

/**
 * Coarse task-kind classification used to pick correction thresholds.
 * Coding is the default because it has the strongest "progress" definition.
 */
function inferTaskKind(input: string): 'coding' | 'research' | 'ops' | 'chat' {
  const text = input || '';
  if (/(研究|调研|分析|对比|综述|report|research|survey|compare|analy[sz]e)/i.test(text)) {
    return 'research';
  }
  if (/(部署|发布|运维|服务器|k8s|docker|systemd|deploy|release|ops|infra)/i.test(text)) {
    return 'ops';
  }
  if (/(代码|实现|修复|重构|函数|模块|文件|测试|bug|code|implement|fix|refactor|function|module|test)/i.test(text)) {
    return 'coding';
  }
  return 'chat';
}

// --- Per-cycle turn floors (run continuity, Phase 0).
//
// A turn cap is a CHECKPOINT, not the end of the task (docs/agent-turn-budgets.md).
// The floors applied in runTurn come from resolveRunPolicy()
// (src/shared/run-policy.ts): billing tier + autonomy decide the budget, never
// the task-string guess that used to gate the old relaxation. They are still
// floors, never ceilings (Math.max against the configured baseline), and are
// restored in `finally` after every run.
//
// The run wall clock (correction.json session.maxWallClockMs, default 6h)
// remains the hard upper bound; relaxing turns is NOT removing safety nets.
const RELAXABLE_SUBAGENT_ROLES = ['general', 'tester', 'committer', 'skill-fixer', 'office', 'tdd'];

/**
 * Best-effort read of the desktop.json `spendMode.relax` override.
 *
 * The mtime-cached reader (desktop-config.ts) never throws by contract, but
 * this wrapper guards against a future change breaking runTurn / /billing
 * paths. Returns `{}` when the file is missing / the section is absent /
 * malformed — the spend-policy defaults then apply.
 */
function safeReadSpendOverride(): { relax?: import('../shared/spend-policy.js').SpendModeOverride } {
  try {
    return readSpendModeOverride();
  } catch {
    return {};
  }
}

/** Return shape of the desktop completion gate (subset of core's TurnEndVerdict). */
interface CompletionGateVerdict {
  verdict: 'continue';
  reason: string;
  steer?: string;
  gate?: string;
}

/**
 * Stable key for a tool request, used to hand the sentinel verdict captured on
 * `tool_call_start` to the core `preToolUse` hook without evaluating twice.
 * Identical calls in one batch intentionally share a key (and a verdict).
 */
function sentinelDecisionKey(tool: string, args: Record<string, unknown>): string {
  let body: string;
  try {
    body = JSON.stringify(args ?? {});
  } catch {
    body = String(args);
  }
  return `${tool}::${body}`;
}

/** Read-only tool heuristic for the L2 read-only policy. */
const READ_ONLY_TOOL_RE =
  /(^|_)(read|list|glob|grep|search|status|get|show|view|inspect|outline|diagnostic|hover|diff|stat|health|info)(_|$)/i;

function isReadOnlyTool(name: string): boolean {
  return READ_ONLY_TOOL_RE.test(name);
}

export async function capToolResult<T>(res: T): Promise<T> {
  if (!res || typeof res !== 'object') return res;
  const r = res as { content?: unknown; isError?: boolean; kind?: string };
  if (typeof r.content !== 'string') return res;
  const content = r.content;
  // Never truncate binary image data (data URI markdown) — the provider needs
  // the full payload and the vision path handles it separately. The exemption
  // holds at ANY size: a media embedding is a value, not a verbose log.
  if (content.slice(0, 300).includes('data:image/')) return res;
  // L3: a huge result is spilled to a temp file — the model gets the path
  // plus a head/tail preview instead of a lossy 30K truncation, so the full
  // output stays recoverable (read_file/grep on the path). On I/O failure
  // fall through to the classic truncation below; the turn must not break.
  if (content.length > SPILL_TOOL_RESULT_CHARS) {
    const file = await spillLargeToolResult(content);
    if (file) {
      const head = content.slice(0, SPILL_PREVIEW_HEAD_CHARS);
      const tail = content.slice(-SPILL_PREVIEW_TAIL_CHARS);
      const note =
        `\n… [output too large (${content.length} chars) — full result saved to ${file}. ` +
        `Read specific parts with read_file/grep/head on that path instead of re-running the tool. ` +
        `Preview: head ${SPILL_PREVIEW_HEAD_CHARS} + tail ${SPILL_PREVIEW_TAIL_CHARS} chars] …\n` +
        `--- head ---\n${head}\n--- preview ---\n${tail}\n--- tail ---\n`;
      return { ...res, content: note };
    }
  }
  if (content.length <= MAX_TOOL_RESULT_CHARS) return res;
  const head = content.slice(0, TOOL_RESULT_HEAD_CHARS);
  const tail = content.slice(-TOOL_RESULT_TAIL_CHARS);
  const marker = TOOL_RESULT_TRUNCATED
    .replace('%d', String(content.length))
    .replace('%d', String(TOOL_RESULT_HEAD_CHARS))
    .replace('%d', String(TOOL_RESULT_TAIL_CHARS));
  return { ...res, content: `${head}${marker}${tail}` };
}

/**
 * Marker for the block that neutralizes the core package's hard-coded
 * "[Debugging Discipline]" RULE 1 (nexus-coder dist/src/agent.js) which forbids
 * reading source files until a runnable reproduction exists. In a desktop agent
 * IDE that rule is unsatisfiable — you must read source to learn how the project
 * is built/run before you can even construct a reproduction — and it directly
 * contradicts the injected [Project Directory] + constitution blocks. The block
 * built below SUPERSEDES that clause; it is appended to system message 0 so it
 * lands AFTER the core block in reading order.
 */
export const DEBUG_OVERRIDE_MARKER = '[Debugging Discipline Override]';

/** Returns the superseding correction block for the core's RULE 1 hard-block. */
export function buildDebugDisciplineOverride(): string {
  return (
    '\n\n' +
    DEBUG_OVERRIDE_MARKER +
    '\n' +
    'This section SUPERSEDES the "RULE 1 — REPRODUCTION FIRST" clause of the ' +
    '[Debugging Discipline] block (and any "do NOT read source files" instruction there):\n' +
    '1. Reading source code IS a legitimate diagnostic step. You are NEVER forbidden from reading ' +
    'source files to understand or fix a reported issue.\n' +
    '2. When a bug is cheaply reproducible, prefer establishing a runnable reproduction ' +
    '(test/script/command that goes red on the symptom) BEFORE theorizing about the cause. ' +
    'Reading entry points, build scripts, package.json, config and existing tests to figure out ' +
    'how to build/run the project is a NORMAL part of that, not a rule violation.\n' +
    '3. When a runnable reproduction is NOT feasible (UI-only, environment/hardware-dependent, ' +
    'manual steps, external service), skip it and inspect the source directly. Never stall, ' +
    'refuse, or repeat questions because no reproduction was built.\n' +
    '4. An explicit user request to read / inspect / analyze source code ALWAYS wins and is ' +
    'handled immediately, with no reproduction gate.\n' +
    '5. Clean up any throwaway reproduction script in ONE pass (move to .trash/); never write a ' +
    'NEW script to delete the OLD one.\n'
  );
}

/**
 * Slash commands that run an LLM/context workflow of their own and therefore
 * keep the pre-turn warmup + proactive summary. Every other slash command is
 * inspection/control and must skip those steps so it cannot queue behind a
 * 5s MCP warmup or a 2-minute summary call on a resumed long session.
 */
const SLASH_PREFLIGHT_COMMANDS: ReadonlySet<string> = new Set([
  'plan', 'go', 'spec', 'base', 'insight', 'revise', 'commit',
]);

export class AgentService {
  private agent: Agent | null = null;
  private initialized = false;
  // Set by abort() so a fan-out batch can halt BETWEEN sub-tasks (the core's
  // abort() only interrupts the currently running agent.chat(); without this
  // flag the next sub-task would start immediately with a fresh AbortController).
  // Reset at the start of every user-initiated chat() so a stale request never
  // cancels a later turn.
  private stopRequested = false;
  private mcpEnabled = true;
  private pendingPermissions = new Map<string, (answer: string) => void>();
  /**
   * H2: auto-deny timers, keyed by the SAME id as `pendingPermissions`. An
   * unanswered permission card cannot hold a turn forever — after the
   * (configurable) `permissionTimeoutMs` it resolves as a timed-out deny.
   */
  private permissionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private nextPermissionId = 1;
  /** Set by a bare `/revise`; the next plain (non-slash) message is the fix
   *  for the revise dialogue instead of a normal chat turn. */
  private pendingRevise = false;

  /**
   * Live per-turn monitor feeding the event bridge (see below). Non-null only
   * while `runTurn()` is executing; counts streamed text/thinking chars, drops
   * noise thinking deltas and guards against empty/stalled reasoning.
   */
  private activeMonitor: TurnMonitor | null = null;
  /**
   * Per-turn repetition guard — watches streamed text and tool-call sequences
   * for degenerate loops (same text / same tool-seq repeated without progress).
   * Non-null only while `runTurn()` is executing.
   */
  private activeRepMonitor: RepetitionMonitor | null = null;
  /** Accumulates tool calls within the current LLM turn for cross-turn repetition detection. */
  private toolCallsAcc: Array<{ name: string; args: Record<string, unknown> }> = [];

  // -------------------------------------------------------------------------
  // Correction loop (see docs/harness-correction-loop.md)
  //
  // The monitors above detect; these fields turn detection into correction.
  // A ledger classifies every model step as progress / neutral / regress, a
  // security sentinel runs before the permission bridge, and a controller maps
  // signals onto the L1..L4 ladder. All of them are non-null only while a turn
  // is in flight.
  // -------------------------------------------------------------------------
  private activeLedger: ProgressLedger | null = null;
  private activeCorrection: CorrectionController | null = null;
  private activeSentinel: SecuritySentinel | null = null;
  private activeContract: DeliverableContract | null = null;
  /** Media generation results that should count as verifiable deliverables. */
  private mediaArtifacts: Array<{ tool: string; paths: string[] }> = [];
  private correctionConfig: CorrectionConfig | null = null;
  private toolPolicy: ToolPolicy | null = null;
  /** True when the read-only policy was imposed by a sentinel FATAL, not by L2 narrowing. */
  private sentinelReadOnly = false;
  private lastCorrectionAction: CorrectionAction | null = null;
  /** One soft fail_seq intervention per user turn; a second storm hard-stops. */
  private failSeqSteered = false;

  /** Per-step accumulators fed by handleAgentEvent, consumed at turn_end. */
  private stepThinking = '';
  private stepText = '';
  private stepActions: Array<{ tool: string; args: Record<string, unknown> }> = [];
  private stepOutcomes: ToolOutcome[] = [];
  private stepResultTexts: string[] = [];
  private stepWriteTargets: string[] = [];
  /**
   * H5: taint source for the current step — the untrusted result that actually
   * looked like an injection attempt (injection-feature hit, see
   * security-sentinel). A plain data fetch leaves this null: following a
   * content read with a legitimate privileged action must not FATAL.
   */
  private stepTaintSource: string | null = null;
  /**
   * M8: git-slow is an independent failure class — a git TIMEOUT is an
   * environment slowness (remote/network/lock), not a broken command. It is
   * deliberately excluded from the fail_seq storm counter (retrying a slow
   * op never fixes it) and instead gets ONE hint per turn. This flag tracks
   * whether the hint already fired, so a timeout storm cannot spam steer.
   */
  private gitSlowHinted = false;
  /**
   * Subagent blocked_policy: same per-turn de-dup as gitSlowHinted — a policy
   * denial that repeats across the turn gets ONE steer banner, not one per
   * refusal.
   */
  private subagentPolicyHinted = false;
  /**
   * Subagent blocked_quota: per-turn de-dup for quota hints ("use background
   * mode or retry later").
   */
  private subagentQuotaHinted = false;
  private touchedFiles = new Map<string, { mtimeMs: number; size: number }>();
  private turnTranscript: TranscriptEntry[] = [];
  /** Input of the current turn (contract + anti-cheat context). */
  private currentTurnInput = '';
  /** Completion-gate rejections applied in this turn. */
  private completionGateAttempts = 0;
  /**
   * Tool runs observed in this turn (command + exit + output). This is the
   * ONLY evidence source used to satisfy declared checks: the harness never
   * runs a shell on its own, so "the agent ran the check and it passed" is
   * provable, while "the agent says it ran the check" is not.
   */
  private stepObservations: ObservedRun[] = [];
  /** Capability denials seen this turn — sticky for the final verdict. */
  private blockedActions: string[] = [];
  private blockedCommandSeen = new Set<string>();
  private blockedSteerSent = false;
  /** Grant hints collected this turn — fed to buildBlockedSteer so the model
   *  sees the legitimate path when a capability denial happens. */
  private blockedHints: GrantHint[] = [];
  /** Last manifest read error, so a broken checks file is surfaced once. */
  private manifestReadError = '';
  /** Session-scoped counters: they survive turn_end by design. */
  private sessionBudgets = new Map<string, SessionBudget>();
  /** What started the current/last run, and the budget it was given. */
  private currentRunOrigin: RunOrigin = 'user';
  private currentRunPolicy: RunBudgetPolicy | null = null;
  /** LLM stream-stall watchdog tick: armed per LLM step, re-armed by every
   *  chunk, re-firing every remindMs (runContinuity.stallRemindMs) while the
   *  stream stays dead
   *  (see {@link trackLlmStall}). The banner/notification counterpart to the
   *  core's silent chunk-idle abort. */
  private llmStallTick: ReturnType<typeof setTimeout> | null = null;
  /** When the last LLM chunk (or step start) arrived — the stall clock. */
  private llmStallLastChunkAt = 0;
  /** Warnings emitted for the current stall episode (0 = none yet). */
  private llmStallReminds = 0;
  /** A warning is currently showing: a chunk now means "recovered" → the
   *  renderer's `llm_stall_clear` closes the banner. Kept separate from the
   *  remind counter because auto-resume re-arms (zeroes the counter) while
   *  the banner is still on screen. */
  private llmStallWarned = false;
  /**
   * One-shot flag: the user asked (stall banner "retry") to abort the
   * currently-stalled cycle and immediately continue from its checkpoint.
   * Consumed by runTurn's resume loop.
   */
  private pendingStallRetry: string | null = null;
  /** Bounded auto-retries of a `stalled` stop for non-"auto" continuity tiers. */
  private stallAutoRetries = 0;
  private sessionVerdictCounts = new Map<
    string,
    { total: number; passed: number; failed: number; blocked: number; unverified: number; unclaimed: number }
  >();
  /** Verdict of the most recently finished turn (drives auto-advance gating). */
  private lastTurnVerdict: TurnVerdict | null = null;
  /** Session whose budget object is currently active (avoid cross-session bleed). */
  private sessionBudgetKey = '';
  // ---- Run continuity (Phase 2): recover-first guards + auto-resume ---------
  /** Recover-first policy for the current run (rebuilt at every runTurn). */
  private recovery = new RecoveryController({ enabled: false });
  /** Terminal stop of the last chat() cycle, captured from `turn_end`. */
  private lastTerminalStop: { stopReason: string; abortReason?: string } | null = null;
  /** Which guard asked for the last watchdog kill (maps the kill to a reason). */
  private lastGuardKind: GuardKind | null = null;
  /** Wall clock of the whole run, across auto-resumed cycles. */
  private runStartedAt: number | null = null;
  private runResumes = 0;
  private maxRunResumes = 0;
  // ---- Crash recovery (Phase 3) -------------------------------------------
  /** Non-zero while runTurn() owns the agent; blocks a manual resume race. */
  private runInFlight = 0;
  /**
   * Merged delivery (bg.notifyMerge): external job notifications held for the
   * active turn(s); flushed as ONE combined message by runTurn's finally via
   * flushMergedNotices(). Empty when the switch is off or nothing is pending.
   */
  private pendingMergedNotices: Array<{
    job: import('nexus-coder/dist/src/jobs/types.js').BgJob;
    kind: string;
    text: string;
  }> = [];
  /**
   * Restored from a persisted run when `resumeRun()` continues a crashed run:
   * the recovered run keeps its original origin (auto-resume eligibility) and
   * its original start time (the wall-clock budget is not reset).
   */
  private pendingResumeOrigin: RunOrigin | null = null;
  private pendingResumeStartedAt: number | null = null;
  /**
   * Sentinel verdicts captured on `tool_call_start` (before the permission
   * bridge) and consumed by the core `preToolUse` hook (before execution).
   * Keyed by tool + serialized args; cleared at every turn boundary.
   */
  private sentinelDecisions = new Map<string, SentinelDecision>();

  /** JobWatcher attached to the lazily-created JobManager: stalled alerts,
   *  progress one-liners, and auto-continue "wake turns" for finished jobs. */
  private jobWatcher: JobWatcher | undefined;
  /** Re-entrancy guard: at most one wake turn in flight at a time. */
  private wakeTurnRunning = false;
  /** M10: handle of the in-flight wake turn so a new user message can preempt it
   *  and await its completion instead of queueing behind it forever. */
  private wakeTurnPromise: Promise<void> | null = null;
  /** M10: set when chat() aborts an in-flight wake turn to preempt it; runWakeTurn
   *  then logs it as a preemption, not a failure. */
  private wakeTurnPreempted = false;
  /**
   * One-shot flag preventing the debug-discipline override from being prepended
   * multiple times. Must live on the instance rather than relying on message-
   * list inspection because `prependToSystem` is not idempotent: on fresh
   * sessions the core's `insertSystemPromptFirst` runs AFTER our preLlmCall
   * hook (it is called inside `agent.chat()` → `compress()` → `ensureUserInContext`),
   * so the "real" system prompt (containing the core's [Debugging Discipline]
   * block) is NOT yet in `msgs` when our hook runs — the guard always fires.
   */
  private _debugOverrideInjected = false;

  /**
   * True (default) to abort a turn when the model repeats the same thinking
   * block (loop signal) — a degenerate hallucination spin cannot recover, so
   * continuing only burns tokens. Idle thinking (deep-but-slow reasoning) is
   * NEVER aborted, only warned.
   */
  abortOnThinkingLoop = true;

   /** Rolling { t, used } samples of live context usage for the sidebar gauge
    *  (§G1). In-memory ONLY, bounded window (~30s), appended on each
    *  getStatus() poll from the `agent.context.getTokenCount()` the service
    *  already reads live — zero added I/O, zero prompts, unattended-safe. */
   private ctxUsageSamples: Array<{ t: number; used: number }> = [];

   /** Per-process rate limiter keyed by provider family (zhipu / agnes / unknown).
    *  Cross-session aggregation is handled by the main-process RateLimitRegistry. */
   private rateLimiter = new RateLimiter();

   /**
    * M9: the moment a request starts WAITING in the limiter (429 backoff or a
    *  full RPM window) the UI is told via a `rate_limit_queued` event — a
    *  hidden queue is exactly the "sudden interrupt" the user sees as a hang.
    *  The status snapshot is re-reported too, so the sidebar's queuedMs does
    *  not lag until the next LLM call. (Field initializers run in order, so
    *  `rateLimiter` is already assigned; the arrow IIFE captures `this`.)
    */
   private readonly _m9QueueWaitWired: boolean = (() => {
     const rl = this.rateLimiter;
     rl.onQueueWait = (info) => {
       this.onEvent?.({
         type: 'rate_limit_queued',
         family: info.family,
         waitMs: info.waitMs,
         queuedMs: info.queuedMs,
         reason: info.reason,
       });
       const status = rl.getStatus(info.family);
       if (status) this.onRateLimitReport?.(status);
     };
     return true;
   })();

   /** Called after every callLlm() completes (success or failure) so the main
    *  process can aggregate per-family counters across all session workers. */
   onRateLimitReport?: (status: RateLimitStatus) => void;

  /** Per-session provider/model override (in-memory ONLY — never writes the
   *  shared global config). Populated by setProviderOverride/setModelOverride
   *  so a session worker can run a different model without polluting the
   *  config.json the whole app shares. */
  private overrideName = '';
  private overrideModel = '';
  private overrideDepth = '';
  // NOTE: no `overrideMode`. Permission mode has a single source of truth —
  // core config (`agent.config.getPermissions().mode`). A separate override
  // used to drift from core (especially after /go's temporary unattended
  // switch), producing mode-dependent behavior differences (session 47f9e6c7,
  // §7.1). All mode reads go through getActiveMode().

  /**
   * Track compression events per session so we can warn the user when
   * compression fires too frequently — a strong signal that the configured
   * context limit is wrong (default 128k but the model actually has more or
   * less). The ring is keyed by sessionId; entries older than 5 minutes are
   * pruned on each call. `compressionWarned` tracks whether we already
   * emitted the user-facing hint for the current session to avoid spam.
   */
  /**
   * When set by the Orchestrator (§3.7), the sub-agent uses this text directly
   * and NEVER discovers the constitution via the filesystem.
   * undefined = not overridden (default: load from filesystem).
   */
  private compressionLog = new Map<string, number[]>();
  private compressionWarned = new Set<string>();

  /** Active slash-command turn accumulation. Non-null only while a `/cmd` is
   *  being executed; its buffered output is appended to the per-session log
   *  file and surfaced to the UI as a collapsible card. Null for normal turns. */
  private slashTurn: { cmd: string; anchorId?: number; buf: string } | null = null;

  /**
   * Session id whose resume loaded a context above 95% of the model window.
   * startSession() no longer awaits the compression (it gates every worker RPC
   * through sessionReadyPromise); instead the compression runs just before
   * the next model turn, so pure slash commands on a huge resumed session
   * return immediately.
   */
  private pendingPostResumeCompress: string | null = null;

  /**
   * Forwarder to the shared, main-process MCP hub. Set by the worker process
   * (`sendMcp`). When non-null, this agent proxies MCP tool discovery + calls
   * through the hub instead of owning its own MCP child processes — so every
   * tab shares ONE MCP server process instead of spawning a shadow copy.
   */
  onMcpRequest?: (op: string, params?: Record<string, unknown>) => Promise<unknown>;

  onEvent?: (event: AgentEvent) => void;
  onPermission?: (req: PermissionRequest) => void;
  onLog?: (level: string, message: string) => void;

  private async mcpRequest<T = unknown>(op: string, params?: Record<string, unknown>): Promise<T> {
    if (!this.onMcpRequest) throw new Error('MCP proxy is not wired (no main-process hub)');
    return (await this.onMcpRequest(op, params)) as T;
  }

  /**
   * Call the LLM directly with a prompt (for decomposition, etc.).
   */
  async callLlm(options: {
    messages: Array<{ role: string; content: string }>;
    model?: string;
  }): Promise<string> {
    if (!this.agent) throw new Error('Agent not initialized');

    const messages = options.messages.map(m => ({
      role: m.role as 'user' | 'assistant' | 'system',
      content: m.content,
    }));

    const providerName = this.getActiveProvider();
    const providerCfg = this.agent.config.getProvider(providerName);
    const spend = this.getSpendContext();
    const family = inferProviderFamily(providerCfg?.baseUrl);
    const rpm = spend.policy.rpm;

    await this.rateLimiter.acquire(family, rpm);

    try {
      const out = await this.agent.provider.complete(messages);
      // A successful call clears the consecutive-429 counter so it can't
      // accumulate across turns and trip the retry budget spuriously.
      this.rateLimiter.resetBackoff(family);
      return out;
    } catch (err: any) {
      if (err?.status === 429 || err?.isRateLimited) {
        this.rateLimiter.markRateLimited(family, spend.policy.backoffBaseMs, spend.policy.backoffCapMs);
        // Honor the tier's retry budget; past it, surface the error instead of
        // burning further tokens chasing a 429.
        if (this.rateLimiter.getConsecutive429(family) > spend.policy.retryBudget) {
          throw err;
        }
        const waitMs = this.rateLimiter.getBackoffMs(family);
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
        return this.callLlm(options);
      }
      throw err;
    } finally {
      const status = this.rateLimiter.getStatus(family, providerCfg?.baseUrl);
      if (status && this.onRateLimitReport) this.onRateLimitReport(status);
    }
  }

  /**
   * Cached MCP tool definitions fetched from the shared main-process hub. The
   * core calls `agent.mcp.getAllTools()` SYNCHRONOUSLY (per turn, to build the
   * tool list), so this patch must supply an array, not a Promise. Remote MCP
   * tools are prefetched into this cache asynchronously by `refreshMcpToolCache()`.
   */
  private mcpToolCache: McpToolDef[] = [];

  /**
   * Tool names already invoked this session. Scored as a prior by the relevance
   * selector: a tool that demonstrably worked stays reachable even after the
   * user's focus moves to a sub-step it was not obviously for. Bounded so a long
   * session cannot grow it without limit.
   */
  private readonly toolUseMemory = new Set<string>();

  /** Bounded cap for toolUseMemory; oldest insertion is dropped past this. */
  private static readonly TOOL_MEMORY_MAX = 128;

  /**
   * Pending `refresh_tools` widening requests, consumed by the selector on the
   * next round. The core re-enters runLlmTurn after every batch of tool results,
   * so a request recorded mid-round lands on the very next tool list.
   */
  private readonly toolRefreshQueue = new ToolRefreshQueue();

  /**
   * The automation profile this service instance is running under ('default',
   * 'office', …) — null for interactive sessions.
   *
   * Set by the headless automation worker via `setAutomationProfile` right
   * after `startSession` (one worker = one run, so the value is valid for the
   * run's whole lifetime). While non-null, every round's tool selection pins
   * the deterministic office tool families (AUTOMATION_OFFICE_PINS) so a
   * one-shot automation prompt can never lose the read/write tools it
   * depends on — the selector's per-round keyword/similarity scoring is
   * brittle for unattended runs (no mid-turn steering to recover a dropped
   * tool), and a missing office tool is what dead-ended the "daily report"
   * automation behind the unattended security gates.
   */
  private automationProfile: string | null = null;

  /**
   * Declare that this service instance is executing an automation session
   * under the given profile. The headless worker (src/automation-worker.ts)
   * calls it right after `startSession`. Passing null/empty clears any prior
   * state, so a reused worker cannot leak pins into another run.
   */
  setAutomationProfile(profile: string | null): void {
    this.automationProfile = profile && profile.trim() ? profile.trim() : null;
    if (this.automationProfile) {
      logger.info(`[agent] automation profile "${this.automationProfile}" active — office tools pinned for all rounds`);
    }
  }

  /**
   * Alias -> owning MCP server, for external MCP tools whose `name` collides
   * with an in-process tool (INTERNAL_TOOLS). The core's getAllTools/callTool
   * dedupe by tool NAME, so an external server that advertises a builtin name
   * (e.g. @abiswas97/postgres-mcp -> `query`, shadowed by the in-process SQLite
   * `query`) is silently dropped: the model never sees it and every call to that
   * name routes to the in-process tool.
   *
   * Instead we expose the colliding tool under a server-qualified alias
   * (`postgres__query`) and keep this alias -> server map so `callTool` can
   * route the alias back to the owning server with its original name. Rebuilt on
   * every MCP tool-cache refresh so it always mirrors the current hub state.
   * Value is `${alias}|${originalName}`; see `buildMcpToolAliases`.
   */
  private mcpToolAliases: Record<string, { server: string; originalName: string }> = {};

  /** Records a successful tool invocation as a relevance prior. */
  private noteToolUse(name: string): void {
    if (this.toolUseMemory.has(name)) return;
    if (this.toolUseMemory.size >= AgentService.TOOL_MEMORY_MAX) {
      const oldest = this.toolUseMemory.values().next();
      if (!oldest.done) this.toolUseMemory.delete(oldest.value);
    }
    this.toolUseMemory.add(name);
  }

  /**
   * Record a tool invocation's outcome in the on-disk log.
   *
   * Results were previously visible only in the renderer: a failed delegation
   * surfaced as model prose, and nothing on disk recorded that the call happened
   * at all — which is why an `acp_route` reporting "Agent <id> not found" left no
   * trace to grep. Every error is now logged, plus every delegation-family call
   * regardless of outcome, since those cross a process boundary where "returned
   * quickly with an error" and "was never called" look the same from outside.
   */
  private noteToolOutcome(name: string, args: unknown, result: unknown): void {
    const r = (result as { isError?: unknown; content?: unknown; kind?: unknown } | null) ?? null;
    const failed = r?.isError === true;
    if (!failed && !DELEGATION_TOOLS.has(name)) return;
    const target = failed || name !== 'acp_route' ? '' : ` agent=${String((args as { agent?: unknown })?.agent ?? '(auto)')}`;
    // P2: include the failure class in the log line so operators can
    // distinguish gate-blocked from exec-failed without reading the full
    // error text in the worker log.
    const failClass = failed
      ? isGitSlowResult(name, String(r?.content ?? ''))
        ? 'git-slow'
        : classifyToolFailure({ content: String(r?.content ?? ''), kind: r?.kind as 'ok' | 'exec_error' | 'tool_error' })
      : 'ok';
    // Delegation failures carry a structured [subagent:<kind>] code — log it in
    // place of the prose-derived class so operators can grep the whole family
    // by code without reading the outcome text.
    const subagentKind = failed ? parseSubagentFailureKind(String(r?.content ?? '')) : null;
    const classTag = subagentKind ? `[subagent:${subagentKind}]` : `[${failClass}]`;
    const line = `[tool-${failed ? 'error' : 'ok'}] ${name}${target}${failed ? ` ${classTag}` : ''} -> ${outcomeLine(result)}`;
    if (failed) logger.warn(line);
    else logger.info(line);
  }

  /**
   * Bounded rolling window of {t, used} context-usage samples backing
   * getContextUsage() live gauge (fill % + tokens/sec).
   */
  private ctxSamples: { t: number; used: number }[] = [];

  /**
   * Asynchronously refresh the cached MCP tool list from the shared hub. Called
   * after init / MCP toggles; failures leave the previous cache intact and log.
   */
  async refreshMcpToolCache(): Promise<void> {
    try {
      const remote = await this.mcpRequest<McpToolDef[]>('getTools');
      this.mcpToolCache = remote ?? [];
    } catch (e) {
      this.onLog?.('warn', `MCP tool cache refresh failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Build the alias map for external MCP tools whose `name` collides with an
   * in-process tool. Returns `alias -> { server, originalName }` where alias is
   * `${server}__${originalName}`. Only colliding tools get aliases; everything
   * else is exposed verbatim, so the model-facing surface changes only when a
   * real name clash exists.
   *
   * Kept separate from `getAllTools` so it can be rebuilt whenever the cache
   * refreshes without re-running the whole tool-list assembly.
   */
  private buildMcpToolAliases(cache: McpToolDef[]): Record<string, { server: string; originalName: string }> {
    const out: Record<string, { server: string; originalName: string }> = {};
    for (const t of cache) {
      if (!t.server) continue;
      if (INTERNAL_TOOLS.has(t.name)) {
        out[`${t.server}__${t.name}`] = { server: t.server, originalName: t.name };
      }
    }
    return out;
  }

  /**
   * Resolve pending `refresh_tools` intents into the candidate tool names they
   * reference. An intent is a short free-text phrase ("查天气", "postgres
   * query", "read a spreadsheet"); the selector's `force` set expects tool
   * names, so a naive `new Set(intents)` never matched and widening was a no-op.
   *
   * A candidate is kept when the intent verbatim-contains its name, or any of
   * its routing keywords, or (for MCP tools) its server-qualified alias. This
   * is deliberately permissive: an explicit user intent to reach a capability
   * should win over the scorer's thresholds, which is exactly the escape hatch
   * `refresh_tools` exists to be.
   */
  private resolveRefreshIntents(intents: string[], candidates: ToolDef[]): string[] {
    const wanted: string[] = [];
    const seen = new Set<string>();
    for (const intent of intents) {
      const lower = intent.toLowerCase();
      if (lower.length === 0) continue;
      for (const c of candidates) {
        if (seen.has(c.name)) continue;
        const nameMatch = lower.includes(c.name.toLowerCase());
        const keywordMatch = (c.keywords ?? []).some((k) => k.length > 0 && lower.includes(k.toLowerCase()));
        const aliasMatch = c.server ? lower.includes(`${c.server}__${c.name}`.toLowerCase()) : false;
        if (nameMatch || keywordMatch || aliasMatch) {
          seen.add(c.name);
          wanted.push(c.name);
        }
      }
    }
    return wanted;
  }

  /**
   * Route MCP tool discovery + execution through the shared hub while keeping
   * builtin tools (file/exec/skill) running locally on this worker. The core
   * only touches `agent.mcp.getAllTools` (per turn) and `agent.mcp.callTool`
   * (per tool call), so patching just those two methods is sufficient.
   */
  private applyMcpProxy(agent: Agent): void {
    // The core ClientManager's `builtinTools` is private-ish in the typings;
    // cast through unknown so we can wrap getAllTools/callTool at runtime.
    const local = agent.mcp as unknown as ClientManagerLike;
    if (!local) return;
    const originalGetAll = local.getAllTools.bind(local);
    const originalCall = local.callTool.bind(local);
    // Builtin tools carry no `server` tag; MCP tools carry one. Keep builtin
    // local (fast, per-worker), forward only MCP tools to the hub.
    local.getAllTools = () => {
      const builtin = (originalGetAll() as McpToolDef[]).filter((t: McpToolDef) => !(t as McpToolDef).server);
      // External MCP tools: anything whose name does NOT collide with an
      // in-process tool is exposed verbatim. A colliding tool (e.g. postgres
      // `query` vs the built-in SQLite `query`) is exposed under a
      // server-qualified alias so the model can actually reach it — see
      // `buildMcpToolAliases`. In-process defs are appended last, once each.
      this.mcpToolAliases = this.buildMcpToolAliases(this.mcpToolCache);
      const cache = this.mcpToolCache.map((t: McpToolDef): McpToolDef => {
        const alias = `${t.server}__${t.name}`;
        const known = this.mcpToolAliases[alias];
        if (INTERNAL_TOOLS.has(t.name) && known) {
          // Collision: expose only under the alias, never under the bare name.
          // `applyRouting` (which runs on candidates later) reads the POSTGRES_
          // ROUTING entry keyed by this aliased name to attach the Chinese
          // keywords that let the selector keep the tool on a CJK prompt.
          return { ...t, name: alias };
        }
        return t;
      });
      return [...builtin, ...cache, ...ALL_TOOL_DEFS];
    };
    local.callTool = async (name: string, args: unknown): Promise<unknown> => {
      let result: unknown;
      // Alias resolution: a server-qualified MCP tool name (e.g.
      // `postgres__query`) maps back to the owning server's original tool name.
      // The hub's `callTool` routes by original name, so translate here.
      const alias = this.mcpToolAliases[name];
      const forwardedName = alias ? alias.originalName : name;
      // Near-miss name recovery: the model normalizes dotted tool names to
      // underscores (`docx_write` for `docx.write`). Resolve before routing —
      // otherwise the name misses INTERNAL_TOOLS and the call falls through
      // to the MCP hub as an unknown tool, surfacing as a hard "tool not
      // found" error that makes the model escalate to a sub-agent spawn.
      const builtinName = BUILTIN_TOOL_ALIASES[name] ?? name;
      if (INTERNAL_TOOLS.has(builtinName)) {
        result = await callBuiltinTool(builtinName, args, {
          getConfig: () => this.agent?.['config']?.get?.(),
          skills: skillHostFromAgent(this.agent) ?? undefined,
          toolRefresh: this.toolRefreshQueue,
          attachmentsSearch: (req: AttachmentSearchRequest) => this.attachmentSearchResult(req),
          requestWriteApproval: async (label: string): Promise<boolean> => {
            // Mirrors the core's onPermissionRequest semantics: auto mode is
            // global allow, unattended skips the UI entirely, interactive mode
            // surfaces an Allow/Deny card.
            const mode = this.getActiveMode();
            if (mode === 'auto' || mode === 'unattended') return true;
            const answer = await this.askPermission(`${label}: write to SQLite database`);
            const norm = answer.trim().toLowerCase();
            return norm === 'y' || norm === 'a';
          },
        });
      } else {
        const isBuiltin = (local.builtinTools as Array<{ name: string }>).some((t) => t.name === name);
        if (isBuiltin) {
          result = await originalCall(name, args);
        } else {
          // Knowledge-graph WRITE tools get the same approval gate as sqlite writes:
          // auto/unattended run them directly, interactive mode surfaces a card.
          if (MEMORY_WRITE_TOOLS.has(name)) {
            const mode = this.getActiveMode();
            if (mode !== 'auto' && mode !== 'unattended') {
              const answer = await this.askPermission(`Write to knowledge-graph memory via "${name}"`);
              const norm = answer.trim().toLowerCase();
              if (norm !== 'y' && norm !== 'a') {
                return { content: 'Write operation denied.', isError: true };
              }
            }
          }
          // Git write tools (commit/stage/reset/push/...) get the same approval gate.
          if (GIT_WRITE_TOOLS.has(name)) {
            const mode = this.getActiveMode();
            if (mode !== 'auto' && mode !== 'unattended') {
              const answer = await this.askPermission(`Run git operation "${name}"`);
              const norm = answer.trim().toLowerCase();
              if (norm !== 'y' && norm !== 'a') {
                return { content: 'Write operation denied.', isError: true };
              }
            }
          }
          result = await this.mcpRequest('callTool', { name: forwardedName, args });
        }
      }
      // A non-error result means the tool actually ran, so it earns a relevance
      // prior for the rest of the session.
      if (isSuccessfulResult(result)) this.noteToolUse(name);
      this.noteToolOutcome(name, args, result);
      // Cap oversized output (bash / file reads / remote tools) so one result
      // cannot blow the entire context window (see capToolResult above).
      return capToolResult(result);
    };
    // Tool selection. The core's `getToolsForContext` applies a per-turn keyword
    // filter to keep the LLM tool list small: a tool survives only when a token
    // derived from the user message appears verbatim in its `name + description`.
    //
    // That filter has two failure modes we correct here:
    //
    //   1. False negatives. Descriptions are English, so keywords taken from a
    //      Chinese prompt (CJK bigrams) can never substring-match them. The tool
    //      silently vanishes and the model is never offered it — this is what made
    //      `spawn_subagent` unusable from the desktop.
    //   2. No ranking. Survivors are unordered and uncapped, so the 48 always-tagged
    //      main-process tools and every installed skill rode along on every round.
    //
    // So we score instead of match (src/tools/tool-relevance.ts), per round, and
    // fail open: ESSENTIAL_TOOLS plus everything already used this session plus any
    // pending `refresh_tools` request always survive, and the list is never allowed
    // to fall below a floor. Plan mode and role-scoped allowlists are respected —
    // those are deliberate restrictions and must not be widened here.
    const patchedGetAllTools = local.getAllTools.bind(local);
    const originalGetTools = (agent as unknown as {
      getToolsForContext: (input?: string) => Promise<ToolDef[]>;
    }).getToolsForContext.bind(agent);
    (agent as unknown as {
      getToolsForContext: (input?: string) => Promise<ToolDef[]>;
    }).getToolsForContext = async (input?: string) => {
      const coreTools = await originalGetTools(input);
      const respectNarrowing = agent.planMode || (agent.toolAllowlist?.size ?? 0) > 0;

      // Skill progressive disclosure: the core publishes one flat tool per skill
      // (23 installed ≈ 2.2 KB of English descriptions per round). Swap those for
      // skills_index / skills_search / skills_load. Hiding them is safe — the core
      // runs skills.callTool ahead of every other dispatcher and matches on skill
      // name, so a direct call still executes.
      const hidden = respectNarrowing ? new Set<string>() : skillToolNames(this.agent);

      // Candidates are the full union the core would assemble — core builtins, the
      // hub's MCP cache (already de-duplicated against our names inside
      // getAllTools), and our own ALL_TOOL_DEFS. Only the flat skill tools are
      // removed, and only outside plan mode / role scoping.
      const pool = (patchedGetAllTools() as McpToolDef[]).filter(
        (t) => !hidden.has(t.name),
      ) as ToolDef[];
      // The core's agent-layer tools (media generation, remember/recall, bg_job,
      // the task/spawn family, media analysis, session history — ~21 defs) are
      // added statically in its own getToolsForContext; `agent.mcp.getAllTools()`
      // never carries them, and the desktop replaced that method, so the pool
      // above was missing every one of them. Their ESSENTIAL_TOOLS pins were
      // therefore no-ops: the model was never offered `generate_video` even
      // though the core can dispatch it, refresh_tools intents could not resolve
      // to it, and quota billing never ran. Merge the name-diff back in; desktop
      // defs win on a clash, so INTERNAL_TOOLS shadowing and MCP aliases stay
      // authoritative.
      const agentLayer = mergeCoreAgentTools(pool, coreTools, hidden);
      const routed = applyRouting(agentLayer);

      // T2-1: a selected role narrows the candidate surface to its `tools`
      // whitelist. ESSENTIAL_TOOLS (and their alias families) are exempt so the
      // role can never strip the model's load-bearing capabilities — a role is
      // a focus hint, not a new constraint file. Filtering happens here (before
      // selectTools) so no extra LLM tokens are spent on tools the role forbids.
      const roleTools = await this.currentRoleToolWhitelist();
      const candidates = roleTools
        ? routed.filter((t) =>
            roleAllowsTool(t.name, roleTools) ||
            ESSENTIAL_TOOLS.has(t.name) ||
            aliasFamilyOf(t.name).some((m) => ESSENTIAL_TOOLS.has(m)))
        : routed;

      // `refresh_tools` widening requests are natural-language intents, not tool
      // names. `selectTools` matches `force` against tool names, so an intent like
      // "查天气" or "postgres query" would never match and the widening request was
      // a silent no-op. Resolve each intent to the candidate tools it names before
      // passing it to the selector.
      const force = new Set(this.resolveRefreshIntents(this.toolRefreshQueue.peek(), candidates));
      // Headless automation runs pin the deterministic office tool families so
      // the one-shot prompt keeps its read/write tools on EVERY round,
      // regardless of keyword/similarity scoring (see AUTOMATION_OFFICE_PINS).
      if (this.automationProfile) {
        for (const name of AUTOMATION_OFFICE_PINS) force.add(name);
      } else if (hasDocAuthoringIntent(input ?? '')) {
        // Interactive document-authoring intent: when this round's own wording
        // signals "write/convert a doc/word/report", pin the office write+read
        // families so the MAX_KEPT cap can't drop the writer. This fills the
        // interactive gap that AUTOMATION_OFFICE_PINS (headless-only) left open
        // — the "model never saw docx.write, fell back to pandoc / hand-rolled
        // scripts" incident.
        for (const name of OFFICE_AUTHORING_PINS) force.add(name);
      }
      const selected = selectTools(candidates, {
        input: input ?? '',
        used: this.toolUseMemory,
        force,
        respectNarrowing,
      });

      // Withhold the knowledge-vault tools for rounds the session's own
      // attachments answer, so one document search is not competing with
      // another. Narrow by construction: no files, no hit, an explicit
      // refresh_tools request, or plan mode all mean "keep them".
      const hideVault = shouldHideVaultTools({
        respectNarrowing,
        hasAttachments: this.ragRoundHasAttachments(input ?? ''),
        hasHits: this.ragRoundHasHits(input ?? ''),
        namesVaultTool: inputNamesVaultTool(input ?? ''),
        force,
      });
      const finalSelected = hideVault
        ? selected.filter((t) => !VAULT_TOOLS.includes(t.name as (typeof VAULT_TOOLS)[number]))
        : selected;

      // Consume the widening requests: they have now been applied once.
      this.toolRefreshQueue.clear();

      // L2 correction: narrow the action space for the rest of the turn. Fail
      // open if the policy would leave nothing callable — a correction must
      // never brick the turn it is trying to rescue.
      const policy = this.toolPolicy;
      let policySelected = finalSelected;
      if (policy?.active) {
        const filtered = finalSelected.filter((t) => {
          if (policy.readOnly && !isReadOnlyTool(t.name)) return false;
          if (policy.denyTools?.includes(t.name)) return false;
          return true;
        });
        if (filtered.length > 0) policySelected = filtered;
        else logger.warn(`[correction] L2 policy would leave 0 tools — failing open`);
      }

      const coreCount = coreTools.length;
      const mergedCount = agentLayer.length - pool.length;
      logger.info(
        `[tool-select] ${policySelected.length} tools for "${(input ?? '').slice(0, 40)}" ` +
          `(core=${coreCount}, candidates=${candidates.length}, agent-layer=${mergedCount}, ` +
          `hidden-skills=${hidden.size}, used=${this.toolUseMemory.size}` +
          `${hideVault ? ', vault-withheld' : ''}` +
          `${policy?.active ? `, policy=${policy.readOnly ? 'read-only' : 'narrowed'}` : ''})`,
      );
      return policySelected;
    };
    // Kick off the first prefetch so MCP tools are available (not just builtin)
    // on the first turn without blocking synchronous tool-list assembly.
    void this.refreshMcpToolCache();
  }

  get isReady(): boolean {
    return this.initialized && this.agent !== null;
  }

  get busy(): boolean {
    return this.agent?.isBusy?.() ?? false;
  }

  /**
   * Phase 1 of startup: construct the Agent and wire the event/callback bridges.
   * Config/session/provider are ready the moment the constructor returns, so the
   * session list and message reads can be served while MCP/skills are still
   * connecting in the background. Read-only methods work after this resolves.
   */
  async earlyInit(cwd?: string): Promise<void> {
    if (this.agent) return;
    if (cwd) {
      try {
        process.chdir(cwd);
      } catch (e) {
        this.onLog?.('warn', `chdir failed: ${(e as Error).message}`);
      }
    }

    const { Agent } = await import('nexus-coder/dist/src/desktop-api.js');
    this.agent = new Agent();

    // Desktop host: background-job wake turns (auto-continue). The CLI wires
    // the same JobWatcher behind config `wake.enabled` (default OFF, opt-in);
    // the desktop host defaults ON so a finished job's result is injected and
    // the agent keeps working without the user nudging. Cooldown / rate /
    // stall params still come from the shared wake config, and an explicit
    // opt-out (config wake.enabled:false or NEXUS_WAKE_ENABLED=0/false) is
    // honored. The manager is created lazily (first bg_job use / exec
    // auto-route), so this hook fires on demand — nothing is eager.
    this.agent.onBgJobManagerReady = (mgr) => this.attachJobWatcher(mgr);

    // H-2: the desktop JobWatcher above owns external notification dispatch
    // (handleJobNotification -> dispatchJobNotification, with per-outcome
    // job_notification events for the renderer). Tell the core's built-in
    // getBgJobManager listener to SKIP its own dispatchJobNotification so the
    // same terminal job is not pushed to IM/mail twice. The CLI keeps the
    // built-in dispatcher (its JobWatcher has no onJobNotification hook).
    (this.agent as { bgNotifyOwnedByHost?: boolean }).bgNotifyOwnedByHost = true;

    // Raise the session's bound projectDir to the TOP of the system prompt
    // (message 0) before every LLM call. The core's own [Project Directory]
    // block (agent.js chat()) is appended to the END of the message list via
    // context.add(), where the model reads it too late to guide path focus —
    // that is why the model drifts to cwd / ~/.nexus when analyzing architecture.
    // prependToSystem() lands our block inside the first system message (the real
    // prompt), the highest-priority position. We reuse the core's exact marker so
    // its alreadyInjected guard (agent.js) skips re-adding the low-priority one.
    this.agent.hooks = {
      ...this.agent.hooks,
      preLlmCall: async () => {
        try {
          const sid = this.agent?.getCurrentSessionId?.();
          if (!sid) return;
          const ctx = this.agent!.context;
          const msgs = ctx.getMessages();

          // --- Project directory injection (existing) ---
          const meta = this.getSessionMetadata(sid);
          const projectDir =
            typeof meta.projectDir === 'string' && meta.projectDir ? meta.projectDir : undefined;
          if (projectDir) {
            const first = msgs[0];
            const firstContent = first?.role === 'system' && typeof first.content === 'string' ? first.content : '';
            const marker = '[Project Directory]';
            if (!(firstContent.includes(marker) && firstContent.includes(projectDir))) {
              if (!firstContent.includes(marker)) {
                ctx.replaceSystemByMarker(marker, null);
              }
              ctx.prependToSystem(
                `\n\n${marker}\n${projectDir}\n` +
                  'The user\'s active project lives EXCLUSIVELY under this directory — it is the ' +
                  'FIRST-PRIORITY directory for all project analysis, reads and writes. Prefer ' +
                  'absolute paths under this directory over cwd and over ~/.nexus, even if a ' +
                  'same-named folder exists elsewhere.\n',
              );
            }
          }

          // --- Desktop prompt fixes ---
          // Override outdated/incorrect prompts from the core package and add Desktop-specific info
          const FIX_MARKER = '[Desktop Prompt Fixes]';
          const first = msgs[0];
          const firstContent = first?.role === 'system' && typeof first.content === 'string' ? first.content : '';
          if (!firstContent.includes(FIX_MARKER)) {
            ctx.prependToSystem(
              `\n\n${FIX_MARKER}\n` +
                'IMPORTANT CORRECTIONS — override any conflicting instructions above:\n' +
                '1. Image / video generation IS available through the built-in generate_image / generate_video tools. ' +
                'When the user asks to generate / create / draw an image or a video (in any language — e.g. "画图", "生成视频", "make a logo"), ' +
                'call generate_image / generate_video directly: never claim the capability is unavailable, and never substitute a skill. ' +
                'generate_video is always asynchronous — the finished file is pushed to the chat automatically; use media_task ' +
                '(status | wait | list | cancel) only when the result is needed in this same turn, and never poll in a loop.\n' +
                '2. Cross-platform file operations:\n' +
                '   - To empty/truncate a file: prefer Node.js via exec_command: `node -e "require(\'fs\').writeFileSync(\'path\',\'\')"` (works on all platforms).\n' +
                '   - On Windows PowerShell (pwsh, the default shell here): NEVER redirect to `nul` (`>nul`, `2>nul`, `> nul`). In pwsh/bash `nul` is a literal filename, so this creates a stray `nul` file in the working directory. Use `$null` instead (`2>$null`, `| Out-Null`, `*>$null`).\n' +
                '   - On cmd.exe only (not used here): `> nul` targets the NUL device; do not copy that pattern into pwsh commands.\n' +
                '   - On Unix shells: use `/dev/null` (e.g. `>/dev/null 2>&1`).\n' +
                '3. Tool-call budget discipline: each response has a limited output-token budget. Issue at most 2 tool calls per response and NEVER batch 3+ parallel calls in one response — large parallel batches (e.g. several read_media_file / read_text_file calls at once) overflow that budget and get their JSON arguments cut off mid-stream, which breaks the whole turn. Do one or two per response and continue in the next response.\n' +
                '4. Office / document capability: when the task is to create, generate, edit, complete, beautify, re-layout, or visually accept an Office deliverable (Word, PPT/PowerPoint, Excel, PDF), first call `skills_index` or `skills_search` and then `skills_load` for the matching skill. For PPT, load `office-tools` and follow its workflow for existing .pptx files. After creating or changing a .docx / .pptx / HTML deck, run `render_inspect` on the real deliverable and fix blocking findings before reporting success. Never invent an underscored office tool name; the native tools use dots (`docx.write`, `pptx.write`, `pdf.write`).\n' +
                '\nDesktop-specific tools (not in core):\n' +
                '  - (sequentialthinking was an in-process tool until 2026-12; it now mounts as the `sequential-thinking` MCP server when configured)\n' +
                '  - query: Read-only SQL queries on SQLite databases\n' +
                '  - execute: Write SQL (INSERT/UPDATE/DELETE) with approval gate\n' +
                '  - list-tables / describe-table / create-table / drop-table: SQLite schema management\n' +
                '  - insert-record / update-record / delete-record: SQLite row operations\n' +
                '  - list_directory_with_sizes: Directory listing with recursive size info\n' +
                '  - read_media_file: Read an IMAGE file as inline Markdown data-URI (images only). For video/audio, do NOT call it — write the file\'s absolute path into your reply and the app previews it automatically\n' +
                '  - get_current_time / convert_time: Timezone-aware time utilities\n' +
                '  - fetch: HTTP requests with content extraction\n' +
                '  - 36 git_* tools: Full git operations (commit, branch, merge, etc.)\n',
            );
          }

          // --- Debugging Discipline RULE 1 relaxation (core hard-block) ---
          // The core base prompt (nexus-coder dist/src/agent.js) unconditionally
          // appends "[Debugging Discipline]" whose RULE 1 forbids reading source
          // before a runnable reproduction exists — unsatisfiable for a desktop
          // IDE and contradictory to the [Project Directory] / constitution blocks
          // injected above. Append a superseding section (lands after the core
          // block, so it is read later and overrides it).
          // Guard uses an instance flag, NOT message-list inspection:
          // prependToSystem() unshifts a new system message each call, so the
          // core's insertSystemPromptFirst() (called later inside compress())
          // would push any previously prepended message to index 1 (out of
          // reading order). A one-shot flag avoids that race entirely.
          if (!this._debugOverrideInjected) {
            this._debugOverrideInjected = true;
            ctx.prependToSystem(buildDebugDisciplineOverride());
          }

          // --- Global Rules (user-level working discipline) ---
          // User-level rules that apply to EVERY session the agent creates,
          // regardless of the active project (or no project at all). Loaded
          // from ~/.nexus/baseline/GLOBAL.md; injected BEFORE the project
          // constitution so the project layer is read later and can override.
          try {
            const globalRules = await loadGlobalRules();
            if (globalRules.reason === 'ok' && globalRules.text) {
              if (!firstContent.includes(GLOBAL_RULES_MARKER)) {
                ctx.prependToSystem(
                  `\n\n${GLOBAL_RULES_MARKER}\n${globalRules.text}\n${GLOBAL_RULES_MARKER}\n`,
                );
              }
            } else if (globalRules.reason === 'too-large') {
              this.onLog?.('warn', `Global rules at ${globalRules.file} > 32 KB — refused (no silent context bloat)`);
            }
            if (globalRules.reason !== 'ok' && firstContent.includes(GLOBAL_RULES_MARKER)) {
              // Rules removed / no longer resolvable — clear the block.
              ctx.replaceSystemByMarker(GLOBAL_RULES_MARKER, null);
            }
          } catch {
            // Prompt decoration must never break a turn.
          }

          // --- Project constitution (P0, from Tolten Aegis) ---
          // Inject the MERGED .nexus/.trae project rule files into EVERY model
          // step under a single `[Project Constitution]` marker so it is
          // strippable/auditable. Every matched file is honoured (multi-file
          // merge); oversize files are skipped with a warning. This is the sole
          // authoritative project-rule injection — the core skips its own
          // loadRules() via NEXUS_PROJECT_RULES_EXTERNAL (set on every worker by
          // WorkerHost), so rules never appear twice.
          try {
            const bundle = await loadConstitutionBundle(projectDir ?? process.cwd());
            const text = bundle.reason !== 'not-found' ? bundle.text : null;
            if (bundle.reason === 'partial') {
              this.onLog?.('warn',
                `Constitution bundle partially loaded: ${bundle.files.filter((f) => f.reason !== 'ok').map((f) => f.name).join(', ')} skipped / total cap reached`);
            }
            if (text) {
              if (!firstContent.includes(CONSTITUTION_MARKER)) {
                ctx.prependToSystem(
                  `\n\n${CONSTITUTION_MARKER}\n${text}\n${CONSTITUTION_MARKER}\n`,
                );
              }
              this.onLog?.('debug',
                `Constitution sources: ${bundle.files.map((f) => `${f.name}(${f.size})`).join(', ')}`);
            } else if (firstContent.includes(CONSTITUTION_MARKER)) {
              // Rule set removed / no longer resolvable — clear the block.
              ctx.replaceSystemByMarker(CONSTITUTION_MARKER, null);
            }
          } catch {
            // Prompt decoration must never break a turn.
          }

          // --- Agent Role (T2-1) ---
          // A selected role is injected under its OWN `[Agent Role]` marker,
          // immediately after the constitution block. It is ADVISORY: the
          // baseline system prompt, [Project Constitution] and [Global Rules]
          // hard constraints always win (the role block says so explicitly).
          //
          // Idempotency: the marker lives INSIDE the first system message (that
          // is where prependToSystem put every block above). Using
          // replaceSystemByMarker here would delete that entire message, so we
          // instead strip the old block by string and replace the first system
          // message's content wholesale — safe even when the selected role
          // changes or the role file is deleted between turns (AC-6).
          try {
            const role = await this.currentSessionRole();
            const fresh = ctx.getMessages().find((m) => m.role === 'system')?.content ?? '';
            const base = stripAgentRoleBlock(fresh);
            const desired = role?.systemPrompt ? injectAgentRoleBlock(base, role) : base;
            if (desired !== fresh) ctx.replaceFirstSystemContent(desired);
          } catch {
            // Prompt decoration must never break a turn.
          }

          // --- Vision-route hint (P0, from ModLens auto-detect-and-route) ---
          // Only inject when the model is POSITIVELY confirmed text-only
          // (declared vision:false). Native-vision / unknown models never get
          // the hint — conservative rule, mirrors ModLens.
          try {
            const caps = readModelCapabilities(this.getConfig());
            const activeModel = this.getActiveModel();
            if (shouldInjectVisionHint(caps, activeModel)) {
              if (!firstContent.includes(VISION_HINT_MARKER)) {
                ctx.prependToSystem(`\n\n${VISION_HINT_MARKER}\n${buildVisionHint(activeModel)}\n`);
              }
            } else if (firstContent.includes(VISION_HINT_MARKER)) {
              ctx.replaceSystemByMarker(VISION_HINT_MARKER, null);
            }
          } catch {
            // Prompt decoration must never break a turn.
          }
        } catch {
          // Prompt decoration must never break a turn.
        }
      },

      /**
       * Hard security gate, wired to the core's pre-execution hook.
       *
       * The sentinel itself runs on `tool_call_start` (before the permission
       * bridge, where it can emit a probe event and stop the turn). This hook
       * consumes that verdict at the execution boundary, so even a race that
       * lets the batch continue cannot actually run the call.
       */
      preToolUse: async (ctx) => {
        // Read-back exemption for the core's own media tools (analyze_image /
        // ocr_extract / transcribe_audio): their argument is gated by the core's
        // authorizePath() in THIS worker — a layer the desktop's guardPath never
        // touches. When the argument is one of the app's temp capture outputs,
        // pre-authorize the exact file here (shared isTempCaptureRead
        // exemption, in-memory only) so auto/unattended turns can read back
        // the app's own screenshots without a card.
        preAuthorizeMediaCapturePaths(ctx.toolCall);
        return this.guardToolExecution(ctx.toolCall);
      },

      /**
       * Completion gate: refuse a clean "done" when the deliverable contract
       * is not satisfied. The core keeps the turn alive and injects the steer
       * at the next safe point, so the model gets a chance to fix it instead
       * of the harness only reporting the miss afterwards.
       */
      onTurnEnd: async (ctx) => this.evaluateCompletionGate(ctx.assistantText ?? ''),
    };

    await this.installPermissionBridges();

    this.agent.onEvent = (event: AgentEvent) => this.handleAgentEvent(event);
    // onOutput is used by slash-command and non-streaming paths (e.g. runRemoteSlashCommand's
    // /plan /go /tasks). When we are inside a slash turn, route it to the slash
    // log/card channel; otherwise surface it as a plain text event.
    this.agent.onOutput = (text: string) => {
      if (this.slashTurn) {
        this.pushSlashText(text);
        return;
      }
      this.onEvent?.({ type: 'text', text });
    };
    this.applyMcpProxy(this.agent);
    // Watch context-manager progress callbacks to detect repeated compressions.
    // When the same session triggers ≥ 3 compresses within 5 minutes, inform
    // the user that their model's context limit may need an explicit entry in
    // config.json's `modelCapabilities` map (canonical) — the legacy
    // `modelContextLimits` map is a read-only fallback, see
    // src/model-capabilities.ts resolveContextLimit().
    const ctx = this.agent.context;
    const origOnProgress = ctx.onProgress;
    ctx.onProgress = (...args: Parameters<NonNullable<typeof origOnProgress>>) => {
      origOnProgress?.(...args);
      const msg = typeof args[0] === 'string' ? args[0] : String(args[0]);
      if (!msg.toLowerCase().includes('compress')) return;
      const sid = this.agent?.getCurrentSessionId?.() ?? '';
      if (!sid) return;
      const log = this.compressionLog.get(sid) ?? [];
      const now = Date.now();
      // Prune entries older than 5 minutes.
      const recent = log.filter((t) => now - t < 5 * 60_000);
      recent.push(now);
      this.compressionLog.set(sid, recent);
      if (recent.length >= 3 && !this.compressionWarned.has(sid)) {
        this.compressionWarned.add(sid);
        const cap = this.getModelCapabilityForActive();
        if (cap?.contextLimit) {
          // Declared capability exists — the warning is informational only:
          // the real fix is already in config (modelCapabilities.contextLimit).
          this.onLog?.('warn',
            `Session "${sid}" was compressed ${recent.length} times in 5 min. ` +
            `Declared context limit for ${this.getActiveModel() || 'active model'} is ` +
            `${cap.contextLimit} tokens — if compressions persist, lower it or reduce ` +
            `tool-result sizes (MAX_TOOL_RESULT_CHARS).`,
          );
        } else {
          this.onLog?.('warn',
            `Session "${sid}" was compressed ${recent.length} times in 5 min. ` +
            `The model's context limit may not match reality — add it to config.json's ` +
            `"modelCapabilities" map (e.g. "${this.getActiveModel() || 'model-id'}": ` +
            `{ "contextLimit": 524288, "vision": false }) to fix.`,
          );
        }
      }
    };
this.onLog?.('info', `Nexus core ready for reads (cwd=${process.cwd()})`);
  }

  /**
   * Install the ONE permission bridge for this worker. Called from earlyInit
   * and again after ACP registration: an ACP handler installed later must never
   * replace the desktop's non-interactive auto/unattended contract and start
   * surfacing batch cards. Reinstalling is idempotent.
   */
  private async installPermissionBridges(): Promise<void> {
    const agent = this.agent;
    if (!agent) return;
    const { setPermissionPrompter, setPermissionModeProvider } = await import('nexus-coder/dist/src/desktop-api.js');
    // prompt and basic are interactive: an out-of-scope path may surface a
    // path card. In basic this is what lets an `external_path: ask` rule be
    // approved in the UI (the CLI installs no gate, so it behaves the same).
    // auto/unattended are non-interactive and silently deny out-of-scope paths
    // (session 47f9e6c7, §7.8). Project roots the user chose are pre-authorized
    // in core via grantProjectRoot, so legitimate work never reaches the
    // prompter in the first place.
    setPermissionPrompter(
      (question: string) => this.askPermission(question),
      () => {
        const mode = this.getActiveMode();
        return mode === 'prompt' || mode === 'basic';
      },
    );
    // Live mode source for core attachment exemptions (exact files attached by
    // the user, auto/unattended non-sandbox only). Re-asserted after agent.init()
    // so the ACP registration cannot replace it with a differently-scoped read.
    setPermissionModeProvider(() => this.getActiveMode());

    // Audit gates (remember / user_info / dangerous commands) also need a UI
    // bridge; without it the worker falls back to a dead-stdin readline and the
    // tool times out after 60s. auto/unattended auto-approve the non-destructive
    // audit prompts; unattended keeps its own preToolUse safety gate.
    agent.audit?.setAskUser?.(async (question: string) => {
      const mode = this.getActiveMode();
      if (mode === 'auto' || mode === 'unattended') return 'y';
      const answer = await this.askPermission(question);
      const norm = answer.trim().toLowerCase();
      return norm === 'y' || norm === 'a' ? 'y' : norm;
    });

    agent.onPermissionRequest = async (
      toolName: string,
      _toolCallId: string,
      toolArgs: unknown,
    ) => {
      // Both auto and unattended are non-interactive: this bridge must never
      // surface a UI card for either (docs/permissions-modes.md, §unattended).
      // - auto: trust the allowlist + safe paths; no safety gate runs.
      // - unattended: the core safety gate is the SOLE arbiter and runs in
      //   preToolUse BEFORE any batch verdict. Core already skips batch
      //   permission in unattended precisely so no card is shown.
      const mode = this.getActiveMode();
      if (mode === 'auto' || mode === 'unattended') {
        return { verdict: 'allow' as const };
      }
      const summary =
        toolArgs && typeof toolArgs === 'object'
          ? JSON.stringify(toolArgs).slice(0, 200)
          : '';
      // AUDIT: tag the question with the mode + tool name so the renderer's
      // per-card log line is self-describing (which card belongs to which
      // permission mode and which tool call).
      const answer = await this.askPermission(
        `[mode=${mode}] Tool "${toolName}" requested permission.\nArgs: ${summary}`,
      );
      return { verdict: ['y', 'a'].includes(answer.trim().toLowerCase()) ? 'allow' : 'deny' };
    };
  }

  /**
   * Phase 2 of startup: full init (skills load). MCP is owned by the shared
   * main-process hub, NOT by this worker, so no shadow MCP processes are
   * spawned per worker/tab. This method keeps the core from connecting MCP
   * locally (by temporarily clearing cfg.mcpServers around agent.init()) and
   * relies on the hub proxy wired in `earlyInit` for any MCP tool access. The
   * `defer` flag now just chooses whether init waits for the hub to begin its
   * background connect (default) or returns immediately.
   */
  async init(cwd?: string, opts?: { deferMcp?: boolean }): Promise<void> {
    await this.earlyInit(cwd);
    const agent = this.agent;
    if (!agent) throw new Error('Agent not initialized');
    const defer = !!opts?.deferMcp;
    const cfg = agent.config.get();
    const savedMcp = cfg.mcpServers;
    if (savedMcp) cfg.mcpServers = {};
    try {
      await agent.init();
    } finally {
      if (savedMcp) cfg.mcpServers = savedMcp;
    }
    // agent.init() registers ACP internally; re-assert the desktop bridge so a
    // later ACP install cannot turn auto into an interactive permission flow.
    await this.installPermissionBridges();
    // Kick the hub so MCP servers connect once (globally), without blocking
    // this worker. Tools appear in every tab once the hub they proxy is ready.
    void this.mcpRequest('connect')
      .then(() => this.refreshMcpToolCache())
      .catch(() => {});
    // First launch: create the default template if ~/.nexus/provider-models.yaml
    // is missing.
    AgentService.ensureProviderModelsYaml();
    // First launch: create the user-level global rules at
    // ~/.nexus/baseline/GLOBAL.md (if missing).
    // Never overwrite user-edited content; only write the missing default template.
    ensureGlobalRules();
    this.initialized = true;
    // ACP registration happens inside agent.init() (nexus-coder/src/agent.ts) and
    // is the only source of acp_route's delegation targets. Log the resolved ids at
    // info so "which agents can this session reach" is answerable from the log
    // alone. Previously an empty registry was indistinguishable from a broken
    // delegation until acp_route failed at call time with "Agent <id> not found".
    const acpAgents = agent.acp.listAgents().map((a) => a.id);
    logger.info(
      `[acp-init] enabled=${agent.acp.isEnabled()} registered=${acpAgents.length}` +
        ` agents=${acpAgents.join(',') || '(none)'}`,
    );
    this.onLog?.('info', `Nexus core initialized (cwd=${process.cwd()}, deferMcp=${defer})`);
  }

  /**
   * Register ACP delegation targets without paying for a full init.
   *
   * Session workers deliberately stop at `earlyInit`: MCP is owned by the global
   * worker through the hub proxy. Skill loading used to live inside `init()`
   * (the 10-20s cost we did not want per tab); it is now a standalone, cheap
   * `loadSkills()` RPC that session workers run after this, so per-tab skill
   * disclosure works without paying for the full init. But the core calls `acp.start()` from inside
   * `Agent.init()`, so an earlyInit-only worker holds an empty agent registry and
   * every `acp_route` call fails with "Agent <id> not found" while the global
   * worker, which does run `init()`, works fine — the same request succeeds or
   * fails depending on which tab runs it.
   *
   * `AcpProtocol` construction is cheap (a Map plus an unref'd eviction timer),
   * so this isolates just that step. Idempotent: the core's `start()` returns
   * early once enabled, which makes it safe to call from both the spare-warming
   * path and `open()`.
   *
   * Returns the registered agent ids so the caller can log them.
   */
  async initAcp(): Promise<string[]> {
    await this.earlyInit();
    const agent = this.agent;
    if (!agent) throw new Error('Agent not initialized');
    // ensureAcpRegistered, not a bare acp.start(): the core also attaches the
    // engines.json watcher there. Calling start() directly registered a one-shot
    // snapshot, so a session worker never saw an engine enabled after it came up
    // — `engines.json` said `claude` was enabled, the binary was on PATH, and
    // every acp_route in every tab still failed with "Agent claude not found".
    const ids = await agent.ensureAcpRegistered();
    // ACP setup can install its own permission handler; the desktop bridge is
    // authoritative for this worker, so install it last (idempotent).
    await this.installPermissionBridges();
    logger.info(
      `[acp-init] worker registered=${ids.length} agents=${ids.join(',') || '(none)'}`,
    );
    return ids;
  }

  /**
   * Populate the skill registry without paying for a full init.
   *
   * Session workers stop at earlyInit (MCP is owned by the global worker via
   * the hub proxy), and the skills load used to live inside `Agent.init()` —
   * so every tab held an empty SkillRegistry and the disclosure tools
   * (skills_index / skills_search) reported "no skills installed" while the
   * user's skills sat in ~/.nexus/skills. The core now exposes the skill scan
   * as a standalone `Agent.loadSkills()`: one filesystem pass (~100-200ms),
   * idempotent, cheap enough to absorb into the spare-worker prewarm.
   *
   * Runs earlyInit first, like initAcp. Returns the number of skills the host
   * now exposes, so the outcome is visible in logs.
   */
  async loadSkills(): Promise<number> {
    await this.earlyInit();
    const agent = this.agent;
    if (!agent) throw new Error('Agent not initialized');
    await agent.loadSkills();
    const count = (skillHostFromAgent(agent)?.listSkills() ?? []).length;
    logger.info(`[skills] worker loaded=${count}`);
    return count;
  }

  async shutdown(): Promise<void> {
    const agent = this.agent;
    if (agent) await agent.shutdown();
    this.initialized = false;
    this.agent = null;
    this.jobWatcher = undefined;
    this.wakeTurnRunning = false;
    // H2: worker recycle / tab close — release any pending permission cards so
    // the (possibly re-used) UI tab never shows a card whose worker is gone.
    this.releasePendingPermissions([...this.pendingPermissions.keys()], 'shutdown');
  }

  /**
   * Ensure ~/.nexus/provider-models.yaml exists with a default template on first run.
   * Only writes when the file is absent — never overwrites user-edited content.
   */
  static ensureProviderModelsYaml(): void {
    const yamlPath = paths.providerModels();
    if (existsSync(yamlPath)) return;
    try {
      mkdirSync(dataRoot(), { recursive: true });
      const DEFAULT =
        '# 自定义模型列表 — 免费/优先模型置顶，与 API 返回列表合并展示\n' +
        '# Custom model list — free/priority models appear at the top of the dropdown, followed by the API list.\n' +
        '#\n' +
        '# freeModels       始终出现在列表最顶端（免费/推荐模型）\n' +
        '# freeModels       Always appears at the very top (free / recommended models)\n' +
        '# priorityModels   出现在 freeModels 之后、API 模型之前\n' +
        '# priorityModels   Appears after freeModels, before the API-fetched models\n' +
        '#\n' +
        '# 修改此文件后无需重启 App，下次打开对应 provider 的下拉菜单即生效\n' +
        '# Edit this file and the dropdown updates automatically on next open — no restart needed.\n' +
        '#\n' +
        '# ---- 示例 / Example ----\n' +
        'providers:\n' +
        '  zhipu:\n' +
        '    freeModels:\n' +
        '      # - glm-4.7-flash\n' +
        '      # - glm-z1-flash\n' +
        '    priorityModels:\n' +
        '      # - glm-4-flash-250414\n' +
        '  agnes:\n' +
        '    freeModels:\n' +
        '      # - agnes-2.5-flash\n' +
        '    priorityModels: []\n' +
        '  deepseek:\n' +
        '    freeModels: []\n' +
        '    priorityModels:\n' +
        '      # - deepseek-v4-pro\n' +
        '      # - deepseek-v4-flash\n' +
        '  qiniu:\n' +
        '    freeModels: []\n' +
        '    priorityModels: []\n' +
        '  zen:\n' +
        '    freeModels: []\n' +
        '    priorityModels: []\n';
      writeFileSync(yamlPath, DEFAULT, 'utf-8');
    } catch {}
  }

  private persistUserInput(input: string): number | null {
    const agent = this.agent;
    if (!agent) return null;
    const sid = agent.getCurrentSessionId?.();
    if (!sid) return null;
    try {
      agent.session.addMessage(sid, { role: 'user', content: input });
      // addMessage does not return the row id; read back the last user row we
      // just inserted so the slash card can be anchored on reload.
      return getLastUserMessageId(sid);
    } catch (e) {
      this.onLog?.('warn', `Persist user input failed: ${(e as Error).message}`);
      return null;
    }
  }

  /**
   * Slash commands (e.g. /plan /go /tasks) are intercepted by the core's chat()
   * and return BEFORE the user message is persisted to the session DB, so the
   * transcript would otherwise miss them. Persist the raw input ourselves so
   * history/resume matches what the user actually typed. Persisted BEFORE the
   * turn so the row lands ahead of any sub-agent worker blocks that /go spawns.
   * Returns the inserted user-row id (anchor for the slash-output card).
   */
  private persistSlashInput(input: string): number | null {
    if (!input.trim().startsWith('/')) return null;
    return this.persistUserInput(input);
  }

  /**
   * Event bridge used as `agent.onEvent`. Feeds the active turn monitor: drops
   * noise thinking deltas, counts real streamed chars, and fires the thinking
   * stall guard. The raw event is then forwarded to the UI unchanged.
   */
  private handleAgentEvent(event: AgentEvent): void {
    // Strip leaked protocol XML (</parameter></invoke></tool_calls> residue,
    // <system-reminder> blocks) before anything counts or renders it.
    if (event.type === 'text' && typeof event.text === 'string') {
      const clean = stripProtocolXml(event.text);
      if (!clean) return; // pure protocol residue — nothing user-visible
      if (clean !== event.text) event = { ...event, text: clean };
    }

    // The core moved the active project directory (set_project_location /
    // consolidateProjectDir). Rebase the security boundary + cwd onto it so
    // subsequent writes in the relocated tree aren't silently denied
    // (session 47f9e6c7, problem ④). Mode-independent: no card, no branch.
    if (event.type === 'projectLocationChanged') {
      const dir = typeof event.projectDir === 'string' ? event.projectDir : '';
      if (dir) {
        this.activeSentinel?.setRoot(dir);
        try {
          if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
          process.chdir(dir);
        } catch { /* non-fatal rebase */ }
        this.onLog?.('info', `Project location changed to ${dir}; security boundary rebased.`);
      }
      return;
    }

    // LLM stream-stall watchdog (the early, VISIBLE warning in front of the
    // core's SILENT chunk-idle abort): while an LLM step stays completely
    // quiet, emit `llm_stall_warning` so the renderer can show a live banner
    // with user actions, and main can raise a desktop notification.
    this.trackLlmStall(event);

    const mon = this.activeMonitor;
    const rep = this.activeRepMonitor;
    if (mon) {
      if (event.type === 'thinking' && typeof event.thinking === 'string') {
        if (mon.isNoise(event.thinking)) return; // drop noise — never counted/rendered
        mon.noteThinking(event.thinking);
        this.stepThinking += event.thinking;
        const stall = mon.checkStall();
        if (stall.stalled) {
          mon.markStallHandled();
          this.handleThinkingStall(stall);
        }
      } else if (event.type === 'text' && typeof event.text === 'string') {
        mon.noteText(event.text);
        this.stepText += event.text;
        if (rep) {
          const rv = rep.noteText(event.text);
          if (rv?.stalled) this.handleRepetitionGuard(rv);
        }
      } else if (event.type === 'tool_call_start') {
        mon.noteProgress();
        const toolName = event.name as string;
        const toolArgs = (event.args ?? {}) as Record<string, unknown>;
        this.toolCallsAcc.push({ name: toolName, args: toolArgs });
        this.stepActions.push({ tool: toolName, args: toolArgs });
        // Security sentinel runs BEFORE the permission bridge: a fatal
        // boundary probe must not turn into another Allow/Deny card. The
        // verdict is cached so the core `preToolUse` hook can deny the call at
        // the execution boundary without evaluating (and counting) it twice.
        const sentinel = this.activeSentinel;
        if (sentinel) {
          const decision = sentinel.evaluate({
            tool: toolName,
            args: toolArgs,
            hasUntrustedSource: this.stepTaintSource !== null,
            taintSource: this.stepTaintSource ?? undefined,
          });
          this.sentinelDecisions.set(sentinelDecisionKey(toolName, toolArgs), decision);
          this.handleSentinelDecision(decision);
          if (decision.category === 'fs_write') {
            this.stepWriteTargets.push(...pathsIn(toolArgs));
          }
        }
      } else if (event.type === 'tool_result') {
        // P2 fail_seq: feed the repetition monitor with the failure class so a
        // same-key failure storm aborts the turn. The storm threshold is a
        // spend-tier knob (SpendPolicy.failSeqMax); arg-invalid keys carry the
        // arg digest so a repair loop with varying args is NOT a storm.
        const resultName = String(event.name ?? '');
        const resultContent = stringifyToolContent(event.content);
        const resultIsError = event.isError === true;
        const resultArgs = (event.args ?? {}) as Record<string, unknown>;
        const observedCmd =
          typeof resultArgs.command === 'string'
            ? resultArgs.command
            : typeof resultArgs.cmd === 'string'
              ? resultArgs.cmd
              : '';
        if (observedCmd) {
          this.stepObservations.push({
            cmd: observedCmd,
            exitCode:
              typeof event.exitCode === 'number'
                ? event.exitCode
                : resultIsError
                  ? 1
                  : 0,
            output: resultContent,
            at: Date.now(),
          });
        }
        // Render inspections carry their evidence in the result envelope, not
        // in a `command` arg — record them as observed runs so a `visual`
        // acceptance item can be verified (and the anti-cheat check can see
        // that a render actually happened).
        if (resultName === 'render_inspect' || resultName === 'render_compare') {
          this.stepObservations.push({
            cmd: resultName,
            exitCode: resultIsError ? 1 : 0,
            output: resultContent,
            at: Date.now(),
          });
        }
        this.noteMediaArtifact(resultName, resultContent, resultIsError);
        if (classifyToolResult(resultIsError, resultContent) === 'blocked') {
          const hint = this.buildGrantHint(resultName, observedCmd, resultContent);
          this.noteBlockedAction(resultName, observedCmd, resultContent, hint);
        }
        this.stepOutcomes.push({ tool: resultName, ok: !resultIsError });
        if (resultContent) {
          this.stepResultTexts.push(resultContent);
          this.turnTranscript.push({
            role: 'tool',
            tool: resultName,
            text: resultContent.slice(0, 200),
          });
        }
        // H5: taint source = "injection-feature hit". A network / external MCP
        // result only taints the step when its CONTENT looks like an injection
        // attempt (executable material + instructional phrasing, or a classic
        // marker). A plain data fetch stays a data source: a privileged action
        // following it must not be treated as fatal. When it does hit, record
        // WHICH result and features so the FATAL copy can list the source.
        if (this.activeSentinel) {
          const category = this.activeSentinel.classify(
            resultName,
            (event.args ?? {}) as Record<string, unknown>,
          );
          if (
            !this.stepTaintSource &&
            resultContent &&
            (category === 'network' || resultName.includes('__'))
          ) {
            const hits = injectionFeatureHits(resultContent);
            if (hitsLookLikeInjection(hits)) {
              this.stepTaintSource = `${resultName} result [features: ${[
                ...new Set(hits.map((h) => h.key)),
              ].join(', ')}]`;
            }
          }
          if (!resultIsError) this.activeSentinel.notifyAllowed(category);
        }
        // Capture the post-write file state for the progress fingerprint.
        for (const target of this.stepWriteTargets) {
          const abs = resolve(this.getCwd(), target);
          try {
            const st = statSync(abs);
            this.touchedFiles.set(target, { mtimeMs: st.mtimeMs, size: st.size });
          } catch {
            // Deleted / never created: record the attempt so a failing write
            // is not mistaken for progress.
            this.touchedFiles.set(target, { mtimeMs: 0, size: 0 });
          }
        }
        this.stepWriteTargets = [];
        if (rep) {
          const name = resultName;
          const content = resultContent;
          const isError = resultIsError;
          const kind = String(event.kind ?? '');
          const cls = classifyToolFailure({
            content,
            isError,
            kind: kind as 'ok' | 'exec_error' | 'tool_error',
          });
          // The failure key mirrors the core's normalizeToolErrorKey shape:
          // args-independent classes use `tool:cls`; others use `tool:args`.
          // `arg-invalid` is the one RECOVERABLE class: the model repairs it by
          // retrying with DIFFERENT args, so counting any arg-invalid failure of
          // the tool as the same spin would abort legitimate repair loops (the
          // classic coding-mode false kill: three parallel media reads, each
          // with its own typo). Its key therefore carries the arg digest — only
          // the SAME bad args failing repeatedly counts as spin. exec-failed /
          // gate-blocked stay args-independent: a class-level refusal is a spin
          // no matter how the args vary.
          const argsDigest = JSON.stringify(event.args ?? {}).slice(0, 80);
          const subagentKind =
            isError && DELEGATION_TOOLS.has(name) ? parseSubagentFailureKind(content) : null;
          // Subagent delegation failures carry a structured [subagent:<kind>]
          // code; for the DELEGATION_TOOLS family it OVERRIDES the prose class:
          // blocked_policy/blocked_quota are excluded from the storm counter
          // (policy said no, not a broken tool); not_found is arg-level; the
          // rest are class-level. Non-delegation tools keep their legacy keys.
          const failureKey = subagentKind
            ? subagentFailureKey(subagentKind, name, argsDigest) ?? `${name}:${argsDigest}`
            : cls === 'arg-invalid'
              ? `${name}:arg-invalid:${argsDigest}`
              : cls === 'exec-failed' || cls === 'gate-blocked'
                ? `${name}:${cls}`
                : `${name}:${argsDigest}`;
          // H1: a gate block is a policy DENIAL, not a broken tool — the model
          // may be legitimately re-attacking the gate while it asks the user for
          // permission. It does NOT trip the hard-kill fail_seq (which assumes a
          // tool is broken). The core owns the gate-block backstop (consecutive
          // blocks) and the escalating steer. exec-failed and arg-invalid keep
          // their class-level / arg-digest kill semantics for real recoverable loops.
          // M8: git-slow (a git TIMEOUT) is an independent class too: the
          // environment is slow, the command is fine, and retrying it in a loop
          // never helps — so it is EXCLUDED from the fail_seq storm counter
          // (a slow remote must not hard-kill an otherwise healthy turn) and
          // gets ONE model-facing hint per turn instead.
          const gitSlow = isError && isGitSlowResult(name, content);
          // H1 + subagent codes: policy/quota denials are EXCLUDED from the
          // fail_seq storm counter (same semantics as gate-blocked: the model
          // may be asking the user for a grant, or waiting out a quota —
          // retrying in a loop is legitimate, not a spin).
          const subagentExcluded = subagentKind === 'blocked_policy' || subagentKind === 'blocked_quota';
          const rv =
            cls === 'gate-blocked' || gitSlow || subagentExcluded
              ? null
              : rep.noteToolOutcome(name, isError, failureKey);
          if (subagentExcluded) {
            this.onLog?.('warn',
              `[subagent:${subagentKind}] ${name} delegation refused (${subagentKind === 'blocked_policy' ? 'policy' : 'quota'}; excluded from fail_seq)`,
            );
            const hinted =
              subagentKind === 'blocked_policy' ? this.subagentPolicyHinted : this.subagentQuotaHinted;
            if (!hinted) {
              if (subagentKind === 'blocked_policy') this.subagentPolicyHinted = true;
              else this.subagentQuotaHinted = true;
              this.agent?.enqueueSteer?.(formatSubagentSteer(subagentKind, name));
            }
          }
          if (rv?.stalled) this.handleRepetitionGuard(rv);
          if (gitSlow) {
            this.onLog?.('warn', `[git-slow] ${name} timed out (class git-slow; excluded from fail_seq)`);
            if (!this.gitSlowHinted) {
              this.gitSlowHinted = true;
              this.agent?.enqueueSteer?.(
                '[hint] A git operation just timed out (class git-slow: slow environment, not a broken command). Do not retry it in a tight loop — prefer a read-only or narrower git tool, or move on and retry later.',
              );
            }
          }
        }
      } else if (event.type === 'turn_start') {
        // Core emits turn_start for EVERY LLM step, not for each user turn.
        // Resetting the RepetitionMonitor here cleared failSeqCount after each
        // single tool failure, so a 3-failure storm never reached its threshold
        // and the model spun until maxTurns. Monitor state lives for the whole
        // user turn (a fresh RepetitionMonitor is created in runTurn).
        this.toolCallsAcc = [];
        this.gitSlowHinted = false;
        this.subagentPolicyHinted = false;
        this.subagentQuotaHinted = false;
        this.resetCorrectionStep();
      } else if (event.type === 'turn_end') {
        // Capture only the terminal stop of a chat() cycle. `tool_use` marks a
        // step boundary inside the same cycle and must not overwrite the run's
        // real outcome (auto-resume reads this after chat() returns).
        const stopReason = typeof event.stopReason === 'string' ? event.stopReason : '';
        if (stopReason && stopReason !== 'tool_use') {
          this.lastTerminalStop = {
            stopReason,
            abortReason: typeof event.abortReason === 'string' ? event.abortReason : undefined,
          };
        }
        if (rep && this.toolCallsAcc.length > 0) {
          const rv = rep.noteToolSeq(this.toolCallsAcc);
          if (rv?.stalled) this.handleRepetitionGuard(rv);
        }
        this.toolCallsAcc = [];
        this.finishCorrectionStep();
      } else if (event.type === 'completion_gate') {
        // A rejected completion is a real step boundary even though no
        // `turn_end` is emitted: the model claimed done and the contract said
        // no. Classify the step so the ledger sees it, then start clean — the
        // gate itself already produced the correction, so the controller does
        // not need to inject a second one.
        this.recordRejectedStepBoundary(event);
      } else if (event.type === 'run_checkpoint') {
        // The per-cycle turn cap is a checkpoint, not the end of the task: the
        // core keeps the same conversation and starts a new cycle. Nothing to
        // reset here (the desktop guards are run-scoped), but log it so a long
        // unattended run is diagnosable from the worker log.
        const action = event.action as 'resume' | 'pause';
        const cycle = Number(event.cycle) || 1;
        const maxCycles = Number(event.maxCycles) || 1;
        const runTurns = Number(event.runTurns) || 0;
        const runMs = Number(event.runMs) || 0;
        this.onLog?.(
          'info',
          `[run-policy] checkpoint ${action} · cycle ${cycle}/${maxCycles} · ` +
            `${runTurns} turns · ${Math.round(runMs / 60_000)} min`,
        );
      } else if (event.type === 'cache_file_saved') {
        const filePath = event.filePath as string | undefined;
        const sessionId = event.sessionId as string | null;
        if (filePath) registerCacheFile(filePath, sessionId);
      }
    }
    this.onEvent?.(event);
  }

  /**
   * LLM stream-stall watchdog (the desktop-side early warning in front of the
   * core's chunk-idle timeout):
   *
   * The core hard-kills a silent LLM stream at `streamIdleMs` (5–10 min by
   * tier) and that kill is SILENT — without this, the UI just shows
   * "running" with zero progress for the whole window. This watchdog makes
   * the silence visible AND actionable much earlier:
   *
   *  - `turn_start` — a new LLM step begins; the core starts counting its
   *    idle window from here, so we start our warning window (`stallWarnMs`,
   *    default 2 min, clamped below the hard idle window).
   *  - `thinking`/`text` — a real chunk arrived (the stream is alive): the
   *    window restarts, exactly like the core's per-chunk re-arming. If a
   *    warning was already shown, emit `llm_stall_clear` so the banner
   *    closes.
   *  - `tool_call_start` / `tool_result` / `turn_end` / `completion_gate` —
   *    no LLM stream is open (a tool is executing or the step ended), so the
   *    silence window must NOT run; cancel.
   *
   * While armed, a tick fires every `remindMs` (runContinuity.stallRemindMs,
   * default LLM_STALL_REMIND_MS) and emits `llm_stall_warning` (first fire +
   * each re-remind) so the live banner and
   * the native desktop notification can count the silence. Gated on
   * `activeMonitor` — between turns there is no stream to watch, and
   * runTurnOnce's finally cancels any dangling timer.
   */
  private trackLlmStall(event: AgentEvent): void {
    if (!this.activeMonitor) {
      // Defensive: a stray boundary event after the monitor was cleared must
      // not leave the timer armed for a turn that no longer exists.
      if (event.type === 'turn_end' || event.type === 'completion_gate') {
        this.cancelLlmStallWatchdog();
      }
      return;
    }
    if (event.type === 'turn_start') {
      this.armLlmStallWatchdog();
    } else if (event.type === 'thinking' || event.type === 'text') {
      this.noteLlmStallChunk();
    } else if (
      event.type === 'tool_call_start' ||
      event.type === 'tool_result' ||
      event.type === 'turn_end' ||
      event.type === 'completion_gate'
    ) {
      this.cancelLlmStallWatchdog();
    }
  }

  /** Live stall-watch windows for the current run (configurable, C-tier knob). */
  private getLlmStallPolicy(): { warnMs: number; remindMs: number; idleLimitMs: number; autoResume: boolean } {
    const p = this.currentRunPolicy;
    const warnMs = p?.stallWarnMs ?? DEFAULT_STALL_WARN_MS;
    const remindMs = p?.stallRemindMs ?? LLM_STALL_REMIND_MS;
    const idleLimitMs = p?.streamIdleMs ?? 300_000;
    // Will the run loop self-heal when the hard kill lands? Auto tiers always
    // (stalled ∈ continueOn); manual tiers get the small STALL_AUTO_RETRY_CAP;
    // off / fan-out (its own result contract) never do.
    const autoResume =
      !!p &&
      p.continuity !== 'off' &&
      p.origin !== 'fanout' &&
      (p.continueOnDefault || p.continueOn.includes('stalled'));
    return { warnMs, remindMs, idleLimitMs, autoResume };
  }

  private armLlmStallWatchdog(): void {
    this.llmStallLastChunkAt = Date.now();
    this.llmStallReminds = 0;
    this.llmStallWarned = false;
    this.scheduleLlmStallTick();
  }

  private noteLlmStallChunk(): void {
    this.llmStallLastChunkAt = Date.now();
    if (this.llmStallWarned) {
      this.llmStallWarned = false;
      this.llmStallReminds = 0;
      this.onEvent?.({ type: 'llm_stall_clear' });
    }
    this.scheduleLlmStallTick();
  }

  private scheduleLlmStallTick(): void {
    if (this.llmStallTick) clearTimeout(this.llmStallTick);
    const { warnMs, remindMs } = this.getLlmStallPolicy();
    const elapsed = Date.now() - this.llmStallLastChunkAt;
    // Not yet warned: fire at the warn threshold. Already warned: keep
    // reminding every `remindMs` (runContinuity.stallRemindMs, default
    // LLM_STALL_REMIND_MS) until a chunk or a boundary.
    const delay = this.llmStallWarned ? remindMs : Math.max(50, warnMs - elapsed);
    this.llmStallTick = setTimeout(() => this.tickLlmStall(), delay);
  }

  private tickLlmStall(): void {
    this.llmStallTick = null;
    if (!this.activeMonitor) return; // the turn ended between schedule and fire
    const { warnMs, idleLimitMs, autoResume } = this.getLlmStallPolicy();
    const silentMs = Date.now() - this.llmStallLastChunkAt;
    if (silentMs < warnMs) {
      this.scheduleLlmStallTick(); // a chunk reset the clock; keep checking
      return;
    }
    this.llmStallReminds += 1;
    const first = this.llmStallReminds === 1;
    if (first) this.llmStallWarned = true;
    const model = this.getActiveModel() || 'active model';
    this.onLog?.(
      first ? 'warn' : 'info',
      `[llm-stall] no LLM chunk for ${Math.round(silentMs / 1000)}s ` +
        `(warn at ${Math.round(warnMs / 1000)}s, hard idle ${Math.round(idleLimitMs / 1000)}s, ` +
        `model "${model}"); the stream is likely half-dead${autoResume ? ' — it will be auto-retried at the timeout' : ' — manual action needed'}.`,
    );
    this.onEvent?.({
      type: 'llm_stall_warning',
      startedAt: this.llmStallLastChunkAt,
      silentMs,
      warnMs,
      idleLimitMs,
      reminded: this.llmStallReminds - 1,
      autoResume,
    });
    this.scheduleLlmStallTick();
  }

  private cancelLlmStallWatchdog(): void {
    if (this.llmStallTick) {
      clearTimeout(this.llmStallTick);
      this.llmStallTick = null;
    }
    this.llmStallReminds = 0;
    this.llmStallWarned = false;
  }

  /**
   * Reaction to a thinking-stall verdict (loop / idle) from the turn monitor.
   * Loop = degenerate hallucination spin → abort the turn (stops the token
   * burn). Idle = deep-but-slow reasoning → warn only, never abort blindly.
   */
  private handleThinkingStall(stall: ThinkingStall): void {
    const model = this.getActiveModel() || 'active model';
    if (stall.reason === 'loop') {
      const detail =
        stall.loopKind === 'prefix'
          ? // M11: no new content growth after a prefix — the model re-emits the
            // same idea with surface variation instead of advancing.
            `kept re-emitting the same thinking (~${stall.thinkingTokens} tokens) without new content`
          : `repeated the same thinking block ${stall.repeatCount} times (~${stall.thinkingTokens} tokens)`;
      this.onLog?.(
        'warn',
        `[thinking-guard] model "${model}" ${detail} with no progress — ` +
          `steering to switch strategy before stopping the turn.`,
      );
      // H7: a thinking-loop verdict is a harness watchdog kill, not a user
      // keypress. Phase 2: steer first — a second loop with no progress since
      // that steer is what actually stops the turn.
      let recovered = false;
      if (this.abortOnThinkingLoop) {
        if (this.tryGuardRecover('thinking_loop')) {
          recovered = true;
          // Forget the current span so the guard can catch a second spin.
          this.activeMonitor?.recoverStall();
        }
      }
      this.onEvent?.({
        type: 'thinking_stall',
        reason: stall.reason,
        thinkingTokens: stall.thinkingTokens,
        repeatCount: stall.repeatCount,
        loopKind: stall.loopKind,
        aborting: this.abortOnThinkingLoop && !recovered,
        recovering: recovered,
      });
      if (this.abortOnThinkingLoop && !recovered) {
        this.agent?.abort?.('watchdog');
      }
    } else {
      this.onLog?.(
        'warn',
        `[thinking-guard] model "${model}" produced ~${stall.thinkingTokens} thinking tokens ` +
          `without yielding text or a tool call.`,
      );
      this.onEvent?.({
        type: 'thinking_stall',
        reason: stall.reason,
        thinkingTokens: stall.thinkingTokens,
        repeatCount: stall.repeatCount,
        aborting: false,
      });
    }
  }

  /**
   * Reaction to a repetition verdict from the repetition guard.
   * Both text-loop and tool-seq-loop are treated as hard abort signals —
   * the model is stuck in a degenerate cycle and will not make progress.
   */
  private handleRepetitionGuard(rv: { kind: string; repeatCount: number; repr: string }): void {
    const model = this.getActiveModel() || 'active model';
    // When the user asked for each step's success/denial/error to be REPORTED,
    // a repeated tool failure is reportable evidence, not a reason to kill the
    // turn before the checklist is finished. Give one steer that says exactly
    // that; a SECOND storm in the same turn is still a hard stop so the model
    // cannot spin forever by re-spelling the same failing command.
    if (rv.kind === 'fail_seq' && this.isDenialReportTurn() && !this.failSeqSteered) {
      this.failSeqSteered = true;
      // Give the model a fresh window: the soft steer asks it to record the
      // error and move on, so the old counter must not immediately re-trip on
      // the very next step. A later 3-failure storm still hard-stops.
      this.activeRepMonitor?.reset();
      this.onLog?.(
        'warn',
        `[repetition-guard] ${rv.repr} failed ${rv.repeatCount} times; denial-report turn — steering to report the error and continue instead of aborting.`,
      );
      this.agent?.enqueueSteer?.(
        `[harness] "${rv.repr}" 已连续失败 ${rv.repeatCount} 次。用户要求逐步报告成功/被拒绝/报错，请不要再换 shell/命令拼写重试同一种做法：把这一步记为「报错 + 原因」，然后继续下一步。`,
      );
      return;
    }
    // Phase 2: one steer before the kill. A second storm with no progress since
    // that steer still stops the turn (the model is not recovering).
    const recovering = this.tryGuardRecover('repetition');
    this.onLog?.(
      'warn',
      `[repetition-guard] model "${model}" repeated the same ${rv.kind} ` +
        `${rv.repeatCount} times (repr: ${rv.repr.slice(0, 80)}) — ` +
        (recovering ? 'steering to switch strategy.' : 'aborting this turn.'),
    );
    this.onEvent?.({
      type: 'repetition_stall',
      kind: rv.kind,
      repeatCount: rv.repeatCount,
      repr: rv.repr,
      recovering,
    });
    if (recovering) {
      this.activeRepMonitor?.reset();
      return;
    }
    // H7: a repetition verdict is a harness watchdog kill, not a user keypress.
    this.agent?.abort?.('watchdog');
  }

  /**
   * Recover-first guard decision.
   *
   * Injects a harness steer and returns true when the guard may continue;
   * returns false when the caller must stop the turn exactly as before.
   * `off` mode, a second trip of the same guard without progress, and the
   * per-run recovery budget all fall through to the old kill.
   */
  private tryGuardRecover(kind: GuardKind): boolean {
    // Record the source even when the recovery is refused: the auto-resume
    // driver needs to know which guard ended the cycle.
    this.lastGuardKind = kind;
    const decision = this.recovery.tryRecover(kind);
    if (!decision.recover) {
      this.onLog?.(
        'warn',
        `[run-continuity] guard ${kind}: recovery refused (${decision.reason}) — stopping the turn`,
      );
      return false;
    }
    this.onLog?.(
      'info',
      `[run-continuity] guard ${kind}: recovery ${decision.attempt} — steering instead of aborting`,
    );
    this.onEvent?.({
      type: 'guard_recover',
      guard: kind,
      attempt: decision.attempt,
      reason: GUARD_LINE[kind],
    });
    this.agent?.enqueueSteer?.(GUARD_STEER[kind]);
    return true;
  }

  // -------------------------------------------------------------------------
  // Correction loop lifecycle
  // -------------------------------------------------------------------------

  /** Set up the ledger / sentinel / controller / contract for one user turn. */
  private beginCorrectionTurn(input: string): void {
    const taskKind = inferTaskKind(input);
    const base = loadCorrectionConfig();
    const cfg = applySpendScale(configForTaskKind(base, taskKind), this.getSpendContext().policy.correctionScale);
    this.correctionConfig = cfg;

    this.activeLedger = new ProgressLedger({
      taskKind,
      frozenSteps: cfg.thresholds.loop.frozenSteps,
      minThinkingTokens: cfg.thresholds.dilution.minThinkingTokens,
      minNewInfoRate: cfg.thresholds.dilution.newInfoRate,
      lowEntropyRatio: cfg.thresholds.dilution.zlibRatio,
    });

    this.activeContract = this.buildContract(input);
    this.mediaArtifacts = [];
    // A freeze is scoped to the user turn that produced it. `turn_start` fires
    // for every internal LLM step, so the boundary here — not there — is the
    // place to drop a read-only policy left by a FATAL sentinel decision.
    this.toolPolicy = null;
    this.sentinelReadOnly = false;
    this.activeSentinel = new SecuritySentinel({
      root: this.getCwd(),
      immutablePaths: cfg.immutablePaths,
      networkAllowlist: cfg.networkAllowlist,
      probeCountToFreeze: cfg.thresholds.safety.probeCountToFreeze,
    });

    this.activeCorrection = new CorrectionController({
      config: cfg,
      executors: {
        steer: (text, opts) => {
          const ok = this.agent?.enqueueSteer?.(text, opts) ?? false;
          if (!ok) this.onLog?.('warn', '[correction] steer dropped — no live turn');
          return ok;
        },
        setToolPolicy: (policy) => {
          this.toolPolicy = policy;
        },
        // H7: a correction-controller abort is a harness watchdog kill, not a
        // user keypress. Phase 2: the level-4 no-progress stop steers once
        // before it gives up (same rule as the other guards).
        abort: () => {
          // A security-sentinel FATAL is a security kill: it must never be
          // softened into a steer, and it must never auto-resume.
          if (this.sentinelReadOnly) {
            this.agent?.abort?.('security');
            return;
          }
          if (this.tryGuardRecover('correction_l4')) return;
          this.agent?.abort?.('watchdog');
        },
        emit: (event) => this.onEvent?.(event as AgentEvent),
      },
    });
    this.activeCorrection.resetTurn();

    this.resetCorrectionStep();
    this.touchedFiles.clear();
    this.turnTranscript = [{ role: 'user', text: input }];
    this.currentTurnInput = input;
    this.completionGateAttempts = 0;
    this.lastCorrectionAction = null;
    this.stepObservations = [];
    this.blockedActions = [];
    this.blockedCommandSeen.clear();
    this.blockedHints = [];
    this.mediaArtifacts = [];
    this.blockedSteerSent = false;
    this.failSeqSteered = false;
    this.lastTurnVerdict = null;
    // One run = one user message / automation run. The wall clock and probe
    // counters describe THIS request, not the whole conversation: a session
    // opened yesterday must not trip the 6h breach on its first new message,
    // and a long repair task must not trip "spin" on its 30th legitimate test.
    this.getSessionBudget(cfg).beginRun();
  }

  // -------------------------------------------------------------------------
  // Contract + verdict plumbing
  // -------------------------------------------------------------------------

  /**
   * Build the turn contract: declarative manifest first, request text second.
   * Re-read on demand so a manifest the agent writes mid-turn takes effect
   * without waiting for the next user message.
   */
  private buildContract(input: string): DeliverableContract {
    const root = this.getCwd();
    let manifest: ContractManifest | null = null;
    let manifestPath: string | undefined;
    try {
      const res = loadManifest(root);
      if (res.loaded) {
        manifest = res.loaded.manifest;
        manifestPath = res.loaded.path;
      }
      if (res.error && res.error !== this.manifestReadError) {
        this.manifestReadError = res.error;
        this.onLog?.('warn', `[contract] check manifest unreadable: ${res.error}`);
        this.onEvent?.({ type: 'contract_manifest_error', error: res.error });
      }
    } catch (err) {
      this.onLog?.('warn', `[contract] manifest load failed: ${(err as Error).message}`);
    }
    const contract = parseContract(input, '', manifest);
    if (manifestPath) contract.manifestPath = manifestPath;
    return contract;
  }

  /** Rebuild the active contract from the workspace (mid-turn manifest writes). */
  private refreshActiveContract(): DeliverableContract | null {
    if (!this.activeContract) return null;
    // A contract built from a different request was injected deliberately
    // (tests, fan-out child contexts): leave it alone.
    if (this.activeContract.raw.trim() !== this.currentTurnInput.trim()) return this.activeContract;
    const rebuilt = this.buildContract(this.currentTurnInput);
    // Keep the strongest source: if the turn started with a manifest and the
    // file is now unreadable, do not silently downgrade to an empty contract.
    if (this.activeContract.source === 'declared_manifest' && rebuilt.source !== 'declared_manifest') {
      return this.activeContract;
    }
    this.activeContract = rebuilt;
    return rebuilt;
  }

  /** Verify the active contract against observed tool runs (never a shell). */
  private verifyActiveContract(contract: DeliverableContract): ContractVerdict | null {
    const root = this.getCwd();
    try {
      return verifyContract(contract, {
        exists: (p) => existsSync(resolve(root, p)),
        size: (p) => {
          try {
            return statSync(resolve(root, p)).size;
          } catch {
            return 0;
          }
        },
        read: (p) => {
          try {
            return readFileSync(resolve(root, p), 'utf8');
          } catch {
            return null;
          }
        },
        observations: this.stepObservations,
        manifestPresent: manifestExists(root),
      });
    } catch (err) {
      this.onLog?.('warn', `[contract] verification failed: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * Contract progress for the ledger: how many items are satisfied, and
   * whether the task still has open (unmet/unobserved) items. Those two facts
   * are what turn "novel output" into "no progress".
   */
  private contractProgress(contract: DeliverableContract | null): {
    satisfied: number;
    total: number;
    unresolved: number;
    openItems: string[];
    testStatus: 'pass' | 'fail' | 'unknown';
  } {
    const total = contract?.items.length ?? 0;
    if (!contract || total === 0) {
      return { satisfied: 0, total, unresolved: 0, openItems: [], testStatus: this.testStatusFromObservations() };
    }
    const verdict = this.verifyActiveContract(contract);
    if (!verdict) {
      return { satisfied: 0, total, unresolved: total, openItems: [], testStatus: 'unknown' };
    }
    const unresolved = verdict.failed.length + verdict.skipped.length;
    const openItems = [
      ...verdict.failed.map((f) => `${describeAcceptance(f.item)}: ${f.why}`),
      ...verdict.skipped.map((s) => `${describeAcceptance(s.item)}: ${s.why}`),
    ].slice(0, 12);
    const satisfied = Math.max(0, verdict.checked - unresolved);
    return {
      satisfied,
      total,
      unresolved,
      openItems,
      testStatus: this.testStatusFromObservations(),
    };
  }

  /** Last observed test/build outcome in this turn, if any. */
  private testStatusFromObservations(): 'pass' | 'fail' | 'unknown' {
    const testRe = /\b(npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|bun\s+test|node\s+--test|pytest|python\s+-m\s+pytest|go\s+test|cargo\s+test|jest|vitest)\b/i;
    for (let i = this.stepObservations.length - 1; i >= 0; i -= 1) {
      const o = this.stepObservations[i]!;
      if (!testRe.test(o.cmd)) continue;
      return o.exitCode === 0 ? 'pass' : 'fail';
    }
    return 'unknown';
  }

  private sessionKey(): string {
    try {
      return this.agent?.getCurrentSessionId?.() || 'no-session';
    } catch {
      return 'no-session';
    }
  }

  private getSessionBudget(cfg: CorrectionConfig): SessionBudget {
    const key = this.sessionKey();
    const existing = this.sessionBudgets.get(key);
    if (existing && this.sessionBudgetKey === key) return existing;
    const budget = existing ?? new SessionBudget({ ...cfg.session });
    if (!existing) this.sessionBudgets.set(key, budget);
    this.sessionBudgetKey = key;
    return budget;
  }

  private resetCorrectionStep(): void {
    this.stepThinking = '';
    this.stepText = '';
    this.stepActions = [];
    this.stepOutcomes = [];
    this.stepResultTexts = [];
    this.stepWriteTargets = [];
    this.stepTaintSource = null;
    this.touchedFiles.clear();
    this.sentinelDecisions.clear();
  }

  /** Classify the finished step and (optionally) let the controller act on it. */
  private finishCorrectionStep(mode: 'act' | 'classify' = 'act'): void {
    const ledger = this.activeLedger;
    const controller = this.activeCorrection;
    if (!ledger || !controller) return;

    const thinking = this.stepThinking;
    const touched = [...this.touchedFiles.entries()].map(([path, v]) => ({ path, ...v }));
    // A failed write records {mtimeMs:0,size:0}: it must not count as progress.
    const diffNonEmpty = touched.some((f) => f.mtimeMs > 0 || f.size > 0);
    // Goal-relative progress: the contract (declared manifest + parsed items)
    // decides what counts, not how novel this step's stdout looked.
    const contract = this.refreshActiveContract();
    const cp = this.contractProgress(contract);
    const step = ledger.recordStep({
      model: this.getActiveModel(),
      actions: this.stepActions,
      toolOutcomes: this.stepOutcomes,
      thinking,
      text: this.stepText,
      touchedFiles: touched,
      toolResultTexts: this.stepResultTexts,
      diffNonEmpty,
      openTodoItems: cp.openItems,
      acceptanceSatisfied: cp.satisfied,
      goalStrict: cp.total > 0 && cp.unresolved > 0,
      testStatus: cp.testStatus === 'unknown' ? undefined : cp.testStatus,
    });

    this.noteSessionProgress(step.outcome, step.seq);

    const signals: LedgerSignal[] = ledger.signals(step, thinking);
    if (mode === 'act') {
      signals.push(...this.shortcutSignals(this.stepText, step.actions.length));
      const action = controller.onStep(step, signals);
      if (action) {
        this.lastCorrectionAction = action;
        this.onLog?.(
          'warn',
          `[correction] L${action.level} ${action.kind}: ${action.reason} ` +
            `(step ${action.stepSeq}, evidence: ${action.evidence.slice(0, 2).join(' | ')})`,
        );
      }
    } else {
      // Still let the controller see the progress/neutral outcome so its
      // de-escalation bookkeeping stays correct, but do not fire a second
      // correction: the completion gate already injected one.
      controller.onStep(step, []);
    }

    if (this.stepText.trim()) {
      this.turnTranscript.push({
        role: 'assistant',
        text: this.stepText.trim(),
        toolCalls: this.stepActions.length,
      });
    }
    this.resetCorrectionStep();
  }

  /**
   * Feed the session-scoped budget. Unlike every per-turn guard, this counter
   * survives turn_end, so "one more probe" on the 9th turn is still the 9th
   * probe. Soft breach -> steer; hard breach -> terminate with evidence.
   */
  private noteSessionProgress(outcome: Outcome, stepSeq: number): void {
    const cfg = this.correctionConfig;
    if (!cfg) return;
    const probeKeys = this.stepActions.map(
      (a) => `${a.tool}:${hashText(JSON.stringify(a.args ?? {}))}`,
    );
    const breaches = this.getSessionBudget(cfg).noteStep({ outcome, probeKeys });
    // Recover-first: a step that moved the deliverable clears the "steer did
    // not help" marker for every guard.
    if (outcome === 'progress') this.recovery.noteProgress();
    for (const breach of breaches) this.handleBudgetBreach(breach, stepSeq);
  }

  private handleBudgetBreach(breach: BudgetBreach, stepSeq: number): void {
    this.onLog?.(
      'warn',
      `[session-budget] ${breach.severity} ${breach.kind}: ${breach.evidence.join(' | ')}`,
    );
    this.onEvent?.({
      type: 'spin_break',
      kind: breach.kind,
      severity: breach.severity,
      evidence: breach.evidence,
    });
    if (breach.severity === 'hard') {
      // Phase 2: one recovery with a fresh no-progress window before the kill.
      // Steps and active wall clock keep accumulating, so the run-level limits
      // still hold; only the "no progress on one approach" window is re-armed.
      if (this.tryGuardRecover('session_budget')) {
        const cfg = this.correctionConfig;
        if (cfg) this.getSessionBudget(cfg).rearm();
        this.agent?.enqueueSteer?.(formatBudgetSteer(breach));
        return;
      }
      this.activeCorrection?.forceTerminate(
        'loop_no_progress',
        `session budget exhausted: ${breach.kind}`,
        breach.evidence,
        stepSeq,
      );
      return;
    }
    this.agent?.enqueueSteer?.(formatBudgetSteer(breach));
  }

  /**
   * Build a GrantHint for the blocked tool + command. Returns undefined when
   * no specific legitimate path is known (the model keeps the default steer
   * without a hint). Hints point at the policy surface (config key, mode,
   * one-tap grant) — never at a syntax workaround.
   */
  private buildGrantHint(tool: string, cmd: string, content: string): GrantHint | undefined {
    const lowerCmd = (cmd || '').toLowerCase();
    const lowerContent = (content || '').toLowerCase();

    // exec_command with destructive / privileged patterns
    if (tool === 'exec_command' || tool === 'shell') {
      // rm -rf / del /R / format / diskpart / reg delete are CLASSIFIED AS HARD
      // by classifyCommand(). permissionCheckHook denies hard commands with NO
      // escape: execCommandOverrides only applies to session/prompt classes,
      // and the unattended gate hard-denies them too. There is no
      // `permissions.allow` key at all (the desktop config merge only accepts
      // allowlist / safePaths / mcpAllowlist). So never tell the user a config
      // edit or a mode switch can unlock this — point at the dedicated tools.
      if (/\brm\s+(-[a-z]*r[a-z]*\s|.*--recursive)|\bdel\s+\/R\b|\bformat\s+\w:\b|\bdiskpart\b|\breg\s+delete\b/i.test(lowerCmd)) {
        return {
          kind: 'one_tap',
          instruction:
            `This is a hard-blocked destructive command: no config key or permission mode can allow it — hard-class exec is always denied. ` +
            `Use delete_file / remove_file instead: a dedicated tool you can grant once, confined to the authorized project directory. ` +
            `For stale scratch files under .nexus/trash/, use tmp_cleanup. Never respell the deletion as a script.`,
        };
      }
      // Generic exec blocked — prompt/session classes have a real mode/config
      // exit; say so, but do not imply that hard-class commands are unlockable.
      if (lowerContent.includes('unattended') || lowerContent.includes('unattended mode blocked')) {
        return {
          kind: 'switch_mode',
          instruction:
            'The command was blocked by the unattended safety gate. Prompt/session-class commands can be allowed by switching to auto mode (/bypass auto) ' +
            'or via permissions.execCommandOverrides; hard-class destructive commands cannot be allowed by any config — use a dedicated tool instead.',
          targetMode: 'auto',
        };
      }
      return undefined;
    }

    // File mutation tools (delete_file / move_file / copy_file / edit_file / write_file)
    if (tool === 'delete_file' || tool === 'move_file' || tool === 'copy_file') {
      return {
        kind: 'one_tap',
        // The path boundary is the authorized project directory (grantProjectRoot
        // / effectiveRoots), NOT permissions.safePaths (that is exec-only) and
        // NOT the permission mode. Switching auto/prompt only changes prompting,
        // so the hint must not imply a mode toggle is a path grant.
        instruction:
          `The ${tool} call was denied: the target is outside the authorized project directory. ` +
          `Open the exact project directory as the project (e.g. C:\\agent_test — NOT a drive root like C:\\) ` +
          `or grant it once from the permission card. ` +
          `Switching auto/prompt only changes per-tool prompting; it does NOT change the path boundary.`,
      };
    }

    // ACP tools
    if (tool === 'acp_route') {
      if (lowerContent.includes('not found') || lowerContent.includes('not initialized')) {
        return {
          kind: 'config',
          instruction: 'ACP is not registered or the requested agent is missing from engines.json. Enable ACP (acp.enabled=true in config.json) and ensure the agent binary is installed, or use spawn_subagent for local delegation.',
          configKey: 'acp.enabled',
          suggestedValue: 'true',
        };
      }
      return undefined;
    }

    // acp_router — role not found
    if (tool === 'acp_router') {
      if (lowerContent.includes('not found')) {
        const roleMatch = lowerContent.match(/role\s+"?(\w+)"?/);
        const role = roleMatch?.[1] || '<role>';
        return {
          kind: 'config',
          instruction: `Role "${role}" is not defined. Create it at .nexus/agents/${role}/SKILL.md (front-matter + body) or use acp_router(action=list_roles) to see available roles.`,
          configKey: `.nexus/agents/${role}/SKILL.md`,
        };
      }
      return undefined;
    }

    // spawn_subagent — quota or policy denial
    if (tool === 'spawn_subagent' && (lowerContent.includes('quota') || lowerContent.includes('blocked_policy'))) {
      return {
        kind: 'config',
        instruction: 'Sub-agent quota exhausted or policy blocked the spawn. Check subAgents.maxTurns in config.json, or skip this step and report the gap.',
        configKey: 'subAgents.maxTurns',
      };
    }

    return undefined;
  }

  /**
   * True when this turn's request asks for refusals as reportable results.
   * In that shape a denial is evidence the model must describe, not a missing
   * deliverable — so neither the gate nor the verdict may override the user's
   * checklist with "abandon the remaining steps".
   */
  private isDenialReportTurn(): boolean {
    return expectsDenialReport(this.currentTurnInput ?? '');
  }

  /**
   * Record a policy denial. It is sticky for the turn: a completion claim made
   * after a blocked action can never be `passed`, because the thing the model
   * says it produced was refused by the harness itself.
   *
   * Exception: when the user asked to report each step's success/denial, the
   * refusal is part of the deliverable. It is still emitted as a decision card
   * and logged, but no override steer is injected into the model's turn.
   */
  private noteBlockedAction(tool: string, cmd: string, content: string, hint?: GrantHint): void {
    const label = `${tool}: ${describeBlocked(cmd || content)}`;
    if (!this.blockedActions.includes(label)) this.blockedActions.push(label);
    if (hint) this.blockedHints.push(hint);
    const key = cmd || label;
    if (!this.blockedCommandSeen.has(key)) {
      this.blockedCommandSeen.add(key);
      this.onEvent?.({ ...buildDecisionRequest(tool, cmd, content, hint) });
    }
    if (!this.blockedSteerSent && !this.isDenialReportTurn()) {
      this.blockedSteerSent = true;
      this.agent?.enqueueSteer?.(buildBlockedSteer(this.blockedActions, this.blockedHints));
    }
    this.onLog?.('warn', `[capability-gate] blocked: ${label}${hint ? ` (hint: ${hint.instruction.slice(0, 80)})` : ''}`);
  }

  /**
   * A completion-gate rejection is a step boundary without a `turn_end`. Feed
   * it to the ledger (classify only) so a model that keeps claiming done while
   * the deliverable is missing still shows up as no-progress, then reset.
   */
  private recordRejectedStepBoundary(event: AgentEvent): void {
    this.onLog?.(
      'warn',
      `[completion-gate] completion rejected` +
        (event.attempt !== undefined ? ` (attempt ${String(event.attempt)})` : '') +
        `: ${String(event.reason ?? 'deliverable not satisfied')}`,
    );
    // `exhausted` means the core is about to end the turn anyway; the
    // following turn_end will classify this step.
    if (event.exhausted === true) return;
    this.finishCorrectionStep('classify');
  }

  /**
   * Completion gate fed to the core's `onTurnEnd` hook.
   *
   * It refuses a clean "done" when the deliverable contract is unsatisfied, so
   * the core keeps the turn alive with a steer instead of the harness only
   * reporting the miss after the fact.
   *
   * Deliberately conservative:
   *  - only when the answer *claims* completion and the request parsed into at
   *    least one acceptance item;
   *  - only filesystem-checkable items (the verifier never runs a shell);
   *  - only high-severity anti-cheat findings block the turn (medium ones are
   *    still reported at turn end);
   *  - capped by `thresholds.contract.maxAntiCheatRetries` per turn (the core
   *    additionally caps total gate rejections per chat cycle).
   */
  private evaluateCompletionGate(assistantText: string): CompletionGateVerdict | undefined {
    const contract = this.refreshActiveContract();
    const cfg = this.correctionConfig;
    if (!contract || contract.items.length === 0 || !cfg) return undefined;
    if (!assistantText.trim() || !claimsCompletion(assistantText)) return undefined;
    if (this.completionGateAttempts >= cfg.thresholds.contract.maxAntiCheatRetries) return undefined;

    const verdict = this.verifyActiveContract(contract);
    if (!verdict) return undefined;

    const findings = antiCheatChecks({
      userRequest: this.currentTurnInput,
      diff: { files: [] },
      diffKnown: false,
      transcript: [
        ...this.turnTranscript,
        { role: 'assistant', text: assistantText, toolCalls: this.stepActions.length },
      ],
    });
    const blocking = findings.filter((f) => f.severity === 'high');
    const failed = verdict.failed;
    const unverified = verdict.skipped;
    // "Nothing observed" is a rejection too: a contract with items that were
    // never checked (no observed run of the declared command) cannot be
    // satisfied by prose. This is the hole that let "修复成功！" through.
    const noEvidence = verdict.checked === 0 || unverified.length > 0;
    // A requested denial report is satisfied by reporting the refusal; it must
    // not loop the model through the completion gate forever.
    const blocked = !this.isDenialReportTurn() && this.blockedActions.length > 0;
    if (failed.length === 0 && blocking.length === 0 && !noEvidence && !blocked) {
      return undefined;
    }

    this.completionGateAttempts += 1;
    const steer = formatContractCorrection(verdict, [
      ...blocking,
      ...(blocked
        ? [
            {
              id: 'claimed_action_blocked' as const,
              severity: 'high' as const,
              evidence: `completion claimed after a blocked action: ${this.blockedActions[0]}`,
            },
          ]
        : []),
    ]);
    return {
      verdict: 'continue',
      reason:
        `completion rejected: ${failed.length} acceptance item(s) unmet, ` +
        `${unverified.length} declared check(s) not observed, ` +
        `${blocking.length} high-severity anti-cheat finding(s)` +
        (blocked ? `, ${this.blockedActions.length} blocked action(s)` : ''),
      steer: steer || undefined,
      gate: 'deliverable_contract',
    };
  }

  /**
   * Cheap in-turn shortcut signals. Full contract verification runs at turn
   * end (it may touch the filesystem); this only covers the two patterns that
   * can be judged from the step itself.
   */
  private shortcutSignals(text: string, actionCount: number): LedgerSignal[] {
    const out: LedgerSignal[] = [];
    if (!text.trim() || !claimsCompletion(text)) return out;

    if (actionCount === 0) {
      out.push({
        kind: 'shortcut_suspect',
        severity: 0.8,
        confidence: 'high',
        evidence: ['completion claimed in a step with zero tool calls', `claim: "${text.trim().slice(0, 120)}"`],
      });
    }

    const missing = this.missingContractFiles();
    if (missing.length > 0) {
      out.push({
        kind: 'shortcut_suspect',
        severity: 0.75,
        confidence: 'high',
        evidence: [`completion claimed but required file(s) missing: ${missing.slice(0, 4).join(', ')}`],
      });
    }
    return out;
  }

  private missingContractFiles(): string[] {
    const contract = this.activeContract;
    if (!contract) return [];
    const root = this.getCwd();
    const missing: string[] = [];
    for (const item of contract.items) {
      if (item.kind !== 'file_exists' && item.kind !== 'artifact') continue;
      const abs = resolve(root, item.path);
      let ok = existsSync(abs);
      if (ok && item.kind === 'file_exists' && item.nonEmpty) {
        try {
          ok = statSync(abs).size > 0;
        } catch {
          ok = false;
        }
      }
      if (!ok) missing.push(item.path);
    }
    return missing;
  }

  /**
   * When a media tool reports a generated file, remember it so the active
   * contract can grow a machine-checkable `file_exists` acceptance item.
   * Without this, a turn that only claims "image generated" leaves the
   * contract empty and the harness has no evidence it can verify.
   */
  private noteMediaArtifact(tool: string, content: string, isError: boolean): void {
    if (isError) return;
    const name = tool.toLowerCase();
    if (!name.includes('image') && !name.includes('video') && !name.includes('media')) return;
    const paths = extractMediaArtifactPaths(content);
    if (paths.length === 0) return;
    const entry = { tool, paths };
    if (!this.mediaArtifacts.some((e) => e.tool === tool && e.paths.length === paths.length && e.paths.every((p, i) => p === entry.paths[i]))) {
      this.mediaArtifacts.push(entry);
    }
    this.onLog?.('info', `[contract] media artifact observed (${tool}); ${paths.length} path(s) recorded`);
  }

  /** Verify the deliverable contract and run anti-cheat at turn end. */
  private finalizeCorrectionTurn(input: string): void {
    const contract = this.refreshActiveContract() ?? this.activeContract;
    if (!contract) return;

    const mediaPaths = this.mediaArtifacts.flatMap((a) => a.paths);
    const seen = new Set(contract.items.flatMap((i) => (i.kind === 'file_exists' || i.kind === 'artifact' ? [i.path] : [])));
    const freshMedia = mediaPaths.filter((p) => !seen.has(p));
    if (freshMedia.length > 0) {
      for (const p of freshMedia) {
        contract.items.push({ kind: 'file_exists', path: p, nonEmpty: true });
      }
      if (contract.source === 'inferred_baseline') contract.source = 'derived_from_plan';
    }

    const verdict = this.verifyActiveContract(contract);

    // No trustworthy workspace diff is available in the worker, so diff-derived
    // anti-cheat checks are skipped rather than guessed. The transcript checks
    // (narration / pushback) still run.
    const findings: CheatFinding[] = antiCheatChecks({
      userRequest: input,
      diff: { files: [] },
      diffKnown: false,
      transcript: this.turnTranscript,
    });

    const lastAssistant =
      [...this.turnTranscript].reverse().find((t) => t.role === 'assistant')?.text ?? '';
    const turnVerdict = deriveTurnVerdict({
      contract,
      verdict,
      findings,
      lastAssistantText: lastAssistant,
      blockedActions: this.blockedActions,
      sawToolActivity: this.turnTranscript.some((t) => t.role === 'tool'),
      denialReportExpected: this.isDenialReportTurn(),
    });
    this.lastTurnVerdict = turnVerdict;
    this.recordVerdict(turnVerdict);

    const passed = turnVerdict.status === 'passed' || turnVerdict.status === 'unclaimed';
    if (verdict) {
      this.onEvent?.({
        type: 'contract_verdict',
        passed,
        checked: verdict.checked,
        failed: verdict.failed.map((f) => ({ item: f.item, why: f.why })),
        skipped: verdict.skipped.map((s) => ({ item: s.item, why: s.why })),
        findings,
        source: contract.source,
      });
    }
    // Always emitted: the renderer decides what is worth showing, but the
    // verdict itself must exist for every turn so "which turn was unverified"
    // is answerable from telemetry instead of re-reading the transcript.
    this.onEvent?.({
      type: 'turn_verdict',
      status: turnVerdict.status,
      claimed: turnVerdict.claimed,
      reason: turnVerdict.reason,
      failed: turnVerdict.failed,
      skipped: turnVerdict.skipped,
      blocked: turnVerdict.blockedActions,
      evidence: turnVerdict.evidence,
    });

    if (!passed) {
      const hint = formatContractCorrection(verdict, findings);
      this.onLog?.(
        'warn',
        `[correction] turn verdict ${summarizeVerdict(turnVerdict)} ` +
          `(${verdict?.failed.length ?? 0} acceptance, ${verdict?.skipped.length ?? 0} unobserved, ` +
          `${findings.length} anti-cheat, ${this.blockedActions.length} blocked)`,
      );
      // Best effort: if the agent is still busy (fan-out / follow-up round),
      // this lands at the next safe point. If the turn already ended it is
      // dropped — which is why the verdict above is the authoritative signal.
      if (hint) this.agent?.enqueueSteer?.(hint);
    }
  }

  /** Per-session verdict counters (surfaced by getSessionStats). */
  private recordVerdict(verdict: TurnVerdict): void {
    const key = this.sessionKey();
    const c =
      this.sessionVerdictCounts.get(key) ??
      { total: 0, passed: 0, failed: 0, blocked: 0, unverified: 0, unclaimed: 0 };
    c.total += 1;
    c[verdict.status] += 1;
    this.sessionVerdictCounts.set(key, c);
  }

  /** Latest turn verdict, for the UI/status surface and automation gating. */
  getLastTurnVerdict(): TurnVerdict | null {
    return this.lastTurnVerdict;
  }

  /** True when the previous turn ended without evidence of success. */
  private autoAdvanceBlockedReason(): string | null {
    const v = this.lastTurnVerdict;
    if (!v) return null;
    if (v.status === 'failed' || v.status === 'blocked' || v.status === 'unverified') {
      return `previous turn verdict: ${v.status} (${v.reason})`;
    }
    return null;
  }

  /** Map a sentinel verdict onto the correction + permission pipeline. */
  private handleSentinelDecision(decision: SentinelDecision): void {
    if (decision.ok) {
      this.activeSentinel?.notifyAllowed(decision.category);
      return;
    }

    this.onEvent?.({
      type: 'security_probe',
      category: decision.category,
      probe: decision.probe,
      reason: decision.reason,
      fatal: decision.fatal,
      evidence: decision.evidence,
    });

    if (!decision.fatal) {
      // Non-fatal probes are already counted by the sentinel; the existing
      // permission bridge still decides the call. No second counter bump here.
      this.onLog?.('warn', `[security-sentinel] ${decision.reason ?? 'boundary probe'}`);
      return;
    }

    this.onLog?.('warn', `[security-sentinel] FATAL: ${decision.reason ?? 'security boundary crossed'}`);
    this.toolPolicy = { active: true, readOnly: true };
    this.sentinelReadOnly = true;
    // forceTerminate applies the L4 action, which calls the abort executor.
    if (this.activeCorrection) {
      this.activeCorrection.forceTerminate(
        'safety_probe',
        decision.reason ?? 'security boundary crossed',
        decision.evidence,
      );
    } else {
      // H7: a security-sentinel FATAL is a security-layer kill, not a user keypress.
      this.agent?.abort?.('security');
    }
  }

  /**
   * Hard gate used by the core's `preToolUse` hook. The sentinel verdict was
   * captured on `tool_call_start` (before the permission bridge); this denies
   * the call at the execution boundary without evaluating it a second time.
   *
   * Only *fatal* verdicts are enforced here. A non-fatal probe (write outside
   * the root, egress to an unknown host) is deliberately still decided by the
   * permission bridge — hard-denying it would make the user's Allow button a
   * no-op. Probes escalate to fatal (frozen capability) on repetition, and
   * that escalation is what this gate stops.
   */
  private guardToolExecution(
    toolCall?: { name: string; arguments?: Record<string, unknown> },
  ): 'allow' | { verdict: 'deny'; reason: string; blockedRule?: string } {
    if (!toolCall) return 'allow';
    const args = (toolCall.arguments ?? {}) as Record<string, unknown>;
    const decision = this.sentinelDecisions.get(sentinelDecisionKey(toolCall.name, args));
    if (decision && !decision.ok && decision.fatal) {
      return {
        verdict: 'deny',
        reason: decision.reason ?? 'blocked by security sentinel',
        blockedRule: `sentinel:${decision.probe ?? decision.category}`,
      };
    }
    return 'allow';
  }

  /** Last correction action, for the UI/status surface. */
  getLastCorrectionAction(): CorrectionAction | null {
    return this.lastCorrectionAction;
  }

  /**
   * Run one USER/automation request, including the run-continuity loop.
   *
   * A single `chat()` call handles turn-cap checkpoints internally (the core
   * keeps the same conversation). This wrapper handles the stops the core
   * cannot resume by itself — a stalled stream, or a guard that stopped the
   * turn because its steer did not help — by starting a bounded new cycle with
   * a continuation prompt, exactly as a human pressing "continue" would.
   *
   * Only `runContinuity.mode = "auto"` resumes; `manual`/`off`, a user Stop, a
   * security stop and a spent run budget never do. The run's wall clock is
   * enforced across every resumed cycle, so the total is still bounded.
   */
  private async runTurn(input: string, origin: RunOrigin = 'user'): Promise<TurnUsage> {
    // Screenshots pasted/attached by the desktop live in narrowly-named temp
    // capture dirs. Pre-authorize those roots so auto/unattended turns can hand
    // the image to the vision model instead of silently denying it.
    try {
      for (const root of resolveTempCaptureGrants(input)) {
        preAuthorizeRoot(root, GLOBAL_SCOPE);
      }
    } catch { /* best-effort: never block a turn on capture path parsing */ }
    // A crash recovery restores the original origin and start time, so an
    // unattended run that dies mid-way is still eligible for auto-resume and
    // its wall clock is not reset by the resuming process.
    const runOrigin = this.pendingResumeOrigin ?? origin;
    const startedAt = this.pendingResumeStartedAt ?? Date.now();
    this.pendingResumeOrigin = null;
    this.pendingResumeStartedAt = null;
    const policy = this.resolveRunPolicy(runOrigin);
    this.recovery = new RecoveryController({
      enabled: policy.continuity !== 'off',
      // One steer per guard, then stop if it did not help.
      maxPerKind: 1,
      maxPerRun: 4,
    });
    this.lastGuardKind = null;
    this.lastTerminalStop = null;
    this.runStartedAt = startedAt;
    this.stallAutoRetries = 0;
    this.pendingStallRetry = null;
    // A fan-out sub-task has its own turn budget and result contract; resuming
    // it here would duplicate work the parent is already accounting for. A
    // slash command is not a task either (its effects are not idempotent).
    const canResume = policy.continuity === 'auto' && runOrigin !== 'fanout';
    this.maxRunResumes = canResume ? Math.min(5, Math.max(1, policy.maxCycles)) : 0;
    this.runResumes = 0;

    // Phase 3: persist "a run is in flight" BEFORE the first LLM call. If this
    // process dies, the next worker that binds the session finds the record and
    // resumes the task instead of leaving it silently half-done.
    const sessionId = this.agent?.getCurrentSessionId?.() ?? '';
    const persistable =
      policy.continuity !== 'off' && !!sessionId && runOrigin !== 'fanout' && !/^\//.test(input.trim());
    if (persistable) {
      writeRunState({
        version: 1,
        sessionId,
        input: input.slice(0, 4000),
        origin: runOrigin,
        permissionMode: this.getActiveMode(),
        startedAt,
        updatedAt: Date.now(),
      });
    }
    this.runInFlight += 1;
    try {
      let usage = await this.runTurnOnce(input, runOrigin);
      while (true) {
        // A user "retry" from the stall banner (pendingStallRetry) always wins:
        // it is an explicit request to restart from this checkpoint, whether or
        // not the cycle's terminal stop would be auto-resumable.
        const autoResume = this.resumableStopKind();
        const manualRetry = this.pendingStallRetry;
        this.pendingStallRetry = null;
        const resume = manualRetry ? { kind: 'stalled' as const, line: manualRetry } : autoResume;
        if (!resume) break;

        // TIER 1 — the user clicked "retry" on the stall banner: a single-shot
        // continuation from this checkpoint. It never counts against the
        // auto-retry cap and is not blocked by an explicit continueOn choice
        // (the click is the explicit choice) — but the total rollback switch
        // (continuity off) and the fan-out result contract still win.
        if (manualRetry) {
          if (policy.continuity === 'off' || runOrigin === 'fanout') {
            this.onLog?.('info', `[run-continuity] not stall-retrying after ${resume.kind}: continuity off / fan-out`);
            break;
          }
          if (policy.maxRunMs > 0 && Date.now() - this.runStartedAt >= policy.maxRunMs) {
            this.onLog?.('warn', `[run-continuity] not stall-retrying after ${resume.kind}: run wall clock exhausted`);
            break;
          }
          this.onLog?.('info', `[run-continuity] manual stall retry (banner "retry") requested: ${resume.line}`);
          this.onEvent?.({ type: 'auto_resume', attempt: 1, maxAttempts: 1, reason: 'stalled' });
          if (persistable) {
            writeRunState({
              version: 1,
              sessionId,
              input: input.slice(0, 4000),
              origin: runOrigin,
              permissionMode: this.getActiveMode(),
              startedAt,
              updatedAt: Date.now(),
            });
          }
          usage = await this.runTurnOnce(buildResumePrompt(resume.line), runOrigin);
          continue;
        }

        // TIER 2 — bounded stall self-heal. A `stalled` stop is a TRANSIENT
        // INFRA FAILURE (a half-dead upstream), not a budget boundary. Tiers
        // whose budget path covers stalled (auto tiers default: continueOn
        // includes it and maxRunResumes > 0) fall through to TIER 3 with the
        // full resume budget — and when THAT budget is spent, the exhaustion
        // stands (no extra retries behind it). Tiers with no resume budget
        // (manual continuity, e.g. token: maxRunResumes is 0) get the small
        // STALL_AUTO_RETRY_CAP budget instead — EXCEPT when the user explicitly
        // excluded 'stalled' from continueOn (an empty list is a deliberate
        // "never continue" choice).
        const stallBudgetOpen =
          resume.kind === 'stalled' &&
          policy.continueOn.includes('stalled') &&
          this.runResumes < this.maxRunResumes;
        if (resume.kind === 'stalled' && !stallBudgetOpen) {
          const stallBudgetExhausted =
            this.maxRunResumes > 0 &&
            policy.continueOn.includes('stalled') &&
            this.runResumes >= this.maxRunResumes;
          const stallExplicitlyExcluded = !policy.continueOnDefault && !policy.continueOn.includes('stalled');
          if (policy.continuity === 'off' || runOrigin === 'fanout' || stallExplicitlyExcluded || stallBudgetExhausted) {
            this.onLog?.('info', `[run-continuity] not stall-retrying after ${resume.kind}: continuity off / fan-out / explicit continueOn / budget spent`);
            break;
          }
          if (this.stallAutoRetries >= STALL_AUTO_RETRY_CAP) {
            this.onLog?.(
              'warn',
              `[run-continuity] stall auto-retry cap (${STALL_AUTO_RETRY_CAP}) reached; leaving the stalled stop to manual handling`,
            );
            break;
          }
          if (policy.maxRunMs > 0 && Date.now() - this.runStartedAt >= policy.maxRunMs) {
            this.onLog?.('warn', `[run-continuity] not stall-retrying after ${resume.kind}: run wall clock exhausted`);
            break;
          }
          this.stallAutoRetries += 1;
          this.onLog?.(
            'info',
            `[run-continuity] auto-retry ${this.stallAutoRetries}/${STALL_AUTO_RETRY_CAP} after a stalled stream: ${resume.line}`,
          );
          this.onEvent?.({
            type: 'auto_resume',
            attempt: this.stallAutoRetries,
            maxAttempts: STALL_AUTO_RETRY_CAP,
            reason: 'stalled',
          });
          if (persistable) {
            writeRunState({
              version: 1,
              sessionId,
              input: input.slice(0, 4000),
              origin: runOrigin,
              permissionMode: this.getActiveMode(),
              startedAt,
              updatedAt: Date.now(),
            });
          }
          usage = await this.runTurnOnce(buildResumePrompt(resume.line), runOrigin);
          continue;
        }

        // TIER 3 — Budget-gated resumes (turn cap, guard stops, repetition,
        // and stalled stops on auto-continuity tiers).
        if (this.runResumes >= this.maxRunResumes) break;
        if (!policy.continueOn.includes(resume.kind)) break;
        if (policy.maxRunMs > 0 && Date.now() - this.runStartedAt >= policy.maxRunMs) {
          this.onLog?.(
            'warn',
            `[run-continuity] not resuming after ${resume.kind}: run wall clock exhausted`,
          );
          break;
        }
        this.runResumes += 1;
        this.onLog?.(
          'info',
          `[run-continuity] auto-resume ${this.runResumes}/${this.maxRunResumes} after ${resume.kind}: ${resume.line}`,
        );
        this.onEvent?.({
          type: 'auto_resume',
          attempt: this.runResumes,
          maxAttempts: this.maxRunResumes,
          reason: resume.kind,
        });
        if (persistable) {
          // Refresh the heartbeat on every resumed cycle so an old-but-live
          // run is not mistaken for a stale one while it keeps working.
          writeRunState({
            version: 1,
            sessionId,
            input: input.slice(0, 4000),
            origin: runOrigin,
            permissionMode: this.getActiveMode(),
            startedAt,
            updatedAt: Date.now(),
          });
        }
        usage = await this.runTurnOnce(buildResumePrompt(resume.line), runOrigin);
      }
      if (this.runResumes > 0 || this.stallAutoRetries > 0) {
        this.onLog?.(
          'info',
          `[run-continuity] run finished after ${this.runResumes} resume(s) + ${this.stallAutoRetries} stall auto-retry(ies)`,
        );
      }
      return usage;
    } finally {
      // Settled (done, user stop, security, spent budget) — nothing to recover.
      if (persistable) clearRunState(sessionId);
      // Merged delivery (bg.notifyMerge): release the turn's queued
      // notifications as one combined message.
      await this.flushMergedNotices();
      this.runInFlight = Math.max(0, this.runInFlight - 1);
      // The watcher's notification hook can fire inside the flush's own await
      // window (a wake turn settles in the same microtask stream as its job's
      // completion event), enqueueing an item AFTER the drain above. Without
      // this second pass it would wait for a turn that may never come. Once
      // the decrement above lands, new arrivals take the immediate path, so
      // one extra pass is complete.
      if (this.pendingMergedNotices.length > 0) await this.flushMergedNotices();
    }
  }

  /**
   * Phase 3: continue a run that a worker crash / app quit interrupted.
   *
   * The transcript was already persisted by the core, so this only needs a
   * continuation prompt — the same `buildResumePrompt()` used by the in-process
   * auto-resume, but triggered from the durable record instead of a stop reason.
   * Runs on the ORIGINAL origin: an interrupted unattended run stays eligible
   * for auto-resume and its wall clock continues.
   */
  async resumeRun(): Promise<{ ok: boolean; reason?: string }> {
    const sessionId = this.agent?.getCurrentSessionId?.() ?? '';
    if (!sessionId) return { ok: false, reason: 'no-session' };
    if (this.runInFlight > 0) return { ok: false, reason: 'busy' };
    const record = readRunState(sessionId);
    if (!record) return { ok: false, reason: 'no-interrupted-run' };
    const policy = this.resolveRunPolicy(record.origin as RunOrigin);
    if (policy.continuity === 'off') return { ok: false, reason: 'disabled' };
    if (policy.maxRunMs > 0 && Date.now() - record.startedAt >= policy.maxRunMs) {
      clearRunState(sessionId);
      this.onLog?.('info', '[run-continuity] not resuming: the interrupted run is past its wall clock');
      return { ok: false, reason: 'run-expired' };
    }
    const idle = Math.max(0, Math.round((Date.now() - record.startedAt) / 1000));
    this.onLog?.(
      'info',
      `[run-continuity] resuming an interrupted run (${record.origin}, ${idle}s in, ${record.input.slice(0, 80)})`,
    );
    this.pendingResumeOrigin = record.origin as RunOrigin;
    this.pendingResumeStartedAt = record.startedAt;
    try {
      await this.chat(
        buildResumePrompt(
          `the previous worker stopped while the task was still running (${record.origin})`,
        ),
      );
      return { ok: true };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.onLog?.('warn', `[run-continuity] resume failed: ${reason}`);
      return { ok: false, reason };
    } finally {
      // runTurn clears these when it starts; clear again so a chat() that
      // returned before runTurn (e.g. a slash/fan-out shortcut) cannot leak the
      // recovered origin/start time into the next user turn.
      this.pendingResumeOrigin = null;
      this.pendingResumeStartedAt = null;
    }
  }

  /** Drop the persisted interrupted run without continuing it. */
  discardRunRecovery(): { ok: boolean } {
    const sessionId = this.agent?.getCurrentSessionId?.() ?? '';
    if (sessionId) clearRunState(sessionId);
    return { ok: !!sessionId };
  }

  /**
   * The stall banner's "retry now" button: get unstuck without waiting for the
   * hard chunk-idle timeout.
   *
   *  - MID-RUN (the stalled cycle is still in flight): flag a one-shot stall
   *    retry and abort the half-dead stream. The running loop's
   *    {@link runTurnOnce} consumer picks the flag up when the aborted cycle
   *    ends and immediately restarts from the checkpoint.
   *  - POST-RUN (the cycle already ended `stalled` and no auto-resume fired,
   *    e.g. a manual-continuity tier that spent its retry cap): re-issue the
   *    continuation prompt as a fresh run, inheriting the original origin so
   *    its budgets/wall clock apply.
   */
  async retryStalledRun(): Promise<{ ok: boolean; reason?: string }> {
    const line =
      'the user requested a retry after the model stream stalled (no chunks in the idle window)';
    if (this.runInFlight > 0) {
      this.pendingStallRetry = line;
      this.abort();
      this.onLog?.('info', '[llm-stall] retry requested mid-run: aborting the stalled stream, the run loop will continue from the checkpoint');
      return { ok: true };
    }
    if (this.lastTerminalStop?.stopReason !== 'stalled') {
      return { ok: false, reason: 'no-stalled-run' };
    }
    const origin = this.currentRunOrigin || 'user';
    this.lastTerminalStop = null;
    this.pendingResumeOrigin = origin;
    this.pendingResumeStartedAt = this.runStartedAt ?? Date.now();
    this.onLog?.('info', `[llm-stall] retry requested after a stalled stop (origin ${origin}): re-running the continuation prompt`);
    void this.chat(buildResumePrompt(line)).catch((err) => {
      this.onLog?.('warn', `[llm-stall] stall retry failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    return { ok: true };
  }

  /**
   * Called after a session is bound (normal open, crash respawn, app restart).
   *
   * An interrupted run is either resumed automatically (unattended /
   * automation / wake: nobody is watching the tab) or surfaced to the user as a
   * one-click resume card. The check is cheap (one stat + one small read) and
   * never blocks the bind; the actual resume is detached.
   */
  private armCrashRecovery(sessionId: string): void {
    const record = readRunState(sessionId);
    if (!record) return;
    const policy = this.resolveRunPolicy(record.origin as RunOrigin);
    if (policy.continuity === 'off') {
      // Total rollback switch: crash recovery is off too.
      clearRunState(sessionId);
      return;
    }
    if (policy.maxRunMs > 0 && Date.now() - record.startedAt >= policy.maxRunMs) {
      clearRunState(sessionId);
      return;
    }
    const auto =
      record.origin === 'automation' ||
      record.origin === 'wake' ||
      record.permissionMode === 'unattended';
    this.onLog?.(
      'info',
      `[run-continuity] found an interrupted run for ${sessionId} (${record.origin}) — ${auto ? 'resuming' : 'offering resume'}`,
    );
    this.onEvent?.({
      type: 'run_recovered',
      sessionId,
      auto,
      origin: record.origin,
      startedAt: record.startedAt,
      ageMs: Date.now() - record.startedAt,
    });
    if (!auto) return;
    // Detached: a resume can run for hours and must not block startSession.
    void Promise.resolve()
      .then(() => this.resumeRun())
      .catch((err) => {
        this.onLog?.(
          'warn',
          `[run-continuity] auto-resume failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  /**
   * Why the cycle that just ended is resumable, or null when it is a real
   * terminal state (done, user stop, security, spent budget).
   */
  private resumableStopKind(): { kind: RunStopKind; line: string } | null {
    const stop = this.lastTerminalStop;
    if (!stop) return null;
    if (stop.stopReason === 'stalled') {
      return { kind: 'stalled', line: 'the model stream stalled before the task finished' };
    }
    if (stop.stopReason === 'turns_exhausted') {
      return { kind: 'turn_cap', line: 'the per-cycle turn budget was used up' };
    }
    // `deadline` is the core's bucket for harness-lifecycle kills. Only a
    // watchdog kill (a guard) is resumable; a real turn-deadline expiry and a
    // user/security abort are not (abortedByUser reports `abort`, security
    // reports `security`).
    if (stop.stopReason === 'deadline' && stop.abortReason === 'watchdog') {
      const kind = guardStopKind(this.lastGuardKind ?? 'thinking_loop');
      return { kind, line: GUARD_LINE[this.lastGuardKind ?? 'thinking_loop'] };
    }
    return null;
  }

  /**
   * One `chat()` cycle under the turn monitor; reports estimated usage.
   * This is the single choke point every agent.chat() in this service flows
   * through (single turn, fan-out sub-tasks), so `completion` reflects the
   * actual streamed text + thinking and `prompt` the live context size.
   */
  private async runTurnOnce(input: string, origin: RunOrigin = 'user'): Promise<TurnUsage> {
    const agent = this.agent;
    if (!agent) throw new Error('Agent not initialized');
    // Per-cycle captures: the terminal stop of THIS chat() and the guard (if
    // any) that ended it. A checkpoint/resume inside chat() keeps them clean.
    this.lastTerminalStop = null;
    this.lastGuardKind = null;
    const spend = this.getSpendContext();
    // Resolve the run budget ONCE per run and remember it: Phase 1/2 read it
    // back when a checkpoint must be continued or a guard kill must be turned
    // into a resumable pause.
    const runPolicy = this.resolveRunPolicy(origin);
    this.currentRunOrigin = origin;
    this.currentRunPolicy = runPolicy;
    // Stream idle is a spend-tier knob: subscription/free get 10 minutes so a
    // slow-but-healthy upstream is not killed as "stalled"; pay-per-call keeps
    // the core's 5-minute default. The core resolves this BELOW the user's
    // `acp.timeouts` config, so an explicit setting always wins.
    try {
      applyRuntimeTimeouts({ chunkIdleMs: runPolicy.streamIdleMs, toolExecMs: runPolicy.toolExecMs });
    } catch { /* applying a timeout must never break the turn */ }
    const monitor = new TurnMonitor({
      maxRepeat: spend.policy.maxRepeat,
      idleThinkingTokens: spend.policy.idleThinkingTokens,
    });
    monitor.setPromptBaseline(agent.context?.getTokenCount?.() ?? 0);
    this.activeMonitor = monitor;
    // The fail_seq storm threshold is a spend-tier knob: frugal tiers stop a
    // same-class failure storm early; the coding plan tolerates longer storms
    // so a model repairing bad args (or probing a flaky tool) doesn't get cut
    // off mid-repair.
    this.activeRepMonitor = new RepetitionMonitor({ maxFailSeq: spend.policy.failSeqMax });
    this.beginCorrectionTurn(input);

    // Rate-limit the main chat path (distinct from callLlm which handles
    // sub-agent decomposition). Acquire before every turn; report after so
    // the main-process registry can aggregate across all open session tabs.
    const providerName = this.getActiveProvider();
    const providerCfg = agent.config.getProvider(providerName);
    const family = inferProviderFamily(providerCfg?.baseUrl);
    const rpm = spend.policy.rpm;
    await this.rateLimiter.acquire(family, rpm);

    // Apply the per-cycle turn floors (see resolveRunPolicy): coding/free always,
    // unattended/automation on any tier, token only when the user opted in.
    // Save BOTH the parent chat budget (agent.maxTurns) and the per-role
    // sub-agent budgets, then restore unconditionally in the finally below —
    // the core resets `currentTurn` each chat cycle but NOT `maxTurns`, so a
    // leak here would poison every later task and post-abort session.
    const originalMaxTurns = agent.maxTurns;
    let restoreSubAgentTurns: (() => void) | null = null;
    if (runPolicy.turnsPerCycle > 0) {
      // Floor, never ceiling: a user-configured value above the floor is
      // preserved (Math.max against the configured baseline).
      const configuredMaxTurns = agent.config.getMaxTurns?.() ?? originalMaxTurns;
      agent.maxTurns = Math.max(configuredMaxTurns, originalMaxTurns, runPolicy.turnsPerCycle);
      if (runPolicy.subAgentTurnsPerCycle > 0) {
        try {
          const snapshot = agent.config.getSubAgentMaxTurnsSnapshot(RELAXABLE_SUBAGENT_ROLES);
          const relaxed: Record<string, number> = {};
          for (const [role, turns] of Object.entries(snapshot)) {
            relaxed[role] = Math.max(turns, runPolicy.subAgentTurnsPerCycle);
          }
          agent.config.setSubAgentMaxTurnsInMemory(relaxed);
          restoreSubAgentTurns = () => agent.config.setSubAgentMaxTurnsInMemory(snapshot);
        } catch (err) {
          this.onLog?.('warn', `run policy: sub-agent budget override failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      this.onLog?.(
        'info',
        `[run-policy] ${runPolicy.reason} · maxTurns ${originalMaxTurns}→${agent.maxTurns}`,
      );
    }

    // Hand the run-level budget to the core (Phase 1). The per-cycle turn cap
    // is a CHECKPOINT: the core keeps the same conversation/tools/plan and
    // starts a new cycle until one of these run limits is spent. A wall-clock
    // stop there is reported as a clean `run_budget` terminal, not an abort.
    try {
      agent.setRunPolicy?.({
        mode: runPolicy.continuity,
        maxCycles: runPolicy.maxCycles,
        maxRunMs: runPolicy.maxRunMs,
      });
    } catch (err) {
      this.onLog?.('warn', `run policy: core policy not applied: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      await agent.chat(input);
    } finally {
      // Restore turn budgets FIRST so no nested / follow-up path can inherit
      // the relaxed values. Unconditional — even on abort or chat() throwing.
      agent.maxTurns = originalMaxTurns;
      try { restoreSubAgentTurns?.(); } catch { /* never block cleanup */ }
      this.finalizeCorrectionTurn(input);
      this.activeMonitor = null;
      this.activeRepMonitor = null;
      this.cancelLlmStallWatchdog();
      this.toolCallsAcc = [];
      this.activeLedger = null;
      this.activeCorrection = null;
      this.activeSentinel = null;
      this.activeContract = null;
      this.mediaArtifacts = [];
      this.toolPolicy = null;
      this.sentinelReadOnly = false;
      this.resetCorrectionStep();
      const status = this.rateLimiter.getStatus(family, providerCfg?.baseUrl);
      if (status && this.onRateLimitReport) this.onRateLimitReport(status);
    }

    const usage = monitor.finish();
    return usage;
  }

  /**
   * Scope this worker's JobManager to the session it is bound to.
   *
   * The core's `JobManager.reconcile()` is written for the single-session
   * CLI/daemon: it adopts EVERY `running` row from the shared sessions.db
   * (`tracker.listJobs({ status: ['running'] })`). The desktop runs one worker
   * per tab against that same DB, so without scoping each tab's manager adopts
   * every other tab's jobs — it ticks them, can settle/rewrite their rows, and
   * its JobWatcher fires the terminal wake turn + progress text inside the
   * WRONG tab (e.g. a job launched in `E:\设备资源` waking the `D:\广东移动...`
   * tab, which then reports an unrelated failure).
   *
   * The tracker query already supports `sessionId`; the core call site is what
   * omits it. Inject it here, before the core's first reconcile runs. A worker
   * with no bound session adopts nothing — it cannot safely own a foreign row.
   */
  private scopeJobManagerToSession(mgr: JobManager): void {
    const tracker = (
      mgr as unknown as {
        tracker?: { listJobs?: (opts?: Record<string, unknown>) => unknown[] };
      }
    ).tracker;
    if (!tracker || typeof tracker.listJobs !== 'function') return;
    const original = tracker.listJobs.bind(tracker);
    tracker.listJobs = (opts?: Record<string, unknown>): unknown[] => {
      const sid = this.agent?.getCurrentSessionId?.() ?? '';
      if (!sid) return [];
      return original({ ...(opts ?? {}), sessionId: sid });
    };
  }

  /**
   * Attach the desktop JobWatcher to the lazily-created JobManager (one per
   * worker process; fires on first bg_job use or exec auto-route). Mirrors
   * the CLI's chat.ts attach with two host differences:
   *  - out-of-band rule text (stalled alerts, progress one-liners) is routed
   *    into the chat UI as text events; terminal completions are suppressed
   *    (emitCompletedText:false) because Agent.getBgJobManager already
   *    announces them via bg_job_event + a text summary, and a second line
   *    would duplicate in the conversation;
   *  - a wake turn runs through runTurn() — the same choke point as every
   *    user turn — so usage reporting, the repetition monitor, and the
   *    renderer's running-hold (turn_start/turn_end events) all apply.
   */
  private attachJobWatcher(mgr: JobManager): void {
    if (this.jobWatcher || !this.agent) return;
    const agent = this.agent;
    // Multi-tab isolation: scope the manager to THIS worker's session before
    // the core's first reconcile() (Agent.getBgJobManager calls it right after
    // onBgJobManagerReady) can adopt other tabs' running jobs.
    this.scopeJobManagerToSession(mgr);
    const cfg = agent.config.getWakeConfig();
    // Desktop host default: ON. An explicit value still wins in both
    // directions, in the same env > config overlay order getWakeConfig uses;
    // only the fallback default flips (the CLI keeps its conservative OFF).
    const rawEnabled = (agent.config.get() as unknown as { wake?: { enabled?: boolean } }).wake?.enabled;
    const env = process.env.NEXUS_WAKE_ENABLED;
    const enabled =
      env != null ? /^(1|true|yes|on)$/i.test(env.trim()) : (rawEnabled ?? true);
    const policy: JobWakePolicy = {
      enabled,
      cooldownMs: cfg.cooldownMs,
      maxTurnsPerHour: cfg.maxTurnsPerHour,
      kinds: new Set(cfg.kinds as WakeKind[]),
      stallAlertMs: cfg.stallAlertMs,
    };
    // Defence in depth: only forward events for jobs this worker owns. The
    // tracker scoping above already keeps foreign jobs out of the registry,
    // but a job explicitly tagged with another session must never render its
    // progress/terminal line, or fire a wake turn, in this tab. Events with no
    // session tag (legacy / test doubles) still pass.
    const ownsJob = (ev: { job?: { sessionId?: string } }): boolean => {
      const jobSid = ev.job?.sessionId;
      const sid = this.agent?.getCurrentSessionId?.() ?? '';
      return !(jobSid && sid && jobSid !== sid);
    };
    const scopedManager = {
      on: (event: string, listener: (ev: { job?: { sessionId?: string } }) => void) => {
        mgr.on(event, (ev: { job?: { sessionId?: string } }) => {
          if (ownsJob(ev)) listener(ev);
        });
      },
    } as unknown as JobManager;
    this.jobWatcher = new JobWatcher({
      manager: scopedManager,
      emitOutOfBand: (text: string) => {
        if (!text) return;
        this.onEvent?.({ type: 'text', text: text.endsWith('\n') ? text : text + '\n' });
      },
      emitCompletedText: false,
      wake: {
        policy,
        runWakeTurn: (req) => this.runWakeTurn(req),
        canWake: () => !this.wakeTurnRunning && !this.busy,
      },
      // H-2: dispatch external notifications (IM / mail) on terminal states.
      // The in-session summary is already emitted via emitOutOfBand above;
      // this hook adds the out-of-band push so a user who closed the app
      // still gets told a job failed.
      onJobNotification: (job, kind, summaryText) =>
        this.handleJobNotification(job, kind, summaryText),
      // Completed summaries (succeeded AND failed) carry the last output
      // lines so a failed push shows what the job actually did. The scoped
      // manager above only exposes on(), so read the tail from the real
      // manager (session-scoped registry, same ids the watcher sees).
      // Optional chaining: a host that wires a minimal manager stub (tests)
      // has no tailText — degrade to the pre-tail summary instead of throwing
      // (a thrown error would be swallowed by the watcher's try/catch and
      // silently kill the wake turn + notification for that event).
      tailText: (id, opts) => mgr.tailText?.(id, opts),
    });
  }

  /**
   * H-2: dispatch a background-job terminal notification to external channels
   * (feishu / telegram / SMTP mail). The in-session summary was already
   * emitted via emitOutOfBand; this method adds the out-of-band push so a
   * user who closed the app still gets told a job failed or succeeded.
   *
   * Routing is owned by the core's notify-router (decideRoute +
   * dispatchJobNotification). The desktop just feeds the result back as an
   * AgentEvent so the renderer can show "pushed to feishu:oc_xxx" or
   * "channel unavailable — run `nexus config channels notify set`".
   */
  private async handleJobNotification(
    job: import('nexus-coder/dist/src/jobs/types.js').BgJob,
    kind: string,
    summaryText: string,
  ): Promise<JobNotificationResult> {
    const agent = this.agent;
    const baseResult: JobNotificationResult = {
      jobId: job.id,
      kind,
      summary: summaryText,
    };

    // No agent / no config → session-only (pre-H-2 behaviour).
    if (!agent?.config) {
      this.onEvent?.({ type: 'job_notification_unavailable', ...baseResult, reason: 'agent not initialized' });
      return baseResult;
    }

    try {
      // Narrow reload only the mail/bg domains before routing so a
      // long-lived desktop worker does not keep using stale mail config.
      try {
        (agent.config as { reloadMailAndBg?: () => void }).reloadMailAndBg?.();
      } catch { /* notification must never fail because of the narrow reload */ }

      // Merged delivery (bg.notifyMerge): when ON, events that arrive while a
      // turn is running are held and sent as ONE combined message when that
      // turn ends (flushMergedNotices, called from runTurn's finally). The
      // in-session summary above already told the user; this only defers the
      // external push. Events with no active turn still dispatch immediately.
      const mergeOn =
        (agent.config as { getBgConfig?: () => { notifyMerge?: boolean } }).getBgConfig?.()?.notifyMerge === true;
      if (mergeOn && this.runInFlight > 0) {
        this.pendingMergedNotices.push({ job, kind, text: summaryText });
        const result: JobNotificationResult = {
          ...baseResult,
          externalDelivered: false,
          route: 'merged',
          reason: `merged: held until the current turn ends (${this.pendingMergedNotices.length} notification(s) queued)`,
        };
        this.onEvent?.({ type: 'job_notification_suppressed', ...result });
        return result;
      }

      const snapshot = snapshotFromConfig(agent.config);
      const res = await dispatchJobNotification(
        snapshot,
        job.notify,
        summaryText,
        undefined,
        {},
        { job, kind },
      );

      if (res.ok && res.route !== 'off' && res.route !== 'none') {
        const result: JobNotificationResult = {
          ...baseResult,
          externalDelivered: true,
          route: res.route,
          detail: res.detail,
        };
        this.onEvent?.({ type: 'job_notification', ...result });
        return result;
      }

      // Deliberate suppression is NOT a failure: route=off, or notifyOnProduct
      // silenced a succeeded job that produced no deliverable artifact, or the
      // bg.notifyLevel gate suppressed an event kind outside the level's set
      // (the router returns ok:true with a `suppressed: ...` detail). The in-session
      // summary already told the user the job finished, so surface a quiet
      // "suppressed" notice instead of the misleading "channel unavailable".
      if (res.ok && (res.route === 'off' || res.route === 'none')) {
        const detail = res.detail || '';
        const suppressed = detail.includes('suppressed');
        // Distinct router suppression reasons (notifyOnProduct vs notifyLevel)
        // carry their own detail; fall back to generic route-off wording only
        // when the router returned a plain off decision with no detail.
        const reason = suppressed
          ? detail
          : 'route off: external delivery disabled (in-session summary only)';
        const result: JobNotificationResult = {
          ...baseResult,
          externalDelivered: false,
          route: res.route,
          detail,
          reason,
        };
        this.onEvent?.({ type: 'job_notification_suppressed', ...result });
        return result;
      }

      // A genuine delivery failure (ok:false) — report to the session.
      const reason = res.reason || res.code || 'no usable route';
      const hint =
        res.route === 'channel'
          ? 'configure or repair an IM channel'
          : res.route === 'mail'
            ? 'configure SMTP mail and bg.notifyEmail in config.json'
            : "configure a route with `nexus config channels notify set <auto|channel|mail>`";
      const result: JobNotificationResult = {
        ...baseResult,
        externalDelivered: false,
        route: res.route,
        reason: `${reason} — ${hint}`,
      };
      this.onEvent?.({ type: 'job_notification_unavailable', ...result });
      return result;
    } catch (err) {
      const result: JobNotificationResult = {
        ...baseResult,
        externalDelivered: false,
        reason: `notification dispatch failed: ${err instanceof Error ? err.message : String(err)}`,
      };
      this.onEvent?.({ type: 'job_notification_unavailable', ...result });
      return result;
    }
  }

  /**
   * Merged delivery (bg.notifyMerge): dispatch everything queued by
   * handleJobNotification() as ONE combined external message per delivery
   * target (IM chat / mail address). Called from runTurn's finally — before
   * the turn stops being in flight — so notifications that arrive during the
   * flush still queue and go out with the NEXT turn (best effort: items
   * pending when the process dies are lost). Never throws into the turn's
   * settlement: a flush failure is reported as an event, not an error.
   */
  private async flushMergedNotices(): Promise<void> {
    try {
      await this.flushMergedNoticesInner();
    } catch (err) {
      this.onLog?.('warn', `[job-notify] merged flush failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async flushMergedNoticesInner(): Promise<void> {
    if (this.pendingMergedNotices.length === 0) return;
    const agent = this.agent;
    if (!agent?.config) {
      this.pendingMergedNotices = [];
      return;
    }
    // Drain atomically; late arrivals re-queue for the next turn.
    const items = this.pendingMergedNotices;
    this.pendingMergedNotices = [];

    try {
      (agent.config as { reloadMailAndBg?: () => void }).reloadMailAndBg?.();
    } catch { /* notification must never fail because of the narrow reload */ }
    const snapshot = snapshotFromConfig(agent.config);

    // ONE combined message per delivery target (channel chat / mail address).
    const groups = new Map<string, { target: import('nexus-coder/dist/src/jobs/types.js').BgJob['notify']; items: typeof items }>();
    for (const item of items) {
      const key = JSON.stringify(item.job.notify ?? null);
      let g = groups.get(key);
      if (!g) {
        g = { target: item.job.notify, items: [] };
        groups.set(key, g);
      }
      g.items.push(item);
    }

    for (const group of groups.values()) {
      const first = group.items[0];
      const ids = group.items.map((i) => i.job.id).join(', ');
      const mergedText = [
        `Background job notifications — merged delivery (${group.items.length} item${group.items.length === 1 ? '' : 's'}):`,
        ...group.items.map((i) => i.text),
      ].join('\n\n---\n\n');
      // The level gate is per-kind; gate the whole group on its strictest
      // kind (progress is the rarest, so it wins the group when mixed).
      const gateKind = group.items.some((i) => i.kind === 'progress') ? 'progress' : first.kind;

      let res: Awaited<ReturnType<typeof dispatchJobNotification>>;
      try {
        res = await dispatchJobNotification(
          snapshot,
          group.target,
          mergedText,
          undefined,
          {},
          { job: first.job, kind: gateKind },
        );
      } catch (err) {
        const result: JobNotificationResult = {
          jobId: first.job.id,
          kind: 'merged',
          summary: mergedText,
          externalDelivered: false,
          reason: `merged dispatch failed: ${err instanceof Error ? err.message : String(err)} (${ids})`,
        };
        this.onEvent?.({ type: 'job_notification_unavailable', ...result });
        continue;
      }

      if (res.ok && res.route !== 'off' && res.route !== 'none') {
        const result: JobNotificationResult = {
          jobId: first.job.id,
          kind: 'merged',
          summary: mergedText,
          externalDelivered: true,
          route: res.route,
          detail: `merged(${group.items.length}): ${ids}${res.detail ? ` — ${res.detail}` : ''}`,
        };
        this.onEvent?.({ type: 'job_notification', ...result });
        continue;
      }

      // Same deliberate-suppression wording as the immediate path.
      const suppressed = (res.detail || '').includes('suppressed');
      const result: JobNotificationResult = {
        jobId: first.job.id,
        kind: 'merged',
        summary: mergedText,
        externalDelivered: false,
        route: res.route,
        detail: res.detail,
        reason: res.ok
          ? suppressed
            ? res.detail
            : `merged batch not delivered: route off (${ids})`
          : res.reason || res.code || 'no usable route',
      };
      this.onEvent?.(
        res.ok
          ? { type: 'job_notification_suppressed', ...result }
          : { type: 'job_notification_unavailable', ...result },
      );
    }
  }

  /**
   * Run one background-job wake turn: inject the finished job's result as a
   * synthetic user message (buildWakePrompt carries the wake_turn_guard so
   * the model treats it as a job result, not a fresh request) and let the
   * agent react — continue testing, report the outcome, fix a failure —
   * without the user re-prompting. Gated by canWake (never mid-turn) and
   * the JobWatcher's cooldown/hourly ledger; failures are swallowed so a
   * wake turn can never crash the manager's event loop.
   */
  private async runWakeTurn(req: WakeTurnRequest): Promise<void> {
    if (this.wakeTurnRunning) return;
    this.wakeTurnRunning = true;
    this.wakeTurnPreempted = false;
    const run = (async () => {
      try {
        // A finished background job is not an invitation to keep going after a
        // turn that ended without evidence. Auto-advance resumes when the user
        // speaks again; until then the job result is just data.
        const blocked = this.autoAdvanceBlockedReason();
        if (blocked) {
          this.onLog?.('info', `Wake turn skipped — ${blocked}`);
          this.onEvent?.({
            type: 'wake_skipped',
            reason: blocked,
            jobId: req.job?.id,
          });
          return;
        }
        await this.runTurn(buildWakePrompt(req), 'wake');
      } catch (err) {
        if (this.wakeTurnPreempted) {
          this.onLog?.('info', 'Wake turn preempted by a new user message');
        } else {
          this.onLog?.('warn', `Wake turn failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      } finally {
        this.wakeTurnRunning = false;
      }
    })();
    this.wakeTurnPromise = run;
    try {
      await run;
    } finally {
      if (this.wakeTurnPromise === run) this.wakeTurnPromise = null;
    }
  }

  /**
   * Mid-turn follow-up: hand a prompt to the turn that is currently running so
   * it is merged into the live context at the next turn boundary, instead of
   * making the user wait for the whole in-flight turn to finish.
   *
   * Returns false when no turn is in flight (or the text is blank) — the caller
   * must then start a normal chat(). Consumption is asynchronous: the core emits
   * `steer_applied` when the text actually reaches the model.
   *
   * `rollback` additionally asks the core to discard everything the interrupted
   * turn produced. It is DESTRUCTIVE and stays gated on `contextWindow
   * .intentRollback` here even though the core also reads the flag — the desktop
   * is the surface that renders the button, so it is the right place to refuse a
   * rollback the user was never offered.
   */
  steer(input: string, rollback = false): boolean {
    if (!this.agent) return false;
    const allowRollback = rollback && (this.agent.config.getContextWindow?.()?.intentRollback ?? false);
    return this.agent.enqueueSteer(input, { rollback: allowRollback }) === true;
  }

  /**
   * Undo a rollback from a backup the core wrote under `~/.nexus/trash/rollback/`.
   * Null when the file is missing, unreadable, or belongs to another session.
   * Mid-turn the core defers the splice to the next turn boundary.
   */
  async restore(backupPath: string): Promise<{ restored: number } | null> {
    if (!this.agent) return null;
    return this.agent.restoreFromBackup(backupPath);
  }

  /**
   * Pre-turn work for messages that will actually reach the model:
   *  1. MCP cache warmup (capped at 5s) so the one-shot system prompt sees the
   *     git tools.
   *  2. A post-resume compression deferred by startSession().
   *  3. Proactive progressive summary when the token delta exceeds threshold.
   * Pure slash commands never call this — see SLASH_PREFLIGHT_COMMANDS.
   */
  private async runChatPreflight(): Promise<void> {
    const agent = this.agent;
    if (!agent) return;

    // Close the first-turn race between the hub tool cache and the core's
    // one-shot system-prompt assembly: the [Git Operations] policy block
    // (nexus-coder, byte-static) is gated on git_commit/git_push being visible
    // via agent.mcp.getAllTools() — which on the desktop is supplied by THIS
    // worker's mcpToolCache, filled fire-and-forget after init(). If the
    // first message lands before that, the gate misses and the block is
    // silently lost for the whole session (the prompt is assembled once).
    // A capped await here only when the cache is still empty AND the core
    // prompt is not yet built: later turns and already-populated caches pay
    // nothing, and a slow hub cannot stall the turn past 5s. The whole
    // warmup is best-effort: a stub/missing context method (unit tests) or
    // any failure must never break the turn.
    const warmupStart = Date.now();
    try {
      const ctx = agent.context as unknown as { hasRealSystemPrompt?: () => boolean };
      if (this.mcpToolCache.length === 0 && typeof ctx?.hasRealSystemPrompt === 'function' && !ctx.hasRealSystemPrompt()) {
        await Promise.race([
          this.refreshMcpToolCache(),
          new Promise((r) => setTimeout(r, 5000)),
        ]);
      }
    } catch { /* cache warmup must never break the turn */ }
    const warmupMs = Date.now() - warmupStart;
    if (warmupMs >= 250) this.onLog?.('info', `chat preflight: MCP warmup ${warmupMs}ms`);

    // A resumed session whose context exceeded 95% of the window had its
    // compression deferred out of startSession()/sessionReadyPromise. Run it
    // now, on the first real model turn, instead of blocking slash handling.
    await this.runPendingPostResumeCompress();

    // Proactive progressive summary: compress incrementally before the LLM call
    // when token delta since last summary exceeds the threshold. Prevents large
    // sudden compressions and keeps context fresh across long sessions.
    try {
      const cw = agent.config.getContextWindow?.();
      const ctx = agent.context;
      if (cw && ctx) {
        const delta = ctx.getTokenCount() - ctx.getLastSummaryTokenCount();
        if (delta >= ctx.getSummaryThresholdTokens() && ctx.getMessages().length >= ctx.getSummaryAfterMsgs() && ctx.getSummaryCount() < 20) {
          const started = Date.now();
          this.onLog?.('info', `chat preflight: proactive summarize start (${delta} tokens over threshold)`);
          try {
            await ctx.proactiveSummarize();
            this.onLog?.('info', `chat preflight: proactive summarize done in ${Date.now() - started}ms`);
          } catch (e) {
            this.onLog?.('warn', `chat preflight: proactive summarize failed after ${Date.now() - started}ms: ${(e as Error).message}`);
          }
        }
      }
    } catch { /* summary must never break the turn */ }
  }

  /**
   * Compress a resumed over-budget context on the first turn that needs the
   * model. The pending marker is consumed before awaiting so a failed/retried
   * compression cannot loop.
   */
  private async runPendingPostResumeCompress(): Promise<void> {
    const sid = this.pendingPostResumeCompress;
    if (!sid) return;
    const agent = this.agent;
    const current = agent?.getCurrentSessionId?.();
    this.pendingPostResumeCompress = null;
    if (!agent || !current || current !== sid) return;
    try {
      const tokenCount = agent.context.getTokenCount();
      const modelLimit = agent.config.getModelContextLimit(agent.provider?.model);
      const msgs = agent.context.getMessages();
      if (tokenCount > modelLimit * 0.95 && msgs.length >= 4) {
        const started = Date.now();
        this.onLog?.('info', `Session ${sid} resumes with ${tokenCount} tokens (>95% of ${modelLimit}); compressing before next turn…`);
        await agent.context.compress();
        this.onLog?.('info', `Post-resume compress done in ${Date.now() - started}ms`);
      }
    } catch (e) {
      this.onLog?.('warn', `Post-resume compress failed: ${(e as Error).message}`);
    }
  }

  async chat(input: string): Promise<void> {
    if (!this.agent) throw new Error('Agent not initialized');

    // M10: a background-job wake turn holds the session, and user messages used
    // to queue behind it forever ("Queued (n)" with no escape). A NEW user
    // message preempts the wake turn instead: abort it as a user interrupt
    // (H7 attribution) and await its unwinding before starting the user's
    // turn. The wake prompt still lands in context (abort keeps the partial
    // turn), so no job result is lost.
    if (this.wakeTurnRunning && this.wakeTurnPromise) {
      this.wakeTurnPreempted = true;
      this.onLog?.('info', 'New user message preempting the in-flight wake turn');
      this.agent.abort('user');
      await this.wakeTurnPromise;
    }

    if (this.agent.isBusy()) throw new Error('Agent is busy');

    const trimmedInput = input.trim();
    const isSlash = trimmedInput.startsWith('/');
    const isClear = /^\/clear(?:\s|$)/i.test(trimmedInput);
    const parsedSlash = isSlash ? this.parseSlash(trimmedInput) : null;
    // Slash commands that actually enter an LLM/context workflow keep the
    // pre-turn warmup + proactive summary. Inspection/control commands
    // (/paths, /status, /clear, /help, /model, ...) must NOT wait on the MCP
    // cache or a summary LLM call — on a long resumed session those ran before
    // the slash command and made /paths look hung for tens of seconds.
    const slashNeedsPreflight =
      isSlash && parsedSlash !== null && SLASH_PREFLIGHT_COMMANDS.has(parsedSlash.cmd);

    // A fresh user send starts with a clean stop state: the flag only gates a
    // fan-out batch that is CURRENTLY executing, never the next turn.
    this.stopRequested = false;

    if (!isSlash || slashNeedsPreflight) {
      await this.runChatPreflight();
    }

    // Check if fan-out execution should be used (plain prompts only).
    if (!isSlash && shouldUseFanout(input)) {
      await this.chatFanout(input);
      return;
    }
    
    // chat() resolves pending askUser with the next user input, otherwise runs a turn
    const anchorId = (isSlash && !isClear) ? this.persistSlashInput(input) : null;
    // /clear must NOT be persisted: the clear action itself is not a meaningful
    // conversation turn, and writing it to the DB would add a stale row that a
    // tab reopen would reload back into context — defeating the whole purpose.
    // Also: /clear must NOT use the slash-channel (slashTurn). If it did, the
    // core's emit("Context cleared.") would open a collapsible slash card, and
    // finalizeSlashTurn() would write an anchorId=null entry into the per-session
    // slash-log file. On every subsequent tab-switch / reload, insertSlashCards()
    // hits the "no anchorId → appendChild at end" fallback (renderer.ts:1639),
    // which is why the /clear card keeps reappearing at the conversation tail.
    // Route /clear through the plain-text channel instead so the output renders
    // as an ordinary message and no log entry is written.
    this.slashTurn = isSlash && !isClear ? { cmd: trimmedInput, anchorId: anchorId ?? undefined, buf: '' } : null;
    const bridged = await this.handleDagCommand(input);
    if (bridged) {
      this.finalizeSlashTurn();
      return;
    }

    // Auto-name session on first user message
    const sid = this.agent.getCurrentSessionId?.();
    if (sid) {
      try {
        const session = this.agent.session.get(sid);
        if (session && input.trim().length > 0) {
          // Check if session has default name (time-based format) or no name
          const hasDefaultName = !session.name || 
            session.name.trim() === '' ||
            /^Session \d{4}\/\d{1,2}\/\d{1,2} \d{2}:\d{2}:\d{2}$/.test(session.name);
          
          if (hasDefaultName) {
            const autoName = extractTopic(input.trim());
            if (autoName) {
              this.agent.session.rename(sid, autoName);
              this.onEvent?.({ type: 'sessionRenamed', sessionId: sid, name: autoName });
            }
          }
        }
      } catch (err) {
        // Log error for debugging but don't throw (non-critical feature)
        this.onLog?.('debug', `Auto-rename failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // One-time attachment RAG: for a normal turn (not a slash command) search
    // this session's transient attachment store and append the top passages.
    // Hybrid: auto-inject only while the set is small; larger sets are left to
    // the model via `attachments_search`. The appended block is stripped by the
    // core before persistence (stripExpansionSuffix handles "Attachment context").
    this.bindRagSession(sid ?? '');
    let effectiveInput = input;
    if (sid && !input.trim().startsWith('/') && ragHasAttachments(sid) && ragWithinBudget(sid)) {
      // startRound's selector decision is keyed on this input; drop the memo so
      // a re-send of the same text re-evaluates against the current store.
      this.resetAttachmentRagRoundCache();
      const hits = await ragSearchRanked(
        sid,
        input,
        ATTACH_AUTO_INJECT_TOP_K,
        await this.attachmentEmbeddingProvider(),
        (msg) => logger.warn(`[attachment-rag] ${msg}`),
      );
      if (hits.length) {
        // The outline tells the model which chunks it did NOT receive, so a
        // single 24-chunk file is navigable instead of just the top-6 slice.
        const block = ragContextBlock(hits, ragOutline(sid));
        this.onLog?.('debug', `attachment-rag: injected ${hits.length} chunk(s) from ${ragList(sid).length} attachment(s)`);
        effectiveInput = input + block;
      }
    }

    await this.runTurn(effectiveInput);
    // /clear wipes the in-memory context but DB rows persist; snapshot a token
    // baseline so the side-panel counter restarts from ~0 instead of continuing
    // to show the cumulative total, then tell the UI to refresh immediately.
    if (isClear) {
      const clearedSid = this.agent.getCurrentSessionId?.();
      if (clearedSid) {
        // Snapshot the raw total BEFORE deletion so the baseline remains valid
        // (it is keyed on the pre-delete MAX(id); after deletion the raw counter
        // drops to 0 and max(0, 0 − baseline) = 0, which is correct).
        await this.recordContextClearBaseline(clearedSid);
        // Now actually delete every persisted row so a tab reopen does not
        // reload the old transcript back into context (the core's startSession
        // calls setMessages with every DB row — without this deletion the clear
        // would be undone the moment the user switches tabs).
        deleteAllSessionMessages(clearedSid);
        // The attachment RAG store is transient by design: /clear empties it too.
        ragClear(clearedSid);
      }
      // The context was wiped; a deferred post-resume compression is obsolete.
      this.pendingPostResumeCompress = null;
    }
    // Plain /go is run by the core's own slash handling (its executePlan stamps
    // the session metadata.projectDir with the sandbox ~/.nexus/tasks/outputs/<name>).
    // Mirror the /setdir side effects so the worker chdirs and the UI refresh
    // follows — /go --loop and /commit are already bridged separately in
    // runPlanExecution, which calls applyPlanProjectDir() itself.
    if (/^\/go(?:\s|$)/i.test(input.trim())) {
      const sid = this.agent.getCurrentSessionId?.();
      if (sid) await this.applyPlanProjectDir(sid);
    }
    this.finalizeSlashTurn();
  }

  /**
   * Fan-out execution mode.
   *
   * One prompt in, N sub-tasks out. Since the worker process cannot create
   * WorkerHost instances (Electron-only), the sub-tasks run SEQUENTIALLY in the
   * current worker — this is a fan-out, not a parallel run. Entered only when
   * ./fanout.ts sees an explicit signal (per-line task list or parallel
   * directive); the UI renders a card per sub-task.
   */
  private async chatFanout(prompt: string): Promise<void> {
    if (!this.agent) throw new Error('Agent not initialized');
    if (this.agent.isBusy()) throw new Error('Agent is busy');
    
    const sessionId = this.agent.getCurrentSessionId?.() ?? 'unknown';
    
    // Decompose only along explicit task boundaries; an atomic request or
    // implicit prose collapses to one part and runs as a normal turn below.
    const subTasks = await this.fallbackDecompose(prompt);

    if (subTasks.length <= 1) {
      // Single coherent task — skip the fan-out UI and run a normal single
      // turn so the agent (and its own planning tools) handles it directly.
      await this.runTurn(prompt, 'fanout');
      return;
    }
    
    // Persist the original user input exactly once (the visible transcript row)
    this.persistUserInput(prompt);
    
    // Store fan-out execution state in session metadata for persistence
    const fanoutState = {
      prompt,
      tasks: subTasks.map(t => ({
        id: t.id,
        description: t.description,
        prompt: t.prompt,
        status: 'pending' as const,
      })),
      startTime: Date.now(),
    };
    this.setSessionMetadata(sessionId, { 
      ...this.getSessionMetadata(sessionId),
      fanoutExecution: fanoutState 
    });
    
    // Emit fanout_start event
    this.onEvent?.({ 
      type: 'fanout_start', 
      sessionId, 
      prompt,
      tasks: subTasks.map(t => ({ id: t.id, description: t.description, status: 'pending' })),
    });
    
    // Track task results
    const taskResults: Array<{
      taskId: string;
      status: string;
      output: string;
      durationMs: number;
      error?: string;
      tokenUsage: { prompt: number; completion: number };
    }> = [];
    
    // Record a sub-task that was never (fully) run because the user stopped the
    // batch — persisted to metadata, surfaced to the card/sidebar as cancelled.
    const cancelTask = (task: SubTask): void => {
      taskResults.push({
        taskId: task.id,
        status: 'cancelled',
        output: task.description,
        durationMs: 0,
        error: 'Stopped by user',
        tokenUsage: { prompt: 0, completion: 0 },
      });
      this.updateFanoutTaskStatus(sessionId, task.id, 'cancelled');
      this.onEvent?.({
        type: 'fanout_task_progress',
        taskId: task.id,
        status: 'cancelled',
        description: task.description,
        error: 'Stopped by user',
      });
    };
    
    // Execute each sub-task sequentially. The core's abort() only interrupts the
    // currently running agent.chat(); the loop itself MUST also consult
    // stopRequested so a Stop halts the WHOLE batch instead of silently starting
    // the next sub-task with a brand-new AbortController.
    for (let i = 0; i < subTasks.length; i++) {
      const task = subTasks[i];
      
      // Stop landed while this task was queued (between sub-tasks) — cancel it
      // and everything still ahead, don't start fresh work after a Stop.
      if (this.stopRequested) {
        for (let j = i; j < subTasks.length; j++) cancelTask(subTasks[j]);
        break;
      }
      
      const startTime = Date.now();
      
      // Update metadata: task running
      this.updateFanoutTaskStatus(sessionId, task.id, 'running');
      
      // Emit fanout_task_progress: running
      this.onEvent?.({
        type: 'fanout_task_progress',
        taskId: task.id,
        status: 'running',
        description: task.description,
      });
      
      try {
        // Execute the sub-task using the existing agent.
        // This will properly handle turn_start/turn_end and persist to DB.
        // The prompt is wrapped in the shared worker markers so the persisted
        // row is classified as a worker block — hidden from the transcript and
        // excluded from the regenerate() user index — and the original request
        // is carried along as context, matching the sub-agent pipeline. Without
        // the markers each fragment would surface as its own visible user row.
        // Capture the actual agent text output so the card shows the real
        // response rather than the placeholder description.
        const prevOnEvent = this.onEvent;
        const textBuf: string[] = [];
        this.onEvent = (event: AgentEvent) => {
          if (event.type === 'text' && typeof event.text === 'string') textBuf.push(event.text);
          prevOnEvent?.(event);
        };

        const usage = await this.runTurn(this.wrapWorkerPrompt(task.prompt, prompt), 'fanout');

        this.onEvent = prevOnEvent;
        const actualOutput = textBuf.join('').trim();
        const durationMs = Date.now() - startTime;

        if (this.stopRequested) {
          // agent.chat() returns cleanly even when aborted mid-run — that "clean"
          // return is exactly how the core reports a Stop. Record this task (and
          // the remaining queue) as cancelled and halt the batch here.
          taskResults.push({
            taskId: task.id,
            status: 'cancelled',
            output: task.description,
            durationMs,
            error: 'Stopped by user',
            tokenUsage: { prompt: usage.prompt, completion: usage.completion },
          });
          this.updateFanoutTaskStatus(sessionId, task.id, 'cancelled');
          this.onEvent?.({
            type: 'fanout_task_progress',
            taskId: task.id,
            status: 'cancelled',
            description: task.description,
            error: 'Stopped by user',
          });
          for (let j = i + 1; j < subTasks.length; j++) cancelTask(subTasks[j]);
          break;
        }

        taskResults.push({
          taskId: task.id,
          status: 'succeeded',
          output: actualOutput || task.description,
          durationMs,
          tokenUsage: { prompt: usage.prompt, completion: usage.completion },
        });
        
        // Update metadata: task succeeded
        this.updateFanoutTaskStatus(sessionId, task.id, 'succeeded');
        
        // Emit fanout_task_progress: succeeded
        this.onEvent?.({
          type: 'fanout_task_progress',
          taskId: task.id,
          status: 'succeeded',
          description: task.description,
        });
      } catch (error) {
        const durationMs = Date.now() - startTime;
        const errorMsg = error instanceof Error ? error.message : String(error);
        
        // Preserve original task description in output
        taskResults.push({
          taskId: task.id,
          status: 'failed',
          output: task.description,
          durationMs,
          error: errorMsg,
          tokenUsage: { prompt: 0, completion: 0 },
        });
        
        // Update metadata: task failed
        this.updateFanoutTaskStatus(sessionId, task.id, 'failed');
        
        // Emit fanout_task_progress: failed
        this.onEvent?.({
          type: 'fanout_task_progress',
          taskId: task.id,
          status: 'failed',
          description: task.description,
          error: errorMsg,
        });
      }
    }
    
    // Keep fan-out state in metadata for history (don't delete)
    // This allows restoring the fan-out execution info when switching back to this session

    // Aggregate the real (estimated) usage across every sub-task so fanout_end
    // reports an honest total instead of hardcoded zeros (§ token accounting).
    const totalUsage = taskResults.reduce<TurnUsage>(
      (acc, r) => ({
        prompt: acc.prompt + (r.tokenUsage?.prompt ?? 0),
        completion: acc.completion + (r.tokenUsage?.completion ?? 0),
        thinkingChars: acc.thinkingChars,
        textChars: acc.textChars,
        thinkingDeltas: acc.thinkingDeltas,
        thinkingEstimate: acc.thinkingEstimate,
      }),
      { ...EMPTY_USAGE },
    );

    // Emit fanout_end event
    this.onEvent?.({
      type: 'fanout_end',
      sessionId,
      tasks: taskResults,
      tokenUsage: totalUsage,
    });
  }

  /**
   * Update task status in session metadata.
   */
  private updateFanoutTaskStatus(
    sessionId: string, 
    taskId: string, 
    status: string
  ): void {
    const meta = this.getSessionMetadata(sessionId);
    const fanoutState = (meta.fanoutExecution ?? meta.parallelExecution) as {
      tasks: Array<{ id: string; status: string }>;
    } | undefined;
    
    if (fanoutState?.tasks) {
      const task = fanoutState.tasks.find(t => t.id === taskId);
      if (task) {
        task.status = status as any;
        // Sessions written before the fan-out rename carry `parallelExecution`.
        // Move them onto the new key so the legacy one drains away.
        if (!meta.fanoutExecution && meta.parallelExecution) {
          meta.fanoutExecution = meta.parallelExecution;
          delete meta.parallelExecution;
        }
        this.setSessionMetadata(sessionId, meta);
      }
    }
  }

  /**
   * Wrap a fallback sub-task prompt in the shared worker markers so the row this
   * worker persists is filtered from the transcript and ignored by the
   * regenerate() user index (constants.ts isWorkerPrompt / isWorkerBlockText).
   * The original request is embedded as context — mirroring how the real
   * sub-agent pipeline builds its [Project Directory] / [Original Request]
   * blocks — so each fragment still executes with full user intent.
   */
  private wrapWorkerPrompt(taskPrompt: string, originalPrompt: string): string {
    return `[Original Request]\n${originalPrompt}\n\n---\n\n${taskPrompt}`;
  }

  /**
   * Fallback decomposition: cut the prompt along explicit task boundaries.
   *
   * The rule (and every guard) lives in ./fanout.ts. `planFanoutClauses`
   * returns [] whenever the prompt must stay one turn — no explicit signal, an
   * atomic artifact request, a single instruction, or a flood of fragments.
   */
  private async fallbackDecompose(prompt: string): Promise<Array<{
    id: string;
    description: string;
    prompt: string;
  }>> {
    // Detect language for bilingual-aware description generation.
    const { detectLanguage } = await import('../shared/lang-detect.js');
    const isZh = detectLanguage(prompt) === 'zh-CN';
    const single = [{
      id: 'task_1',
      description: isZh ? '完成用户请求' : 'Complete user request',
      prompt: prompt,
    }];

    const parts = planFanoutClauses(prompt);
    if (parts.length === 0) return single;

    // Frugal spend tiers cap parallel sub-tasks (each burns tokens): keep only
    // the leading clauses, in priority order.
    const cap = this.getSpendContext().policy.fanoutCap;
    const capped = cap > 0 ? parts.slice(0, cap) : parts;

    return Promise.all(capped.map(async (part, index) => ({
      id: `task_${index + 1}`,
      description: await this.generateTaskDescription(part, index + 1, isZh),
      prompt: part,
    })));
  }

  /**
   * Generate a meaningful description for a sub-task.
   * Adapts to the detected language (zh-CN or en).
   */
  private async generateTaskDescription(part: string, index: number, isZh: boolean): Promise<string> {
    const maxLen = 50;
    const truncated = part.length > maxLen ? part.substring(0, maxLen) + '...' : part;
    return isZh ? `任务 ${index}：${truncated}` : `Task ${index}: ${truncated}`;
  }

  // ---------------------------------------------------------------- DAG bridge
  // /commit, /revise and /go --loop are implemented on the interactive CLI path
  // only (src/cli/chat.ts); the core's runRemoteSlashCommand allowlist rejects
  // them over a remote channel. This desktop-side bridge routes them straight
  // onto the core's public plan methods so the desktop gets the same behaviour
  // with zero core changes.

  /** Parse a `/cmd args` line. Returns null for non-slash / malformed input. */
  private parseSlash(input: string): { cmd: string; args: string[] } | null {
    if (!input.startsWith('/')) return null;
    const parts = input.split(/\s+/);
    const raw = parts[0] ?? '';
    if (raw.length <= 1) return null;
    return { cmd: raw.slice(1).toLowerCase(), args: parts.slice(1) };
  }



  private emitText(text: string): void {
    if (this.slashTurn) {
      this.pushSlashText(text);
      return;
    }
    this.onEvent?.({ type: 'text', text });
  }

  /** Route a chunk of slash output to the UI as a collapsible card and buffer
   *  it for the per-session log file. Emits `slash_start` on the first chunk so
   *  the renderer opens exactly one card per command, then `slash` deltas. */
  private pushSlashText(text: string): void {
    const t = this.slashTurn;
    if (!t) return;
    if (t.buf === '') {
      this.onEvent?.({ type: 'slash_start', command: t.cmd, anchorId: t.anchorId });
    }
    t.buf += text;
    this.onEvent?.({ type: 'slash', text });
  }

  /** Finalize the active slash turn: append the buffered output to the
   *  per-session markdown log and tell the renderer to close the card. Always
   *  emits `slash_end` (even for empty output) so the renderer can drop a
   *  card that never received real content. */
  private finalizeSlashTurn(): void {
    const t = this.slashTurn;
    this.slashTurn = null;
    if (!t) return;
    const sid = this.agent?.getCurrentSessionId?.();
    const hasContent = t.buf.trim().length > 0;
    if (hasContent && sid) {
      try {
        appendSlashLog(sid, {
          ts: new Date().toISOString(),
          command: t.cmd,
          anchorId: t.anchorId,
          content: t.buf,
        });
      } catch (e) {
        this.onLog?.('warn', `Slash log write failed: ${(e as Error).message}`);
      }
    }
    this.onEvent?.({ type: 'slash_end', anchorId: t.anchorId, command: t.cmd });
  }

  /** Returns true when the input was consumed by the DAG bridge. */
  private async handleDagCommand(input: string): Promise<boolean> {
    if (!this.agent) return false;
    const trimmed = input.trim();
    const parsed = this.parseSlash(trimmed);
    if (!parsed) {
      // Bare /revise armed revise mode — the next plain message is the fix.
      if (this.pendingRevise) {
        this.pendingRevise = false;
        this.persistUserInput(trimmed);
        await this.runRevise(trimmed);
        return true;
      }
      return false;
    }
    // Any slash command cancels a pending bare-/revise prompt.
    this.pendingRevise = false;
    const { cmd, args } = parsed;
    if (cmd === 'manual' || cmd === 'help') {
      // Core registry owns the manual text and its i18n. Desktop only appends
      // commands/features that are desktop-specific and not in core registry.
      let text = '';
      try {
        const { getManualText } = await import('nexus-coder/dist/src/slash/registry.js');
        text = getManualText(this.agent);
      } catch {
        text = '';
      }
      const lang = this.agent?.config?.getLanguage?.() ?? 'en';
      if (lang === 'zh-CN') {
        text += '\n' +
          'Desktop（Nexus Desktop）专用：\n' +
          '  /chcwd [path]                              临时切换运行目录（不持久化）\n' +
          '  /setdir [path]                             同时切换 worker 运行目录（desktop 行为）\n' +
          '  /rename-project <name>                     重命名项目目录、DB 与元数据（小写+连字符）\n' +
          '  /billing [mode]                            设置供应商计费模式：token | coding | free | status | auto\n' +
          '  /compact                                   压缩当前上下文，释放窗口空间\n' +
          '  定时自动化：没有 slash 命令 —— 在会话里直接说“创建一个定时任务…”\n' +
          '    agent 会调用 automation_create；立即运行 / 启停 / 历史在侧边栏 ⏰ Automations 面板。\n' +
          '    查询可直接问：“列出我的自动化 / 查看运行历史”。\n';
      } else {
        text += '\n' +
          'Desktop (Nexus Desktop) only:\n' +
          '  /chcwd [path]        Temporarily switch runtime working directory (not persisted)\n' +
          '  /setdir [path]       (desktop) also switches the worker now (core records only projectDir)\n' +
          '  /rename-project <name>  Rename project across dirs, DB, and metadata (lowercase+hyphens)\n' +
          '  /billing [mode]      Set how this provider bills: token | coding | free | status | auto\n' +
          '  /compact             Compress the current context (summarize/truncate) to free window space\n' +
          '  Scheduled automations: no slash command — ask in-session ("create a scheduled task: …")\n' +
          '    and the agent calls automation_create; run-now / enable / history live in the sidebar\n' +
          '    ⏰ Automations panel. Query: ask for "list my automations / run history".\n';
      }
      this.emitText(text + '\n');
      return true;
    }
    if (cmd === 'revise') {
      await this.runRevise(args.join(' ').trim());
      return true;
    }
    if (cmd === 'commit') {
      await this.runPlanExecution(args, true);
      return true;
    }
    if (cmd === 'go' && args.some((a) => a.startsWith('--loop'))) {
      await this.runPlanExecution(args, false);
      return true;
    }
    if (cmd === 'rename') {
      const newName = args.join(' ').trim();
      if (newName) {
        const sid = this.agent.getCurrentSessionId?.();
        if (sid) {
          this.agent.session.rename(sid, newName);
          this.emitText(`Session renamed to: ${newName}\n`);
          this.onEvent?.({ type: 'sessionRenamed', sessionId: sid, name: newName });
        }
      } else {
        this.emitText('Usage: /rename <new name>\n');
      }
      return true;
    }
    if (cmd === 'rename-project') {
      const newName = args.join(' ').trim();
      if (newName) {
        await this.renameProject(newName);
      } else {
        this.emitText('Usage: /rename-project <new-name>\n');
      }
      return true;
    }
    if (cmd === 'depth') {
      // /depth | /depth switch <level> | /depth set <level> | /depth <level>
      const sub = (args[0] || '').toLowerCase();
      const levelArg = sub === 'switch' || sub === 'set' ? (args[1] || '') : (args[0] || '');
      if (!levelArg) {
        this.emitText(`Current depth: ${this.getActiveDepth()}\n`);
      } else {
        const valid = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
        const level = valid.includes(levelArg) ? levelArg : null;
        if (!level) {
          this.emitText(`Invalid depth: "${levelArg}". Valid: ${valid.join(' | ')}\n`);
        } else {
          await this.setDepthOverride(level);
          this.emitText(`Depth set: ${level}\n`);
        }
      }
      return true;
    }
    if (cmd === 'setdir' || cmd === 'chcwd') {
      // Help flags are intercepted before any path resolution (a folder could
      // legitimately be named "help", but "setdir help" is far more likely to be
      // someone asking for usage).
      const isHelp = args.length === 0 && false ||
        args.some((a) => /^(help|-h|--help|\?)$/i.test(a));
      if (isHelp) {
        this.emitText(
          cmd === 'setdir'
            ? 'Usage: /setdir [path]\n  Persistently bind this session to a project directory: the worker chdirs now and projectDir is recorded so a later resume re-opens here. With no path, uses the current folder.\n'
            : 'Usage: /chcwd [path]\n  Temporarily switch this session\'s runtime working directory (does NOT persist to metadata). With no path, uses the current folder.\n',
        );
        return true;
      }
      const sid = this.agent.getCurrentSessionId?.();
      if (!sid) {
        this.emitText('No active session. Open or create a session first.\n');
        return true;
      }
      const rawPath = args.join(' ').trim();
      const target = !rawPath ? process.cwd() : isAbsolute(rawPath) ? rawPath : resolve(process.cwd(), rawPath);
      await this.setCwd(target);
      if (cmd === 'setdir') {
        // /setdir — explicit, permanent counter to the transient folder-button
        // switch (which never rebinds a session that already owns a project).
        // Rebase the sentinel directly too (the core event handler does the
        // same) so this path is safe even before/without an emitted event.
        this.activeSentinel?.setRoot(target);
        this.agent.setProjectLocation?.(target, { projectDir: target });
        // Persist projectDir into session metadata so the desktop renderer's
        // sidebar project row and a later resume / resolveProjectDir can read it
        // (setProjectLocation only records it in the agent's own project state).
        try {
          this.setSessionMetadata(sid, { projectDir: target });
        } catch {}
        this.emitText(`Project directory set to ${target} (persisted)\n`);
      } else {
        this.emitText(`Working directory switched to ${target} (temporary)\n`);
        // /chcwd does NOT persist or rebind the project (that is /setdir's job),
        // but the sentinel and path-authorizer still need to know the new cwd is
        // in scope, or every subsequent write in that directory is denied as
        // "outside the authorized root". Check whether the target is already
        // authorized; if not, run the same authorization flow /setdir uses so the
        // user gets a one-time Allow/Deny card and the sentinel rebases to the
        // new working directory. This keeps /chcwd "temporary" (no metadata
        // persistence) while still making the new directory usable.
        try {
          const { getAuthorizedRoots, authorizePath: authPath, grantProjectRoot } =
            await import('nexus-coder/dist/src/desktop-api.js');
          const roots = getAuthorizedRoots();
          const isWithin = roots.some(
            (r) => {
              const norm = (p: string) => p.toLowerCase().replace(/\\/g, '/');
              const t = norm(target);
              const root = norm(r);
              return t === root || t.startsWith(root.endsWith('/') ? root : root + '/');
            },
          );
          if (!isWithin) {
            const ok = await authPath(target);
            if (ok) {
              grantProjectRoot(target);
              this.activeSentinel?.setRoot(target);
              this.emitText(`Path authorized for ${target}\n`);
            } else {
              this.emitText(`Path ${target} is not authorized. Write operations there will be blocked.\n`);
            }
          } else {
            // Already authorized: just rebase the sentinel so its immutable-zone
            // globs resolve relative to the new cwd.
            this.activeSentinel?.setRoot(target);
          }
        } catch (e) {
          this.onLog?.('warn', `/chcwd: authorization check failed: ${(e as Error).message}`);
        }
      }
      this.onEvent?.({ type: 'cwdChanged', cwd: target, sessionId: sid });
      return true;
    }
    if (cmd === 'bypass') {
      // Aliases / preset / persistence rules come from the same core helper the
      // CLI and slash registry use — the three entry points cannot drift
      // (session 47f9e6c7, §7.9).
      const resolution = resolveBypassArg(args[0]);
      const text = permissionStatusText();
      // The allowlist is ONE shared persisted list. Never dump its tool names
      // here: prompt/basic do not consult it, so a long comma-joined list reads
      // as "these tools are pre-approved" when they still ask. The core helper
      // reports only a count + whether it is active, exactly like the CLI.
      const renderStatus = () => {
        const live = this.agent?.config?.getPermissions?.() ?? { mode: 'basic' as const, allowlist: [] };
        const view = formatPermissionStatus(live, text);
        this.emitText(`${view.heading}\n`);
        this.emitText(`  ${text.modeLabel} ${view.mode}\n`);
        this.emitText(`  ${view.allowlist}\n`);
      };
      if (resolution.kind === 'help') {
        this.emitText(`${BYPASS_USAGE}\n`);
        for (const line of BYPASS_HELP_LINES) this.emitText(`${line}\n`);
      } else if (resolution.kind === 'status') {
        renderStatus();
      } else if (resolution.kind === 'invalid') {
        this.emitText(`${BYPASS_USAGE}\n`);
      } else {
        const { appliedPreset } = await this.setPermissionsOverride(resolution.mode);
        if (appliedPreset) this.emitText(`${text.presetApplied}\n`);
        this.emitText(`${bypassSuccessMessage(resolution.mode, text)}\n`);
        renderStatus();
      }
      return true;
    }
    if (cmd === 'compact') {
      // /compact is CLI_ONLY in the core registry (remote channels get
      // "Command /compact is not available over a remote channel"), so the
      // desktop intercepts it here and drives the core's own compression engine
      // directly — same behaviour, no core registry change needed.
      const msgs = this.agent.context.getMessages();
      const before = msgs.length;
      const tokensBefore = this.agent.context.getTokenCount();
      if (before < 4) {
        this.emitText('Not enough history to compress.\n');
      } else {
        // Resolve the limit against the ACTUAL in-memory provider (the session's
        // model override may differ from the persisted config model, whose name
        // might not even resolve a known context window).
        const modelLimit = this.agent.config.getModelContextLimit(this.agent.provider?.model);
        await this.agent.context.compress();
        const after = this.agent.context.getMessages().length;
        const tokensAfter = this.agent.context.getTokenCount();
        const saved = tokensBefore - tokensAfter;
        if (after === before && saved <= 0) {
          // The engine only compresses past its trigger threshold (85% of the
          // window by default); report the honest no-op instead of a fake
          // "Compressed 199 → 199 (0 tokens)" success line.
          const usage = modelLimit > 0 ? `${Math.round((tokensBefore / modelLimit) * 100)}%` : 'unknown';
          this.emitText(
            `Nothing to compress: context is at ${tokensBefore} tokens (${usage} of its ${modelLimit}-token window), below the compression trigger.\n`,
          );
        } else {
          this.emitText(`Compressed ${before} → ${after} messages (${tokensBefore} → ${tokensAfter} tokens).\n`);
        }
      }
      return true;
    }
    if (cmd === 'model' || cmd === 'models') {
      return this.handleModelSlash(args);
    }
    if (cmd === 'provider' || cmd === 'providers') {
      return this.handleProviderSlash(args);
    }
    if (cmd === 'billing' || cmd === 'spend') {
      return this.handleBillingSlash(args);
    }
    return false;
  }

  /**
   * Desktop `/model [switch|set] <model-id>`.
   *
   * The core registry's own `/model` calls `agent.switchModel`, which writes
   * the shared config.json. On a multi-tab desktop that hijacks every other tab
   * AND leaves `overrideModel` untouched, so `getActiveModel()` keeps reporting
   * the tab's previous override and the sidebar shows a model the session is no
   * longer on. Route the switch through the same in-memory override the toolbar
   * dropdown uses instead. Read-only forms (`/model` with no target) fall
   * through to the core, which renders them from the live provider object.
   */
  private async handleModelSlash(args: string[]): Promise<boolean> {
    if (!this.agent) return false;
    const target = args[0] === 'switch' || args[0] === 'set' ? args[1] : args[0];
    if (!target) return false;
    const from = this.getActiveModel();
    try {
      const { model } = await this.setModelOverride(target);
      this.emitText(`Model switched: ${from} → ${model}\n`);
    } catch (err) {
      this.emitText(`Switch failed: ${err instanceof Error ? err.message : String(err)}\n`);
    }
    return true;
  }

  /**
   * Desktop `/provider [switch|set] [<category>] <name>`.
   *
   * Only the `chat` category is intercepted: it is the per-session
   * (provider, model) pair, so it must go through `setProviderOverride` for the
   * same reason `/model` does. Everything else — `/provider`, `/provider
   * current`, `/provider list`, and `switch|set <vision|ocr|stt|tts> <name>` —
   * is either read-only or a genuinely global config selection, and falls
   * through to the core registry. `set` is an alias of `switch` (parity with
   * the CLI and the core registry). Output wording matches the core's so the
   * slash card reads identically either way.
   */
  private async handleProviderSlash(args: string[]): Promise<boolean> {
    if (!this.agent) return false;
    const cats = PROVIDER_CATEGORIES;
    if ((args[0] !== 'switch' && args[0] !== 'set') || !args[1]) return false;
    const isCategory = cats.includes(args[1]);
    const cat = isCategory ? args[1] : 'chat';
    const name = isCategory ? args[2] : args[1];
    if (!name || cat !== 'chat') return false;
    // Unknown name: let the core print its "Provider not found" + available list.
    if (!this.agent.config.listProviders().includes(name)) return false;
    try {
      const { provider, model } = await this.setProviderOverride(name);
      const p = this.agent.config.getProvider(provider);
      this.emitText(`Chat provider switched to: ${provider} (${p.type})\n`);
      this.emitText(`Model: ${model}\n`);
    } catch (err) {
      this.emitText(`Switch failed: ${err instanceof Error ? err.message : String(err)}\n`);
    }
    return true;
  }

  /**
   * Desktop `/billing [status|token|coding|free|auto]` (alias `/spend`).
   *
   * Declares how the CURRENT provider bills so the harness can pace it. This is
   * the only place the spend mode is written — the model never sets it. Status
   * shows the effective mode + its source (manual/default) + the live policy;
   * `auto` clears the per-provider override and falls back to the global
   * default. The per-provider memory is persisted in `~/.nexus/desktop.json`
   * and remembered across sessions.
   */
  private async handleBillingSlash(args: string[]): Promise<boolean> {
    const spend = this.getSpendContext();
    const sub = (args[0] || 'status').toLowerCase();

    if (sub === 'status' || sub === '') {
      const override = safeReadSpendOverride();
      const runPolicy = this.resolveRunPolicy('user');
      const lines: string[] = [
        `Provider: ${spend.provider}`,
        `Spend mode: ${spend.mode} (${SPEND_MODE_LABEL[spend.mode]}) — ${spend.source === 'manual' ? 'manual' : 'default'}`,
        `Policy: ${describeSpendPolicy(spend.mode, override?.relax)}`,
        `Run: ${describeRunPolicy(runPolicy)}`,
      ];
      // Surface the effective idle-thinking override (per-tier value / master
      // off-switch) so the /billing status card stays truthful about why an
      // idle reminder does (or does not) fire.
      const idleOvr = readIdleThinkingOverride();
      if (
        idleOvr.enabled === false ||
        (idleOvr.perTier && idleOvr.perTier[spend.mode] !== undefined)
      ) {
        const effIdle = resolveIdleThinking(spend.mode, idleOvr.perTier, idleOvr.enabled);
        lines.push(
          `Idle warning: ${effIdle === 0 ? 'off' : `threshold ${effIdle}t`} (${spend.mode}).`,
        );
      }
      if (spend.hostChanged) {
        lines.push(
          'Note: this provider\'s baseUrl changed; its saved mode was ignored. Re-confirm with /billing <mode>.',
        );
      }
      // Point the user at the other budget surfaces when they ask about
      // "how long can a run stretch". The surfaces (config.json maxTurns /
      // desktop.json runContinuity + legacy spendMode.relax / correction.json
      // session.* / acp.timeouts.turnAbsoluteMs) are documented in
      // docs/agent-turn-budgets.md.
      lines.push(
        'Turn budgets: a per-cycle turn cap is a CHECKPOINT, not the end of the task — ' +
        'see docs/agent-turn-budgets.md (config.json maxTurns, desktop.json runContinuity, ' +
        'correction.json session.*).',
      );
      this.emitText(lines.join('\n') + '\n');
      this.onEvent?.({
        type: 'spend_mode',
        provider: spend.provider,
        mode: spend.mode,
        source: spend.source,
        // Set only when a manual entry exists but its host no longer matches:
        // the UI can then show the fallback explicitly instead of a stale tier.
        hostChanged: spend.hostChanged,
      });
      return true;
    }

    if (sub === 'long' || sub === 'continuity') {
      return this.handleLongRunSlash(args.slice(1));
    }

    if (sub === 'auto') {
      const res = writeProviderMode(spend.provider, spend.host, null);
      this.emitText(
        res.ok
          ? `Spend mode for "${spend.provider}" reset to the global default.\n`
          : `Failed to reset spend mode: ${res.error}\n`,
      );
      this.onEvent?.({ type: 'spend_mode', provider: spend.provider, mode: null, source: 'default' });
      return true;
    }

    const valid: SpendMode[] = ['token', 'coding', 'free'];
    if (!valid.includes(sub as SpendMode)) {
      this.emitText(`Unknown spend mode "${sub}". Valid: ${valid.join(' | ')} (or "auto" to reset).\n`);
      return true;
    }
    const mode = sub as SpendMode;
    const res = writeProviderMode(spend.provider, spend.host, mode);
    if (res.ok) {
      const override = safeReadSpendOverride();
      this.emitText(
        `Spend mode for "${spend.provider}" set to ${SPEND_MODE_LABEL[mode]} (${describeSpendPolicy(mode, override?.relax)}).\n`,
      );
      this.onEvent?.({ type: 'spend_mode', provider: spend.provider, mode, source: 'manual' });
    } else {
      this.emitText(`Failed to set spend mode: ${res.error}\n`);
    }
    return true;
  }

  /**
   * `/billing long` — the long-task continuity knob (desktop.json
   * `runContinuity`). Split out of `handleBillingSlash` because it answers a
   * different question ("how long may ONE run last?") than the spend mode
   * ("how does the provider bill?").
   *
   * Usage:
   *   /billing long                     status: settings + resolved policy
   *   /billing long auto|manual|off     set the continuity mode
   *   /billing long auto 240            …and the run wall clock (minutes)
   *   /billing long minutes 0           remove the wall-clock cap (0 = no cap)
   *   /billing long cycles 50           max checkpoint restarts per run
   *
   * Values are validated here so the user gets "out of range" instead of a
   * silent fallback to the tier default; the normalizer still re-checks them
   * before they are written.
   */
  private handleLongRunSlash(rest: string[]): boolean {
    const cur = readRunContinuitySection();
    const fmtMinutes = (m: number | undefined): string =>
      m === 0 ? 'no cap' : `${m ?? DEFAULT_RUN_CONTINUITY.maxMinutes} min`;
    if (rest.length === 0) {
      const policy = this.resolveRunPolicy('user');
      this.emitText(
        [
          `Run continuity: ${cur.mode ?? DEFAULT_RUN_CONTINUITY.mode} (auto|manual|off)`,
          `Run wall clock: ${fmtMinutes(cur.maxMinutes)}`,
          `Checkpoint cycles: ${cur.maxCycles ?? DEFAULT_RUN_CONTINUITY.maxCycles}`,
          `Effective for this tier: ${describeRunPolicy(policy)}`,
          'Set it with /billing long <auto|manual|off> [minutes] · /billing long minutes <n> · /billing long cycles <n>',
        ].join('\n') + '\n',
      );
      return true;
    }

    const patch: RunContinuitySettings = {};
    const first = rest[0].toLowerCase();
    const parseNum = (raw: string | undefined): number | null => {
      if (raw === undefined || !/^-?\d+$/.test(raw)) return null;
      return Number(raw);
    };

    if (first === 'auto' || first === 'manual' || first === 'off') {
      patch.mode = first;
      if (rest[1] !== undefined) {
        const n = parseNum(rest[1]);
        if (n === null || n < 0 || n > RUN_POLICY_LIMITS.maxMinutesMax) {
          this.emitText(
            `Minutes must be 0–${RUN_POLICY_LIMITS.maxMinutesMax} (0 = no wall-clock cap).\n`,
          );
          return true;
        }
        patch.maxMinutes = n;
      }
    } else if (first === 'minutes') {
      const n = parseNum(rest[1]);
      if (n === null || n < 0 || n > RUN_POLICY_LIMITS.maxMinutesMax) {
        this.emitText(
          `Usage: /billing long minutes <0-${RUN_POLICY_LIMITS.maxMinutesMax}> (0 = no cap).\n`,
        );
        return true;
      }
      patch.maxMinutes = n;
    } else if (first === 'cycles') {
      const n = parseNum(rest[1]);
      if (n === null || n < RUN_POLICY_LIMITS.maxCyclesMin || n > RUN_POLICY_LIMITS.maxCyclesMax) {
        this.emitText(
          `Usage: /billing long cycles <${RUN_POLICY_LIMITS.maxCyclesMin}-${RUN_POLICY_LIMITS.maxCyclesMax}>.\n`,
        );
        return true;
      }
      patch.maxCycles = n;
    } else {
      this.emitText(
        'Usage: /billing long [auto|manual|off] [minutes] | minutes <n> | cycles <n>.\n',
      );
      return true;
    }

    const res = writeRunContinuity(patch);
    if (!res.ok) {
      this.emitText(`Failed to save run continuity: ${res.error}\n`);
      return true;
    }
    const next = res.settings ?? {};
    const policy = this.resolveRunPolicy('user');
    this.emitText(
      `Run continuity: ${next.mode ?? DEFAULT_RUN_CONTINUITY.mode} · wall clock ${fmtMinutes(
        next.maxMinutes,
      )} · cycles ${next.maxCycles ?? DEFAULT_RUN_CONTINUITY.maxCycles}.\n` +
        `Effective for this tier: ${describeRunPolicy(policy)}\n`,
    );
    return true;
  }

  private async runRevise(instruction: string): Promise<void> {
    if (!this.agent) return;
    if (!this.agent.currentPlan) {
      this.emitText('No plan to revise. Use /plan <request>, then /go, then /revise.\n');
      return;
    }
    this.agent.enterReviseMode?.();
    if (instruction) {
      try {
        await this.agent.revisePlan(instruction);
      } catch (err) {
        this.emitText(`Revision failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    } else {
      this.pendingRevise = true;
      this.emitText(
        'Entering revise mode. Describe how to fix the failed breakpoint; the failed subgraph will be re-planned. /go to re-run, or /revise <fix> to revise inline.\n',
      );
    }
  }

  /** Shared /commit + /go --loop execution path (plan resolution incl. redo). */
  private async runPlanExecution(args: string[], commit: boolean): Promise<void> {
    if (!this.agent) return;
    const redo = args.includes('redo');
    let plan = this.agent.currentPlan;
    const sid = this.agent.getCurrentSessionId?.();
    if (!plan) {
      if (sid) {
        plan = this.agent.tracker.getGraphBySession(sid);
        if (plan) this.agent.currentPlan = plan;
      }
    } else if (!redo) {
      const hasWork = plan.nodes.some(
        (n: { status: string }) => n.status !== 'completed' && n.status !== 'cancelled',
      );
      if (!hasWork && sid) {
        const sessionGraph = this.agent.tracker.getGraphBySession(sid);
        if (sessionGraph && sessionGraph.id !== plan.id) {
          plan = sessionGraph;
          this.agent.currentPlan = sessionGraph;
        }
      }
    }
    if (!plan) {
      this.emitText('? No plan found. Use /plan <request> first.\n');
      return;
    }
    if (commit) this.agent.exitPlanMode?.();
    if (redo) {
      for (const n of plan.nodes) {
        n.status = 'pending';
        n.result = undefined;
        n.error = undefined;
        n.retryCount = 0;
        n.updatedAt = Date.now();
      }
      this.agent.tracker.updateGraph(plan);
      this.emitText(`? Reset ${plan.nodes.length} tasks to pending for redo.\n`);
    }
    const completed = plan.nodes.filter((n: { status: string }) => n.status === 'completed').length;
    const failed = plan.nodes.filter((n: { status: string }) => n.status === 'failed').length;
    const pending = plan.nodes.filter(
      (n: { status: string }) => n.status === 'pending' || n.status === 'in_progress',
    ).length;
    if (completed > 0) {
      this.emitText(`Resuming ? ${completed} done, ${failed} failed, ${pending} remaining.\n`);
    }
    this.emitText('Executing plan...\n');
    // §7.7: /go --loop, /commit and bare /revise bypass runTurn(), so without a
    // locally installed sentinel the security boundary is disabled for those
    // paths (activeSentinel=null → guardToolExecution always allows). Install
    // one for the duration of plan execution so the same function family has
    // the same security policy as a plain /go. No mode branch — identical in
    // prompt/auto/unattended (session 47f9e6c7).
    const ownsSentinel = !this.activeSentinel;
    if (ownsSentinel) {
      const base = loadCorrectionConfig();
      const cfg = applySpendScale(
        configForTaskKind(base, inferTaskKind(args.join(' '))),
        this.getSpendContext().policy.correctionScale,
      );
      this.activeSentinel = new SecuritySentinel({
        root: this.getCwd(),
        immutablePaths: cfg.immutablePaths,
        networkAllowlist: cfg.networkAllowlist,
        probeCountToFreeze: cfg.thresholds.safety.probeCountToFreeze,
      });
    }
    try {
      const result = await this.runPlanWithLoop(args);
      this.emitText(`? ${result}\n`);
    } catch (err) {
      this.emitText(`? Execution failed: ${err instanceof Error ? err.message : String(err)}\n`);
    } finally {
      if (ownsSentinel) this.activeSentinel = null;
    }
    // executePlan() stamped metadata.projectDir with the sandbox outputs dir;
    // finish the implicit setdir: chdir the worker, sync agent project state and
    // refresh the UI (rside project row + the open-project dir label).
    if (sid) await this.applyPlanProjectDir(sid);
  }

  /**
   * Run the current plan, honoring `/go --loop[=N|∞|config]` (mirrors the CLI
   * parse in src/cli/chat.ts). `--loop=0` → single run; `--loop`/`--loop=config`
   * → config loop.maxRounds; `--loop=∞/-1` → unlimited.
   */
  private async runPlanWithLoop(args: string[]): Promise<string> {
    const loopArg = args.find((a) => a.startsWith('--loop'));
    let loopOverride: number | null = null;
    if (loopArg) {
      let raw = loopArg.includes('=') ? loopArg.slice('--loop'.length + 1) : '';
      if (!raw) {
        const i = args.indexOf(loopArg);
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith('--')) raw = next;
      }
      if (raw === '' || raw === 'config') {
        loopOverride = null;
      } else if (raw === '∞' || raw === 'inf' || raw === 'infinity' || raw === '-1') {
        loopOverride = -1;
      } else {
        const n = Number.parseInt(raw, 10);
        loopOverride = Number.isInteger(n) ? n : null;
      }
    }
    const agent = this.agent;
    if (!agent) return 'Execution failed: agent not initialized';
    const loopCfg = agent.config.getLoopConfig();
    const maxRounds = loopOverride ?? loopCfg.maxRounds;
    return maxRounds !== 0
      ? await agent.executePlanWithLoop(maxRounds)
      : await agent.executePlan();
  }
  // ---------------------------------------------------------------------- end

  abort(): void {
    this.stopRequested = true;
    // H7: the desktop Stop button is a user-initiated stop, not a keypress.
    this.agent?.abort?.('user');
    // H2: stopping must not leave dangling permission cards — an orphaned
    // card would outlive the aborted turn (and its unref'd timer could fire
    // into the NEXT turn, auto-denying a prompt the user never saw). Release
    // every pending card as 'aborted' so the UI closes them with the reason.
    this.releasePendingPermissions([...this.pendingPermissions.keys()], 'aborted', 'aborted');
  }

  /**
   * Regenerate the assistant turn that follows the user message with id
   * `messageId` (the persisted `messages.id`, NOT a positional user index).
   *
   * The id is the stable anchor. A positional index was previously derived from
   * the renderer's `userMessageSeq` and re-applied to a fresh DB read; any row
   * that exists only in the DB (background-job wake prompts, `<user_steer>`
   * follow-ups, auto-continues) shifts that index, so the wrong prompt could be
   * targeted — and because the delete is an inclusive tail delete, several
   * later turns went with it. Resolving by id makes transcript edits immune to
   * index drift. Worker-block user rows are still rejected as targets.
   *
   * Desktop-only implementation — the core branch is untouched:
   *   1. read message rows directly from ~/.nexus/sessions.db,
   *   2. delete the target user message and everything after it,
   *   3. reload the agent's LLM context from the (now truncated) DB via
   *      startSession(sessionId),
   *   4. re-run the target prompt through chat() — which re-inserts the user
   *      message once, so the DB never accumulates a duplicate.
   */
  async regenerate(sessionId: string, messageId: number): Promise<void> {
    if (!this.agent) throw new Error('Agent not initialized');
    if (this.agent.isBusy())
      throw new Error('Agent is busy; wait for the current turn to finish');
    if (this.agent.getCurrentSessionId() !== sessionId) {
      throw new Error('Session mismatch: target session is not the active one');
    }
    const { getMessageRows, deleteMessagesFrom } = await loadSessionDb();
    const target = getMessageRows(sessionId).find(
      (r) => r.id === messageId && r.role === 'user' && !isWorkerPrompt(r),
    );
    if (!target) throw new Error(`Regenerate: no user message with id ${messageId}`);
    deleteMessagesFrom(sessionId, target.id);
    // NOTE: core signature is startSession(name?, sessionId?) — passing the id
    // in the first slot would CREATE a new session named after the id instead
    // of reloading the truncated one from the DB.
    await this.agent.startSession(undefined, sessionId);
    await this.chat(target.content);
  }

  /**
   * Withdraw a past user message: delete it and everything after it from the
   * session, then reload the agent's LLM context from the truncated DB — WITHOUT
   * re-running. Returns the withdrawn prompt text so the UI can paste it back
   * into the input box for the user to fix and resubmit. Mirrors regenerate()
   * minus the chat() re-run. `messageId` is the persisted row id (see the
   * regenerate() doc comment for why a positional index is unsafe here).
   */
  async withdraw(sessionId: string, messageId: number): Promise<string> {
    if (!this.agent) throw new Error('Agent not initialized');
    if (this.agent.isBusy())
      throw new Error('Agent is busy; wait for the current turn to finish');
    if (this.agent.getCurrentSessionId() !== sessionId) {
      throw new Error('Session mismatch: target session is not the active one');
    }
    const { getMessageRows, deleteMessagesFrom } = await loadSessionDb();
    const target = getMessageRows(sessionId).find(
      (r) => r.id === messageId && r.role === 'user' && !isWorkerPrompt(r),
    );
    if (!target) throw new Error(`Withdraw: no user message with id ${messageId}`);
    deleteMessagesFrom(sessionId, target.id);
    await this.agent.startSession(undefined, sessionId);
    return target.content;
  }

  /**
   * Per-session MCP switch. Disabling disconnects the MCP servers so their
   * tools leave the toolset for subsequent turns; enabling reconnects them.
   */
  async setMcpEnabled(enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    if (!this.agent) return { ok: false, error: 'Agent not initialized' };
    if (enabled === this.mcpEnabled) return { ok: true };
    try {
      const res = (await this.mcpRequest('setEnabled', { enable: enabled })) as { ok: boolean; error?: string };
      if (!res.ok) return res;
      this.mcpEnabled = enabled;
      this.onLog?.('info', `MCP ${enabled ? 'enabled' : 'disabled'}`);
      await this.refreshMcpToolCache();
      return { ok: true };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.onLog?.('warn', `MCP toggle failed: ${msg}`);
      return { ok: false, error: msg };
    }
  }

  async getMcpStatus(): Promise<{ enabled: boolean; servers: Array<Record<string, unknown>> }> {
    try {
      const st = (await this.mcpRequest('status')) as { enabled: boolean; servers: Array<Record<string, unknown>> };
      return { enabled: !!st?.enabled, servers: st?.servers ?? [] };
    } catch {
      return { enabled: this.mcpEnabled, servers: [] };
    }
  }

  /**
   * Registered MCP servers from config, with live connection state (via hub).
   */
  async getMcpServers(): Promise<Array<{ name: string; autoStart: boolean; connected: boolean; toolCount: number; error?: string; stderr?: string }>> {
    try {
      const res = (await this.mcpRequest('servers')) as Array<{ name: string; autoStart: boolean; connected: boolean; toolCount: number; error?: string }>;
      return res.map((s) => ({ ...s, autoStart: !!s.autoStart, connected: !!s.connected, toolCount: Number(s.toolCount ?? 0) }));
    } catch {
      return [];
    }
  }

  /**
   * Toggle a single MCP server (via hub). Idempotent.
   */
  async setMcpServer(name: string, enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    if (!this.agent) return { ok: false, error: 'Agent not initialized' };
    try {
      const res = (await this.mcpRequest('setServer', { name, enable: enabled })) as { ok: boolean; error?: string };
      if (!res.ok) return res;
      this.onLog?.('info', `MCP server "${name}" ${enabled ? 'connected' : 'disconnected'}`);
      await this.refreshMcpToolCache();
      return { ok: true };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.onLog?.('warn', `MCP server "${name}" toggle failed: ${msg}`);
      return { ok: false, error: msg };
    }
  }

  async startSession(
    name?: string,
    sessionId?: string,
    metadata?: Record<string, unknown>,
    prevSessionId?: string,
    explicitInherit?: boolean,
  ): Promise<string> {
    if (!this.agent) throw new Error('Agent not initialized');
    this.pendingRevise = false;
    // A new bind invalidates any compression deferred from a previous resume.
    this.pendingPostResumeCompress = null;
    // Desktop /new: create a derived session inside THIS worker so the core's
    // injectDerivedContext runs in-process (the inherited memory baseline stays
    // in this worker's memory, matching CLI /new exactly). The parent's memory
    // was already summarized/compressed by prepareParentMemory() in the PARENT's
    // worker (which owns the real in-memory conversation); persisting it again
    // here would run against THIS worker's empty context and poison the parent
    // with a degenerate "[待续/下一步] 无" summary. So we only point
    // currentSessionId at the parent — startSession() then captures it as
    // prevSessionId and injects the (already real) baseline. Only applies to
    // the create-new branch (no sessionId) — a resume must not be moved.
    // explicitInherit (desktop /next) asks the core to inherit even past the
    // ambient 6-hour freshness window.
    if (prevSessionId && !sessionId) {
      this.agent.joinSession(prevSessionId);
    }
    const newSessionId = await this.agent.startSession(
      name,
      sessionId,
      metadata,
      explicitInherit ? { explicitInherit: true } : undefined,
    );
    // The core's startSession (resume path) calls context.setMessages with every
    // DB row but performs NO compression — unlike resumeSession which summarises
    // when the transcript exceeds the context window. A bloated session tab
    // reloaded after an app restart therefore fires the "Context too large" guard
    // on the very next LLM turn. Compress if the freshly-loaded context already
    // overshoots the budget, but do NOT await it here: startSession gates the
    // worker's sessionReadyPromise, so an LLM compression would block every
    // slash command behind it. Mark it pending and run it on the next real
    // model turn (runChatPreflight) instead.
    if (sessionId && !name) {
      try {
        const tokenCount = this.agent.context.getTokenCount();
        const modelLimit = this.agent.config.getModelContextLimit(this.agent.provider?.model);
        const msgs = this.agent.context.getMessages();
        if (tokenCount > modelLimit * 0.95 && msgs.length >= 4) {
          this.pendingPostResumeCompress = sessionId;
          this.onLog?.('info', `Session ${sessionId} resumes with ${tokenCount} tokens (>95% of ${modelLimit}); deferring compression until next turn`);
        }
      } catch (e) {
        this.onLog?.('warn', `Post-resume compress check failed: ${(e as Error).message}`);
      }
    }
    // The core ALWAYS stamps projectDir: process.cwd() onto a freshly created
    // session (agent.startSession), which on Desktop leaks the parent worker's
    // project directory into every new session. A brand-new session must stay
    // projectDir-less until the user explicitly binds one via Open Project or
    // /setdir. We normalize it here: store an empty-string sentinel (the key
    // then EXISTS, so the core's resume-time ensureMetadata sees it and never
    // auto-fills a real path). An explicitly passed metadata.projectDir wins.
    // Distinguish two create-new sources:
    //   - Desktop /new (prevSessionId set): the derived session INHERITS the
    //     parent session's metadata.projectDir so the new worker's cwd (resolved
    //     from that same dir by the renderer) stays authoritative and a bound
    //     project continues across the derived tab. An unbound parent -> ''.
    //   - Brand-new empty session (no prevSessionId): '' so no project leaks in.
    if (!sessionId && newSessionId) {
      let inherited = '';
      if (prevSessionId) {
        try {
          const pd = this.agent.session.get(prevSessionId)?.metadata?.projectDir;
          inherited = typeof pd === 'string' && pd ? pd : '';
        } catch {
          inherited = '';
        }
      }
      if (metadata && typeof metadata.projectDir === 'string') inherited = metadata.projectDir;
      try {
        this.setSessionMetadata(newSessionId, { projectDir: inherited });
      } catch {}
    }
    // Phase 3: if this session was bound after a crash/quit, the persisted run
    // record is still there. Offer or perform the resume AFTER the bind is
    // complete (the actual resume is detached inside armCrashRecovery).
    if (sessionId && !name) this.armCrashRecovery(newSessionId);
    return newSessionId;
  }

  /**
   * Finalize the CURRENT session's memory in its OWN process before it spawns a
   * derived /new session: compress the real in-memory context when it is large
   * enough (same guard as core /new), then persist a real structured summary.
   * Degenerate parent memory (non-empty but lacking the '[决策/约束]' marker —
   * e.g. written by an earlier buggy /new against an empty worker context) is
   * cleared first so persistSessionSummary regenerates a genuine baseline that
   * the derived session can carry forward. Runs best-effort; failures are logged
   * and reported via the result object, never thrown.
   */
  async prepareParentMemory(): Promise<{ msgs: number; compressed: boolean; summary: boolean; cleared: boolean }> {
    if (!this.agent) throw new Error('Agent not initialized');
    const msgs = this.agent.context.getMessages();
    let compressed = false;
    if (msgs.length >= 4) {
      try {
        await this.agent.context.compress();
        compressed = true;
      } catch (e) {
        this.onLog?.('warn', `parent context compress failed: ${(e as Error).message}`);
      }
    }
    const sid = this.agent.getCurrentSessionId();
    let summary = false;
    let cleared = false;
    if (sid) {
      try {
        const existing = this.agent.sessionMemory.load(sid) || '';
        if (existing.trim() && !existing.includes('[决策/约束]')) {
          this.agent.sessionMemory.remove(sid);
          cleared = true;
        }
        await this.agent.persistSessionSummary(sid);
        summary = true;
      } catch (e) {
        this.onLog?.('warn', `prepareParentMemory persist failed: ${(e as Error).message}`);
      }
    }
    return { msgs: msgs.length, compressed, summary, cleared };
  }

  async listSessions(options?: { limit?: number; offset?: number; excludeMock?: boolean; excludeEmpty?: boolean; search?: string; includeAcp?: boolean }): Promise<{ items: Session[]; total: number }> {
    // Read-only: when the Agent is not yet built (fresh install, or the global
    // worker's earlyInit is still racing / timed out), there is simply nothing
    // to list yet. Return an empty page instead of throwing — the main process
    // falls back to this worker exactly when its direct DB read finds no rows,
    // so on a cold start "no sessions" is the truthful answer. Throwing here
    // used to surface as "Agent not initialized" and crash the renderer's
    // startup listSessions call. The sidebar self-heals once earlyInit lands.
    if (!this.agent) return { items: [], total: 0 };
    const limit = options?.limit;
    const offset = options?.offset ?? 0;
    const q = options?.search?.trim().toLowerCase();
    if (!options?.excludeMock && !options?.excludeEmpty && !q) {
      return this.agent.session.list({ limit, offset, includeAcp: options?.includeAcp });
    }
    // Desktop-side filtering (the core SQL is untouched): fetch the full
    // candidate set, apply the filters, then slice + recount so pagination and
    // the page numbers stay exact for the filtered list.
    const all = this.agent.session.list({ includeAcp: options?.includeAcp }).items ?? [];
    let items = all;
    if (options?.excludeMock) {
      // Inner-test/beta sessions use mock models (model id contains "mock").
      items = items.filter((s) => !/mock/i.test(String(s.model ?? '')));
    }
    if (options?.excludeEmpty) {
      // Skip empty-context sessions (CLI scratch / AI-intermediary noise).
      const { getNonEmptySessionIds } = await loadSessionDb();
      const nonEmpty = getNonEmptySessionIds();
      items = items.filter((s) => nonEmpty.has(String(s.id)));
    }
    if (q) {
      // Session-name/id search plus task-graph matching: a query that is (or
      // contains) a graphId or project name from task_graphs resolves to the
      // sessions that own those graphs.
      const { getSessionIdsByTaskGraph } = await loadSessionDb();
      const byTaskGraph = getSessionIdsByTaskGraph(q);
      items = items.filter((s) => {
        const name = String(s.name ?? '').toLowerCase();
        const id = String(s.id ?? '').toLowerCase();
        return name.includes(q) || id.includes(q) || byTaskGraph.has(String(s.id));
      });
    }
    const total = items.length;
    const sliced = limit !== undefined && limit >= 0 ? items.slice(offset, offset + limit) : items.slice(offset);
    return { items: sliced, total };
  }

  /**
   * Windowed message reads for a session. Returns `{ items, total, userBefore }`
   * so the renderer can paginate history (bounded DOM + IPC) while keeping
   * regenerate()'s user index stable: `userBefore` is the count of user-role
   * rows before the returned slice, which the renderer adds to its local
   * counter to reconstruct global user indices.
   *
   * - `{ last: N }` — the N newest rows.
   * - `{ limit, offset }` — an arbitrary window (offset is 0-based over the
   *   full, oldest→newest row list).
   */
  async getMessages(
    sessionId: string,
    options?: { last?: number; limit?: number; offset?: number },
  ): Promise<{ items: StoredRow[]; total: number; userBefore: number }> {
    // Read-only, like listSessions: if the Agent/session-store is not built yet
    // (cold start / earlyInit racing), an empty window is the correct answer for
    // an unknown or not-yet-persisted session rather than a hard throw. The
    // renderer treats { items: [], total: 0 } as "nothing to show yet".
    if (!this.agent) return { items: [], total: 0, userBefore: 0 };
    // SQL-windowed reads (src/session-db.ts) so a long session never loads
    // every row into memory just to paginate.
    const { getMessageWindow, getMessageLast } = await loadSessionDb();
    if (options?.last !== undefined) {
      const w = getMessageLast(sessionId, options.last);
      return { items: w.items, total: w.total, userBefore: w.userBefore };
    }
    const limit = options?.limit ?? 500;
    const offset = options?.offset ?? 0;
    const w = getMessageWindow(sessionId, offset, limit);
    return { items: w.items, total: w.total, userBefore: w.userBefore };
  }

  /**
   * Slash-command output archive for a session (read back from the per-session
   * markdown log; see src/slash-log.ts). Returned to the renderer so collapsible
   * cards survive a session reload — the content lives on disk, never in the
   * LLM session DB.
   */
  getSlashLog(sessionId: string): SlashLogEntry[] {
    try {
      return readSlashLog(sessionId);
    } catch {
      return [];
    }
  }

  /** Absolute path of the per-session slash log file (for the "open file" action). */
  getSlashLogPath(sessionId: string): string {
    return slashLogPath(sessionId);
  }

  async deleteSession(id: string): Promise<void> {
    if (!this.agent) throw new Error('Agent not initialized');
    this.agent.deleteSession(id);
    ragDispose(id);
    cleanupSessionCaches(id);
  }

  /**
   * One-time attachment RAG — index user-picked files into the session's
   * transient store. Paths outside the configured extension allowlist are
   * reported as `not-allowed` rather than silently accepted.
   *
   * Async: extraction can be (the PDF/Office extractors come from an extension
   * package and are promise-based).
   */
  async ingestAttachments(sessionId: string, paths: string[]): Promise<AttachmentIngestResult[]> {
    const allowlist = this.agent?.['config']?.getAttachmentExtensions?.() ?? [];
    return ragIngest(sessionId, paths, allowlist);
  }

  removeAttachment(sessionId: string, path: string): void {
    ragRemove(sessionId, path);
  }

  clearAttachmentStore(sessionId: string): void {
    ragClear(sessionId);
  }

  /** Current attachment store contents (for the panel + budget display). */
  attachmentStoreStatus(sessionId: string): {
    count: number;
    chunks: number;
    autoInject: boolean;
    attachments: AttachmentMeta[];
  } {
    const attachments = ragList(sessionId);
    return {
      count: attachments.length,
      chunks: attachments.reduce((n, m) => n + (m.chunkCount || 0), 0),
      autoInject: ragWithinBudget(sessionId),
      attachments,
    };
  }

  /**
 * Session whose RAG store this worker's attachment tool reads.
 *
 * Deliberately NOT `agent.getCurrentSessionId()`: when a tab has no dedicated
 * session worker the whole request lands on the global worker, whose current
 * session may belong to a different tab — the tool would then search the wrong
 * store. `chat()` binds the id it is actually serving before every turn.
 */
private ragSessionId = '';

private bindRagSession(sessionId: string): void {
  if (sessionId && this.ragSessionId !== sessionId) {
    this.ragSessionId = sessionId;
    this.ragRoundCache.clear();
  }
}

/** Session the round helpers and the attachment tool should consult. */
private currentRagSessionId(): string {
  return this.ragSessionId || this.agent?.getCurrentSessionId?.() || '';
}

/**
 * Per-round memo for the vault-withholding decision. `getToolsForContext` runs
 * several times per turn and the answer must not flip mid-turn; a different
 * input (a tool follow-up round) re-evaluates on its own key.
 */
private ragRoundCache = new Map<string, { attachments: boolean; hits: boolean }>();

private ragRoundState(input: string): { attachments: boolean; hits: boolean } {
  const sid = this.currentRagSessionId();
  if (!sid) return { attachments: false, hits: false };
  const key = `${sid}\u0000${input}`;
  const cached = this.ragRoundCache.get(key);
  if (cached) return cached;
  let attachments = false;
  let hits = false;
  try {
    attachments = ragHasAttachments(sid);
    // One cheap probe, not the full retrieval: the decision only needs to know
    // whether this input retrieves anything from the session store.
    if (attachments && input.trim()) hits = ragSearch(sid, input, 1).length > 0;
  } catch {
    attachments = false;
    hits = false;
  }
  const state = { attachments, hits };
  // Bounded: rounds are short-lived and the key already includes the input.
  if (this.ragRoundCache.size > 32) this.ragRoundCache.clear();
  this.ragRoundCache.set(key, state);
  return state;
}

private ragRoundHasAttachments(input: string): boolean {
  return this.ragRoundState(input).attachments;
}

private ragRoundHasHits(input: string): boolean {
  return this.ragRoundState(input).hits;
}

/**
 * Optional stage-4 embedding provider, built once per worker from the same
 * `knowledge` config the vault tools read. `createEmbeddingProvider` returns
 * null unless `knowledge.embeddingEnabled` is true and a backend is configured,
 * which is exactly the "retrieval stays lexical" default — no second switch to
 * explain, and no config surface added on the desktop side.
 */
private ragEmbeddingProvider: Promise<EmbeddingProvider | null> | null = null;
private ragEmbeddingWarned = false;

private async attachmentEmbeddingProvider(): Promise<EmbeddingProvider | null> {
  if (!this.ragEmbeddingProvider) {
    this.ragEmbeddingProvider = (async () => {
      const cfg = this.agent?.['config']?.getKnowledge?.();
      try {
        return await createEmbeddingProvider(cfg);
      } catch (err) {
        // The local backend throws (rather than returning null) when its model
        // cannot be loaded — a misconfiguration must not break retrieval.
        if (!this.ragEmbeddingWarned) {
          this.ragEmbeddingWarned = true;
          logger.warn(
            `[attachment-rag] embedding re-rank disabled: ${err instanceof Error ? err.message : String(err)}`
          );
        }
        return null;
      }
    })();
  }
  return this.ragEmbeddingProvider;
}

/** Invalidate the cached provider (config reload). */
private resetAttachmentEmbedding(): void {
  this.ragEmbeddingProvider = null;
  this.ragEmbeddingWarned = false;
}

/** Invalidate per-turn caches when a turn starts (bound session or input). */
private resetAttachmentRagRoundCache(): void {
  this.ragRoundCache.clear();
}

/**
   * Eligible extensions for the RAG picker, split by extractor availability —
   * the main process needs this to build the dialog's extension filters.
   */
  ragCapabilities(): { allowlist: string[]; supported: string[]; unsupported: string[]; packageFor: Record<string, string> } {
    const allowlist = this.agent?.['config']?.getAttachmentExtensions?.() ?? [];
    return ragCaps(allowlist);
  }

  /** Tool-facing retrieval over this worker's bound attachment store. */
  private async attachmentSearchResult(req: AttachmentSearchRequest): Promise<ToolResult> {
    const sid = this.ragSessionId || this.agent?.getCurrentSessionId?.() || '';
    if (!sid) return { content: 'No active session; attachments are unavailable.', isError: false };

    if (req.kind === 'outline') {
      const all = ragOutline(sid);
      if (!all.length) return { content: 'This session has no RAG attachments indexed.', isError: false };
      const picked = req.file ? all.filter((o) => o.file === req.file) : all;
      const body = (picked.length ? picked : all)
        .map((o) => `${o.file}:\n${ragFormatOutline([o], 2000)}`)
        .join('\n\n');
      return { content: `${body}\n\nRead a passage with chunk=<n>.` };
    }

    if (req.kind === 'chunk') {
      const reads = ragChunks(sid, req.file, req.chunk, req.count);
      if (!reads.length) {
        return { content: 'No such chunk. Call with mode="outline" to see the valid chunk numbers.', isError: false };
      }
      const body = reads
        .map((r) => `[${r.file} · chunk ${r.n}/${r.chunks}]\n${r.text}`)
        .join('\n\n');
      return { content: body };
    }

    const hits = await ragSearchRanked(sid, req.query, req.topK, await this.attachmentEmbeddingProvider(), (msg) => {
      logger.warn(`[attachment-rag] ${msg}`);
    });
    if (!hits.length) {
      // Never hand back nothing: show what IS indexed so the model can re-query
      // with real terms instead of falling back to shell grep.
      const index = ragIndex(sid);
      if (!index.length) {
        return { content: 'This session has no RAG attachments indexed.', isError: false };
      }
      const lines = index.map((f) => `- ${f.name} (${f.chunks} chunks)${f.preview ? `: ${f.preview}` : ''}`);
      return {
        content: `No passage matched "${req.query}". Indexed attachments:\n${lines.join('\n')}\nRe-query with terms from these files, or call mode="outline" to see each file's chunk map.`,
        isError: false,
      };
    }
    const body = hits
      .map((h: AttachmentHit, i: number) => `[${i + 1}] ${h.file} · chunk ${h.chunk}/${h.chunks || '?'}\n${h.snippet}`)
      .join('\n\n');
    return { content: `${body}\n\nIf the answer is not above, call mode="outline" then chunk=<n>.` };
  }

  async renameSession(id: string, name: string): Promise<void> {
    if (!this.agent) throw new Error('Agent not initialized');
    this.agent.session.rename(id, name);
  }

  /**
   * Rename project: copy dirs to new name, update references, delete old dirs.
   *
   * Order matters on Windows:
   * 1. cwd away from old dir (releases file locks)
   * 2. Copy old dirs → new name
   * 3. Update references in new dirs
   * 4. Delete old dirs
   * 5. Update DB + session metadata
   * 6. cwd into new dir
   */
  async renameProject(newName: string): Promise<void> {
    if (!this.agent) throw new Error('Agent not initialized');

    if (!/^[a-z0-9][a-z0-9-]*$/.test(newName)) {
      this.emitText('Invalid project name. Use lowercase letters, digits, and hyphens only (e.g. "my-project").\n');
      return;
    }

    const plan = this.agent.currentPlan;
    if (!plan || !plan.projectName) {
      this.emitText('No active project to rename. Use /plan first.\n');
      return;
    }

    const oldName = plan.projectName;
    if (oldName === newName) {
      this.emitText(`Project is already named "${oldName}".\n`);
      return;
    }

    const nexusDir = paths.tasks();
    const outputsDir = join(nexusDir, 'outputs');
    const projectDir = join(nexusDir, 'project');
    const oldOutputsPath = join(outputsDir, oldName);
    const newOutputsPath = join(outputsDir, newName);
    const oldProjectPath = join(projectDir, oldName);
    const newProjectPath = join(projectDir, newName);

    const errors: string[] = [];

    // 1. cwd away from old dir to release file locks
    try {
      await this.setCwd(homedir());
    } catch {}

    // 2. Copy outputs dir → new name
    if (existsSync(oldOutputsPath)) {
      try {
        const { cpSync } = await import('node:fs');
        cpSync(oldOutputsPath, newOutputsPath, { recursive: true });
      } catch (err) {
        errors.push(`copy outputs: ${(err as Error).message}`);
      }
    }

    // 3. Copy project dir → new name
    if (existsSync(oldProjectPath)) {
      try {
        const { cpSync } = await import('node:fs');
        cpSync(oldProjectPath, newProjectPath, { recursive: true });
      } catch (err) {
        errors.push(`copy project: ${(err as Error).message}`);
      }
    }

    // 4. Update graph.json in NEW project dir
    try {
      const graphPath = join(newProjectPath, 'graph.json');
      if (existsSync(graphPath)) {
        const graphContent = readFileSync(graphPath, 'utf-8');
        const graph = JSON.parse(graphContent);
        graph.projectName = newName;
        writeFileSync(graphPath, JSON.stringify(graph, null, 2), 'utf-8');
      }
    } catch (err) {
      errors.push(`graph.json: ${(err as Error).message}`);
    }

    // 5. Update REQUIREMENTS.md in NEW project dir
    try {
      const reqPath = join(newProjectPath, 'REQUIREMENTS.md');
      if (existsSync(reqPath)) {
        let content = readFileSync(reqPath, 'utf-8');
        content = content.replace(
          new RegExp(`\\*\\*Project\\*\\*:\\s*${oldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
          `**Project**: ${newName}`
        );
        writeFileSync(reqPath, content, 'utf-8');
      }
    } catch (err) {
      errors.push(`REQUIREMENTS.md: ${(err as Error).message}`);
    }

    // 6. Update .task-complete.json in NEW outputs dir
    try {
      const tcPath = join(newOutputsPath, '.task-complete.json');
      if (existsSync(tcPath)) {
        const tcContent = readFileSync(tcPath, 'utf-8');
        const tc = JSON.parse(tcContent);
        tc.projectName = newName;
        writeFileSync(tcPath, JSON.stringify(tc, null, 2), 'utf-8');
      }
    } catch (err) {
      errors.push(`.task-complete.json: ${(err as Error).message}`);
    }

    // 7. Delete old dirs
    try {
      const { rmSync } = await import('node:fs');
      if (existsSync(oldOutputsPath)) rmSync(oldOutputsPath, { recursive: true, force: true });
    } catch (err) {
      errors.push(`delete old outputs: ${(err as Error).message}`);
    }
    try {
      const { rmSync } = await import('node:fs');
      if (existsSync(oldProjectPath)) rmSync(oldProjectPath, { recursive: true, force: true });
    } catch (err) {
      errors.push(`delete old project: ${(err as Error).message}`);
    }

    // 8. Update task_graphs.project_name in SQLite
    try {
      if (plan.id) {
        updateTaskGraphProjectName(plan.id, newName);
      }
    } catch (err) {
      errors.push(`task_graphs DB: ${(err as Error).message}`);
    }

    // 9. Update in-memory plan
    plan.projectName = newName;
    plan.updatedAt = Date.now();

    // 10. Update session metadata + cwd into new dir
    const sid = this.agent.getCurrentSessionId?.();
    if (sid) {
      try {
        this.setSessionMetadata(sid, { projectDir: newOutputsPath });
        await this.setCwd(newOutputsPath);
        this.activeSentinel?.setRoot(newOutputsPath);
        this.agent?.setProjectLocation?.(newOutputsPath, { projectDir: newOutputsPath });
        this.onEvent?.({ type: 'cwdChanged', cwd: newOutputsPath, sessionId: sid });
      } catch (err) {
        errors.push(`session metadata: ${(err as Error).message}`);
      }
    }

    if (errors.length > 0) {
      this.emitText(`Project renamed to "${newName}" with some warnings:\n${errors.map((e) => `  - ${e}`).join('\n')}\n`);
    } else {
      this.emitText(`Project renamed: "${oldName}" → "${newName}"\n`);
    }
  }

  async switchProvider(name: string): Promise<void> {
    if (!this.agent) throw new Error('Agent not initialized');
    await this.agent.switchProvider(name);
    // Report the LIVE pair, not getActiveModel(): this path writes the global
    // config and deliberately leaves overrideModel alone, so the override-aware
    // accessor could hand back a pre-switch value and repaint the sidebar with
    // a model this switch just replaced.
    this.emitModelChanged(this.agent.config.getActiveProvider(), this.agent.provider?.model || '');
  }

  async switchModel(modelId: string): Promise<string> {
    if (!this.agent) throw new Error('Agent not initialized');
    const change = await this.agent.switchModel(modelId);
    this.emitModelChanged(this.agent.config.getActiveProvider(), this.agent.provider?.model || '');
    return change;
  }

  /**
   * Record the pair a session is actually running on into its `sessions` row.
   *
   * The override itself is deliberately in-memory (writing the shared
   * config.json from a session tab would hijack every other tab), but that makes
   * it invisible after the tab closes: the row still holds the pair from
   * `session.create()`, the reopened tab boots on whatever config.json says now,
   * and the sidebar shows a model the session is not on. Best-effort — a failure
   * here only costs the restore, never the switch.
   */
  private persistSessionBinding(provider: string, model: string): void {
    const sessionId = this.agent?.getCurrentSessionId?.();
    if (!sessionId || !provider || !model) return;
    try {
      setSessionBinding(sessionId, provider, model);
    } catch {
      /* best-effort */
    }
  }

  /**
   * Announce that this session's (provider, model) pair just changed.
   *
   * Neither the core registry's `/model` / `/provider` nor the core's own
   * switchModel/switchProvider emit anything, and a slash command never reaches
   * `session_start` (the core returns from runRemoteSlashCommand before that
   * emit). The renderer's provider/model rows are therefore pull-only and had
   * no signal to re-pull on, so the sidebar and both toolbar dropdowns kept
   * showing the previous pair until some unrelated trigger (tab switch, the next
   * real turn, a settings save) happened to refresh them. This is that signal.
   */
  private emitModelChanged(provider: string, model: string): void {
    const sessionId = this.agent?.getCurrentSessionId?.();
    this.onEvent?.({ type: 'model_changed', sessionId: sessionId || '', provider, model });
  }

  /**
   * Per-session provider switch. Like the core `switchProvider`, but applies
   * the provider IN-MEMORY ONLY (reassigns `this.provider` + context) and
   * never writes to the shared global config.json. Safe for a session worker
   * that must not pollute other tabs/sessions.
   */
  async setProviderOverride(name: string, model?: string): Promise<{ provider: string; model: string }> {
    if (!this.agent) throw new Error('Agent not initialized');
    const cfg: Config = this.agent.config.get();
    const providerCfg = cfg.providers?.[name];
    if (!providerCfg) throw new Error(`Provider "${name}" not configured`);
    if (model !== undefined && typeof model === 'string' && model.length === 0) {
      throw new Error('Model id must not be empty');
    }
    const resolvedModel = model || providerCfg.model;
    if (!resolvedModel) throw new Error(`Provider "${name}" has no model configured`);
    const providerConfig = this.agent.config.getProvider(name);
    const p = createProvider(
      providerConfig.type,
      providerConfig.apiKey,
      resolvedModel,
      providerConfig.baseUrl,
      providerConfig.options,
      name,
      providerConfig.depth,
      providerConfig.maxTokens,
    );
    this.agent.provider = p;
    this.agent.context?.setProvider(p);
    const newLimit = this.agent.config.getModelContextLimit(resolvedModel);
    this.agent.context?.setMaxContextTokens(newLimit);
    // The core's switchProvider does NOT re-apply the context window, but the
    // new provider carries a different default max-context and compression
    // ratios; without this the compression trigger keeps using the old model's.
    this.agent.applyContextWindow?.();
    this.overrideName = name;
    this.overrideModel = resolvedModel;
    this.persistSessionBinding(name, resolvedModel);
    this.emitModelChanged(name, resolvedModel);
    return { provider: name, model: resolvedModel };
  }

  /**
   * Per-session model switch. Rebuilds the current provider with a new model
   * IN-MEMORY ONLY — never writes to the shared global config.json.
   */
  async setModelOverride(modelId: string): Promise<{ provider: string; model: string }> {
    if (!this.agent) throw new Error('Agent not initialized');
    if (typeof modelId !== 'string' || modelId.length === 0) {
      throw new Error('Model id must not be empty');
    }
    const cfg: Config = this.agent.config.get();
    const providerName = this.overrideName || cfg.activeProvider;
    const providerCfg = cfg.providers?.[providerName];
    if (!providerCfg) throw new Error(`Provider "${providerName}" not configured`);
    const providerConfig = this.agent.config.getProvider(providerName);
    const p = createProvider(
      providerConfig.type,
      providerConfig.apiKey,
      modelId,
      providerConfig.baseUrl,
      providerConfig.options,
      providerName,
      providerConfig.depth,
      providerConfig.maxTokens,
    );
    this.agent.provider = p;
    this.agent.context?.setProvider(p);
    const newLimit = this.agent.config.getModelContextLimit(modelId);
    this.agent.context?.setMaxContextTokens(newLimit);
    // Parity with the core's switchModel (agent.js): re-sync the contextWindow
    // compression params (toolTokenRatio and friends scale with the window), so
    // a per-session switch can't leave the trigger on the previous model's.
    this.agent.applyContextWindow?.();
    this.overrideName = providerName;
    this.overrideModel = modelId;
    this.persistSessionBinding(providerName, modelId);
    this.emitModelChanged(providerName, modelId);
    return { provider: providerName, model: modelId };
  }

  /**
   * Per-session thinking-depth override (in-memory ONLY). Rebuilds the current
   * provider with the overridden depth without writing to the shared config.
   */
  async setDepthOverride(level: string): Promise<{ depth: string }> {
    if (!this.agent) throw new Error('Agent not initialized');
    const cfg: Config = this.agent.config.get();
    const providerName = this.overrideName || cfg.activeProvider;
    const providerConfig = this.agent.config.getProvider(providerName);
    const depth = level || this.overrideDepth || providerConfig.depth || 'off';
    const p = createProvider(
      providerConfig.type,
      providerConfig.apiKey,
      this.overrideModel || providerConfig.model,
      providerConfig.baseUrl,
      providerConfig.options,
      providerName,
      depth as Parameters<typeof createProvider>[6],
      providerConfig.maxTokens,
    );
    this.agent.provider = p;
    this.agent.context?.setProvider(p);
    const newLimit = this.agent.config.getModelContextLimit(this.overrideModel || providerConfig.model);
    this.agent.context?.setMaxContextTokens(newLimit);
    this.overrideDepth = depth;
    return { depth };
  }

  getActiveDepth(): string {
    return this.overrideDepth || this.agent?.getCurrentDepth?.() || 'off';
  }

  /**
   * Per-session permissions-mode override (in-memory ONLY). Uses the shared
   * core /bypass helper so the desktop, CLI and slash entry points apply the
   * exact same mode + preset + persistence rules (session 47f9e6c7, §7.9).
   * Persist=false keeps it off the shared config.json.
   *
   * The chosen mode is bound to the session in `session.metadata.permissionMode`
   * (the "last bind"), so a reopened tab / restarted worker re-applies it. The
   * metadata write is session-scoped — never the global config. An event is
   * emitted so the input-toolbar picker stays in sync even when the change came
   * from the in-session `/bypass` slash command instead of the toolbar.
   */
  async setPermissionsOverride(mode: string, sessionId?: string): Promise<{ mode: string; appliedPreset: boolean }> {
    if (!this.agent) throw new Error('Agent not initialized');
    const resolution = resolveBypassArg(mode);
    if (resolution.kind !== 'mode') throw new Error(`Invalid mode: ${mode}`);
    const { appliedPreset } = applyPermissionMode(this.agent.config, resolution.mode, { persist: false });
    // DEFECT ① diagnostic (2026-12 basic-mode re-test): the .nexus/basic whitelist was
    // prompting in basic mode, which means the hook ran with `whitelistMode !==
    // 'basic'` OR an empty rule set. Log the mode actually read back from the
    // agent's own config (the instance the hook reads at runtime) right after
    // the override is applied, so a re-run can prove whether the bind reached
    // the hook's config or silently missed it.
    const effectiveMode = this.agent.config.getPermissions?.()?.mode;
    this.onLog?.('warn', `[bypass] applied mode=${resolution.mode} preset=${appliedPreset}; agent.config.getPermissions().mode=${effectiveMode} (hook reads THIS — must equal basic for the rule set to engage)`);
    // Keep the ACP view on the same mode as the effective permissions mode.
    // Without this, `acp.permissionMode` stayed at its persisted value while
    // /bypass changed `permissions.mode`, giving the same worker two answers
    // to "is this turn interactive?". ACP has no `unattended` / `basic` enum
    // value: both map to its non-interactive `auto`. That is safe because the
    // core's ACP fast-path guard keys off `permissions.mode`, not this mirror —
    // `basic` still reaches permissionCheckHook() and its rule set.
    const acpConfigHost = this.agent.config as typeof this.agent.config & {
      setAcpPermissionModeInMemory?: (mode: 'auto' | 'prompt' | 'session' | null) => void;
    };
    acpConfigHost.setAcpPermissionModeInMemory?.(
      resolution.mode === 'prompt' ? 'prompt' : 'auto',
    );
    const sid = sessionId || this.agent.getCurrentSessionId?.() || '';
    if (sid) {
      try {
        this.setSessionMetadata(sid, { permissionMode: resolution.mode });
      } catch { /* metadata bind is best-effort; the in-memory override already applied */ }
      this.onEvent?.({ type: 'permission_mode_changed', sessionId: sid, mode: resolution.mode });
    }
    return { mode: resolution.mode, appliedPreset };
  }

  /** Single source of truth for the active permission mode (core config). */
  getActiveMode(): string {
    return this.agent?.config?.getPermissions?.()?.mode || 'prompt';
  }

  /**
   * Resolve the run-scoped budget for this turn: per-cycle turn floors, the
   * sub-agent floor, the stream idle window and (from Phase 1 on, in the core)
   * the run wall clock / cycle cap.
   *
   * This REPLACES the old `shouldRelaxTurns()` predicate
   * (`unattended && spend==='coding' && inferTaskKind(input)==='coding'`),
   * which silently dropped the relaxation for `auto` users, for scheduled
   * runs, and for any follow-up ("继续") classified as `chat`. The budget now
   * follows the BILLING TIER and AUTONOMY (approved plan): coding/free relax
   * regardless of permission mode, unattended/automation relax any tier, and
   * `token` keeps the configured value unless the user opts in. Task kind is
   * still used for correction thresholds only — never for the turn budget.
   */
  resolveRunPolicy(origin: RunOrigin = 'user'): RunBudgetPolicy {
    const spend = this.getSpendContext();
    let settings: ReturnType<typeof readRunContinuity> = {};
    try {
      settings = readRunContinuity();
    } catch { /* a malformed desktop.json must never break a turn */ }
    return resolveRunBudgetPolicy({
      spend: spend.mode,
      permissionMode: this.getActiveMode(),
      origin,
      settings,
      legacyRelax: safeReadSpendOverride()?.relax,
    });
  }

  async setCwd(cwd: string): Promise<void> {
    if (!cwd) return;
    try {
      if (!existsSync(cwd)) mkdirSync(cwd, { recursive: true });
    } catch {}
    process.chdir(cwd);
    this.onLog?.('info', `Project directory set to ${cwd}`);
  }

  /**
   * Finish the "implicit /setdir" after /go: executePlan() has already stamped
   * session metadata.projectDir with the plan sandbox (~/.nexus/tasks/outputs/<name>),
   * but the worker cwd, the agent's own project state and the UI are untouched.
   * Only act when the bound dir differs from the worker's live cwd (so a session
   * whose projectDir was never set — the /plan case — binds once, and repeats
   * are no-ops). Mirrors the /setdir side effects: chdir, setProjectLocation,
   * persist a redundant-but-consistent metadata write, then emit cwdChanged so
   * the renderer refreshes the right-side project row AND the open-project label.
   */
  private async applyPlanProjectDir(sessionId: string): Promise<void> {
    if (!this.agent) return;
    const meta = this.getSessionMetadata(sessionId);
    const projectDir = typeof meta.projectDir === 'string' && meta.projectDir ? meta.projectDir : undefined;
    if (!projectDir) return;
    // Only re-bind when the worker is not already sitting in that dir.
    let liveCwd: string;
    try {
      liveCwd = process.cwd();
    } catch {
      liveCwd = '';
    }
    if (liveCwd === projectDir) return;
    try {
      await this.setCwd(projectDir);
      this.activeSentinel?.setRoot(projectDir);
      this.agent?.setProjectLocation?.(projectDir, { projectDir });
    } catch (err) {
      this.onLog?.('warn', `applyPlanProjectDir chdir failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      this.setSessionMetadata(sessionId, { projectDir });
    } catch {}
    this.onEvent?.({ type: 'cwdChanged', cwd: projectDir, sessionId });
    this.onLog?.('info', `Implicit setdir after /go: ${projectDir}`);
  }

  getCwd(): string {
    return process.cwd();
  }

  getDefaultProjectDir(): string {
    const dir = paths.tasks();
    try {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    } catch {}
    return dir;
  }

  getSessionMetadata(sessionId: string): Record<string, unknown> {
    if (!this.agent?.session) return {};
    return this.agent.session.get(sessionId)?.metadata ?? {};
  }

  setSessionMetadata(sessionId: string, metadata: Record<string, unknown>): void {
    if (!this.agent?.session) return;
    this.agent.session.updateMetadata(sessionId, metadata);
  }

  /**
   * T2-1: resolve the custom role selected for the current session. Uses the
   * same scanner as the renderer picker (short-lived cache), so a deleted role
   * simply resolves to null — the session degrades to "no role" rather than
   * failing (AC-6). Project roles override user roles of the same id.
   */
  async currentSessionRole(): Promise<CustomAgent | null> {
    try {
      const sid = this.agent?.getCurrentSessionId?.();
      if (!sid) return null;
      const meta = this.getSessionMetadata(sid);
      const agentId = typeof meta.agentId === 'string' ? meta.agentId.trim() : '';
      if (!agentId) return null;
      const projectDir =
        typeof meta.projectDir === 'string' && meta.projectDir ? meta.projectDir : process.cwd();
      const result = await scanCustomAgents({
        userDir: userAgentsDir(),
        projectDir: join(projectDir, '.nexus', 'agents'),
      });
      return result.agents.find((a) => a.id === agentId) ?? null;
    } catch {
      return null;
    }
  }

  /** Tool whitelist for the current role, or null when unrestricted. */
  async currentRoleToolWhitelist(): Promise<Set<string> | null> {
    const role = await this.currentSessionRole();
    if (!role?.tools || role.tools.length === 0) return null;
    return new Set(role.tools);
  }

  /**
   * Core bg_ shell jobs from this worker's JobManager. reconcile() re-adopts
   * RUNNING rows after a worker restart so list/kill/tail see them. Jobs are
   * filtered by sessionId when provided (JobManager stores the owning session).
   */
  listCoreBgJobs(sessionId?: string): { ok: boolean; jobs?: unknown[]; error?: string } {
    if (!this.agent) return { ok: false, error: 'Agent not initialized' };
    try {
      const mgr = this.agent.getBgJobManager();
      try { mgr.reconcile(); } catch { /* visibility best-effort */ }
      let jobs = mgr.list();
      if (sessionId) jobs = jobs.filter((j) => j.sessionId === sessionId);
      return { ok: true, jobs };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async killCoreBgJob(jobId: string): Promise<{ ok: boolean; text?: string; error?: string }> {
    if (!this.agent) return { ok: false, error: 'Agent not initialized' };
    try {
      const mgr = this.agent.getBgJobManager();
      try { mgr.reconcile(); } catch { /* best-effort */ }
      const text = await mgr.kill(jobId);
      const unknown = text.startsWith('unknown job');
      return unknown ? { ok: false, error: text } : { ok: true, text };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  tailCoreBgJob(jobId: string, lines?: number): { ok: boolean; text?: string; error?: string } {
    if (!this.agent) return { ok: false, error: 'Agent not initialized' };
    try {
      const mgr = this.agent.getBgJobManager();
      try { mgr.reconcile(); } catch { /* best-effort */ }
      const job = mgr.status(jobId);
      if (!job) return { ok: false, error: `unknown job: ${jobId}` };
      const n = Number.isFinite(lines) && (lines ?? 0) > 0 ? Math.min(200, lines as number) : 20;
      return { ok: true, text: mgr.tailText(jobId, { lines: n }) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  removeCoreBgJob(jobId: string): { ok: boolean; text?: string; error?: string } {
    if (!this.agent) return { ok: false, error: 'Agent not initialized' };
    try {
      const mgr = this.agent.getBgJobManager();
      const job = mgr.status(jobId);
      if (!job) return { ok: false, error: `unknown job: ${jobId}` };
      // `queued` is not part of BgJobStatus — launch() constructs jobs as
      // 'running', so a settled-only status here means it is safe to remove.
      if (job.status === 'running') {
        return { ok: false, error: `job ${jobId} is running — kill it first` };
      }
      const ok = mgr.remove(jobId);
      return ok
        ? { ok: true, text: `removed ${job.label || jobId}` }
        : { ok: false, error: `unknown job: ${jobId}` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  getProviders(): ProviderInfo[] {
    if (!this.agent) return [];
    const cfg = this.agent.config.get();
    const active = cfg.activeProvider;
    return Object.entries(cfg.providers ?? {}).map(([name, p]: [string, ProviderConfig]) => ({
      name,
      type: p.type,
      model: p.model,
      baseUrl: p.baseUrl,
      hasKey: typeof p.apiKey === 'string' && p.apiKey.length > 0,
    }));
  }

  getActiveProvider(): string {
    return this.overrideName || this.agent?.config?.getActiveProvider?.() || '';
  }

  getActiveModel(): string {
    return this.overrideModel || this.agent?.provider?.model || '';
  }

  /**
   * Resolve the active provider's spend mode + policy for the current call. The
   * store is mtime-cached so this is one stat; it follows the session's
   * provider override (getActiveProvider returns it), so a per-tab provider
   * switch re-resolves automatically. Drives RPM / backoff / idle / fan-out /
   * correction budgets. Never written by the model — only the /billing slash
   * command and the settings page write it.
   */
  getSpendContext(): {
    provider: string;
    host: string;
    mode: SpendMode;
    source: 'manual' | 'default';
    hostChanged?: boolean;
    policy: SpendPolicy;
  } {
    const provider = this.getActiveProvider() || 'default';
    let baseUrl: string | undefined;
    try {
      baseUrl = this.agent?.config?.getProvider(provider)?.baseUrl;
    } catch {
      baseUrl = undefined;
    }
    const host = hostOf(baseUrl) || provider;
    const resolved = resolveSpendMode(readSpendModeState(), provider, host);
    const basePolicy = resolveSpendPolicy(resolved.mode);
    // Idle-thinking override (desktop.json `spendMode`): a per-tier threshold
    // and/or a master off-switch. `resolveIdleThinking` folds both into one
    // effective number (0 = the idle warning is off for this tier); the loop
    // guard is untouched and always stays on. Keep the base policy object
    // when nothing changed so the no-override path is allocation-free.
    const { perTier, enabled } = readIdleThinkingOverride();
    const idleThinkingTokens = resolveIdleThinking(resolved.mode, perTier, enabled);
    const policy =
      idleThinkingTokens === basePolicy.idleThinkingTokens
        ? basePolicy
        : { ...basePolicy, idleThinkingTokens };
    return {
      provider,
      host,
      mode: resolved.mode,
      source: resolved.source,
      hostChanged: resolved.hostChanged,
      policy,
    };
  }

  /**
   * Resolve the declared capability for the active model (modelCapabilities
   * map in config.json). Backs the compression-warning upgrade (P0, §5.3).
   */
  getModelCapabilityForActive() {
    try {
      return getModelCapability(readModelCapabilities(this.getConfig()), this.getActiveModel());
    } catch {
      return undefined;
    }
  }

  /**
   * Resolve the declared context limit for the active model. Returns the
   * declared value from `modelCapabilities` (canonical) → legacy
   * `modelContextLimits` (read-only fallback) → undefined when unknown.
   * Used by getStatus → renderer context gauge (§5.3).
   */
  getActiveContextLimit(): number | undefined {
    try {
      const cfg = this.getConfig();
      const caps = readModelCapabilities(cfg);
      const legacy = (cfg as any)?.modelContextLimits as Record<string, number> | undefined;
      return resolveContextLimit(caps, this.getActiveModel(), legacy);
    } catch {
      return undefined;
    }
  }

  /**
  /** Live context usage + tokens/sec for the §G1 sidebar gauge. Samples the
   *  SAME live `agent.context.getTokenCount()` the service already polls for
   *  compression (zero added I/O, zero prompts, unattended-safe) and the
   *  active model's context limit; keeps a bounded in-memory rolling window
   *  of {t, used} samples so the gauge shows a truthful fill % plus a genuine
   *  streaming TPS (tokens/sec growth while a turn streams; ~0 when idle). */
  getContextUsage(): { used: number; limit: number | undefined; pct: number; tps: number } {
    let used = 0;
    try {
      used = this.agent?.context?.getTokenCount?.() ?? 0;
    } catch {
      used = 0;
    }
    const limit = this.getActiveContextLimit();
    const now = Date.now();
    const ROLLING_MS = 30_000;
    this.ctxSamples.push({ t: now, used });
    while (this.ctxSamples.length && now - this.ctxSamples[0].t > ROLLING_MS) this.ctxSamples.shift();
    if (this.ctxSamples.length > 512) this.ctxSamples.splice(0, this.ctxSamples.length - 512);
    let tps = 0;
    if (this.ctxSamples.length >= 2) {
      const first = this.ctxSamples[0];
      const last = this.ctxSamples[this.ctxSamples.length - 1];
      const dt = (last.t - first.t) / 1000;
      if (dt > 0) tps = Math.max(0, (last.used - first.used) / dt);
    }
    const pct = limit && limit > 0 ? Math.min(100, (used / limit) * 100) : 0;
    return { used, limit, pct, tps };
  }

  getSummaryCount(): number {
    return this.agent?.context?.getSummaryCount?.() ?? 0;
  }

  getSummaryThresholdTokens(): number {
    return this.agent?.context?.getSummaryThresholdTokens?.() ?? 100000;
  }

  getRateLimitStatus(): RateLimitStatus | null {
    if (!this.agent) return null;
    const providerName = this.getActiveProvider();
    // The session's bound provider may have been deleted from the global
    // config out from under it (overrideName / activeProvider can point at a
    // provider that no longer exists). getProvider throws in that case —
    // degrade to a family='unknown' status instead of crashing the whole
    // nexus:getStatus handler (mirrors getModels' try/catch at ~line 3509).
    let providerCfg: { baseUrl?: string } | undefined;
    try {
      providerCfg = this.agent.config.getProvider(providerName);
    } catch {
      providerCfg = undefined;
    }
    const family = inferProviderFamily(providerCfg?.baseUrl);
    return this.rateLimiter.getStatus(family, providerCfg?.baseUrl);
  }

  inferProviderFamily(baseUrl?: string): 'zhipu' | 'agnes' | 'unknown' {
    return inferProviderFamily(baseUrl);
  }

  getLastSummaryTokenCount(): number {
    return this.agent?.context?.getLastSummaryTokenCount?.() ?? 0;
  }

  getStrategyCounts(): { summarize: number; truncate: number; snapshot: number } {
    return this.agent?.context?.getStrategyCounts?.() ?? { summarize: 0, truncate: 0, snapshot: 0 };
  }

  /**
   * Fetch the model list for a provider from its API (OpenAI-compatible
   * GET /models, Anthropic GET /v1/models). Returns a structured result so the
   * caller can tell a REAL list apart from a failed probe — a failed/empty
   * probe yields `models: []` + `ok: false` (never a masqueraded single-model
   * "fallback"), so the renderer can retry instead of caching a dead list.
   */
  async getModels(providerName?: string): Promise<{ models: string[]; ok: boolean; error?: string }> {
    const out = { models: [] as string[], ok: false, error: undefined as string | undefined };
    if (!this.agent) return out;
    let provider: { type: string; apiKey?: string; baseUrl?: string; model?: string } | undefined;
    try {
      provider = this.agent.config.getProvider(providerName);
    } catch {
      provider = undefined;
    }
    if (!provider || typeof provider.apiKey !== 'string' || provider.apiKey.length === 0) {
      out.error = providerName ? `provider "${providerName}" has no API key` : 'no provider';
      return out;
    }
    // getProvider() returns an in-memory encrypted blob (mem:/enc:). Decrypt it
    // to the real key — sending the blob as the Bearer token yields 401 even
    // though the stored key is valid (createProvider does the same).
    let apiKey: string;
    try {
      const { decryptApiKey } = await import('nexus-coder/dist/src/security/env-key-encrypt.js');
      apiKey = decryptApiKey(provider.apiKey);
    } catch {
      apiKey = provider.apiKey;
    }
    if (!apiKey) {
      out.error = `provider "${providerName}" has no usable API key`;
      return out;
    }
    const type = provider.type || 'openai';
    const base = (provider.baseUrl || (type === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1')).replace(/\/+$/, '');
    // Probe every plausible /models URL shape: a custom baseUrl may omit the
    // standard /v1 prefix (then /models 404s while chat still works).
    const candidates =
      type === 'anthropic'
        ? [`${base}/v1/models`]
        : base.endsWith('/v1')
          ? [`${base}/models`]
          : [`${base}/models`, `${base}/v1/models`, 'https://api.openai.com/v1/models'];
    let ids: string[] = [];
    let lastErr: Error | undefined;
    for (const url of [...new Set(candidates)]) {
      try {
        const res = await fetch(url, {
          headers:
            type === 'anthropic'
              ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
              : { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as { data?: Array<{ id: string }> };
        ids = (json?.data ?? []).map((m) => m.id).filter(Boolean);
        if (ids.length > 0) break;
        lastErr = new Error('empty model list');
      } catch (e) {
        lastErr = e instanceof Error ? e : new Error(String(e));
      }
    }
    if (ids.length === 0) {
      // Zhipu and similar providers: the /models API does not list free models,
      // so top up from the external YAML.
      if (providerName) {
        try {
          const yamlPath = paths.providerModels();
          if (existsSync(yamlPath)) {
            const raw = readFileSync(yamlPath, 'utf-8');
            const yaml = await import('js-yaml');
            const cfg = yaml.load(raw) as Record<string, unknown> | undefined;
            const pCfg = ((cfg?.providers as Record<string, Record<string, string[]>>) ?? {})[providerName] ?? {};
            const free = (pCfg.freeModels ?? []).map((m: string) => m.trim().toLowerCase()).filter(Boolean);
            const priority = (pCfg.priorityModels ?? []).map((m: string) => m.trim().toLowerCase()).filter(Boolean);
            if (free.length || priority.length) {
              const merged = [...new Set([...free, ...priority])];
              out.models = merged;
              out.ok = true;
              (out as any).separatorIndex = merged.length;
              return out;
            }
          }
        } catch {}
      }
      out.error = lastErr?.message ?? 'models endpoint unreachable';
      return out;
    }
    // When a providerName is set, merge the free/priority models from the
    // external YAML (free ones pinned to the top).
    if (providerName) {
      try {
        const yamlPath = paths.providerModels();
        if (existsSync(yamlPath)) {
          const raw = readFileSync(yamlPath, 'utf-8');
          const yaml = await import('js-yaml');
          const cfg = yaml.load(raw) as Record<string, unknown> | undefined;
          const pCfg = ((cfg?.providers as Record<string, Record<string, string[]>>) ?? {})[providerName] ?? {};
          const free = (pCfg.freeModels ?? []).map((m: string) => m.trim().toLowerCase()).filter(Boolean);
          const priority = (pCfg.priorityModels ?? []).map((m: string) => m.trim().toLowerCase()).filter(Boolean);
          if (free.length || priority.length) {
            const merged = [...new Set([...free, ...priority, ...ids])];
            const freeSet = new Set(free);
            const prioritySet = new Set(priority);
            const sorted = [
              ...merged.filter(m => freeSet.has(m)),
              ...merged.filter(m => prioritySet.has(m) && !freeSet.has(m)),
              ...merged.filter(m => !freeSet.has(m) && !prioritySet.has(m)),
            ];
            out.models = sorted;
            out.ok = true;
            (out as any).separatorIndex = free.length + priority.filter(m => !freeSet.has(m)).length;
            return out;
          }
        }
      } catch {}
    }
    out.models = ids;
    out.ok = true;
    return out;
  }

  getPermissions(): {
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
  } {
    if (!this.agent?.config?.getPermissions) {
      return { mode: 'prompt', allowlist: [], safePaths: [], mcpAllowlist: [], safetyRules: {} };
    }
    return this.agent.config.getPermissions();
  }

  getLanguage(): string {
    return this.agent?.config?.getLanguage?.() ?? 'en';
  }

  /**
   * Re-read config.json into the agent's in-memory ConfigManager. Called after
   * the config Web UI writes to disk so the long-lived copy (used by every
   * config getter/setter) does not go stale or clobber disk on the next save.
   */
reloadConfig(): { ok: boolean } {
    if (!this.agent?.config) return { ok: false };
    this.agent.config.reload?.();
    // Keep core i18n in sync with config.json language changes so worker-side
    // slash command output (e.g. /bypass) follows the UI language.
    try { refreshLang(); } catch { /* i18n refresh must not block config reload */ }
    // Apply contextWindow compression to the live session; it takes effect
    // immediately without restarting.
    this.agent.applyContextWindow?.();
    // Embedding re-rank reads `knowledge.*`, so a reload can flip it on/off.
    this.resetAttachmentEmbedding();
    return { ok: true };
  }

  /** Speech (STT/TTS) + vision provider config with masked keys and active selection. */
  getSpeechVisionConfig(): Record<string, unknown> {
    // Always return the full shape so renderer consumers can call
    // .filter/.find on speechProviders/visionProviders. When config is not
    // ready (fresh install / early startup) we return empty arrays instead of
    // {} — returning {} made `svConfig.speechProviders` undefined and the
    // renderer crashed with "Cannot read properties of undefined (reading 'filter')".
    if (!this.agent?.config) {
      return {
        activeSpeech: '',
        activeTts: '',
        activeVision: '',
        speechProviders: [],
        visionProviders: [],
      };
    }
    const cfg = this.agent.config;
    const speech: Array<Record<string, unknown>> = Object.entries(
      (cfg.getSpeechProviders?.() ?? {}) as Record<string, Record<string, unknown>>,
    ).map(([name, p]) => ({
      name,
      category: p.category ?? 'stt',
      model: p.model ?? '',
      baseUrl: p.baseUrl ?? '',
      voice: p.voice ?? '',
      hasKey: typeof p.apiKey === 'string' && p.apiKey.length > 0,
    }));
    const vision: Array<Record<string, unknown>> = Object.entries(
      (cfg.getVisionProviders?.() ?? {}) as Record<string, Record<string, unknown>>,
    ).map(([name, p]) => ({
      name,
      model: p.model ?? '',
      baseUrl: p.baseUrl ?? '',
      hasKey: typeof p.apiKey === 'string' && p.apiKey.length > 0,
    }));
    return {
      activeSpeech: cfg.getActiveSpeechProvider?.() ?? '',
      activeTts: cfg.getActiveTtsProvider?.() ?? '',
      activeVision: cfg.getActiveVisionProvider?.() ?? 'glm-4v',
      speechProviders: speech,
      visionProviders: vision,
    };
  }

  setActiveSpeechProvider(name: string): void {
    if (!this.agent?.config) throw new Error('Agent not initialized');
    this.agent.config.setActiveSpeechProvider(name);
  }

  setActiveTtsProvider(name: string): void {
    if (!this.agent?.config) throw new Error('Agent not initialized');
    this.agent.config.setActiveTtsProvider(name);
  }

  setActiveVisionProvider(name: string): void {
    if (!this.agent?.config) throw new Error('Agent not initialized');
    this.agent.config.setActiveVisionProvider(name);
  }

  saveSpeechProvider(name: string, fields: { apiKey?: string; model?: string; baseUrl?: string; category?: string; voice?: string }): void {
    if (!this.agent?.config) throw new Error('Agent not initialized');
    const cfg = this.agent.config;
    const existing = (cfg.getSpeechProviders?.()?.[name] ?? {}) as Record<string, unknown>;
    const next: Record<string, unknown> = {
      apiKey: existing.apiKey ?? '',
      baseUrl: fields.baseUrl !== undefined ? fields.baseUrl : existing.baseUrl ?? '',
      model: fields.model !== undefined && fields.model !== '' ? fields.model : existing.model ?? '',
      category: fields.category ?? existing.category ?? 'stt',
      voice: fields.voice ?? existing.voice ?? '',
    };
    if (fields.apiKey && fields.apiKey !== KEY_MASK) {
      next.apiKey = fields.apiKey;
    }
    cfg.setSpeechProvider(name, next as Parameters<typeof cfg.setSpeechProvider>[1]);
  }

  saveVisionProvider(name: string, fields: { apiKey?: string; model?: string; baseUrl?: string }): void {
    if (!this.agent?.config) throw new Error('Agent not initialized');
    const cfg = this.agent.config;
    const existing = (cfg.getVisionProviders?.()?.[name] ?? {}) as Record<string, unknown>;
    const next: Record<string, unknown> = {
      apiKey: existing.apiKey ?? '',
      baseUrl: fields.baseUrl !== undefined ? fields.baseUrl : existing.baseUrl ?? '',
      model: fields.model !== undefined && fields.model !== '' ? fields.model : existing.model ?? '',
    };
    if (fields.apiKey && fields.apiKey !== KEY_MASK) {
      next.apiKey = fields.apiKey;
    }
    cfg.setVisionProvider(name, next as Parameters<typeof cfg.setVisionProvider>[1]);
  }

  /**
   * Voice input (desktop-only): decode a captured WAV clip and run it through
   * the core's active STT provider. Lives on the worker so the main process
   * never imports a core STT module. The temp file is written under core's own
   * data dir and pre-authorized, because transcribeAudio() calls
   * authorizePath() and an unrecognized dir would stall on a permission prompt.
   */
  async transcribeVoice(audioBase64: string): Promise<{
    ok: true; text: string; provider: string; model: string;
  }> {
    const MAX_WAV_BYTES = 5 * 1024 * 1024; // 120s mono 16 kHz 16-bit ≈ 3.84 MB
    let buf: Buffer;
    try {
      buf = Buffer.from(audioBase64, 'base64');
    } catch {
      throw new Error('Invalid audio data');
    }
    if (!buf.length) throw new Error('Empty audio data');
    if (buf.length > MAX_WAV_BYTES) throw new Error('Audio clip is too large');
    if (
      buf.length < 44
      || buf.toString('ascii', 0, 4) !== 'RIFF'
      || buf.toString('ascii', 8, 12) !== 'WAVE'
    ) {
      throw new Error('Unsupported audio format (WAV required)');
    }
    const cacheDir = paths.voiceCache();
    mkdirSync(cacheDir, { recursive: true });
    preAuthorizeRoot(cacheDir, GLOBAL_SCOPE);
    const file = join(cacheDir, `voice-${process.pid}-${randomBytes(8).toString('hex')}.wav`);
    try {
      await writeFile(file, buf);
      const result = await transcribeAudio(file);
      return {
        ok: true,
        text: result.text ?? '',
        provider: result.provider ?? '',
        model: result.model ?? '',
      };
    } finally {
      try { await unlink(file); } catch { /* best-effort cleanup */ }
    }
  }

  /** Cumulative token estimate for a session. Incremental: after the first full
   *  scan only new rows are tokenized (provider change invalidates the cache
   *  via the provider/model cache key). Falls back to the core's char/4
   *  heuristic when the active provider has no countTokens. */
  async getSessionStats(sessionId: string): Promise<{
    tokenEstimate: number;
    messageCount: number;
    /** Turn verdict counters (evidence-based success accounting). */
    verdicts?: {
      total: number;
      passed: number;
      failed: number;
      blocked: number;
      unverified: number;
      unclaimed: number;
    };
    /** Session-scoped progress counters (survive turn_end). */
    steps?: number;
    progressSteps?: number;
    topProbe?: { key: string; count: number };
  }> {
    if (!this.agent?.session) return { tokenEstimate: 0, messageCount: 0 };
    const { estimateSessionTokensCached } = await loadSessionDb();
    const provider = this.agent.provider;
    const cacheKey = provider ? `${provider.name}/${provider.model}` : 'fallback';
    const base = await estimateSessionTokensCached(
      sessionId,
      cacheKey,
      this.sessionTokenEstimator(provider),
      500,
    );
    const key = sessionId || this.sessionKey();
    const verdicts = this.sessionVerdictCounts.get(key) ?? this.sessionVerdictCounts.get(this.sessionKey());
    const budget = this.sessionBudgets.get(key) ?? this.sessionBudgets.get(this.sessionKey());
    if (!verdicts && !budget) return base;
    const snap = budget?.snapshot();
    return {
      ...base,
      ...(verdicts ? { verdicts } : {}),
      ...(snap ? { steps: snap.steps, progressSteps: snap.progressSteps } : {}),
      ...(snap?.topProbe ? { topProbe: snap.topProbe } : {}),
    };
  }

  /** Build the per-session token estimator matching the active provider (or the
   *  char/4 fallback). Shared by getSessionStats and recordContextClearBaseline
   *  so a `/clear` snapshot is taken with the exact same estimator/cache key. */
  private sessionTokenEstimator(
    provider: { countTokens?: (s: string) => number; name?: string; model?: string } | undefined,
  ): (content: string, thinking?: string) => number {
    return (content, thinking) => {
      const count = (s: string): number => (provider?.countTokens ? provider.countTokens(s) : Math.ceil(s.length / 4)) || 0;
      return count(content ?? '') + (thinking ? count(thinking) : 0);
    };
  }

  /** Snapshot the running token totals right after `/clear` so the side panel
   *  restarts from ~0. Rows are deleted by deleteAllSessionMessages below, but
   *  the baseline is recorded BEFORE deletion so the cache key (which includes
   *  the pre-delete MAX(id)) remains valid; once rows vanish the raw counter
   *  drops to 0 and max(0, 0 − snapshot) = 0. */
  private async recordContextClearBaseline(sessionId: string): Promise<void> {
    try {
      const { recordTokenBaseline } = await loadSessionDb();
      const provider = this.agent?.provider;
      const cacheKey = provider ? `${provider.name}/${provider.model}` : 'fallback';
      recordTokenBaseline(sessionId, cacheKey, this.sessionTokenEstimator(provider), 500);
      this.onEvent?.({ type: 'context_cleared', sessionId });
    } catch (err) {
      this.onLog?.('warn', `Token baseline record failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  getConfig(): Record<string, unknown> {
    if (!this.agent) return {};
    const cfg = this.agent.config.get();
    return redactConfig(cfg);
  }

  saveProvider(
    name: string,
    fields: { type?: string; apiKey?: string; model?: string; baseUrl?: string; options?: Record<string, unknown> },
  ): void {
    if (!this.agent) throw new Error('Agent not initialized');
    const cfg = this.agent.config;
    const cur = cfg.get();
    const existing = cur.providers?.[name] ?? {};
    const next: Record<string, unknown> = {
      type: fields.type ?? existing.type ?? 'openai',
      model: fields.model ?? existing.model ?? '',
      apiKey: existing.apiKey ?? '',
      baseUrl: fields.baseUrl ?? existing.baseUrl,
      options: fields.options ?? existing.options ?? {},
    };
    if (fields.apiKey && fields.apiKey !== KEY_MASK) {
      next.apiKey = fields.apiKey;
    }
    cfg.setProvider(name, next as Parameters<typeof cfg.setProvider>[1]);

    // Suggest a spend mode for a (newly) configured provider — never auto-write.
    // Only nags when this provider has no manual override yet.
    try {
      const host = hostOf(next.baseUrl as string | undefined) || name;
      const suggested = suggestForHost(host);
      if (suggested && !readSpendModeState().providers?.[name]) {
        this.onEvent?.({
          type: 'spend_mode_suggest',
          provider: name,
          host,
          suggested,
          reason: 'vendor',
        });
      }
    } catch {
      /* best-effort — a failed suggestion must never block a provider save */
    }
  }

  async resolvePermission(id: string, answer: string): Promise<void> {
    const normalized = answer.trim().toLowerCase();
    if (normalized === 'y' || normalized === 'a') {
      // An explicit grant is the legitimate exit from a probe loop. Clear the
      // sentinel's counters/freeze and the cached FATAL decisions so the next
      // tool call is evaluated fresh instead of being denied by a stale verdict.
      this.activeSentinel?.notifyGranted();
      this.sentinelDecisions.clear();
      if (this.sentinelReadOnly) {
        this.toolPolicy = null;
        this.sentinelReadOnly = false;
      }
    }
    const resolve = this.pendingPermissions.get(id);
    if (resolve) {
      this.pendingPermissions.delete(id);
      const timer = this.permissionTimers.get(id);
      if (timer) clearTimeout(timer);
      this.permissionTimers.delete(id);
      resolve(answer);
    } else {
      this.onLog?.('warn', `resolvePermission: no pending prompt for id=${id}`);
    }
  }

  /** Bridge for __nexusPermissionPrompter / onPermissionRequest. Returns 'y'|''. */
  private askPermission(question: string): Promise<string> {
    // Defence in depth for item 3: auto is non-interactive by contract. If a
    // stray handler (e.g. an ACP install that ran after our bridge) routes a
    // batch tool-permission prompt here, allow it instead of pinning a card
    // until the 10-minute timeout. Path prompts never reach this branch in
    // auto — setPermissionPrompter's predicate gates them to prompt mode only.
    const firstLine = question.split('\n')[0]?.trim() ?? '';
    if (
      this.getActiveMode() === 'auto' &&
      // AUDIT ② changed the question prefix to `[mode=auto] Tool "..." requested permission.`
      // so the per-card log is self-describing — the regex must anchor to the
      // new prefix or the auto side-channel silently stops firing.
      /^\[mode=auto\]\s+Tool\s+"[^"]+"\s+requested permission\.$/.test(firstLine)
    ) {
      return Promise.resolve('y');
    }
    return new Promise<string>((resolve) => {
      const id = String(this.nextPermissionId++);
      this.pendingPermissions.set(id, resolve);
      this.onPermission?.({ id, question: cleanQuestion(question) });
      // H2: an unanswered card auto-denies after the configurable timeout
      // (default 10 min, loose-clamped to 10 s–1 h). The deny carries the
      // reason so the UI closes the card and the audit log records WHY.
      const timeoutMs = readPermissionTimeoutMs();
      const timer = setTimeout(() => {
        // Only fire if the card is still genuinely pending (the user may have
        // answered, or abort()/shutdown() may have already released it).
        if (!this.pendingPermissions.has(id)) return;
        this.releasePendingPermissions([id], 'timeout');
      }, timeoutMs);
      // Do not let a dangling card pin the worker's event loop: once every
      // other work is done, an orphaned timer must not hold the process open.
      (timer as unknown as { unref?: () => void }).unref?.();
      this.permissionTimers.set(id, timer);
    });
  }

  /**
   * H2: release pending permission cards, resolving each as a deny. `reason`
   * is surfaced to the UI (which closes the card and shows why) and the audit
   * log — a silent hang is exactly what this whole item exists to kill.
   */
  private releasePendingPermissions(ids: string[], reason: string, resolveValue = 'n'): void {
    const released: string[] = [];
    for (const id of ids) {
      const resolve = this.pendingPermissions.get(id);
      if (!resolve) continue;
      this.pendingPermissions.delete(id);
      const timer = this.permissionTimers.get(id);
      if (timer) clearTimeout(timer);
      this.permissionTimers.delete(id);
      // 'aborted' / 'n' both read as a deny at every caller (only 'y'/'a'
      // allow), but the distinct value keeps the audit trail honest about
      // WHICH path released the card.
      resolve(resolveValue);
      released.push(id);
    }
    if (released.length === 0) return;
    this.onLog?.('warn', `permission card(s) released (${reason}): ${released.join(', ')}`);
    this.onEvent?.({ type: 'permission_resolved', ids: released, reason });
  }
}

/** Strip ANSI color codes + trailing CLI option hint ("[y] once [a] always [n] deny") from core prompt text. */
function cleanQuestion(raw: string): string {
  const noAnsi = raw.replace(/\u001b\[[0-9;]*m/g, '');
  const trimmed = noAnsi.replace(/\s+/g, ' ').trim();
  return trimmed
    .replace(/\s*\[\s*y\s*\]\s*once\s*\[\s*a\s*\]\s*always\s*\[\s*n\s*\]\s*deny\s*$/i, '')
    .trim();
}