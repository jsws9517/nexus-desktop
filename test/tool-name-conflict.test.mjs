import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

const { TOOL_NAME_CONFLICTS, findDuplicateToolNames, TOOL_REGISTRIES } =
  await import(pathToFileURL(join(dist, 'tools', 'index.js')));
const { OFFICE_WRITE_TOOLS } = await import(pathToFileURL(join(dist, 'skills', 'office-write.js')));
const { OFFICE_READ_TOOLS } = await import(pathToFileURL(join(dist, 'skills', 'office-read.js')));

// ── the guardrail: the shipped worker registry has NO tool-name 打架 ─────────
//
// If a future change makes two registries declare the same tool name, this
// fails in CI instead of shipping a silent shadow. This is the "不要出现工具名
// 打架" guarantee — a detector wired into the build, not a promise.
test('the real tool registry declares no duplicate tool names', () => {
  assert.deepEqual(TOOL_NAME_CONFLICTS, [], (
    'duplicate tool names: ' +
    TOOL_NAME_CONFLICTS.map((c) => `"${c.name}" (${c.ownedBy.join('+')})`).join('; ')
  ));
});

// ── the detector itself is correct ────────────────────────────────────────────
test('findDuplicateToolNames flags a synthetic clash and names both owners', () => {
  const registry = [
    { id: 'a', defs: [{ name: 'x.write' }, { name: 'y' }], call: async () => ({}) },
    { id: 'b', defs: [{ name: 'x.write' }], call: async () => ({}) },
  ];
  assert.deepEqual(findDuplicateToolNames(registry), [{ name: 'x.write', ownedBy: ['a', 'b'] }]);
  // a disjoint registry reports nothing
  assert.deepEqual(
    findDuplicateToolNames([
      { id: 'a', defs: [{ name: 'x' }], call: async () => ({}) },
      { id: 'b', defs: [{ name: 'y' }], call: async () => ({}) },
    ]),
    [],
  );
});

// ── the two office extension packages never register the same name ──────────
test('office-write and doc-extract tool names are disjoint', () => {
  const clash = [...OFFICE_WRITE_TOOLS].filter((n) => OFFICE_READ_TOOLS.has(n));
  assert.deepEqual(clash, [], `office-write vs doc-extract clash: ${clash.join(', ')}`);
});

// ── regression anchor: the merge point is what we guard ──────────────────────
test('TOOL_REGISTRIES is non-empty and every registry owns a name set', () => {
  assert.ok(TOOL_REGISTRIES.length > 0);
  for (const r of TOOL_REGISTRIES) {
    assert.ok(Array.isArray(r.defs), `registry "${r.id}" must expose defs`);
    assert.ok(r.defs.length > 0, `registry "${r.id}" must declare tools`);
  }
});
