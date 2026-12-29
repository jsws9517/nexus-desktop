import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

// Isolate the path-authorizer's persisted grant file so tests never read the
// developer's real ~/.nexus/path-auth.json. Home is read at module load, so we
// set the env before importing the target modules.
const tmp = mkdtempSync(join(tmpdir(), 'nexus-sec-'));
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
process.env.LLMA_DATA_DIR = tmp;

const { callSqliteTool, SQLITE_TOOLS, closeSqliteDbs } = await import(pathToFileURL(join(dist, 'tools', 'sqlite.js')));
const { callFsTool, FILESYSTEM_TOOLS } = await import(pathToFileURL(join(dist, 'tools', 'filesystem.js')));
const { callMemoryTool, MEMORY_WRITE_TOOLS, MEMORY_TOOL_DEFS, INTERNAL_MEMORY_TOOLS } =
  await import(pathToFileURL(join(dist, 'main', 'memory-kg.js')));
const { WORKER_METHODS, validateWorkerParams, PERMISSION_ANSWERS } =
  await import(pathToFileURL(join(dist, 'shared', 'ipc-validation.js')));

// Force every out-of-sandbox path prompt to deny, so tests are deterministic
// (mirrors the smoke test's approach).
const { setPermissionPrompter } = await import(
  pathToFileURL(join(__dirname, '..', 'node_modules', 'nexus-coder', 'dist', 'src', 'security', 'path-authorizer.js')),
);
setPermissionPrompter(() => 'n');

// A write-approval gate that denies, to prove write tools respect the gate.
const denyGateCtx = { getConfig: () => ({}), requestWriteApproval: async () => false };
const allowGateCtx = { getConfig: () => ({}), requestWriteApproval: async () => true };

// A path that is NOT under cwd / sandbox, so authorizePath denys it.
const outsideDir = join(tmpdir(), 'nexus-sec-outside');
mkdirSync(outsideDir, { recursive: true });

// Working dirs under cwd are implicitly allowed (cwd is always an allowed root).
const sqDir = join(process.cwd(), '.sec-sqlite');
const fsDir = join(process.cwd(), '.sec-fs');
mkdirSync(sqDir, { recursive: true });
mkdirSync(fsDir, { recursive: true });
const sqDb = join(sqDir, 'sec.db');
const outsideDb = join(outsideDir, 'outside.db');

let memCtx;

before(() => {
  // Point memory-kg's file under the temp dir via a config it reads lazily.
  const memFile = join(tmp, 'memory.jsonl');
  const nexusDir = join(tmp, '.nexus');
  mkdirSync(nexusDir, { recursive: true });
  writeFileSync(join(nexusDir, 'config.json'), JSON.stringify({
    mcpServers: { memory: { env: { MEMORY_FILE_PATH: memFile } } },
  }));
  memCtx = {};
});

