/**
 * T2-1 UX — novices can discover, author and apply agent roles from the unified
 * workbench, without ever writing Markdown/YAML by hand.
 *
 * Covers:
 *   - main-side id safety + structured serialization (renderer sends no paths),
 *   - IPC validation of the new save/delete/refresh params,
 *   - the Agents page helpers (tools parsing, id grammar, spec normalization),
 *   - the mounted Agents view under happy-dom: template, role list, apply/clear,
 *     modal form validation, save + refresh, delete, and clean dispose,
 *   - workbench registration order (automation/roles before the rest).
 */
import './sandbox-env.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

const {
  safeAgentId, serializeCustomAgent, parseFrontmatter, BUILTIN_ROLE_IDS,
} = await import(pathToFileURL(join(dist, 'tools', 'custom-agents.js')).href);
const { validateMainLocalParams } = await import(
  pathToFileURL(join(dist, 'shared', 'ipc-validation.js')).href
);
const {
  agentTemplate, agentTemplateMd, isTemplateFields,
  AGENT_PRESETS, presetSpec, displayAgent, isBuiltinPresetId,
  parseToolsInput, validRoleId, specFromFields, mountAgentsPage,
} = await import(pathToFileURL(join(dist, 'renderer', 'sidebar', 'pages', 'agents.js')).href);

// ── main-side id safety + serialization ─────────────────────────────────────

test('safeAgentId rejects traversal, separators and dot segments', () => {
  for (const bad of ['', '..', '.', '../evil', 'a/b', 'a\\b', 'a'.repeat(65), 'x y']) {
    assert.equal(safeAgentId(bad), null, `should reject ${JSON.stringify(bad)}`);
  }
  // Surrounding whitespace is trimmed, not rejected (matches validRoleId).
  assert.equal(safeAgentId('  spaced  '), 'spaced');
  for (const good of ['reviewer', 'my_assistant', 'Role-2', '1a']) {
    assert.equal(safeAgentId(good), good);
  }
});

test('serializeCustomAgent round-trips through parseFrontmatter', () => {
  const md = serializeCustomAgent({
    name: 'Code Reviewer',
    description: 'Reviews "diffs" \\ lines',
    tools: ['read_text_file', 'git_status', 'read_text_file'],
    systemPrompt: 'You are a reviewer.\nOnly advise, never edit.',
  });
  const { attrs, body } = parseFrontmatter(md);
  assert.equal(attrs.name, 'Code Reviewer');
  assert.equal(attrs.description, 'Reviews "diffs" \\ lines');
  assert.deepEqual(attrs.tools, ['read_text_file', 'git_status']); // deduped
  assert.match(body, /You are a reviewer/);
  assert.match(body, /never edit/);

  // Empty tools → unrestricted marker, never a broken frontmatter list.
  const noTools = parseFrontmatter(serializeCustomAgent({
    name: 'Writer', description: '', tools: [], systemPrompt: 'Write docs.',
  }));
  assert.deepEqual(noTools.attrs.tools, []);
});

// ── IPC validation ──────────────────────────────────────────────────────────

test('new role IPC params: valid shapes pass, invalid rejected', () => {
  const base = { cwd: 'C:\\proj', scope: 'user', id: 'reviewer' };
  assert.equal(validateMainLocalParams('deleteCustomAgent', base), null);
  assert.match(validateMainLocalParams('deleteCustomAgent', { ...base, scope: 'root' }) ?? '', /scope/);
  assert.match(validateMainLocalParams('deleteCustomAgent', { scope: 'user', id: 'x' }) ?? '', /cwd/);

  const save = { ...base, name: 'Reviewer', description: '', tools: 'a, b', systemPrompt: 'body' };
  assert.equal(validateMainLocalParams('saveCustomAgent', save), null);
  assert.match(validateMainLocalParams('saveCustomAgent', { ...save, tools: 42 }) ?? '', /tools/);
  assert.match(validateMainLocalParams('saveCustomAgent', { ...save, systemPrompt: undefined }) ?? '', /systemPrompt/);

  assert.equal(validateMainLocalParams('listCustomAgents', { cwd: 'C:\\proj' }), null);
  assert.equal(validateMainLocalParams('listCustomAgents', { cwd: 'C:\\proj', refresh: true }), null);
  assert.match(validateMainLocalParams('listCustomAgents', { cwd: 'C:\\proj', refresh: 'yes' }) ?? '', /refresh/);
});

