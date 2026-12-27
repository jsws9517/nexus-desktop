/**
 * Conversation noise-filter switch: policy, persistence, DOM tagging and
 * static wiring for the chat view control. Needs `npm run build` first.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

const win = new Window();
globalThis.window = win;
globalThis.document = win.document;
globalThis.localStorage = win.localStorage;
after(() => win.close());

const {
  FILTER_CLASS,
  NOISE_CLASS,
  NOISE_EVENT_TYPES,
  applyNoiseFilter,
  isNoiseEvent,
  loadNoiseFilter,
  markNoise,
  saveNoiseFilter,
} = await import(pathToFileURL(join(ROOT, 'dist', 'renderer', 'message-filter.js')).href);
const { STR } = await import(pathToFileURL(join(ROOT, 'dist', 'renderer', 'i18n.js')).href);

test('noise policy hides harness corrections and job notifications, not safety alerts', () => {
  for (const type of [
    'correction', 'guard_recover', 'repetition_stall', 'auto_resume',
    'run_checkpoint', 'thinking_stall', 'completion_gate', 'contract_verdict',
    'spin_break', 'wake_skipped', 'steer_applied', 'context_long_session',
    'job_notification', 'job_notification_unavailable', 'job_notification_suppressed',
    'contract_manifest_error',
  ]) {
    assert.equal(isNoiseEvent(type), true, `${type} should be filterable`);
    assert.ok(NOISE_EVENT_TYPES.has(type));
  }
  for (const type of [
    'text', 'thinking', 'tool_call_start', 'tool_result', 'file_ready',
    'security_blocked', 'security_probe', 'decision_request', 'turn_lost',
    'run_recovered', 'llm_stall_warning', 'turn_end', 'turn_verdict',
  ]) {
    assert.equal(isNoiseEvent(type), false, `${type} must stay visible`);
  }
});

test('switch defaults to ON and persists OFF/ON across loads', () => {
  localStorage.removeItem('nexus.chat.noiseFilter');
  assert.equal(loadNoiseFilter(), true);
  saveNoiseFilter(false);
  assert.equal(loadNoiseFilter(), false);
  saveNoiseFilter(true);
  assert.equal(loadNoiseFilter(), true);
});

test('filter class toggles hidden noise nodes while essential nodes remain', () => {
  const box = document.createElement('div');
  const noise = document.createElement('div');
  const essential = document.createElement('div');
  noise.className = 'msg system';
  essential.className = 'msg system';
  markNoise(noise);
  box.append(noise, essential);
  document.body.appendChild(box);

  applyNoiseFilter(box, true);
  assert.equal(box.classList.contains(FILTER_CLASS), true);
  assert.equal(noise.classList.contains(NOISE_CLASS), true);
  assert.equal(essential.classList.contains(NOISE_CLASS), false);

  applyNoiseFilter(box, false);
  assert.equal(box.classList.contains(FILTER_CLASS), false);
  box.remove();
});

test('chat view exposes a bilingual switch that hides tagged lines via CSS', () => {
  const html = read('static/index.html');
  const css = read('static/styles.css');
  const renderer = read('src/renderer/renderer.ts');

  assert.match(html, /<label id="noise-filter"[^>]*>/);
  assert.match(html, /<input id="chk-noise-filter" type="checkbox" checked/);
  assert.match(html, /<span class="noise-filter-label" data-i18n="noiseFilter">/);
  assert.ok(html.includes('id="chat-view-controls"'));
  assert.ok(html.indexOf('id="noise-filter"') < html.indexOf('id="btn-freeze"'));
  assert.ok(STR.noiseFilter && STR.noiseFilterTitle);

  assert.match(css, /#messages\.filter-noise \.msg-noise \{ display: none !important; \}/);
  assert.match(css, /\.noise-filter input:checked \+ \.noise-filter-track/);
  assert.match(css, /\.chat-view-controls \{[^}]*height: 20px;/);
  assert.match(css, /\.chat-view-controls \.freeze-btn::before/);

  assert.match(renderer, /setNoiseFilter\(loadNoiseFilter\(\), false\)/);
  assert.match(renderer, /noiseFilterChk\.addEventListener\('change'/);
  assert.match(renderer, /function addEventSystem\(type: AgentEvent\['type'\], text: string\)/);
  assert.match(renderer, /addEventSystem\(\s*'correction'/);
  assert.match(renderer, /addEventSystem\(\s*'job_notification'/);
});