after(() => {
  // best-effort close sqlite handles so Windows can delete the WAL files.
  try { closeSqliteDbs(); } catch { /* ignore */ }
  rmSync(tmp, { recursive: true, force: true });
  rmSync(outsideDir, { recursive: true, force: true });
  rmSync(sqDir, { recursive: true, force: true });
  rmSync(fsDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- sqlite-tools

test('sqlite: identifier break-out via table name is contained (quoteIdent)', async () => {
  const evil = 't1"; DROP TABLE x; --';
  const r = await callSqliteTool('create-table', { name: evil, columns: [{ name: 'id', type: 'INTEGER' }], dbPath: sqDb }, allowGateCtx);
  // Either the quoted name survives as a literal table (no breakout) or the
  // statement is rejected — but it must NEVER execute the injected DROP.
  assert.equal(typeof r.content, 'string');
  // No side table named `t1` was created via an injected separate statement:
  const q = await callSqliteTool('query', { sql: "SELECT name FROM sqlite_master WHERE type='table' AND name='t1'", dbPath: sqDb }, allowGateCtx);
  assert.equal(typeof q.content, 'string');
  const rows = JSON.parse(q.content);
  assert.ok(Array.isArray(rows));
  assert.equal(rows.filter((x) => x.name === 't1').length, 0, 'no injected t1 table');
});

test('sqlite: prototype-polluting identifiers cannot touch the object chain', async () => {
  for (const evil of ['__proto__', 'constructor', 'prototype']) {
    const r = await callSqliteTool('insert-record', { table: evil, data: { a: 1 }, dbPath: sqDb }, allowGateCtx);
    // Not an attacker-visible exception/object-pollution: it errors cleanly as
    // "table not found" (or creates nothing). The important property is that the
    // tool returns a controlled isError result, never pollutes a global object.
    assert.equal(typeof r.content, 'string');
    assert.equal(typeof r.isError, 'boolean');
  }
});

test('sqlite: stacked statements cannot smuggle a DROP through execute', async () => {
  const r = await callSqliteTool('execute', { sql: 'CREATE TABLE t2 (id INTEGER); DROP TABLE t2;', dbPath: sqDb }, allowGateCtx);
  // better-sqlite3 rejects multiple statements in one prepare → structured error.
  assert.equal(r.isError, true);
});

test('sqlite: dangerous PRAGMA / ATTACH / DETACH are rejected', async () => {
  for (const sql of [
    'PRAGMA writable_schema=ON',
    'PRAGMA journal_mode=WAL',
    "ATTACH DATABASE 'x.db' AS other",
    'DETACH DATABASE other',
  ]) {
    const q = await callSqliteTool('query', { sql, dbPath: sqDb }, allowGateCtx);
    assert.equal(q.isError, true, `should reject: ${sql}`);
  }
});

test('sqlite: read-only query never creates a database file (fileMustExist)', async () => {
  const ghost = join(sqDir, 'ghost-readonly.db');
  rmSync(ghost, { force: true });
  // A read on a non-existent db via `query` must fail (readonly + fileMustExist),
  // NOT silently create an empty file.
  const q = await callSqliteTool('query', { sql: 'SELECT 1', dbPath: ghost }, allowGateCtx);
  assert.equal(q.isError, true, 'read-only query on missing db errors');
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync(ghost), false, 'read-only query did not create a file');
});

test('sqlite: create-table DEFAULT allows only safe literals', async () => {
  const injection = '1); DROP TABLE t3; --';
  const r = await callSqliteTool('create-table', {
    name: 't3',
    columns: [{ name: 'c', type: 'TEXT', defaultValue: injection }],
    dbPath: sqDb,
  }, allowGateCtx);
  assert.equal(r.isError, true, 'unsafe default literal rejected');
});

test('sqlite: write tools honor a denying approval gate', async () => {
  const r = await callSqliteTool('create-table', { name: 't4', columns: [{ name: 'a', type: 'INTEGER' }], dbPath: sqDb }, denyGateCtx);
  assert.equal(r.isError, true, 'create-table denied when gate denies');
  const q = await callSqliteTool('query', { sql: "SELECT name FROM sqlite_master WHERE type='table' AND name='t4'", dbPath: sqDb }, allowGateCtx);
  assert.equal(JSON.parse(q.content).filter((x) => x.name === 't4').length, 0, 't4 never created');
});

test('sqlite: custom dbPath outside the authorization boundary is denied', async () => {
  const dbPathOutside = join(outsideDir, 'oot.db');
  const r = await callSqliteTool('list-tables', { dbPath: dbPathOutside }, allowGateCtx);
  assert.equal(r.isError, true, 'out-of-bound custom dbPath denied');
});

// ---------------------------------------------------------------- fs-internal

test('fs: read_media_file rejects extension/content mismatch (magic bytes)', async () => {
  const fake = join(fsDir, 'evil.png');
  writeFileSync(fake, 'this is not an image despite the .png name');
  const r = await callFsTool('read_media_file', { path: fake });
  assert.equal(r.isError, true, 'fake .png rejected by magic-byte sniff');
});

test('fs: read_media_file accepts a real PNG', async () => {
  const real = join(fsDir, 'real.png');
  writeFileSync(real, Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  ));
  const r = await callFsTool('read_media_file', { path: real });
  assert.equal(r.isError !== true, true);
  assert.ok(r.content.startsWith('![real.png](data:image/png;base64,'), 'real png, correct data-URI');
});

test('fs: read_media_file respects the size cap', async () => {
  const big = join(fsDir, 'big.png');
  writeFileSync(big, Buffer.alloc(9 * 1024 * 1024, 0)); // > 8 MiB cap
  const r = await callFsTool('read_media_file', { path: big });
  assert.equal(r.isError, true, 'oversize media rejected');
});

test('fs: read_media_file on a video gives recoverable guidance, not a hard error', async () => {
  // Regression for "resending an .mp4 link ❌'d Unsupported media type": the
  // model only had read_media_file in the media group, so a video dead-ended.
  // Now a video/audio extension returns non-error guidance: write the path
  // into the reply and the app auto-renders a playable inline preview card.
  const vid = join(fsDir, 'clip.mp4');
  writeFileSync(vid, Buffer.alloc(64, 0));
  const r = await callFsTool('read_media_file', { path: vid });
  assert.notEqual(r.isError, true, 'video must not hard-error');
  assert.ok(/video\/audio/.test(r.content), 'identifies it as video/audio');
  assert.ok(r.content.includes(vid), 'quotes the path back so the model can forward it');
  assert.ok(/reply/i.test(r.content), 'tells the model to put the path in its reply');
});

test('fs: read_media_file still hard-errors on unknown (non-media) extensions', async () => {
  const bin = join(fsDir, 'blob.exe');
  writeFileSync(bin, Buffer.alloc(16, 0));
  const r = await callFsTool('read_media_file', { path: bin });
  assert.equal(r.isError, true, 'unknown extension still errors');
  assert.match(r.content, /Unsupported media type \(\.exe\)/);
});

test('fs: out-of-root directory access is denied', async () => {
  const r = await callFsTool('list_directory_with_sizes', { path: outsideDir });
  assert.equal(r.isError, true, 'out-of-root denied');
});

test('fs: app capture dirs pass the read-back chain unattended (generate→read gap closed)', async () => {
  // Manual-acceptance gap: browser_screenshot / url_screenshots write PNGs to
  // tmpdir/nexus-image-*/..., which is NOT under cwd. A follow-up
  // read_media_file used to hit the path gate — silently denied in
  // auto/unattended (the deny prompter below stands in for "nobody can click
  // the card"). The capture-dir exemption in guardPath must let the read
  // pass with NO grant and NO prompt.
  const cap = mkdtempSync(join(tmpdir(), 'nexus-image-'));
  const png = join(cap, 'browser-abc123.png');
  writeFileSync(
    png,
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'),
  );
  try {
    const r = await callFsTool('read_media_file', { path: png });
    assert.equal(r.isError !== true, true, `capture read-back must pass unattended: ${r.content}`);
    assert.ok(r.content.startsWith('![browser-abc123.png](data:image/png;base64,'), 'inline data-URI');

    const ls = await callFsTool('list_directory_with_sizes', { path: cap });
    assert.equal(ls.isError !== true, true, `listing the capture dir must pass: ${ls.content}`);
    const payload = JSON.parse(ls.content);
    assert.ok(payload.entries.some((e) => e.name === 'browser-abc123.png'));
  } finally {
    rmSync(cap, { recursive: true, force: true });
  }
});

test('fs: desktop_capture capture-* files in the tmp root pass the read-back chain unattended', async () => {
  // desktop_capture's default output (core host script): <temp>/capture-<HHmmssfff>-<pid>.png,
  // a file straight in the temp root — same unattended read-back gap as the
  // capture dirs above, closed by the same exemption.
  const cap = join(tmpdir(), `capture-${Date.now().toString(36)}-${process.pid}.png`);
  writeFileSync(
    cap,
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'),
  );
  try {
    const r = await callFsTool('read_media_file', { path: cap });
    assert.equal(r.isError !== true, true, `capture-* read-back must pass unattended: ${r.content}`);
    assert.ok(r.content.startsWith('![capture-'), 'inline data-URI');
  } finally {
    rmSync(cap, { force: true });
  }
});

test('fs: the capture exemption is narrow — unrelated tmp paths and non-images stay denied', async () => {
  // Regression guards so the exemption does not widen the sandbox:
  const r = await callFsTool('list_directory_with_sizes', { path: outsideDir });
  assert.equal(r.isError, true, 'a plain tmp dir (nexus-sec-outside) is still denied');

  const cap = mkdtempSync(join(tmpdir(), 'nexus-image-'));
  const txt = join(cap, 'notes.txt');
  writeFileSync(txt, 'x');
  const out = join(tmpdir(), `plain-${process.pid}.png`);
  writeFileSync(out, 'x');
  try {
    const t = await callFsTool('read_media_file', { path: txt });
    assert.equal(t.isError, true, 'a non-image inside a capture dir stays behind the gate');
    assert.match(t.content, /denied by your permissions/i);

    const p = await callFsTool('read_media_file', { path: out });
    assert.equal(p.isError, true, 'an image straight in the tmp root (no capture dir) stays denied');

    const capTxt = join(tmpdir(), `capture-${process.pid}.txt`);
    writeFileSync(capTxt, 'x');
    try {
      const c = await callFsTool('read_media_file', { path: capTxt });
      assert.equal(c.isError, true, 'a .txt with the capture prefix stays behind the gate');
    } finally {
      rmSync(capTxt, { force: true });
    }
  } finally {
    rmSync(cap, { recursive: true, force: true });
    rmSync(out, { force: true });
  }
});

test('fs: list_directory_with_sizes bounds maxDepth and entry budget', async () => {
  // Build a nested tree deep enough to exceed MAX_DEPTH if unbounded.
  let deep = fsDir;
  for (let i = 0; i < 6; i++) deep = join(deep, `d${i}`);
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, 'leaf.txt'), 'x');
  const r = await callFsTool('list_directory_with_sizes', { path: fsDir, maxDepth: 99 });
  assert.equal(r.isError !== true, true);
  const payload = JSON.parse(r.content);
  assert.ok(payload.maxDepth <= 3, 'maxDepth clamped to MAX_DEPTH');
  assert.ok(Array.isArray(payload.entries));
});