// ── page helpers ────────────────────────────────────────────────────────────

test('page helpers parse tools, validate ids and normalize form specs', () => {
  assert.deepEqual(
    parseToolsInput(' read_text_file, git_status,\n git_status , '),
    ['read_text_file', 'git_status'],
  );
  assert.equal(validRoleId('reviewer'), true);
  assert.equal(validRoleId('../evil'), false);
  assert.equal(validRoleId('a'.repeat(65)), false);
  assert.equal(validRoleId('a/b'), false);

  const spec = specFromFields({
    scope: 'project', id: ' writer ', name: ' Writer ',
    description: ' docs ', tools: 'a,b', systemPrompt: '  body  ',
  });
  assert.deepEqual(spec, {
    scope: 'project', id: 'writer', name: 'Writer', description: 'docs',
    tools: ['a', 'b'], systemPrompt: 'body',
  });
  assert.match(agentTemplateMd('en'), /^---\nname: My Assistant/);
  assert.match(agentTemplateMd('zh-CN'), /^---\nname: 我的助手/);
  assert.equal(agentTemplate('en').scope, 'user');
  assert.equal(agentTemplate('zh-CN').name, '我的助手');
  assert.equal(isTemplateFields({
    id: 'my_assistant', name: 'My Assistant', description: 'When should this role be used?',
    tools: '', systemPrompt: agentTemplate('en').systemPrompt,
  }, 'en'), true);
});

test('built-in presets are bilingual, id-safe and resolve to regular role specs', () => {
  assert.deepEqual(
    AGENT_PRESETS.map((p) => p.id),
    ['project_developer', 'code_reviewer', 'office_assistant', 'creative_writer', 'programming_consultant'],
  );
  for (const preset of AGENT_PRESETS) {
    assert.equal(validRoleId(preset.id), true, `invalid preset id ${preset.id}`);
    const en = presetSpec(preset, 'en');
    const zh = presetSpec(preset, 'zh-CN');
    assert.equal(en.scope, 'user');
    assert.equal(zh.scope, 'user');
    assert.equal(en.id, preset.id);
    assert.equal(zh.id, preset.id);
    assert.notEqual(en.name, zh.name);
    assert.deepEqual(en.tools, []);
    assert.deepEqual(zh.tools, []);
    // Every UI preset is also in the main-side protection set.
    assert.equal(isBuiltinPresetId(preset.id), true);
    assert.ok(BUILTIN_ROLE_IDS.includes(preset.id), `missing main-side protection for ${preset.id}`);
  }
  assert.equal(isBuiltinPresetId('reviewer'), false, 'ordinary roles are not built-ins');
});

test('main-side IPC enforces built-in role protection (enable/copy only, no in-place write or delete)', () => {
  // Source-level guard: the handlers consult BUILTIN_ROLE_IDS before any fs.
  const register = readFileSync(join(__dirname, '..', 'src', 'ipc', 'register.ts'), 'utf-8');
  assert.match(register, /isBuiltinRole/);
  const saveBlock = register.slice(register.indexOf("validateMainLocalParams('saveCustomAgent'"), register.indexOf("validateMainLocalParams('deleteCustomAgent'"));
  const deleteBlock = register.slice(register.indexOf("validateMainLocalParams('deleteCustomAgent'"));
  // save: reject when the built-in file already exists (overwrite), but the
  // install path (absent file) still reaches resolveAgentTarget → writeFile.
  assert.match(saveBlock, /isBuiltinRole\(p\.id as string\)/);
  assert.match(saveBlock, /code: 'protected'/);
  assert.match(saveBlock, /writeFile/);
  // delete: built-in ids are refused before any unlink.
  assert.match(deleteBlock, /isBuiltinRole\(p\.id as string\)/);
  assert.match(deleteBlock, /code: 'protected'/);
  assert.ok(!deleteBlock.slice(0, deleteBlock.indexOf("isBuiltinRole")).includes('unlink'), 'no unlink before the guard');
});

