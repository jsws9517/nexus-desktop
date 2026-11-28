import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

// Point the session DB at a throwaway dir BEFORE importing session-db so
// dbPath() resolves under the temp root (same env the core uses).
const tmp = mkdtempSync(join(tmpdir(), 'nexus-db-test-'));
const nexusDir = join(tmp, '.nexus');
mkdirSync(nexusDir, { recursive: true });
process.env.LLMA_DATA_DIR = tmp;

const { getMessageWindow, getMessageLast, getMessageCount, getMessageRows, deleteMessagesFrom, getNonEmptySessionIds, estimateSessionTokens, getSessionIdsByTaskGraph, estimateSessionTokensCached, recordTokenBaseline, listSessions, getSessionBinding, setSessionBinding } =
  await import('../dist/session-db.js');

let db;
before(() => {
  db = new Database(join(nexusDir, 'sessions.db'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      metadata TEXT
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_calls TEXT,
      tool_call_id TEXT,
      thinking TEXT,
      tokens INTEGER,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id)
    );
    CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);
    CREATE TABLE IF NOT EXISTS task_graphs (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      root_request TEXT NOT NULL,
      project_name TEXT,
      nodes TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  const sid = 'sess-1';
  db.prepare('INSERT INTO sessions (id, name, provider, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(sid, 'Test', 'anthropic', 'claude', Date.now(), Date.now());
  const ins = db.prepare(
    'INSERT INTO messages (session_id, role, content, thinking, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  const rows = [
    ['sess-1', 'user', '[Project Directory] D:/x', null], // worker block
    ['sess-1', 'user', 'hello', null],
    ['sess-1', 'assistant', 'hi there', 'thinking step 1'],
    ['sess-1', 'tool', 'tool result', null],
    ['sess-1', 'user', 'second prompt', null],
    ['sess-1', 'assistant', 'reply', null],
  ];
  rows.forEach((r, i) => ins.run(...r, Date.now() + i));
  const ig = db.prepare(
    `INSERT INTO task_graphs (id, session_id, root_request, project_name, nodes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const graphs = [
    ['graph-abc-1', 'sess-1', 'root1', 'alpha', '[]', 1, 1],
    ['graph-zzz-2', 'sess-2', 'root2', 'beta', '[]', 2, 2],
    ['graph-abc-3', 'sess-1', 'root3', 'gamma_50%', '[]', 3, 3], // graphId + tricky project name
    ['graph-esc-4', 'sess-2', 'root4', 'pre_esc', '[]', 4, 4],
    ['graph-pre-5', 'sess-1', 'root5', 'preXesc', '[]', 5, 5], // must NOT match 'pre_'
  ];
  graphs.forEach((g) => ig.run(...g));
});

test('getMessageRows returns all rows in insertion order', () => {
  const rows = getMessageRows('sess-1');
  assert.equal(rows.length, 6);
  assert.equal(rows[0].content, '[Project Directory] D:/x');
  assert.equal(rows[4].role, 'user');
  assert.equal(rows[2].thinking, 'thinking step 1');
});

test('getMessageWindow paginates with exact total', () => {
  const w = getMessageWindow('sess-1', 0, 2);
  assert.equal(w.total, 6);
  assert.equal(w.items.length, 2);
  assert.equal(w.items[0].role, 'user');
  const w2 = getMessageWindow('sess-1', 2, 2);
  assert.equal(w2.items.length, 2);
  assert.equal(w2.items[0].content, 'hi there');
});

test('userBefore counts displayable user rows before the window (skips worker blocks)', () => {
  // Window starting at index 3 (tool row): displayable user rows before it = 1 (hello).
  const w = getMessageWindow('sess-1', 3, 2);
  assert.equal(w.items[0].role, 'tool');
  assert.equal(w.userBefore, 1);
  // Last window covering from index 3: userBefore still 1.
  const last = getMessageLast('sess-1', 3);
  assert.equal(last.userBefore, 1);
});

test('getMessageLast returns newest rows in oldest->newest order', () => {
  const last = getMessageLast('sess-1', 3);
  assert.equal(last.items.length, 3);
  assert.deepEqual(
    last.items.map((r) => r.content),
    ['tool result', 'second prompt', 'reply'],
  );
});

test('getMessageCount counts all rows', () => {
  assert.equal(getMessageCount('sess-1'), 6);
});

test('estimateSessionTokens sums content+thinking across batches', () => {
  const est = estimateSessionTokens('sess-1', (content, thinking) => {
    return (content ?? '').length + (thinking ? thinking.length : 0);
  }, 2);
  // contents: '[Project Directory] D:/x' + hello + hi there + tool result + second prompt + reply
  const expected = '[Project Directory] D:/x'.length + 'hello'.length + 'hi there'.length + 'tool result'.length + 'second prompt'.length + 'reply'.length + 'thinking step 1'.length;
  assert.equal(est, expected);
});

test('deleteMessagesFrom removes target and everything after', () => {
  const before = getMessageCount('sess-1');
  const target = getMessageRows('sess-1')[1]; // id of 'hello'
  const res = deleteMessagesFrom('sess-1', target.id);
  assert.equal(res.deleted, before - 1); // target + 4 after
  const after = getMessageRows('sess-1');
  assert.equal(after.length, 1);
  assert.equal(after[0].content, '[Project Directory] D:/x');
});

test('getNonEmptySessionIds returns sessions with at least one message', () => {
  const ids = getNonEmptySessionIds();
  assert.ok(ids.has('sess-1'));
});

test('returns empty results for missing sessions', () => {
  assert.deepEqual(getMessageWindow('nope', 0, 10), { items: [], total: 0, userBefore: 0 });
  assert.equal(getMessageCount('nope'), 0);
  assert.equal(deleteMessagesFrom('nope', 1).deleted, 0);
});

test('getSessionIdsByTaskGraph matches graphId substrings', () => {
  assert.deepEqual([...getSessionIdsByTaskGraph('abc')].sort(), ['sess-1']);
  assert.deepEqual([...getSessionIdsByTaskGraph('graph-zzz')].sort(), ['sess-2']);
  assert.deepEqual([...getSessionIdsByTaskGraph('zzz')].sort(), ['sess-2']);
});

test('getSessionIdsByTaskGraph matches project_name substrings', () => {
  assert.deepEqual([...getSessionIdsByTaskGraph('alp')].sort(), ['sess-1']);
  assert.deepEqual([...getSessionIdsByTaskGraph('beta')].sort(), ['sess-2']);
});

test('getSessionIdsByTaskGraph escapes LIKE wildcards (% and _)', () => {
  // Literal '%' in the query must only match the graph whose project_name has
  // an actual '50%' — not act as a wildcard.
  assert.deepEqual([...getSessionIdsByTaskGraph('50%')].sort(), ['sess-1']);
  // Literal '_' matches 'pre_esc' but NOT 'preXesc' (single-char wildcard off).
  assert.deepEqual([...getSessionIdsByTaskGraph('pre_')].sort(), ['sess-2']);
});

test('getSessionIdsByTaskGraph returns empty set for no match', () => {
  assert.equal(getSessionIdsByTaskGraph('nomatch-xyz').size, 0);
});

test('getSessionIdsByTaskGraph degrades to id-only when project_name is absent', () => {
  // Legacy core DB without the ALTER TABLE project_name column: id matching
  // still works, project-name matching silently no-ops.
  db.prepare('ALTER TABLE task_graphs DROP COLUMN project_name').run();
  assert.deepEqual([...getSessionIdsByTaskGraph('zzz')].sort(), ['sess-2']);
  assert.equal(getSessionIdsByTaskGraph('beta').size, 0);
});

test('estimateSessionTokensCached computes incrementally and invalidates after truncation', () => {
  const sid = 'sess-cache';
  db.prepare('INSERT INTO sessions (id, name, provider, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(sid, 'Cache', 'anthropic', 'claude', Date.now(), Date.now());
  const ins = db.prepare('INSERT INTO messages (session_id, role, content, created_at) VALUES (?, ?, ?, ?)');
  const k = Date.now();
  ins.run(sid, 'user', 'aaa', k + 1);
  ins.run(sid, 'user', 'bbb', k + 2);
  const est = (c) => c.length;
  // First call: full pass, batchSize=1 exercises cross-batch accumulation.
  let r = estimateSessionTokensCached(sid, 'v1', est, 1);
  assert.equal(r.tokenEstimate, 6);
  assert.equal(r.messageCount, 2);
  // New row appended: only the delta is scanned, totals still exact.
  ins.run(sid, 'user', 'ccccc', k + 3);
  r = estimateSessionTokensCached(sid, 'v1', est, 1);
  assert.equal(r.tokenEstimate, 11);
  assert.equal(r.messageCount, 3);
  // Cached result unchanged when nothing changed.
  r = estimateSessionTokensCached(sid, 'v1', est, 1);
  assert.equal(r.tokenEstimate, 11);
  assert.equal(r.messageCount, 3);
  // Truncation (delete 'bbb' onward) must be detected and recomputed in full.
  const target = getMessageRows(sid).find((x) => x.content === 'bbb');
  assert.ok(target, 'bbb row exists');
  deleteMessagesFrom(sid, target.id);
  r = estimateSessionTokensCached(sid, 'v1', est, 1);
  assert.equal(r.tokenEstimate, 3); // 'aaa'
  assert.equal(r.messageCount, 1);
  // Different cache key (e.g. provider switch) recomputes independently.
  r = estimateSessionTokensCached(sid, 'v2', est, 1);
  assert.equal(r.tokenEstimate, 3);
  assert.equal(r.messageCount, 1);
});

test('recordTokenBaseline resets reported usage and counts only post-clear rows', () => {
  const sid = 'sess-clear';
  db.prepare('INSERT INTO sessions (id, name, provider, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(sid, 'Clear', 'anthropic', 'claude', Date.now(), Date.now());
  const ins = db.prepare('INSERT INTO messages (session_id, role, content, created_at) VALUES (?, ?, ?, ?)');
  const k = Date.now();
  ins.run(sid, 'user', 'aaaa', k + 1); // 4
  ins.run(sid, 'assistant', 'bbbbbb', k + 2); // 6
  const est = (c) => c.length;
  // Pre-clear running total.
  const before = estimateSessionTokensCached(sid, 'v1', est, 1);
  assert.equal(before.tokenEstimate, 10);
  // /clear: snapshot the raw running total as the reset point.
  const snapshot = recordTokenBaseline(sid, 'v1', est, 1);
  assert.equal(snapshot.tokenEstimate, 10);
  // Immediately after /clear the reported usage is 0 (even though rows exist).
  let r = estimateSessionTokensCached(sid, 'v1', est, 1);
  assert.equal(r.tokenEstimate, 0);
  assert.equal(r.messageCount, 0);
  // New rows after the clear count from zero again.
  ins.run(sid, 'user', 'cccc', k + 3); // 4
  ins.run(sid, 'assistant', 'dd', k + 4); // 2
  r = estimateSessionTokensCached(sid, 'v1', est, 1);
  assert.equal(r.tokenEstimate, 6);
  assert.equal(r.messageCount, 2);
  // A second /clear moves the reset point forward without resurrecting old rows.
  recordTokenBaseline(sid, 'v1', est, 1);
  r = estimateSessionTokensCached(sid, 'v1', est, 1);
  assert.equal(r.tokenEstimate, 0);
  ins.run(sid, 'user', 'eeeee', k + 5); // 5
  r = estimateSessionTokensCached(sid, 'v1', est, 1);
  assert.equal(r.tokenEstimate, 5);
  assert.equal(r.messageCount, 1);
});

// ---- listSessions: the main-process fast path (mirrors core listSessions
// ordering/ACP filter, with the desktop's mock/empty/search filters pushed
// into SQL instead of filtering a full fetch). ----
function seedListSessions() {
  const ins = db.prepare(
    'INSERT INTO sessions (id, name, provider, model, created_at, updated_at, metadata) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const base = Date.now();
  ins.run('ls-acp-meta', 'Acme channel', 'acp', 'acp-model', base, base, JSON.stringify({ isAcp: 1 }));
  ins.run('ls-acp-legacy', 'ACP Session', 'acp', 'acp-model', base, base, null);
  ins.run('ls-mock', 'Inner test run', 'anthropic', 'claude-mock-preview', base + 1, base + 1, null);
  ins.run('ls-ghost', 'Ghost session', 'anthropic', 'claude-3', base + 2, base + 2, null);
  ins.run('ls-real', 'Real session', 'anthropic', 'claude-3', base + 3, base + 3, null);
  const insMsg = db.prepare('INSERT INTO messages (session_id, role, content, created_at) VALUES (?, ?, ?, ?)');
  insMsg.run('ls-mock', 'user', 'hi', base + 4);
  insMsg.run('ls-real', 'user', 'hi', base + 5);
  db.prepare('INSERT INTO task_graphs (id, session_id, root_request, nodes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('graph-ls-1', 'ls-real', 'root', '[]', base, base);
}

test('listSessions drops ACP rows by default and orders newest-first', () => {
  seedListSessions();
  const res = listSessions({ limit: 1000 });
  assert.ok(res, 'returns a result (not null) on a readable DB');
  const ids = res.items.map((s) => s.id);
  assert.ok(!ids.includes('ls-acp-meta'), 'metadata.isAcp rows excluded');
  assert.ok(!ids.includes('ls-acp-legacy'), "legacy 'ACP Session' name rows excluded");
  assert.ok(ids.includes('ls-real'));
  assert.equal(res.total, ids.length, 'total matches the filtered row count');
  const times = res.items.map((s) => s.updatedAt);
  assert.deepEqual(times, [...times].sort((a, b) => b - a), 'updated_at DESC');
  const real = res.items.find((s) => s.id === 'ls-real');
  assert.equal(real.provider, 'anthropic');
  assert.equal(real.model, 'claude-3');
});

test('listSessions keeps ACP rows when includeAcp is set', () => {
  const res = listSessions({ limit: 1000, includeAcp: true });
  assert.ok(res, 'returns a result (not null) on a readable DB');
  const ids = res.items.map((s) => s.id);
  assert.ok(ids.includes('ls-acp-meta'), 'metadata.isAcp rows kept');
  assert.ok(ids.includes('ls-acp-legacy'), "legacy 'ACP Session' name rows kept");
  assert.equal(res.total, ids.length, 'total counts the ACP rows too');
  const hidden = listSessions({ limit: 1000, includeAcp: false }).items.map((s) => s.id);
  assert.ok(!hidden.includes('ls-acp-meta'));
  assert.ok(!hidden.includes('ls-acp-legacy'));
});

test('listSessions pushes excludeMock / excludeEmpty into SQL', () => {
  const noMock = listSessions({ limit: 1000, excludeMock: true }).items.map((s) => s.id);
  assert.ok(!noMock.includes('ls-mock'), 'mock model rows dropped');
  assert.ok(noMock.includes('ls-real'), 'non-mock rows kept');
  const noEmpty = listSessions({ limit: 1000, excludeEmpty: true }).items.map((s) => s.id);
  assert.ok(!noEmpty.includes('ls-ghost'), 'message-less session dropped');
  assert.ok(noEmpty.includes('ls-real'));
  assert.ok(noEmpty.includes('ls-mock'), 'mock session still has messages');
});

test('listSessions search matches name, id and task-graph ids', () => {
  const byName = listSessions({ search: 'ghost' });
  assert.deepEqual(byName.items.map((s) => s.id), ['ls-ghost']);
  const byId = listSessions({ search: 'LS-REAL' });
  assert.deepEqual(byId.items.map((s) => s.id), ['ls-real'], 'id match is case-insensitive');
  const byGraph = listSessions({ search: 'graph-ls' });
  assert.deepEqual(byGraph.items.map((s) => s.id), ['ls-real'], 'task_graphs id resolves the owning session');
  // Search combines with the other filters (nothing empty/ACP/mocks leak in).
  const combined = listSessions({ search: 'ghost', excludeEmpty: true, excludeMock: true });
  assert.deepEqual(combined.items, [], 'search honours excludeEmpty');
});

test('listSessions pagination keeps total stable across offsets', () => {
  const all = listSessions({});
  const first = listSessions({ limit: 1, offset: 0 });
  const second = listSessions({ limit: 1, offset: 1 });
  assert.equal(first.items.length, 1);
  assert.equal(second.items.length, 1);
  assert.equal(first.total, all.total);
  assert.equal(second.total, all.total);
  assert.notEqual(first.items[0].id, second.items[0].id);
  // Core semantics: offset is ignored unless a limit is given.
  assert.equal(listSessions({ offset: 1 }).items.length, all.items.length);
});

// ------------------------------------------------------- provider binding ----
// A per-tab provider/model override is deliberately in-memory (writing the
// shared config.json from a session tab would hijack every other tab), which
// used to make it invisible once the tab closed: the sessions row still held the
// pair from create(), so a reopened tab booted on whatever the global default
// happened to be and the sidebar showed a model the session was never on.
//
// Self-contained: `seedListSessions()` is not re-runnable (fixed ids), so these
// own their row instead of borrowing — and clobbering — the listSessions seed.

function seedBindingSession(id, provider, model, updatedAt) {
  db.prepare(
    'INSERT INTO sessions (id, name, provider, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(id, id, provider, model, updatedAt, updatedAt);
  db.prepare('INSERT INTO messages (session_id, role, content, created_at) VALUES (?, ?, ?, ?)')
    .run(id, 'user', 'hi', updatedAt);
}

test('getSessionBinding reads the provider/model the session is recorded on', () => {
  seedBindingSession('bind-read', 'anthropic', 'claude-3', 1_000);
  assert.deepEqual(getSessionBinding('bind-read'), { provider: 'anthropic', model: 'claude-3' });
});

test('getSessionBinding returns null for unknown / empty ids', () => {
  assert.equal(getSessionBinding('does-not-exist'), null);
  assert.equal(getSessionBinding(''), null);
});

test('setSessionBinding persists a per-tab override and the sidebar sees it', () => {
  seedBindingSession('bind-write', 'anthropic', 'claude-3', 2_000);
  // A tab switched itself onto a pair its provider's /models never advertises.
  const written = setSessionBinding('bind-write', 'zen', 'big-pickle');
  assert.deepEqual(written, { provider: 'zen', model: 'big-pickle' });

  assert.deepEqual(getSessionBinding('bind-write'), { provider: 'zen', model: 'big-pickle' });

  // ...and the sidebar row (which is what the user reads) follows.
  const row = listSessions({ limit: 1000 }).items.find((s) => s.id === 'bind-write');
  assert.equal(row.provider, 'zen');
  assert.equal(row.model, 'big-pickle');
});

test('setSessionBinding does not reorder the session list', () => {
  seedBindingSession('bind-order', 'anthropic', 'claude-3', 3_000);
  const before = listSessions({ limit: 1000 }).items.map((s) => s.id);
  setSessionBinding('bind-order', 'zen', 'big-pickle');
  const after = listSessions({ limit: 1000 }).items.map((s) => s.id);
  assert.deepEqual(after, before, 'a model switch is not user activity');
});

test('setSessionBinding is a no-op for an unknown session or an incomplete pair', () => {
  seedBindingSession('bind-partial', 'anthropic', 'claude-3', 4_000);
  assert.equal(setSessionBinding('does-not-exist', 'zen', 'big-pickle'), null);
  assert.equal(setSessionBinding('bind-partial', 'zen', ''), null);
  assert.equal(setSessionBinding('bind-partial', '', 'big-pickle'), null);
  assert.deepEqual(getSessionBinding('bind-partial'), { provider: 'anthropic', model: 'claude-3' },
    'an incomplete pair never half-writes');
});