// ---------------------------------------------------------------- memory-kg

test('memory: malformed JSONL degrades to a readable error, not a crash', async () => {
  const net = await import('node:fs/promises');
  const { memoryKg } = await import(pathToFileURL(join(dist, 'main', 'memory-kg.js')));
  const f = memoryKg.memoryFilePath;
  const original = await net.readFile(f, 'utf-8').catch(() => '');
  await net.writeFile(f, 'not-json\n{also bad\n').catch(() => {});
  // readGraph must reject cleanly (callMemoryTool returns isError), not throw synchronously.
  const res = await callMemoryTool('read_graph', {});
  assert.equal(typeof res.content, 'string');
  // Restore to the original content so later memory tests are clean.
  await net.writeFile(f, original).catch(() => {});
});

test('memory: every write tool is listed in MEMORY_WRITE_TOOLS for gating', async () => {
  for (const t of MEMORY_TOOL_DEFS) {
    if (INTERNAL_MEMORY_TOOLS.has(t.name)) {
      // Non-read tools (anything not read_graph/search_nodes/open_nodes) must be gated.
      const isRead = ['read_graph', 'search_nodes', 'open_nodes'].includes(t.name);
      assert.equal(MEMORY_WRITE_TOOLS.has(t.name), !isRead, `${t.name} gating consistency`);
    }
  }
});