test('installed built-in roles follow the UI language; renamed roles are preserved', () => {
  const preset = AGENT_PRESETS[0]; // project_developer
  const en = presetSpec(preset, 'en');
  const zh = presetSpec(preset, 'zh-CN');
  const installed = {
    id: preset.id, name: en.name, description: en.description,
    tools: [], systemPrompt: en.systemPrompt, source: 'user', path: '/x',
  };
  // Installed while English was active, viewed in Chinese -> Chinese display.
  assert.equal(displayAgent(installed, 'zh-CN').name, zh.name);
  assert.equal(displayAgent(installed, 'zh-CN').description, zh.description);
  // A hand-renamed role keeps its own name in every language.
  const renamed = { ...installed, name: 'My Personal Workflow' };
  assert.equal(displayAgent(renamed, 'zh-CN').name, 'My Personal Workflow');
  // Ordinary roles are returned verbatim.
  const custom = { ...installed, id: 'my_own', name: 'Custom' };
  assert.deepEqual(displayAgent(custom, 'en'), { name: 'Custom', description: en.description });
});

// ── mounted page (happy-dom) ────────────────────────────────────────────────

const win = new Window();
globalThis.window = win;
globalThis.document = win.document;
after(() => win.close());

const tick = () => new Promise((r) => setTimeout(r, 0));

function makeCtx(activeId = '', initialLang = 'en') {
  let lang = initialLang;
  let unsubscribed = false;
  let autoHidePaused = false;
  const subs = [];
  return {
    sessionId: 's1',
    getUiLang: () => lang,
    setUiLang: (next) => { lang = next; subs.forEach((fn) => fn({ type: 'language_changed' })); },
    setAutoHidePaused: (paused) => { autoHidePaused = paused; },
    isAutoHidePaused: () => autoHidePaused,
    subscribe: (fn) => {
      subs.push(fn);
      unsubscribed = true;
      return () => { unsubscribed = false; };
    },
    getSubAgentRuns: () => new Map(),
    didUnsubscribe: () => unsubscribed,
  };
}

const TWO_ROLES = [
  {
    id: 'reviewer', name: 'Code Reviewer', description: 'Reviews diffs',
    tools: ['read_text_file', 'git_status'], systemPrompt: 'advise only',
    source: 'user', path: 'C:\\u\\reviewer.md',
  },
  {
    id: 'writer', name: 'Writer', description: 'Writes docs',
    tools: [], systemPrompt: 'write docs', source: 'project', path: 'C:\\p\\writer.md',
  },
];

test('Agents page shows template + role list, and applies/clears roles', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const applied = [];
  const ctx = makeCtx('reviewer');
  let listCalls = 0;
  // Pre-seed all built-in ids so ensureBuiltinsInstalled() is a no-op.
  const allBuiltins = AGENT_PRESETS.map((p) => ({
    ...TWO_ROLES[0], id: p.id, name: p.content['zh-CN'].name,
  }));
  const dispose = mountAgentsPage(container, ctx, {
    listAgents: async () => { listCalls += 1; return { ok: true, agents: [...TWO_ROLES, ...allBuiltins] }; },
    saveAgent: async () => ({ ok: true }),
    applyRole: (id) => applied.push(id),
    getActiveRole: () => (applied.at(-1) ?? 'reviewer'),
  });
  // allow the initial reload() microtask to settle
  await tick();

  assert.equal(listCalls, 1);
  assert.match(container.innerHTML, /name: My Assistant/); // template visible
  assert.equal(container.querySelectorAll('.agent-row').length, 7);
  assert.match(container.querySelector('.agent-current').textContent, /Code Reviewer/);

  // Apply the second (currently inactive) role.
  const writerRow = [...container.querySelectorAll('.agent-row')].find((r) => r.dataset.id === 'writer');
  writerRow.querySelector('[data-act="apply"]').click();
  assert.equal(applied.at(-1), 'writer');

  // Clear the active role.
  container.querySelector('[data-act="clear"]').click();
  assert.equal(applied.at(-1), '');

  dispose();
  assert.equal(container.innerHTML, '');
});

