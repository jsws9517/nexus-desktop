import type { SubTaskStatus } from '../../agent/types.js';
import { STR, getUiLang } from '../i18n.js';

interface TaskStatusCardProps {
  taskId: string;
  description?: string;
  status: SubTaskStatus;
  output?: string;
  durationMs?: number;
  error?: string;
  /** UI language for the card + tooltip labels; defaults to the running UI. */
  lang?: string;
}

let tooltipElement: HTMLDivElement | null = null;
/** Card the tooltip is pinned to, or null while hidden. */
let activeCard: HTMLElement | null = null;
/** Watches the document for the hovered card being removed (see `startAnchorWatch`). */
let anchorObserver: MutationObserver | null = null;

function getTooltipElement(): HTMLDivElement {
  if (!tooltipElement) {
    tooltipElement = document.createElement('div');
    tooltipElement.className = 'task-status-tooltip';
    tooltipElement.style.display = 'none';
    document.body.appendChild(tooltipElement);
  }
  return tooltipElement;
}

function stopAnchorWatch(): void {
  anchorObserver?.disconnect();
  anchorObserver = null;
}

function hideTooltip(): void {
  stopAnchorWatch();
  activeCard = null;
  if (!tooltipElement || tooltipElement.style.display === 'none') return;
  tooltipElement.style.display = 'none';
  tooltipElement.innerHTML = '';
}

/**
 * The hovered card can disappear without a `mouseleave`: the transcript and the
 * sidebar panels rebuild their lists with `replaceChildren()` / `innerHTML = ''`
 * on every worker event, and `resetViewState()` wipes the pane on a tab switch or
 * worker restart. Removing the node under the pointer fires no mouseleave, so a
 * purely event-driven tooltip stays pinned at its old screen position — the
 * "ghost card" that survives a reload. A mutation observer only runs on an actual
 * DOM change (unlike a per-frame poll), and it fires after the card is gone.
 */
function startAnchorWatch(): void {
  if (anchorObserver || typeof MutationObserver === 'undefined') return;
  anchorObserver = new MutationObserver(() => {
    if (!activeCard || !activeCard.isConnected) hideTooltip();
  });
  anchorObserver.observe(document.body, { childList: true, subtree: true });
}