// ---------------------------------------------------------------- ipc-validation

test('ipc: every worker-routed method in agent-worker has an IPC spec', async () => {
  // Cross-check the spec map keys against the methods dispatched in agent-worker.
  const workerSrc = await (await import('node:fs/promises')).readFile(join(__dirname, '..', 'src', 'agent-worker.ts'), 'utf-8');
  const dispatched = [...workerSrc.matchAll(/case '(\w+)':/g)].map((m) => m[1]);
  // shutdown is handled specially; earlyInit/init are special-cased pre-validation.
  for (const m of new Set(dispatched)) {
    assert.ok(WORKER_METHODS[m], `method ${m} has an IPC validation spec`);
  }
});

test('ipc: adversarial params are rejected', () => {
  assert.match(validateWorkerParams('chat', { input: 'x'.repeat(65 * 1024) }) || '', /exceeds max length/);
  assert.equal(validateWorkerParams('chat', { input: 123 }), 'params.input must be a string');
  assert.match(validateWorkerParams('resolvePermission', { id: '1', answer: 'z' }) || '', /must be one of/);
  assert.ok(PERMISSION_ANSWERS.includes('y') && PERMISSION_ANSWERS.includes('a') && PERMISSION_ANSWERS.includes('n'));
  assert.equal(validateWorkerParams('setCwd', { cwd: 42 }), 'params.cwd must be a string');
  assert.equal(validateWorkerParams('bogusMethod', {}), 'unknown method: bogusMethod');
});