test('Agents page opens a modal editor, validates and saves via the injected bridge', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const saved = [];
  const applied = [];
  let refreshSeen = false;
  const ctx = makeCtx('');
  // Pre-seed all built-in ids so ensureBuiltinsInstalled() is a no-op; track
  // user-role saves separately from the auto-install writes.
  const allBuiltins = AGENT_PRESETS.map((p) => ({
    ...TWO_ROLES[0], id: p.id, name: p.content['zh-CN'].name,
  }));
  const userSaves = [];
  const dispose = mountAgentsPage(container, ctx, {
    listAgents: async (refresh) => {
      refreshSeen = refreshSeen || refresh === true;
      return { ok: true, agents: [...allBuiltins, ...userSaves] };
    },
    saveAgent: async (spec) => {
      if (AGENT_PRESETS.some((p) => p.id === spec.id)) return { ok: true };
      userSaves.push(spec);
      saved.push(spec);
      return { ok: true };
    },
    applyRole: (id) => applied.push(id),
    getActiveRole: () => '',
  });
  await tick();

  // "Use this template" opens a roomy modal on <body>, not an inline form
  // squeezed into the narrow sidebar container.
  container.querySelector('[data-act="use-template"]').click();
  const overlay = document.querySelector('.agent-role-overlay');
  assert.ok(overlay, 'modal overlay exists');
  assert.ok(!container.contains(overlay), 'modal lives outside the sidebar container');
  const modal = overlay.querySelector('.agent-role-modal');
  assert.ok(modal, 'modal dialog exists');
  assert.equal(ctx.isAutoHidePaused(), true, 'idle collapse suspended while the dialog is open');
  const idField = modal.querySelector('[data-field="id"]');
  assert.equal(idField.value, 'my_assistant');
  assert.ok(!idField.hasAttribute('readonly'), 'new roles allow choosing an id');

  // Invalid id → field error, no IPC call.
  idField.value = '../escape';
  modal.querySelector('[data-act="save"]').click();
  await tick();
  assert.equal(saved.length, 0);
  assert.match(modal.querySelector('.agent-err').textContent, /id/i);

  // Fix the id and save → bridge receives a clean spec, list refreshes, role applied.
  modal.querySelector('[data-field="id"]').value = 'my_assistant';
  modal.querySelector('[data-field="name"]').value = 'My Assistant';
  modal.querySelector('[data-field="tools"]').value = 'read_text_file, git_status';
  modal.querySelector('[data-act="save"]').click();
  await tick();
  await tick();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, 'my_assistant');
  assert.deepEqual(saved[0].tools, ['read_text_file', 'git_status']);
  assert.equal(refreshSeen, true, 'reload(true) bypasses the scan cache after a write');
  assert.equal(applied.at(-1), 'my_assistant');
  assert.equal(document.querySelector('.agent-role-overlay'), null, 'modal closes after save');
  assert.equal(ctx.isAutoHidePaused(), false, 'idle collapse resumed after save');

  dispose();
  container.remove();
});

test('Agents page modal locks the id when editing and supports Escape/backdrop/cancel', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const ctx = makeCtx('');
  const allBuiltins = AGENT_PRESETS.map((p) => ({
    ...TWO_ROLES[0], id: p.id, name: p.content['zh-CN'].name,
  }));
  const dispose = mountAgentsPage(container, ctx, {
    listAgents: async () => ({ ok: true, agents: [...TWO_ROLES, ...allBuiltins] }),
    saveAgent: async () => ({ ok: true }),
    applyRole: () => {},
    getActiveRole: () => '',
  });
  await tick();

  // Editing an existing role: fields prefilled, id locked (file name).
  const reviewer = [...container.querySelectorAll('.agent-row')].find((r) => r.dataset.id === 'reviewer');
  reviewer.querySelector('[data-act="edit"]').click();
  let modal = document.querySelector('.agent-role-modal');
  assert.ok(modal);
  assert.equal(ctx.isAutoHidePaused(), true);
  assert.match(modal.textContent, /Edit role/);
  assert.equal(modal.querySelector('[data-field="id"]').value, 'reviewer');
  assert.ok(modal.querySelector('[data-field="id"]').hasAttribute('readonly'));
  assert.equal(modal.querySelector('[data-field="name"]').value, 'Code Reviewer');

  // Escape dismisses the editor and unbinds its key handler.
  modal.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(document.querySelector('.agent-role-overlay'), null);
  assert.equal(ctx.isAutoHidePaused(), false, 'Escape resumes idle collapse');

  // Backdrop click dismisses.
  container.querySelector('[data-act="use-template"]').click();
  document.querySelector('.agent-role-overlay').click();
  assert.equal(document.querySelector('.agent-role-overlay'), null);

  // Cancel button dismisses.
  container.querySelector('[data-act="use-template"]').click();
  document.querySelector('.agent-role-modal [data-act="cancel"]').click();
  assert.equal(document.querySelector('.agent-role-overlay'), null);

  // Disposing with an open editor tears the modal down too.
  container.querySelector('[data-act="use-template"]').click();
  assert.ok(document.querySelector('.agent-role-overlay'));
  dispose();
  assert.equal(document.querySelector('.agent-role-overlay'), null);
  assert.equal(ctx.isAutoHidePaused(), false, 'dispose resumes idle collapse even with an open dialog');

  container.remove();
});