function showTooltip(card: HTMLElement, content: string): void {
  const tooltip = getTooltipElement();
  tooltip.innerHTML = content;
  // Measure while invisible: a `display:block` before positioning paints the
  // panel for one frame at its previous coordinates, which itself looks like a
  // leftover card when the previous anchor was elsewhere.
  tooltip.style.visibility = 'hidden';
  tooltip.style.display = 'block';

  const rect = card.getBoundingClientRect();
  const tooltipRect = tooltip.getBoundingClientRect();

  let left = rect.left;
  let top = rect.bottom + 8;

  if (left + tooltipRect.width > window.innerWidth) {
    left = Math.max(4, window.innerWidth - tooltipRect.width - 10);
  }
  if (top + tooltipRect.height > window.innerHeight) {
    top = Math.max(4, rect.top - tooltipRect.height - 8);
  }

  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${top}px`;
  tooltip.style.visibility = '';

  activeCard = card;
  startAnchorWatch();
}

const statusIcons: Record<SubTaskStatus, string> = {
  pending: '⏳',
  queued: '📋',
  running: '🔄',
  succeeded: '✅',
  failed: '❌',
  timeout: '⏱️',
  cancelled: '🚫',
};

const statusKeys: Record<SubTaskStatus, string> = {
  pending: 'taskPending',
  queued: 'taskQueued',
  running: 'taskRunning',
  succeeded: 'taskSucceeded',
  failed: 'taskFailed',
  timeout: 'taskTimeout',
  cancelled: 'taskCancelled',
};

function tr(key: string, lang: string): string {
  return STR[key]?.[lang as 'zh-CN' | 'en'] ?? STR[key]?.['zh-CN'] ?? key;
}

const TERMINAL = new Set<SubTaskStatus>(['succeeded', 'failed', 'timeout', 'cancelled']);

/**
 * Escape a value for insertion into the card's HTML. Card fields (task id,
 * description, output, error) ultimately come from LLM/sub-task output, so
 * they are untrusted: without this, a poisoned sub-task result could inject
 * markup that survives into the DOM (and, via the tooltip, into a second
 * `innerHTML` sink).
 */
function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Escape a fully-built HTML fragment for storage inside a `data-*`
 * attribute. Entity ampersands must be escaped a second time so the parser
 * hands `getAttribute()` back the intended escaped markup (rather than
 * decoding `&lt;` into a real `<` before the tooltip's `innerHTML` sink).
 */
function attrEsc(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/\n/g, ' ');
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return `${minutes}m ${remainingSeconds}s`;
}

/**
 * Renders one task-status card, styled exclusively through theme CSS
 * variables (`.task-status-card.status-*` in static/styles.css) — no
 * hardcoded hex/inline styles, so cards follow the app's palette in every
 * theme instead of the old grey-on-light look.
 *
 * Used for both a fan-out sub-task and a core bg_ shell job, so it is named
 * for what it shows (a task's status) rather than for one caller.
 */
export function TaskStatusCard({
  taskId, description, status, output, durationMs, error, lang,
}: TaskStatusCardProps): string {
  const uiLang = lang ?? getUiLang();
  const tt = (key: string): string => tr(key, uiLang);
  const statusLabel = tt(statusKeys[status]);
  const displayTitle = esc(description || taskId);
  const safeId = esc(taskId);
  const safeDescription = description ? esc(description) : '';
  const safeOutput = output ? esc(output.substring(0, 500)) + (output.length > 500 ? '...' : '') : '';
  const safeError = error ? esc(error) : '';

  const tooltipContent = `
    <div class="tooltip-header"><strong>${esc(tt('taskFieldId'))}:</strong> ${safeId}</div>
    ${safeDescription ? `<div class="tooltip-desc"><strong>${esc(tt('taskFieldDescription'))}:</strong> ${safeDescription}</div>` : ''}
    <div class="tooltip-status"><strong>${esc(tt('taskFieldStatus'))}:</strong> ${statusIcons[status]} ${esc(statusLabel)}</div>
    ${durationMs !== undefined ? `<div class="tooltip-duration"><strong>${esc(tt('taskFieldDuration'))}:</strong> ${formatDuration(durationMs)}</div>` : ''}
    ${safeOutput ? `<div class="tooltip-output"><strong>${esc(tt('taskFieldOutput'))}:</strong> <pre>${safeOutput}</pre></div>` : ''}
    ${safeError ? `<div class="tooltip-error"><strong>${esc(tt('taskFieldError'))}:</strong> <pre>${safeError}</pre></div>` : ''}
  `;

  return `
    <div class="task-status-card status-${status}" 
         data-tooltip="${attrEsc(tooltipContent)}">
      <div class="ptc-head">
        <span class="ptc-title">${displayTitle}</span>
        <span class="ptc-status">${statusIcons[status]} ${esc(statusLabel)}</span>
        ${durationMs !== undefined && TERMINAL.has(status) ? `
          <span class="ptc-duration">${formatDuration(durationMs)}</span>
        ` : ''}
      </div>

      ${description ? `
        <div class="ptc-taskid">${safeId}</div>
      ` : ''}

      ${status === 'running' ? `
        <div class="ptc-progress"><div class="ptc-progress-bar"></div></div>
      ` : ''}

      ${status === 'succeeded' && output ? `
        <div class="ptc-output">${safeOutput}</div>
      ` : ''}

      ${status === 'failed' && error ? `
        <div class="ptc-error">❌ ${safeError}</div>
      ` : ''}
    </div>
  `;
}

export function initTaskStatusCardTooltips(): void {
  document.addEventListener('mouseenter', (e) => {
    // The event target can be the document/text node itself (not an Element),
    // which used to throw "e.target.closest is not a function" in the console.
    if (!(e.target instanceof Element)) return;
    const card = e.target.closest('.task-status-card') as HTMLElement | null;
    if (!card) {
      // Pointer left the last anchor (possibly one that was already detached):
      // never keep a tooltip alive for a card that is no longer under it.
      if (activeCard) hideTooltip();
      return;
    }
    if (card === activeCard) return;
    const tooltipContent = card.getAttribute('data-tooltip');
    if (tooltipContent) {
      showTooltip(card, tooltipContent);
    } else {
      hideTooltip();
    }
  }, true);

  document.addEventListener('mouseleave', (e) => {
    if (!(e.target instanceof Element)) return;
    const card = e.target.closest('.task-status-card') as HTMLElement | null;
    if (card && card === activeCard) {
      const relatedTarget = e.relatedTarget as Node | null;
      if (!relatedTarget || !card.contains(relatedTarget)) hideTooltip();
    }
  }, true);

  // The tooltip is `position: fixed`, so it cannot follow its anchor. A scroll of
  // the container that actually holds the card (transcript autoscroll while
  // streaming, panel scrolling, a resize, window blur) moves it away from a
  // stationary pointer — hide rather than leave the panel floating over
  // unrelated content. Scrolls INSIDE the card (its own overflow) or of
  // unrelated containers must not kill the tooltip.
  const hide = (): void => hideTooltip();
  document.addEventListener(
    'scroll',
    (e) => {
      if (!activeCard) return;
      const target = e.target;
      if (target === document || target === document.documentElement) {
        hideTooltip();
        return;
      }
      if (target instanceof Element && target.contains(activeCard)) hideTooltip();
    },
    true,
  );
  window.addEventListener('resize', hide);
  window.addEventListener('blur', hide);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hideTooltip();
  });
}