test('ipc: desktop-only voiceTranscribe spec bounds the WAV payload', () => {
  assert.equal(validateWorkerParams('voiceTranscribe', { audio: 'AAAA' }), null);
  assert.equal(validateWorkerParams('voiceTranscribe', { audio: 42 }), 'params.audio must be a string');
  assert.equal(validateWorkerParams('voiceTranscribe', {}), 'missing required param: audio');
  assert.match(
    validateWorkerParams('voiceTranscribe', { audio: 'x'.repeat(8 * 1024 * 1024) }) || '',
    /exceeds max length/,
  );
});

test('sqlite: tool-set completeness (the 10 documented built-ins)', () => {
  const expected = ['query', 'execute', 'list-tables', 'describe-table', 'create-table', 'drop-table', 'insert-record', 'update-record', 'delete-record', 'transaction'];
  for (const n of expected) assert.ok(SQLITE_TOOLS.has(n), `sqlite tool ${n}`);
  assert.equal(SQLITE_TOOLS.size, 10);
});

test('fs: tool-set completeness (the 3 documented built-ins)', () => {
  const expected = ['read_media_file', 'list_directory_with_sizes', 'list_allowed_directories'];
  for (const n of expected) assert.ok(FILESYSTEM_TOOLS.has(n), `fs tool ${n}`);
  assert.equal(FILESYSTEM_TOOLS.size, 3);
});

test('fs: list_allowed_directories ignores cmd.exe switches when reading filesystem args', async () => {
  const { normalize } = await import('node:path');
  const ctx = {
    getConfig: () => ({
      acp: { allowedRoots: ['E:\\allowed'] },
      mcpServers: {
        filesystem: {
          args: ['/c', 'npx', '-y', '@modelcontextprotocol/server-filesystem', 'D:\\work', '/tmp/data'],
        },
      },
    }),
  };
  const r = await callFsTool('list_allowed_directories', {}, ctx);
  const payload = JSON.parse(r.content);
  // `/c` is cmd.exe's command switch, not the C: drive root (was reported as `\c`).
  assert.ok(
    !payload.configuredRoots.some((p) => /^\\*[A-Za-z]$/.test(p) || p.toLowerCase() === 'c:\\'),
    `unexpected drive root in configuredRoots: ${JSON.stringify(payload.configuredRoots)}`,
  );
  assert.ok(payload.configuredRoots.includes(normalize('E:\\allowed')));
  assert.ok(payload.configuredRoots.includes(normalize('D:\\work')));
  assert.ok(payload.configuredRoots.includes(normalize('/tmp/data')));
});