test('Agents page deletes a user role via the bridge (built-ins never reach delete)', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const deleted = [];
  const ctx = makeCtx('');
  win.confirm = () => true; // auto-confirm the delete prompt
  // A user role + all installed built-ins: only the user row offers delete.
  const allBuiltins = AGENT_PRESETS.map((p) => ({
    ...TWO_ROLES[0], id: p.id, name: p.content['zh-CN'].name,
  }));
  const roles = [...TWO_ROLES, ...allBuiltins];
  const dispose = mountAgentsPage(container, ctx, {
    listAgents: async () => ({ ok: true, agents: roles }),
    saveAgent: async () => ({ ok: true }),
    deleteAgent: async (id, scope) => { deleted.push([id, scope]); return { ok: true }; },
    applyRole: () => {},
    getActiveRole: () => '',
  });
  await tick();

  const reviewer = [...container.querySelectorAll('.agent-row')].find((r) => r.dataset.id === 'reviewer');
  reviewer.querySelector('[data-act="delete"]').click();
  await tick();
  await tick();
  assert.deepEqual(deleted, [['reviewer', 'user']]);

  const builtin = [...container.querySelectorAll('.agent-row')].find((r) => r.dataset.id === 'code_reviewer');
  assert.ok(builtin, 'built-in row rendered');
  assert.equal(builtin.querySelector('[data-act="delete"]')?.outerHTML ?? '', '', 'no delete button on built-ins');
  assert.equal(builtin.querySelector('[data-act="edit"]')?.outerHTML ?? '', '', 'no in-place edit button on built-ins');
  assert.ok(builtin.querySelector('[data-act="copy"]'), 'copy (save-as) offered instead');

  dispose();
  container.remove();
});

test('built-in "save as copy" writes a new id, applies it, and opens the copy for editing', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const applied = [];
  const allBuiltins = AGENT_PRESETS.map((p) => ({
    ...TWO_ROLES[0], id: p.id, name: p.content['zh-CN'].name,
  }));
  const userSaves = [];
  const ctx = makeCtx('');
  const dispose = mountAgentsPage(container, ctx, {
    listAgents: async () => ({ ok: true, agents: [...allBuiltins, ...userSaves] }),
    saveAgent: async (spec) => {
      if (AGENT_PRESETS.some((p) => p.id === spec.id)) return { ok: true };
      userSaves.push(spec);
      return { ok: true };
    },
    applyRole: (id) => applied.push(id),
    getActiveRole: () => '',
  });
  await tick();

  const builtin = [...container.querySelectorAll('.agent-row')].find((r) => r.dataset.id === 'code_reviewer');
  builtin.querySelector('[data-act="copy"]').click();
  await tick();
  await tick();

  // The copy is a NEW id derived from the preset id — never the preset's own.
  assert.equal(userSaves.length, 1);
  assert.equal(userSaves[0].id, 'code_reviewer_copy');
  assert.notEqual(userSaves[0].id, 'code_reviewer');
  // The copy is applied to the current session…
  assert.equal(applied.at(-1), 'code_reviewer_copy');
  // …and the built-in row is re-rendered without delete (copy instead).
  const builtinRow = [...container.querySelectorAll('.agent-row')].find((r) => r.dataset.id === 'code_reviewer');
  assert.equal(builtinRow?.querySelector('[data-act="delete"]')?.outerHTML ?? '', '', 'built-in still has no delete');
  assert.ok(builtinRow?.querySelector('[data-act="copy"]'), 'copy button on the built-in row');

  dispose();
  container.remove();
});

