/**
 * Single source for IPC channel names + the worker method id type.
 *
 * Channel strings are referenced from the main-process register layer and (via
 * string literals in the preload bridge) the renderer. Keeping them in one
 * catalog prevents typo drift between the two sides of the ipcMain.handle()
 * call sites, while `WorkerMethod` derives the worker-routed id union from the
 * single-source validation spec in src/shared/ipc-validation.ts.
 */

import type { WORKER_METHODS, DESKTOP_WORKER_METHODS } from '../shared/ipc-validation.js';

/** Worker-routed method ids — derived, never hand-maintained. Includes the
 *  desktop-only methods (e.g. voiceTranscribe) that live outside the shared
 *  core contract map. */
export type WorkerMethod = keyof typeof WORKER_METHODS | keyof typeof DESKTOP_WORKER_METHODS;

/** All IPC channels used by the desktop app (main→renderer + renderer→main). */
export const CHANNELS = {
  // renderer → main: worker-routed invoke() channels.
  chat: 'nexus:chat',
  steer: 'nexus:steer',
  restore: 'nexus:restore',
  regenerate: 'nexus:regenerate',
  withdraw: 'nexus:withdraw',
  abort: 'nexus:abort',
  startSession: 'nexus:startSession',
  listSessions: 'nexus:listSessions',
  getMessages: 'nexus:getMessages',
  getSlashLog: 'nexus:getSlashLog',
  getSlashLogPath: 'nexus:getSlashLogPath',
  deleteSession: 'nexus:deleteSession',
  renameSession: 'nexus:renameSession',
  renameProject: 'nexus:renameProject',
  getConfig: 'nexus:getConfig',
  getProviders: 'nexus:getProviders',
  getStatus: 'nexus:getStatus',
  getPermissions: 'nexus:getPermissions',
  getLanguage: 'nexus:getLanguage',
  setLanguage: 'nexus:setLanguage',
  reloadConfig: 'nexus:reloadConfig',
  getSpeechVisionConfig: 'nexus:getSpeechVisionConfig',
  // Voice input: renderer records PCM → WAV → base64; worker transcribes via core STT.
  voiceTranscribe: 'nexus:voiceTranscribe',
  setActiveSpeechProvider: 'nexus:setActiveSpeechProvider',
  setActiveTtsProvider: 'nexus:setActiveTtsProvider',
  setActiveVisionProvider: 'nexus:setActiveVisionProvider',
  saveSpeechProvider: 'nexus:saveSpeechProvider',
  saveVisionProvider: 'nexus:saveVisionProvider',
  getSessionStats: 'nexus:getSessionStats',
  switchProvider: 'nexus:switchProvider',
  switchModel: 'nexus:switchModel',
  getModels: 'nexus:getModels',
  setDepthOverride: 'nexus:setDepthOverride',
  getActiveDepth: 'nexus:getActiveDepth',
  setPermissionsOverride: 'nexus:setPermissionsOverride',
  getActiveMode: 'nexus:getActiveMode',
  saveProvider: 'nexus:saveProvider',
  setCwd: 'nexus:setCwd',
  getDefaultProjectDir: 'nexus:getDefaultProjectDir',
  getSessionMetadata: 'nexus:getSessionMetadata',
  setSessionMetadata: 'nexus:setSessionMetadata',
  respondPermission: 'nexus:respondPermission',
  setMcpEnabled: 'nexus:setMcpEnabled',
  getMcpStatus: 'nexus:getMcpStatus',
  getMcpServers: 'nexus:getMcpServers',
  setMcpServer: 'nexus:setMcpServer',
  sideChat: 'nexus:sideChat',
  // one-time attachment RAG (per-session transient store, separate from `+`).
  ragIngest: 'nexus:ragIngest',
  ragRemove: 'nexus:ragRemove',
  ragClear: 'nexus:ragClear',
  ragStatus: 'nexus:ragStatus',
  ragCapabilities: 'nexus:ragCapabilities',
  ragPickFile: 'nexus:ragPickFile',
  // core bg_ shell jobs (worker-local JobManager).
  coreBgList: 'nexus:coreBgList',
  coreBgKill: 'nexus:coreBgKill',
  coreBgTail: 'nexus:coreBgTail',
  coreBgRemove: 'nexus:coreBgRemove',
  // P0 preview subsystem — main-process owned, no worker round-trip.
  previewOpen: 'nexus:previewOpen',
  previewClose: 'nexus:previewClose',
  previewRead: 'nexus:previewRead',
  // PR3 document parsing (docx/xlsx/pptx → normalized model, main-side LRU).
  previewDocument: 'nexus:previewDocument',
  // PPTX "high-fidelity" mode: export the deck to PDF via a locally installed
  // Office provider (PowerPoint / WPS COM automation) for the Chromium PDF
  // viewer. Opt-in from the viewer's HD toggle; returns a temp PDF path.
  officePdf: 'nexus:officePdf',
  // Widen the preview containment list with user-reached directories
  // (attached files / agent-generated outputs, registered by the renderer).
  previewAllowPaths: 'nexus:previewAllowPaths',
  // PR2 browser tab — WebContentsView manager (main-process owned, isolated
  // session partition so external content never shares origin/cookies with
  // the app renderer; local files bypass this entirely via the
  // nexus-preview:// iframe path).
  webviewOpen: 'nexus:webviewOpen',
  webviewBack: 'nexus:webviewBack',
  webviewForward: 'nexus:webviewForward',
  webviewReload: 'nexus:webviewReload',
  webviewClose: 'nexus:webviewClose',
  webviewBounds: 'nexus:webviewBounds',
  // Browser panel <-> agent tools bridge (tab snapshots + local iframe inspect).
  browserSyncTabs: 'nexus:browserSyncTabs',
  browserResponse: 'nexus:browserResponse',
  browserRequest: 'nexus:browserRequest',
  // T6 automation control plane (runner-side; main-process owned, no worker
  // round-trip — the store lives in automation.db next to the session store).
  automationList: 'nexus:automationList',
  automationUpsert: 'nexus:automationUpsert',
  automationDelete: 'nexus:automationDelete',
  automationRunNow: 'nexus:automationRunNow',
  automationRuns: 'nexus:automationRuns',
  shutdown: 'nexus:shutdown',

  // renderer → main: desktop-only (desktop.json state) channels.
  getDeferMcp: 'nexus:getDeferMcp',
  setDeferMcp: 'nexus:setDeferMcp',
  getRenderPdfQa: 'nexus:getRenderPdfQa',
  setRenderPdfQa: 'nexus:setRenderPdfQa',
  getIntentRecognition: 'nexus:getIntentRecognition',
  getOrchestrationEnabled: 'nexus:getOrchestrationEnabled',
  getPinned: 'nexus:getPinned',
  setPinned: 'nexus:setPinned',
  getMinimizeToTray: 'nexus:getMinimizeToTray',
  setMinimizeToTray: 'nexus:setMinimizeToTray',
  getRestoreSessionOnLaunch: 'nexus:getRestoreSessionOnLaunch',
  setRestoreSessionOnLaunch: 'nexus:setRestoreSessionOnLaunch',
  getLastOpenTabs: 'nexus:getLastOpenTabs',
  setLastOpenTabs: 'nexus:setLastOpenTabs',
  getInputRows: 'nexus:getInputRows',
  setInputRows: 'nexus:setInputRows',
  getSidebarWidths: 'nexus:getSidebarWidths',
  setSidebarWidths: 'nexus:setSidebarWidths',
  getSidebarWidthMaxRatio: 'nexus:getSidebarWidthMaxRatio',
  setSidebarWidthMaxRatio: 'nexus:setSidebarWidthMaxRatio',
  getWorkbenchShare: 'nexus:getWorkbenchShare',
  setWorkbenchShare: 'nexus:setWorkbenchShare',
  readRecentLogs: 'nexus:readRecentLogs',
  getGlobalRulesPath: 'nexus:getGlobalRulesPath',
  resetGlobalRules: 'nexus:resetGlobalRules',
  getMaxTabs: 'nexus:getMaxTabs',
  setMaxTabs: 'nexus:setMaxTabs',
  getMemThreshold: 'nexus:getMemThreshold',
  setMemThreshold: 'nexus:setMemThreshold',
  getCpuThreshold: 'nexus:getCpuThreshold',
  setCpuThreshold: 'nexus:setCpuThreshold',
  getMonitorEnabled: 'nexus:getMonitorEnabled',
  setMonitorEnabled: 'nexus:setMonitorEnabled',
  getLazyWorker: 'nexus:getLazyWorker',
  setLazyWorker: 'nexus:setLazyWorker',
  getPanelIdleMs: 'nexus:getPanelIdleMs',
  setPanelIdleMs: 'nexus:setPanelIdleMs',
  getLinuxClipboard: 'nexus:getLinuxClipboard',
  setLinuxClipboard: 'nexus:setLinuxClipboard',
  getReduceEffects: 'nexus:getReduceEffects',
  setReduceEffects: 'nexus:setReduceEffects',
  getAllowBetaUpdates: 'nexus:getAllowBetaUpdates',
  setAllowBetaUpdates: 'nexus:setAllowBetaUpdates',
  getPermissionTimeoutMs: 'nexus:getPermissionTimeoutMs',
  setPermissionTimeoutMs: 'nexus:setPermissionTimeoutMs',
  // Unattended-coding relaxation floors (desktop.json `spendMode.relax`).
  // The settings page persists the values; the worker reads them mtime-cached.
  getSpendModeRelax: 'nexus:getSpendModeRelax',
  setSpendModeRelax: 'nexus:setSpendModeRelax',
  getResourceState: 'nexus:getResourceState',
  // Spend mode: per-provider billing tier + global default (desktop.json).
  getSpendMode: 'nexus:getSpendMode',
  setSpendModeDefault: 'nexus:setSpendModeDefault',
  setProviderSpendMode: 'nexus:setProviderSpendMode',
  // Idle-thinking override (desktop.json `spendMode`): per-tier thresholds +
  // master off-switch. The worker applies them in getSpendContext; the
  // settings page persists via these channels.
  getIdleThinkingConfig: 'nexus:getIdleThinkingConfig',
  setIdleThinkingPerTier: 'nexus:setIdleThinkingPerTier',
  setIdleWarningEnabled: 'nexus:setIdleWarningEnabled',
  // LLM stall-warn threshold (desktop.json `runContinuity.stallWarnMs`, ms).
  // The settings page persists it; the worker reads it mtime-cached so a write
  // takes effect on the next runTurn.
  getStallWarnMs: 'nexus:getStallWarnMs',
  setStallWarnMs: 'nexus:setStallWarnMs',
  // LLM stall re-remind cadence (desktop.json `runContinuity.stallRemindMs`).
  getStallRemindMs: 'nexus:getStallRemindMs',
  setStallRemindMs: 'nexus:setStallRemindMs',
  // Model-provider egress proxy (desktop.json `proxy`): the default proxy URL +
  // which providers' model traffic is tunneled through it. The settings page
  // persists it; each worker's global-fetch wrapper reads it mtime-cached, so
  // a write takes effect on the NEXT request of the selected providers.
  getProxy: 'nexus:getProxy',
  setProxy: 'nexus:setProxy',

  // Native packages (desktop-owned installers, e.g. pdf-qa). Status + install
  // + the pdf-qa feature switch (persisted in desktop.json).
  pdfQaStatus: 'nexus:pdfQaStatus',
  installPdfQa: 'nexus:installPdfQa',
  // Generic native-packages surface: list every deployable extension capability
  // (core CATALOG pkgs + desktop-owned pdf-qa) with live status, and install
  // any of them in-app — the complete CLI-free deploy path for a desktop-only
  // user.
  listNativePackages: 'nexus:listNativePackages',
  installNativePackage: 'nexus:installNativePackage',
  listMcpCatalog: 'nexus:listMcpCatalog',
  listMarketplacePlugins: 'nexus:listMarketplacePlugins',
  listMarketplaces: 'nexus:listMarketplaces',
  addMarketplace: 'nexus:addMarketplace',
  installNativeSpec: 'nexus:installNativeSpec',

  // renderer → main: main-local (no worker round-trip) channels.
  openSession: 'nexus:openSession',
  openNewSession: 'nexus:openNewSession',
  closeSession: 'nexus:closeSession',
  getOpenTabs: 'nexus:getOpenTabs',
  getTabStatus: 'nexus:getTabStatus',
  // Phase 3 crash recovery: continue / discard a run an interrupted worker left
  // behind (routed to the owning session worker).
  resumeRun: 'nexus:resumeRun',
  discardRunRecovery: 'nexus:discardRunRecovery',
  // Stall banner "retry now" (desktop-only worker RPC).
  retryStalledRun: 'nexus:retryStalledRun',
  openFolder: 'nexus:openFolder',
  openFile: 'nexus:openFile',
  revealFile: 'nexus:revealFile',
  getFileInfos: 'nexus:getFileInfos',
  listDirectory: 'nexus:listDirectory',
  openExternalFile: 'nexus:openExternalFile',
  openInEditor: 'nexus:openInEditor',
  openExternalUrl: 'nexus:openExternalUrl',
  // T1-2: metadata-only rule list for the @Rule mention source. No rule BODY
  // is returned — bodies are injected as [Project Constitution] or read by the
  // core from an @path attachment, never sent twice.
  listProjectRules: 'nexus:listProjectRules',
  updatePermissionsConfig: 'nexus:updatePermissionsConfig',
  getGitStatus: 'nexus:getGitStatus',
  // T2-2: controlled `git diff` text for the diff tab.
  gitDiff: 'nexus:gitDiff',
  // T2-1: file-based custom agent roles (user + project scope).
  listCustomAgents: 'nexus:listCustomAgents',
  saveCustomAgent: 'nexus:saveCustomAgent',
  deleteCustomAgent: 'nexus:deleteCustomAgent',
  // T2-3: controlled git worktree lifecycle (main-only, no worker round-trip).
  worktreeCreate: 'nexus:worktreeCreate',
  worktreeList: 'nexus:worktreeList',
  worktreeRemove: 'nexus:worktreeRemove',
  // T2-4: cross-session artifact index + full payload (main reads session-db).
  listArtifacts: 'nexus:listArtifacts',
  getArtifact: 'nexus:getArtifact',
  readImagePreview: 'nexus:readImagePreview',
  pasteImage: 'nexus:pasteImage',
  writeClipboard: 'nexus:writeClipboard',
  pasteClipboard: 'nexus:pasteClipboard',
  saveArtifact: 'nexus:saveArtifact',
  copyFileTo: 'nexus:copyFileTo',
  openConfigWeb: 'nexus:openConfigWeb',
  getUpdateState: 'nexus:getUpdateState',
  getCurrentVersion: 'nexus:getCurrentVersion',
  checkForUpdate: 'nexus:checkForUpdate',
  downloadUpdate: 'nexus:downloadUpdate',
  installUpdate: 'nexus:installUpdate',

  // model blacklist (persisted via desktop-state → desktop.json modelBlacklist).
  blacklistRead: 'nexus:blacklistRead',
  blacklistWrite: 'nexus:blacklistWrite',

  // main → renderer: event pushes.
  events: 'nexus:events',
  event: 'nexus:event',
  tabEvents: 'nexus:tabEvents',
  tabEvent: 'nexus:tabEvent',
  permission: 'nexus:permission',
  log: 'nexus:log',
  workerRestarted: 'nexus:workerRestarted',
  tabsChanged: 'nexus:tabsChanged',
  resourceState: 'nexus:resourceState',
  updateState: 'nexus:updateState',
  configWindowClosed: 'nexus:configWindowClosed',
  rateLimitUpdate: 'nexus:rateLimitUpdate',
  getRateLimitStatus: 'nexus:getRateLimitStatus',
  // PR2 browser tab progress/state pushes (main → renderer).
  webviewEvent: 'nexus:webviewEvent',

  // core overlay updates (phase 2).
  getCoreVersion: 'nexus:getCoreVersion',
  getCoreOverlayState: 'nexus:getCoreOverlayState',
  checkCoreUpdate: 'nexus:checkCoreUpdate',
  downloadCoreUpdate: 'nexus:downloadCoreUpdate',
  activateCoreUpdate: 'nexus:activateCoreUpdate',
  cancelCoreDownload: 'nexus:cancelCoreDownload',
  getCoreUpdateState: 'nexus:getCoreUpdateState',
  coreUpdateState: 'nexus:coreUpdateState',
} as const;

export type ChannelName = (typeof CHANNELS)[keyof typeof CHANNELS];