/**
 * Task-status tooltip lifecycle (happy-dom).
 *
 * The tooltip is a single fixed-position element pinned to a hovered card. The
 * transcript and the sidebar panels rebuild their lists with replaceChildren()
 * on every worker event, and resetViewState() wipes the pane on a tab switch or
 * worker restart. A removed node fires no mouseleave, so without an explicit
 * cleanup the tooltip stayed on screen as a "ghost card" after a reload.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

const win = new Window();
globalThis.window = win;
globalThis.document = win.document;
if (typeof globalThis.HTMLElement === 'undefined') {
  globalThis.HTMLElement = win.HTMLElement;
}
if (typeof globalThis.Element === 'undefined') {
  globalThis.Element = win.Element;
}
globalThis.MutationObserver = win.MutationObserver;
globalThis.requestAnimationFrame = win.requestAnimationFrame.bind(win);
globalThis.cancelAnimationFrame = win.cancelAnimationFrame.bind(win);

const { initTaskStatusCardTooltips } = await import(
  pathToFileURL(join(dist, 'renderer', 'components', 'TaskStatusCard.js'))
);

initTaskStatusCardTooltips();
after(() => win.close());

const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

function mountCard() {
  const host = document.createElement('div');
  host.className = 'sub-agents-list';
  const card = document.createElement('div');
  card.className = 'task-status-card status-succeeded';
  card.dataset.tooltip = '<div class="tooltip-header"><strong>Task ID:</strong> task_6</div>';
  host.appendChild(card);
  document.body.appendChild(host);
  return { host, card };
}

function hover(el) {
  // mouseenter does not bubble: happy-dom still dispatches it along the capture
  // path, which is exactly how the real listener is registered.
  el.dispatchEvent(new win.MouseEvent('mouseenter', { bubbles: false }));
}

function tooltip() {
  return document.querySelector('.task-status-tooltip');
}

function tooltipVisible() {
  const el = tooltip();
  return !!el && el.style.display === 'block';
}

test('shows the tooltip while the card is hovered', () => {
  const { card } = mountCard();
  hover(card);
  assert.equal(tooltipVisible(), true);
  assert.match(tooltip().innerHTML, /task_6/);
});

test('hides the tooltip when the anchor card is re-rendered away', async () => {
  const { host, card } = mountCard();
  hover(card);
  assert.equal(tooltipVisible(), true);

  // Worker event → panel rebuild: the hovered node is dropped with no
  // mouseleave. This is the exact repro of the leftover card.
  host.replaceChildren();
  await settle();

  assert.equal(tooltipVisible(), false);
});

test('hides the tooltip on transcript scroll', () => {
  const { card } = mountCard();
  hover(card);
  assert.equal(tooltipVisible(), true);

  document.dispatchEvent(new win.Event('scroll'));
  assert.equal(tooltipVisible(), false);
});

test('hides the tooltip when the pointer moves onto non-card content', () => {
  const { card } = mountCard();
  hover(card);
  assert.equal(tooltipVisible(), true);

  const other = document.createElement('p');
  document.body.appendChild(other);
  hover(other);
  assert.equal(tooltipVisible(), false);
});