test('built-in copy editor shows a "created copy" notice; the copy is editable, the built-in is not', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const ctx = makeCtx('', 'en');
  // Pre-seed all built-ins so the auto-install is a no-op; the user copy is
  // written on demand when "copy" is clicked.
  const allBuiltins = AGENT_PRESETS.map((p) => ({
    ...TWO_ROLES[0], id: p.id, name: p.content['zh-CN'].name,
  }));
  const userCopies = [];
  const dispose = mountAgentsPage(container, ctx, {
    listAgents: async () => ({ ok: true, agents: [...allBuiltins, ...userCopies] }),
    saveAgent: async (spec) => {
      if (AGENT_PRESETS.some((p) => p.id === spec.id)) return { ok: true };
      userCopies.push(spec);
      return { ok: true };
    },
    applyRole: () => {},
    getActiveRole: () => '',
  });
  await tick();

  const builtin = [...container.querySelectorAll('.agent-row')].find((r) => r.dataset.id === 'code_reviewer');
  builtin.querySelector('[data-act="copy"]').click();
  await tick();
  await tick();

  // The editor is open with the copy fields, id locked, and a positive notice.
  let modal = document.querySelector('.agent-role-modal');
  assert.ok(modal, 'copy editor opened');
  assert.equal(modal.querySelector('[data-field="id"]').value, 'code_reviewer_copy');
  assert.ok(modal.querySelector('[data-field="id"]').hasAttribute('readonly'), 'copy id locked');
  assert.match(modal.textContent, /Created copy/i, 'English notice shown');

  // A language switch keeps the hand-edited copy fields (id locked) and
  // re-renders the list in the new language; the copy row is a normal
  // editable role (edit + delete), the built-in row keeps its copy button.
  ctx.setUiLang('zh-CN');
  await tick();
  modal = document.querySelector('.agent-role-modal');
  assert.equal(modal.querySelector('[data-field="id"]').value, 'code_reviewer_copy');
  assert.ok(modal.querySelector('[data-field="id"]').hasAttribute('readonly'), 'copy id still locked after language switch');
  const copyRow = [...container.querySelectorAll('.agent-row')].find((r) => r.dataset.id === 'code_reviewer_copy');
  assert.ok(copyRow, 'copy row listed after the language switch');
  assert.ok(copyRow.querySelector('[data-act="edit"]'), 'copy is a normal editable role');
  assert.ok(copyRow.querySelector('[data-act="delete"]'), 'copy is deletable');
  const builtinRow = [...container.querySelectorAll('.agent-row')].find((r) => r.dataset.id === 'code_reviewer');
  assert.equal(builtinRow.querySelector('[data-act="delete"]')?.outerHTML ?? '', '', 'built-in still has no delete');
  assert.ok(builtinRow.querySelector('[data-act="copy"]'), 'built-in keeps the copy button');

  dispose();
  container.remove();
});

test('copy row becomes a normal editable role; second copy picks the next free id', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const ctx = makeCtx('', 'en');
  // Pre-seed all built-ins so the auto-install is a no-op; user copies are
  // written on demand.
  const allBuiltins = AGENT_PRESETS.map((p) => ({
    ...TWO_ROLES[0], id: p.id, name: p.content['zh-CN'].name,
  }));
  const userCopies = [];
  const dispose = mountAgentsPage(container, ctx, {
    listAgents: async () => ({ ok: true, agents: [...allBuiltins, ...userCopies] }),
    saveAgent: async (spec) => {
      if (AGENT_PRESETS.some((p) => p.id === spec.id)) return { ok: true };
      userCopies.push(spec);
      return { ok: true };
    },
    applyRole: () => {},
    getActiveRole: () => '',
  });
  await tick();

  // 1) Copy from the built-in row → the copy appears as a normal row.
  const builtin = [...container.querySelectorAll('.agent-row')].find((r) => r.dataset.id === 'code_reviewer');
  builtin.querySelector('[data-act="copy"]').click();
  await tick();
  await tick();
  const copyRow = [...container.querySelectorAll('.agent-row')].find((r) => r.dataset.id === 'code_reviewer_copy');
  assert.ok(copyRow, 'copy row listed after the save');
  assert.ok(copyRow.querySelector('[data-act="edit"]'), 'copy is a normal editable role');
  assert.ok(copyRow.querySelector('[data-act="delete"]'), 'copy is deletable');

  // 2) Second copy from the same built-in row picks the next free id.
  const builtin2 = [...container.querySelectorAll('.agent-row')].find((r) => r.dataset.id === 'code_reviewer');
  builtin2.querySelector('[data-act="copy"]').click();
  await tick();
  await tick();
  const ids = userCopies.map((c) => c.id).sort();
  assert.deepEqual(ids, ['code_reviewer_copy', 'code_reviewer_copy2']);
  assert.ok(
    document.querySelector('.agent-row[data-id="code_reviewer_copy2"]'),
    'second copy listed',
  );

  dispose();
  container.remove();
});

test('template, built-ins and an untouched editor follow the UI language', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const ctx = makeCtx('', 'en');
  // Pre-seed all built-ins so the auto-install is a no-op.
  const allBuiltins = AGENT_PRESETS.map((p) => ({
    ...TWO_ROLES[0], id: p.id, name: p.content['zh-CN'].name,
  }));
  const dispose = mountAgentsPage(container, ctx, {
    listAgents: async () => ({ ok: true, agents: allBuiltins }),
    saveAgent: async () => ({ ok: true }),
    applyRole: () => {},
    getActiveRole: () => '',
  });
  await tick();

  assert.match(container.querySelector('.agent-template pre').textContent, /name: My Assistant/);
  assert.match(container.textContent, /Built-in/);
  assert.match(container.textContent, /Project Developer/);

  ctx.setUiLang('zh-CN');
  await tick();
  assert.match(container.querySelector('.agent-template pre').textContent, /name: 我的助手/);
  assert.match(container.textContent, /内置/);
  assert.match(container.textContent, /项目开发/);

  // Untouched new-role editor switches its prefilled fields with the language.
  container.querySelector('[data-act="use-template"]').click();
  let modal = document.querySelector('.agent-role-modal');
  assert.equal(modal.querySelector('[data-field="name"]').value, '我的助手');
  ctx.setUiLang('en');
  await tick();
  modal = document.querySelector('.agent-role-modal');
  assert.equal(modal.querySelector('[data-field="name"]').value, 'My Assistant');
  assert.equal(modal.querySelector('[data-field="systemPrompt"]').value, agentTemplate('en').systemPrompt);

  // Hand-edited values survive a later switch.
  modal.querySelector('[data-field="name"]').value = 'My Custom Role';
  ctx.setUiLang('zh-CN');
  await tick();
  modal = document.querySelector('.agent-role-modal');
  assert.equal(modal.querySelector('[data-field="name"]').value, 'My Custom Role');

  dispose();
  container.remove();
});

test('built-in roles are auto-installed on first load and appear as rows in the list', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const saved = [];
  const applied = [];
  const ctx = makeCtx('');
  // A listAgents that reflects the auto-installed files after the write.
  const installedIds = new Set();
  const allBuiltins = [
    { ...TWO_ROLES[0], id: 'project_developer', name: '项目开发' },
    { ...TWO_ROLES[0], id: 'code_reviewer', name: '代码审查' },
    { ...TWO_ROLES[0], id: 'office_assistant', name: '办公助理' },
    { ...TWO_ROLES[0], id: 'creative_writer', name: '创作达人' },
    { ...TWO_ROLES[0], id: 'programming_consultant', name: '编程顾问' },
  ];
  const dispose = mountAgentsPage(container, ctx, {
    listAgents: async () => ({
      ok: true,
      agents: allBuiltins.filter((a) => installedIds.has(a.id)),
    }),
    saveAgent: async (spec) => { saved.push(spec); installedIds.add(spec.id); return { ok: true }; },
    applyRole: (id) => applied.push(id),
    getActiveRole: () => '',
  });
  await tick();
  // Initial reload auto-installed all five missing built-in files.
  assert.equal(saved.length, 5, 'auto-install wrote all missing built-ins');
  const ids = saved.map((s) => s.id).sort();
  assert.deepEqual(ids, ['code_reviewer', 'creative_writer', 'office_assistant', 'programming_consultant', 'project_developer']);
  // All five built-in rows are now visible in the "existing roles" list.
  for (const b of allBuiltins) {
    const row = [...container.querySelectorAll('.agent-row')].find((r) => r.dataset.id === b.id);
    assert.ok(row, `built-in row ${b.id} rendered`);
    assert.ok(row.querySelector('[data-act="apply"]'), 'built-in row has an apply button');
    assert.ok(row.querySelector('[data-act="copy"]'), 'built-in row has a copy button');
    assert.equal(row.querySelector('[data-act="delete"]')?.outerHTML ?? '', '', 'built-in row has no delete');
  }
  // Clicking "apply" on a built-in row applies the role to the session — no re-write.
  const reviewerRow = [...container.querySelectorAll('.agent-row')].find((r) => r.dataset.id === 'code_reviewer');
  reviewerRow.querySelector('[data-act="apply"]').click();
  await tick();
  assert.equal(applied.at(-1), 'code_reviewer');
  assert.equal(saved.length, 5, 'apply does not re-write the file');

  dispose();
  container.remove();
});

test('index.html exposes one workbench entry, not a crowded tab strip / role dropdown', () => {
  const html = readFileSync(join(dist, 'static', 'index.html'), 'utf-8');
  assert.match(html, /id="btn-workbench"/);
  assert.match(html, /id="workbench-panel"/);
  assert.match(html, /id="sidebar-tabs"/); // shared segmented nav lives inside the panel
  assert.ok(!html.includes('id="agent-role-select"'), 'toolbar role dropdown removed');
  assert.match(html, /data-i18n="workbenchEntry"/);
});

test('workbench idle collapse is suspended while a page-owned dialog is open', () => {
  const renderer = readFileSync(join(__dirname, '..', 'src', 'renderer', 'renderer.ts'), 'utf-8');
  assert.match(renderer, /let sidebarAutoHideHolds = 0;/);
  assert.match(renderer, /function sidebarAutoHidePaused\(\): boolean \{/);
  assert.match(renderer, /if \(sidebarAutoHidePaused\(\) \|\| activeSidebarTabId === null\) return;/);
  // Re-arming from any stray activity listener cannot fold a page with a modal.
  // `:not(.hidden)` — built-in modals live in the DOM permanently and toggle
  // via the `hidden` class; without it the auto-collapse is permanently
  // suppressed (8cd1276).
  assert.match(
    renderer,
    /document\.body\?\.querySelector\('\.overlay\[aria-modal="true"\]:not\(\.hidden\)'\)/,
  );
  assert.match(renderer, /function setSidebarAutoHidePaused\(paused: boolean\): void \{/);
  assert.match(renderer, /setAutoHidePaused: setSidebarAutoHidePaused,/);
  assert.match(renderer, /hideSidebarPage\(\): void \{\s*sidebarAutoHideHolds = 0;/);
});

test('programming consultant is a protected bilingual built-in role', () => {
  assert.ok(BUILTIN_ROLE_IDS.includes('programming_consultant'));
  assert.ok(isBuiltinPresetId('programming_consultant'));
  const preset = AGENT_PRESETS.find((p) => p.id === 'programming_consultant');
  assert.ok(preset, 'preset is listed in the workbench');
  const zh = presetSpec(preset, 'zh-CN');
  const en = presetSpec(preset, 'en');
  assert.equal(zh.name, '编程顾问');
  assert.equal(en.name, 'Programming Consultant');
  assert.match(zh.systemPrompt, /Python \/ SQL \/ TypeScript/);
  assert.match(en.systemPrompt, /Python \/ SQL \/ TypeScript/);
  assert.deepEqual(zh.tools, []);
  assert.deepEqual(en.tools, []);
  // Load-bearing for lean local LLM mode: the installed file body is used as
  // the wire system prompt, so it must stay far below the full baseline
  // (~2200 tokens for zh-CN). Cap at 800 chars zh / 1000 chars en.
  assert.ok(zh.systemPrompt.length < 800, `zh prompt too long: ${zh.systemPrompt.length}`);
  assert.ok(en.systemPrompt.length < 1000, `en prompt too long: ${en.systemPrompt.length}`);
});

test('workbench sections register in the requested display order', () => {
  const src = readFileSync(join(__dirname, '..', 'src', 'renderer', 'renderer.ts'), 'utf-8');
  const order = [...src.matchAll(/sidebarRegistry\.register\(\{\s*id:\s*(\w+Page)\.id/g)]
    .map((m) => m[1]);
  assert.deepEqual(order, ['AutomationPage', 'AgentsPage', 'JobsPage', 'SubAgentsPage', 'ArtifactsPage']);
});
