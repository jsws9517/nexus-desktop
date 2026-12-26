import './sandbox-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

const { selectTools, ESSENTIAL_TOOLS, mergeCoreAgentTools, TOOL_ALIAS_FAMILIES, aliasFamilyOf } = await import(
  pathToFileURL(join(dist, 'tools', 'tool-relevance.js'))
);
const { TOOL_ROUTING, applyRouting } = await import(pathToFileURL(join(dist, 'tools', 'routing.js')));
const { ALL_TOOL_DEFS, INTERNAL_TOOLS } = await import(pathToFileURL(join(dist, 'tools', 'index.js')));
const {
  createSkillsDisclosureRegistry,
  SKILLS_DISCLOSURE_TOOL_DEFS,
  skillHostFromAgent,
  skillToolNames,
} = await import(pathToFileURL(join(dist, 'tools', 'skills-disclosure.js')));
const { ToolRefreshQueue, refreshToolsResult, REFRESH_TOOLS_DEF } = await import(
  pathToFileURL(join(dist, 'tools', 'refresh-tools.js'))
);

const def = (name, extra = {}) => ({
  name,
  description: `description of ${name}`,
  inputSchema: { type: 'object', properties: {} },
  ...extra,
});

const names = (list) => list.map((t) => t.name);

/**
 * Filler tools. `kw` is matched by every filler, which lets a test push the
 * MIN_KEPT backfill toward the fillers and away from a zero-score decoy —
 * otherwise the floor keeps the decoy and the assertion would be measuring the
 * floor instead of the scoring.
 */
const filler = (n, kw, start = 0) =>
  Array.from({ length: n }, (_, i) =>
    def(`filler_tool_${start + i}`, { keywords: [kw] }),
  );

/** Filler that must never outrank a real match. */
const deadFiller = (n, start = 0) =>
  Array.from({ length: n }, (_, i) =>
    def(`dead_tool_${start + i}`, { keywords: [`zzqq${start + i}`] }),
  );

// ---------------------------------------------------------------------------
// selectTools: fail-open guarantees
// ---------------------------------------------------------------------------

test('essential tools survive a prompt that matches nothing', () => {
  const out = selectTools([def('git_commit', { group: 'git' }), def('read_text_file')], {
    input: 'zzzz qqqq',
    used: new Set(),
  });
  const n = names(out);
  assert.ok(n.includes('read_text_file'), 'essential file tool must survive');
});

test('every tool in ESSENTIAL_TOOLS survives selection', () => {
  const candidates = [...ESSENTIAL_TOOLS].map((n) => def(n));
  const out = selectTools(candidates, { input: '完全不相关的提示', used: new Set() });
  const missing = [...ESSENTIAL_TOOLS].filter((n) => !names(out).includes(n));
  assert.deepEqual(missing, [], `these essential tools were dropped: ${missing.join(', ')}`);
});

test('selection never returns an empty list', () => {
  const out = selectTools([def('totally_unrelated_a'), def('totally_unrelated_b')], {
    input: 'zzz',
    used: new Set(),
  });
  assert.ok(out.length > 0, 'must always offer something');
  assert.ok(out.length >= 2, 'backfills up to the floor rather than returning nothing');
});

test('respectNarrowing returns the candidate list untouched', () => {
  const candidates = [def('alpha'), def('beta'), def('gamma')];
  const out = selectTools(candidates, { input: 'zzz', used: new Set(), respectNarrowing: true });
  assert.deepEqual(names(out), ['alpha', 'beta', 'gamma']);
});

test('selection does not mutate its input', () => {
  const candidates = [def('alpha'), def('beta')];
  const before = names(candidates);
  selectTools(candidates, { input: 'zzz', used: new Set() });
  assert.deepEqual(names(candidates), before);
});

test('duplicate defs are collapsed so the model is not sent two copies', () => {
  const dup = def('git_commit', { keywords: ['commit'] });
  const out = selectTools([dup, { ...dup }, def('read_text_file'), ...deadFiller(40)], {
    input: 'commit this',
    used: new Set(),
  });
  const count = names(out).filter((n) => n === 'git_commit').length;
  assert.equal(count, 1, 'a duplicated def must appear once');
});

test('an empty candidate list is returned as-is', () => {
  const out = selectTools([], { input: 'anything', used: new Set() });
  assert.deepEqual(out, []);
});

test('empty input short-circuits to the full list', () => {
  const candidates = [def('alpha'), def('beta'), def('gamma'), def('delta')];
  const out = selectTools(candidates, { input: '', used: new Set() });
  assert.equal(out.length, candidates.length, 'no signal means no narrowing');
});

// ---------------------------------------------------------------------------
// selectTools: CJK regression — the bug this whole mechanism exists to fix
// ---------------------------------------------------------------------------

test('an author-supplied Chinese keyword surfaces its tool for a Chinese prompt', () => {
  const tool = def('weather_skill', { keywords: ['天气', 'weather'] });
  const other = def('unrelated_tool', { keywords: ['database'] });
  // 40 fillers also match 广州, so they outrank the zero-score decoy and the
  // MIN_KEPT backfill is spent on them rather than on `unrelated_tool`.
  const out = selectTools([tool, other, ...filler(40, '广州')], {
    input: '帮我查一下广州的天气',
    used: new Set(),
  });
  assert.ok(names(out).includes('weather_skill'), '天气 must match 天气');
  assert.ok(!names(out).includes('unrelated_tool'), 'an unrelated tool must not ride along');
});

test('English keywords still work for English prompts', () => {
  const tool = def('git_commit', { keywords: ['commit', '提交'] });
  const out = selectTools([tool, def('noise', { keywords: ['zzz'] })], {
    input: 'please commit this change',
    used: new Set(),
  });
  assert.ok(names(out).includes('git_commit'));
});

test('bigram similarity surfaces a tool with no keywords at all', () => {
  // The language-agnostic fallback: no author keywords, but the description
  // shares bigrams with the prompt.
  const tool = def('x', { description: 'spreadsheet spreadsheet analysis for csv files' });
  const out = selectTools([tool, def('y', { description: 'completely different subject matter' })], {
    input: 'spreadsheet analysis',
    used: new Set(),
  });
  assert.ok(names(out).includes('x'), 'similarity alone should keep a matching tool');
});

// ---------------------------------------------------------------------------
// selectTools: the explicit-mention channel (vault_search incident, closed for
// every tool — external MCP included)
// ---------------------------------------------------------------------------

test('a tool named verbatim in the prompt survives without keywords or similarity', () => {
  // The regression the CICD load test hit: an external MCP tool (no routing
  // entry, no author keywords, English-only description) named outright in a
  // Chinese prompt scored 0 on every channel and silently left the round's
  // tool list, so the model could only answer in text.
  const tool = def('loadtest_add', { description: 'Add two integers and return their sum.' });
  const out = selectTools([tool, def('read_text_file'), ...deadFiller(40)], {
    input: '请严格执行：用 MCP 工具 loadtest_add 计算 a=17 且 b=25 的和，然后报告结果。',
    used: new Set(),
  });
  assert.ok(names(out).includes('loadtest_add'), 'an explicitly named tool must survive selection');
});

test('dotted and underscored names are both mention-recoverable', () => {
  const candidates = [def('sheet.read'), def('sheet_read'), def('read_text_file'), ...deadFiller(30)];
  const out = selectTools(candidates, {
    input: '先 sheet_read 读一遍，再 sheet.read 确认',
    used: new Set(),
  });
  const n = names(out);
  assert.ok(n.includes('sheet.read'), 'the dotted form must survive an underscore mention');
  assert.ok(n.includes('sheet_read'), 'the underscore form must survive a dotted mention');
});

test('an explicitly named tool is pinned against the MAX_KEPT cap', () => {
  const pinned = [...ESSENTIAL_TOOLS].map((n) => def(n));
  const out = names(
    selectTools([...pinned, def('loadtest_now')], {
      input: '用 loadtest_now 获取当前 UTC 时间戳',
      used: new Set(),
    }),
  );
  assert.ok(out.includes('loadtest_now'), 'a named tool must not be truncated by the cap');
});

test('a mention only keeps the tool it names, not unrelated tools', () => {
  // A realistic pinned floor (all essentials) so MIN_KEPT backfill never runs
  // and the assertion measures the keep/drop channels, not the floor.
  const floor = [...ESSENTIAL_TOOLS].map((n) => def(n));
  const out = names(
    selectTools([...floor, def('git_commit'), def('git_push'), def('loadtest_add'), ...deadFiller(30)], {
      input: '请调用 loadtest_add 计算 1+2，不要做其他事',
      used: new Set(),
    }),
  );
  assert.ok(out.includes('loadtest_add'));
  assert.ok(!out.includes('git_commit'), 'an unrelated tool must not ride along on a mention');
  assert.ok(!out.includes('git_push'));
});

// ---------------------------------------------------------------------------
// Alias-family coherence (TOOL_ALIAS_FAMILIES): a capability the core ships
// under two names must never be split by the selector — the exact class of
// landmine the load test hit when the model called `read_text_file` and a
// downstream exact-name consumer expected `file_read`.
// ---------------------------------------------------------------------------

test('aliasFamilyOf maps each alias to its capability family, and unknowns to themselves', () => {
  // Live read pair.
  assert.ok(aliasFamilyOf('file_read').includes('read_text_file'));
  assert.ok(aliasFamilyOf('read_text_file').includes('file_read'));
  // Latent exec pair (the sibling may not be a registered tool yet).
  assert.ok(aliasFamilyOf('exec_command').includes('execute_command'));
  // A name in no known family is its own singleton family.
  assert.deepEqual(aliasFamilyOf('git_commit'), ['git_commit']);
  // The exported table is the single source of truth these lookups derive from.
  const families = TOOL_ALIAS_FAMILIES.map((f) => [...f]);
  assert.ok(families.some((f) => f.includes('file_read') && f.includes('read_text_file')));
  assert.ok(families.some((f) => f.includes('exec_command') && f.includes('execute_command')));
});

test('naming a family member pins its non-essential sibling against the cap', () => {
  // The regression this closes: `exec_command` is essential, but its sibling
  // `execute_command` (latent in this build) is NOT. Before the alias-aware
  // mention channel, a prompt naming `exec_command` scored `execute_command` 0
  // on every channel and the MAX_KEPT cap trimmed it out of a capped round —
  // splitting the command capability across two names. A large keyword-matched
  // tail forces the cap to actually trim, so this measures the pin, not luck.
  const pinned = [...ESSENTIAL_TOOLS].map((n) => def(n));
  assert.ok(pinned.length > 48, 'fixture needs a pinned floor above MAX_KEPT');
  const tail = filler(30, '销售额'); // every one is keyword-matched, so the cap trims them
  const out = names(
    selectTools([...pinned, def('execute_command'), ...tail], {
      input: '用 exec_command 执行命令，分析 data.csv 的销售额',
      used: new Set(),
    }),
  );
  assert.ok(
    out.includes('execute_command'),
    'the non-essential sibling must be pinned by its essential family member, not trimmed by the cap',
  );
});

test('a family mention does not drag in unrelated tools', () => {
  // Cohering a family must stay bounded: naming `exec_command` widens to its
  // own capability family only, never to an arbitrary tool.
  const pinned = [...ESSENTIAL_TOOLS].map((n) => def(n));
  const out = names(
    selectTools([...pinned, def('git_commit'), def('git_push')], {
      input: '用 exec_command 执行命令',
      used: new Set(),
    }),
  );
  assert.ok(out.includes('exec_command'));
  assert.ok(!out.includes('git_commit'), 'unrelated tools must not ride along on a family mention');
  assert.ok(!out.includes('git_push'));
});

// ---------------------------------------------------------------------------
// selectTools: usage memory
// ---------------------------------------------------------------------------

test('a tool already used this session stays reachable even when it no longer matches', () => {
  const tool = def('git_push', { keywords: ['push', '推送'] });
  const out = selectTools([tool, def('other', { keywords: ['unrelated'] })], {
    input: 'zzz qqq',
    used: new Set(['git_push']),
  });
  assert.ok(names(out).includes('git_push'), 'usage memory must pin an already-used tool');
});

// ---------------------------------------------------------------------------
// selectTools: the refresh_tools escape hatch
// ---------------------------------------------------------------------------

test('a forced tool is surfaced by its natural-language intent', () => {
  const target = def('sheet_reader', { keywords: ['spreadsheet', '表格'] });
  const out = selectTools([target, ...deadFiller(40)], {
    input: 'zzz',
    used: new Set(),
    force: new Set(['spreadsheet 表格']),
  });
  assert.ok(names(out).includes('sheet_reader'), 'force must widen the selection');
});

test('a forced tool stays visible on a round whose prompt does not mention it', () => {
  // The refresh_tools contract: the request is applied to the NEXT round, whose
  // input is whatever the model says next. The widening must not evaporate.
  const target = def('sheet_reader', { keywords: ['spreadsheet'] });
  const widened = selectTools([target, ...deadFiller(40)], {
    input: 'now write the tests',
    used: new Set(),
    force: new Set(['spreadsheet']),
  });
  assert.ok(names(widened).includes('sheet_reader'));
});

test('force with an empty intent set changes nothing', () => {
  const candidates = [def('a', { keywords: ['a'] }), def('b', { keywords: ['b'] }), ...filler(40, 'a')];
  const out = selectTools(candidates, { input: 'a', used: new Set(), force: new Set() });
  assert.ok(names(out).includes('a'), 'the matching tool stays');
  assert.ok(!names(out).includes('b'), 'an unmatched tool is not force-included');
});

// ---------------------------------------------------------------------------
// ToolRefreshQueue
// ---------------------------------------------------------------------------

test('refresh queue records, peeks and clears', () => {
  const q = new ToolRefreshQueue();
  assert.deepEqual(q.peek(), []);
  q.push('read a spreadsheet');
  q.push('查天气');
  assert.deepEqual(q.peek(), ['read a spreadsheet', '查天气']);
  q.clear();
  assert.deepEqual(q.peek(), []);
});

test('refresh queue ignores blank intents', () => {
  const q = new ToolRefreshQueue();
  assert.equal(q.push('   '), 0);
  assert.deepEqual(q.peek(), []);
});

test('refresh queue is bounded so a model cannot grow it without limit', () => {
  const q = new ToolRefreshQueue();
  for (let i = 0; i < 50; i++) q.push(`intent ${i}`);
  assert.ok(q.peek().length <= 4, `queue must stay bounded, got ${q.peek().length}`);
});

test('refresh_tools reports success and records the intent', () => {
  const q = new ToolRefreshQueue();
  const res = refreshToolsResult(q, 'read a spreadsheet');
  assert.notEqual(res.isError, true);
  assert.deepEqual(q.peek(), ['read a spreadsheet']);
});

test('refresh_tools rejects an empty intent', () => {
  const res = refreshToolsResult(new ToolRefreshQueue(), '  ');
  assert.equal(res.isError, true);
});

test('refresh_tools is registered as a tool', () => {
  assert.ok(INTERNAL_TOOLS.has('refresh_tools'));
  assert.ok(ALL_TOOL_DEFS.some((d) => d.name === 'refresh_tools'));
});

// ---------------------------------------------------------------------------
// Skills progressive disclosure
// ---------------------------------------------------------------------------

const fakeSkills = [
  { name: 'weather', description: 'Query the weather for a city', rootDir: '/s/weather' },
  { name: 'gitee', description: 'Manage Gitee repositories and push code', rootDir: '/s/gitee' },
  { name: 'ppt', description: 'Build a horizontal swipe HTML slide deck', steps: [{ name: 'plan', done: 'outline' }] },
];

const fakeHost = {
  listSkills: () => fakeSkills,
  invokeSkill: async (name, task) => ({
    content: `<skill-instructions>\nbody of ${name}\n</skill-instructions>\n\nUser task: ${task}`,
  }),
};

test('skills disclosure registers three constant-size tools', () => {
  const reg = createSkillsDisclosureRegistry();
  assert.deepEqual(names(reg.defs), ['skills_index', 'skills_search', 'skills_load']);
  assert.ok(reg.defs.every((d) => typeof d.description === 'string' && d.description.length < 400));
});

test('skills_index lists every skill with a truncated description', async () => {
  const reg = createSkillsDisclosureRegistry();
  const res = await reg.call('skills_index', {}, { skills: fakeHost });
  for (const s of fakeSkills) assert.ok(res.content.includes(s.name), `index must list ${s.name}`);
  assert.ok(res.content.includes('skills_load'), 'index must point at the load step');
});

test('skills_search finds a skill by topic and returns its name', async () => {
  const reg = createSkillsDisclosureRegistry();
  const res = await reg.call('skills_search', { query: 'gitee' }, { skills: fakeHost });
  assert.ok(res.content.includes('gitee'));
});

test('skills_search reports no match without failing the turn', async () => {
  const reg = createSkillsDisclosureRegistry();
  const res = await reg.call('skills_search', { query: 'zzzz' }, { skills: fakeHost });
  assert.notEqual(res.isError, true);
  assert.ok(res.content.includes('skills_index'), 'should fall back to the index');
});

test('skills_search requires a query', async () => {
  const reg = createSkillsDisclosureRegistry();
  const res = await reg.call('skills_search', { query: '  ' }, { skills: fakeHost });
  assert.equal(res.isError, true);
});

test('skills_load returns the body through the core wrapper', async () => {
  const reg = createSkillsDisclosureRegistry();
  const res = await reg.call('skills_load', { name: 'weather', task: '查天气' }, { skills: fakeHost });
  assert.ok(res.content.includes('<skill-instructions>'), 'must reuse the core injection wrapper');
  assert.ok(res.content.includes('body of weather'));
  assert.ok(res.content.includes('查天气'), 'must echo the caller task');
});

test('skills_load rejects an unknown skill and lists what exists', async () => {
  const reg = createSkillsDisclosureRegistry();
  const res = await reg.call('skills_load', { name: 'nope' }, { skills: fakeHost });
  assert.equal(res.isError, true);
  assert.ok(res.content.includes('weather'), 'should list the available names');
});

test('the disclosure tools degrade safely with no skill host attached', async () => {
  const reg = createSkillsDisclosureRegistry();
  for (const name of names(reg.defs)) {
    const res = await reg.call(name, { name: 'x', query: 'y' }, {});
    assert.equal(res.isError, true, `${name} must report unavailable, not crash`);
  }
});

test('skills_load never reads SKILL.md from disk itself', async () => {
  // The core owns the <skill-instructions> prompt-injection boundary. If this
  // module ever inlined the body instead of delegating, that boundary would be
  // forked — so assert delegation is what actually happens.
  const reg = createSkillsDisclosureRegistry();
  let invoked = false;
  const res = await reg.call(
    'skills_load',
    { name: 'weather' },
    {
      skills: {
        listSkills: () => fakeSkills,
        invokeSkill: async () => {
          invoked = true;
          return { content: 'delegated' };
        },
      },
    },
  );
  assert.equal(invoked, true, 'must delegate to the core registry');
  assert.equal(res.content, 'delegated');
});

// ---------------------------------------------------------------------------
// Skill suppression
// ---------------------------------------------------------------------------

test('skillToolNames reads both the skill name and its tool names', () => {
  const fakeAgent = {
    skills: {
      list: () => [{ name: 'weather', tools: [{ name: 'weather_run' }] }, { name: 'gitee' }],
      callTool: async () => ({ content: 'x' }),
    },
  };
  const s = skillToolNames(fakeAgent);
  assert.ok(s.has('weather'));
  assert.ok(s.has('weather_run'));
  assert.ok(s.has('gitee'));
});

test('skillHostFromAgent returns null for an agent with no registry', () => {
  assert.equal(skillHostFromAgent({}), null);
  assert.equal(skillHostFromAgent(null), null);
  assert.equal(skillHostFromAgent(undefined), null);
});

test('skillHostFromAgent survives a registry that throws', () => {
  const host = skillHostFromAgent({
    skills: {
      list: () => {
        throw new Error('boom');
      },
      callTool: async () => ({ content: 'x' }),
    },
  });
  assert.deepEqual(host.listSkills(), [], 'a throwing list must degrade to empty');
});

// ---------------------------------------------------------------------------
// Routing metadata
// ---------------------------------------------------------------------------

test('applyRouting fills group/keywords without mutating the input', () => {
  const input = [{ name: 'git_commit', description: 'd', inputSchema: {} }];
  const out = applyRouting(input);
  assert.equal(out[0].group, 'git');
  assert.ok(out[0].keywords.includes('提交'));
  assert.equal(input[0].group, undefined, 'input must not be mutated');
});

test('applyRouting does not override metadata the def already declares', () => {
  const out = applyRouting([{ name: 'git_commit', description: 'd', inputSchema: {}, group: 'meta', keywords: ['zzz'] }]);
  assert.equal(out[0].group, 'meta');
  assert.deepEqual(out[0].keywords, ['zzz']);
});

test('every desktop tool def ends up with a group and keywords', () => {
  const missing = ALL_TOOL_DEFS.filter((d) => !d.group).map((d) => d.name);
  assert.deepEqual(missing, [], `defs without a routing group: ${missing.join(', ')}`);
});

test('routing covers the injected git and memory families', () => {
  for (const n of ['git_commit', 'git_push', 'git_status', 'read_graph', 'create_entities']) {
    assert.ok(TOOL_ROUTING[n], `${n} must be routable`);
  }
});

test('routing keywords are non-empty and lower-case-safe', () => {
  for (const [name, route] of Object.entries(TOOL_ROUTING)) {
    if (!route.keywords) continue;
    assert.ok(route.keywords.length > 0, `${name} has an empty keyword list`);
    assert.ok(route.keywords.every((k) => typeof k === 'string' && k.length > 0), `${name} has a bad keyword`);
  }
});

// ---------------------------------------------------------------------------
// The data-artifact tools must surface on their own, without the removed
// [Work Mode: Skill Enforcement] regex prompt injection.
// ---------------------------------------------------------------------------

test('no prompt injection hardcodes the sheet/chart tools any more', async () => {
  const { readFileSync: rf } = await import('node:fs');
  const src = rf(join(dist, 'agent', 'service.js'), 'utf8');
  assert.ok(
    !src.includes('Work Mode: Skill Enforcement'),
    'the regex-triggered work-mode prompt injection should be gone',
  );
  assert.ok(
    !/hasDataFile|hasAnalysisKeyword/.test(src),
    'the CSV/分析 regex trigger should be gone',
  );
});

test('the "do not narrate file contents" constraint moved into the tool descriptions', async () => {
  const { SHEET_TOOL_DEFS } = await import(pathToFileURL(join(dist, 'skills', 'sheet.js')));
  const { CHART_TOOL_DEFS } = await import(pathToFileURL(join(dist, 'skills', 'chart.js')));
  const all = [...SHEET_TOOL_DEFS, ...CHART_TOOL_DEFS];
  // Deleting the system-prompt block would otherwise silently drop these rules.
  assert.ok(
    all.some((d) => /never summarize, quote or infer/i.test(d.description)),
    'sheet.read must carry the load-before-speaking constraint',
  );
  assert.ok(
    all.some((d) => /instead of computing it yourself/i.test(d.description)),
    'sheet.analyze must carry the do-not-compute constraint',
  );
  assert.ok(
    all.some((d) => /rather than\s+describing one in text/i.test(d.description)),
    'bi.chart must carry the render-dont-describe constraint',
  );
});

test('the data tools are surfaced by routing keywords alone', () => {
  const pool = [...ALL_TOOL_DEFS, ...deadFiller(60)];
  const cases = [
    ['分析一下 data.csv 的销售额', ['sheet.read', 'sheet.analyze']],
    ['把这个 excel 做个图表', ['sheet.read', 'bi.chart']],
    ['算一下 csv 的平均值', ['sheet.analyze']],
    ['帮我美化这个 PPT 的排版', ['pptx.write', 'slides.write', 'skills_search']],
    ['完善一页 PPT 内容呈现与排版', ['pptx.write', 'skills_search']],
    ['编辑现有 pptx 文件并调整版式', ['pptx.write', 'skills_search']],
  ];
  for (const [prompt, expected] of cases) {
    const sel = names(selectTools(pool, { input: prompt, used: new Set() }));
    for (const tool of expected) {
      assert.ok(sel.includes(tool), `"${tool}" must surface for "${prompt}" without any prompt injection`);
    }
  }
});

test('PPT layout prompts surface the MCP-injected render tool', () => {
  // render_inspect ships through the hub's injected tool cache, not the
  // worker registries, so the real pool is ALL_TOOL_DEFS + the hub's defs.
  // `applyRouting` on the raw def mirrors service.ts's routing pass over the
  // merged pool: the PPT keywords must carry the tool without prompt injection.
  const renderDef = applyRouting([def('render_inspect')])[0];
  const cases = [
    '帮我美化这个 PPT 的排版',
    '完善一页 PPT 内容呈现与排版',
    '检查这个 pptx 幻灯片的排版溢出',
  ];
  for (const prompt of cases) {
    const pool = [renderDef, ...deadFiller(20)];
    const sel = names(selectTools(pool, { input: prompt, used: new Set() }));
    assert.ok(sel.includes('render_inspect'), `"render_inspect" must surface for "${prompt}"`);
  }
});

// ---------------------------------------------------------------------------
// Parity with the core's own essentialTools allowlist
// ---------------------------------------------------------------------------

test('desktop ESSENTIAL_TOOLS covers every name in the core essentialTools list', () => {
  // The selector's floor is ESSENTIAL_TOOLS. If the core adds a tool to its own
  // bypass list and the desktop does not mirror it, that tool becomes hideable.
  // This test is the guard against that drifting apart silently.
  const coreAgent = readFileSync(
    join(__dirname, '..', 'node_modules', 'nexus-coder', 'dist', 'src', 'agent.js'),
    'utf8',
  );
  const block = coreAgent.match(/const essentialTools = new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(block, 'could not locate the core essentialTools set — did the core change shape?');
  const coreNames = [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(coreNames.length > 10, `parsed only ${coreNames.length} core essential tools`);
  const missing = coreNames.filter((n) => !ESSENTIAL_TOOLS.has(n));
  assert.deepEqual(
    missing,
    [],
    `core essentialTools not mirrored in ESSENTIAL_TOOLS (they would become hideable): ${missing.join(', ')}`,
  );
});

// ---------------------------------------------------------------------------
// Coverage of the core's own builtins
// ---------------------------------------------------------------------------

const CORE_SRC = join(__dirname, '..', 'node_modules', 'nexus-coder', 'dist', 'src');
const { BUILTIN_TOOLS } = await import(pathToFileURL(join(CORE_SRC, 'mcp', 'builtin-tools.js')));

/**
 * Core builtins we deliberately leave unrouted.
 *
 * `add_inline_eval_whitelist` is an unattended-mode security escape hatch: it
 * widens what may run without a permission prompt. Keeping it out of every
 * route table is the safer default, so it must be named here rather than left to
 * chance.
 */
const UNROUTED_BY_DESIGN = new Map([
  ['add_inline_eval_whitelist', 'security escape hatch — must not be reachable by prompt wording'],
]);

test('every core builtin is pinned, routed, or explicitly unrouted by design', () => {
  // The failure this guards: a core-owned tool ships with an English-only
  // description, is absent from ESSENTIAL_TOOLS, and has no routing entry — so a
  // Chinese prompt scores it 0 and the model is never offered it. `acp_route` hit
  // exactly that and named-agent delegation became silently unusable.
  //
  // Requiring an explicit decision per tool means a new core builtin cannot slip
  // through unrouted: this test goes red and the author must pin it, route it, or
  // justify leaving it dark.
  const unrouted = BUILTIN_TOOLS.filter((t) => {
    if (ESSENTIAL_TOOLS.has(t.name)) return false;
    if (TOOL_ROUTING[t.name]?.keywords?.length) return false;
    return !UNROUTED_BY_DESIGN.has(t.name);
  }).map((t) => t.name);

  assert.deepEqual(
    unrouted,
    [],
    `core builtins with no keywords and not pinned — invisible on a CJK prompt: ${unrouted.join(', ')}. ` +
      `Add keywords to DESKTOP_ROUTING in src/tools/routing.ts, pin it in ESSENTIAL_TOOLS, ` +
      `or add it to UNROUTED_BY_DESIGN with a reason.`,
  );
});

test('UNROUTED_BY_DESIGN only names tools that exist', () => {
  // A stale entry would make the coverage test above pass for a tool that no
  // longer ships, so the exclusion list has to be pruned alongside the core.
  const known = new Set(BUILTIN_TOOLS.map((t) => t.name));
  const stale = [...UNROUTED_BY_DESIGN.keys()].filter((n) => !known.has(n));
  assert.deepEqual(stale, [], `UNROUTED_BY_DESIGN names tools the core no longer ships: ${stale.join(', ')}`);
});

test('acp_route is routed so named-agent delegation survives a Chinese prompt', () => {
  const route = TOOL_ROUTING.acp_route;
  assert.ok(route, 'acp_route needs a routing entry');
  assert.equal(route.group, 'acp');
  assert.ok(route.keywords.some((k) => /[一-鿿]/.test(k)), 'needs CJK trigger words');
  assert.ok(route.keywords.includes('claude'), 'needs the agent names users actually type');
});

test('a Chinese delegation request surfaces acp_route from a realistic pool', () => {
  // Regression test for the reported bug, end to end through the real selector.
  // The pool is shaped like the live one (core builtins + desktop defs + MCP
  // stand-ins) so this exercises ranking, not just the declaration.
  //
  // Deliberately no "unrouted variant must be dropped" precondition: weak bigram
  // similarity against the English description can keep a zero-keyword tool alive
  // by luck of the pool shape, so that assertion measured the fixture rather than
  // the behaviour. What must hold deterministically is that a delegation request
  // carrying an agent name routes on the keyword and survives selection.
  // The live pool is routed: AgentService builds candidates with applyRouting
  // before selecting (src/agent/service.ts). Without it, core builtins carry no
  // keywords and survive only by luck of bigram similarity — this fixture would
  // measure the un-routed pool rather than the behaviour users get.
  const mcpStand = Array.from({ length: 20 }, (_, i) => def(`pyright_${i}`, {
    server: 'mcp:pyright',
    group: 'meta',
    keywords: ['python', '类型', '诊断'],
  }));
  const pool = applyRouting([...BUILTIN_TOOLS, ...ALL_TOOL_DEFS, ...mcpStand]);
  assert.ok(pool.length > 40, `pool must be realistically large, got ${pool.length}`);

  for (const input of ['委派给claude', '派发任务到指定的agent', '把这个架构分析交给 claude 去做']) {
    const out = selectTools(pool, { input, used: new Set(), respectNarrowing: false });
    assert.ok(
      out.some((t) => t.name === 'acp_route'),
      `acp_route must survive a Chinese delegation request: "${input}"`,
    );
  }
});

test('a non-delegation prompt does not drag acp_route in', () => {
  // Keywords must not turn the tool into a permanent resident — that would spend
  // tokens on every round and invite misroutes.
  const mcpStand = Array.from({ length: 20 }, (_, i) => def(`pyright_${i}`, {
    server: 'mcp:pyright',
    group: 'meta',
    keywords: ['python', '类型', '诊断'],
  }));
  const pool = applyRouting([...BUILTIN_TOOLS, ...ALL_TOOL_DEFS, ...mcpStand]);
  const out = selectTools(pool, { input: 'git 提交一下', used: new Set(), respectNarrowing: false });
  assert.equal(out.some((t) => t.name === 'acp_route'), false);
});

// ---------------------------------------------------------------------------
// Browser-panel tools: hub-injected, so they need their own routing coverage
// ---------------------------------------------------------------------------

const BROWSER_TOOL_NAMES = [
  'browser_tabs',
  'browser_open',
  'browser_inspect',
  'browser_click',
  'browser_hover',
  'browser_scroll',
  'browser_screenshot',
];

test('every browser-panel tool is pinned or routed', () => {
  // The browser tools are injected by the desktop mcp-hub, so the core
  // BUILTIN_TOOLS coverage test above does not see them. An entry missing from
  // the routing table ships with an English-only description, scores 0 against a
  // CJK prompt, and silently vanishes from every Chinese session — exactly what
  // happened to browser_screenshot, which left sessions hand-rolling CDP scripts
  // for "screenshot the frontend". The list mirrors BROWSER_TOOLS in
  // src/main/browser-tools.ts; prune it when the family changes.
  const unrouted = BROWSER_TOOL_NAMES.filter((n) => {
    if (ESSENTIAL_TOOLS.has(n)) return false;
    if (TOOL_ROUTING[n]?.keywords?.length) return false;
    return true;
  });
  assert.deepEqual(
    unrouted,
    [],
    `browser tools with no keywords and not pinned — invisible on a CJK prompt: ${unrouted.join(', ')}. ` +
      'Add a routing entry in src/tools/routing.ts.',
  );
});

test('a Chinese "screenshot the page" request surfaces browser_screenshot', () => {
  // Regression, end to end through the real selector, shaped like the live pool
  // (core builtins + desktop defs + hub stand-ins). The browser stand-ins carry
  // only names: the routing table supplies the keywords, which is exactly what
  // the live selector keys off for hub-injected tools.
  const mcpStand = Array.from({ length: 20 }, (_, i) => def(`pyright_${i}`, {
    server: 'mcp:pyright',
    group: 'meta',
    keywords: ['python', '类型', '诊断'],
  }));
  const browserStand = BROWSER_TOOL_NAMES.map((n) => def(n, { server: 'mcp:browser' }));
  const pool = applyRouting([...BUILTIN_TOOLS, ...ALL_TOOL_DEFS, ...browserStand, ...mcpStand]);

  for (const input of [
    '你不是可以用自动化截图么，拉起后端在前端直接截图就可以啊',
    '把看板页面截个图',
    '给这个网页截屏存下来',
  ]) {
    const out = selectTools(pool, { input, used: new Set(), respectNarrowing: false });
    assert.ok(
      out.some((t) => t.name === 'browser_screenshot'),
      `browser_screenshot must surface on a Chinese capture request: "${input}"`,
    );
  }
});

// ---------------------------------------------------------------------------
// urlshot (headless multi-state URL capture): a hub-injected family of its own
// ---------------------------------------------------------------------------

const URLSHOT_TOOL_NAMES = ['url_screenshots'];

test('every urlshot tool is pinned or routed', () => {
  // url_screenshots ships under its own 'urlshot' server via the desktop mcp-hub,
  // so it is in neither BUILTIN_TOOLS nor BROWSER_TOOL_NAMES — the same incident
  // as browser_screenshot: an unrouted hub-injected tool has an English-only
  // description, scores 0 against a CJK prompt, and "screenshot every tab/theme
  // of the running dashboard" has no tool to land on, which is exactly why the
  // res-dash_v2 session hand-rolled CDP. Prune when the family changes.
  const unrouted = URLSHOT_TOOL_NAMES.filter((n) => {
    if (ESSENTIAL_TOOLS.has(n)) return false;
    if (TOOL_ROUTING[n]?.keywords?.length) return false;
    return true;
  });
  assert.deepEqual(
    unrouted,
    [],
    `urlshot tools with no keywords and not pinned — invisible on a CJK prompt: ${unrouted.join(', ')}. ` +
      'Add a routing entry in src/tools/routing.ts.',
  );
});

test('a Chinese "screenshot every tab/theme of a running dashboard" request surfaces url_screenshots', () => {
  // End to end through the real selector, with the browser stand-ins present so
  // the two capture families compete: the multi-state/localhost intent must land
  // on url_screenshots, not just any screenshot tool.
  const mcpStand = Array.from({ length: 20 }, (_, i) => def(`pyright_${i}`, {
    server: 'mcp:pyright',
    group: 'meta',
    keywords: ['python', '类型', '诊断'],
  }));
  const browserStand = BROWSER_TOOL_NAMES.map((n) => def(n, { server: 'mcp:browser' }));
  const urlshotStand = URLSHOT_TOOL_NAMES.map((n) => def(n, { server: 'mcp:urlshot' }));
  const pool = applyRouting([...BUILTIN_TOOLS, ...ALL_TOOL_DEFS, ...browserStand, ...urlshotStand, ...mcpStand]);

  for (const input of [
    '给 localhost:8300 的仪表盘每个 tab、每个主题各截一张图',
    '用无头浏览器批量截图这个本地开发服务的所有标签页',
    'headless screenshot every tab of the dashboard at http://127.0.0.1:5173',
  ]) {
    const out = selectTools(pool, { input, used: new Set(), respectNarrowing: false });
    assert.ok(
      out.some((t) => t.name === 'url_screenshots'),
      `url_screenshots must surface on a multi-state capture request: "${input}"`,
    );
  }
});

// ---------------------------------------------------------------------------
// Agent-layer merge: core-only defs must reach the candidate pool
// ---------------------------------------------------------------------------

test('agent-layer core tools merge into the pool so their pins stop being no-ops', () => {
  // The real bug: generate_video / media_task / remember (and ~18 peers) exist
  // only in the core's own getToolsForContext — `agent.mcp.getAllTools()` never
  // carries them. The desktop pool therefore never contained them, so their
  // ESSENTIAL_TOOLS pins were name-only no-ops: the model was never offered
  // video generation even though the core can dispatch it.
  const pool = [def('read_text_file'), def('query')];
  const coreTools = [
    def('read_text_file'), // already in the pool
    def('generate_video'), // agent-layer, must be added
    def('media_task'),
    def('remember'),
  ];
  const merged = mergeCoreAgentTools(pool, coreTools);
  const n = names(merged);
  assert.ok(n.includes('generate_video'), 'generate_video must reach the candidate pool');
  assert.ok(n.includes('media_task'), 'media_task must reach the candidate pool');
  assert.ok(n.includes('remember'), 'remember must reach the candidate pool');
  assert.equal(n.filter((x) => x === 'read_text_file').length, 1, 'no duplicate schema ships');
});

test('a merged core def never overrides the desktop def on a name clash', () => {
  // Desktop defs carry routing metadata and may shadow an MCP server; the core's
  // copy has neither. Keeping the pool def is what preserves INTERNAL_TOOLS
  // shadowing and the server-qualified MCP aliases.
  const desktop = def('read_text_file', { keywords: ['file', '文件'] });
  const core = def('read_text_file', { description: 'core english-only copy' });
  const merged = mergeCoreAgentTools([desktop], [core]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0], desktop, 'the desktop def must win');
});

test('merging respects the skills progressive-disclosure hidden set', () => {
  const merged = mergeCoreAgentTools(
    [def('read_text_file')],
    [def('email-worker'), def('generate_video')],
    new Set(['email-worker']),
  );
  const n = names(merged);
  assert.ok(n.includes('generate_video'));
  assert.ok(!n.includes('email-worker'), 'flat skill tools stay hidden behind skills_index/search/load');
});

test('merged agent-layer tools survive selection on an unrelated prompt', () => {
  const pool = [def('read_text_file'), ...deadFiller(30)];
  const merged = mergeCoreAgentTools(pool, [def('generate_video'), def('remember')]);
  const out = names(selectTools(merged, { input: '完全不相关的提示', used: new Set() }));
  assert.ok(out.includes('generate_video'), 'an ESSENTIAL-pinned agent-layer tool must survive');
  assert.ok(out.includes('remember'));
});

// ---------------------------------------------------------------------------
// MAX_KEPT: the pinned floor must not starve the matched tail
// ---------------------------------------------------------------------------

test('a pinned floor above MAX_KEPT still leaves room for keyword-matched tools', () => {
  // Regression: the tail budget used to be `MAX_KEPT - kept.length`. Once the
  // agent-layer merge pushed the pinned floor past 48, that budget went
  // negative and zeroed the tail — silently dropping sheet.read / postgres__query
  // on exactly the prompts their keywords matched.
  const pinned = [...ESSENTIAL_TOOLS].map((n) => def(n));
  assert.ok(pinned.length > 48, `fixture needs a pinned floor above MAX_KEPT, got ${pinned.length}`);
  const matched = [
    def('sheet_reader_x', { keywords: ['销售额'] }),
    def('db_query_x', { keywords: ['销售额'] }),
  ];
  const out = names(
    selectTools([...pinned, ...matched, ...deadFiller(40)], {
      input: '分析一下 data.csv 的销售额',
      used: new Set(),
    }),
  );
  assert.ok(out.includes('sheet_reader_x'), 'keyword-matched non-pinned tool must not be starved');
  assert.ok(out.includes('db_query_x'), 'keyword-matched non-pinned tool must not be starved');
});

test('the cap still trims the tail when the pinned floor is small', () => {
  // MAX_TAIL is a floor on the *budget*, not a replacement for the cap: with a
  // small pinned set the tail is still bounded by MAX_KEPT - kept.length.
  const pinned = [def('read_text_file'), def('file_write')];
  const matched = filler(60, '销售额'); // every filler matches
  const out = selectTools([...pinned, ...matched], { input: '销售额', used: new Set() });
  assert.equal(out.length, 48, 'total must not exceed MAX_KEPT while pins are under it');
});

// ---------------------------------------------------------------------------
// Routing: agent-layer media tools resolve from Chinese refresh_tools intents
// ---------------------------------------------------------------------------

test('a Chinese widening intent resolves to the agent-layer media tools', () => {
  // resolveRefreshIntents (src/agent/service.ts) matches an intent against
  // candidate names or their author keywords — never descriptions. Without
  // AGENT_LAYER_ROUTING entries "生成视频" could not resolve to generate_video
  // and the widening request was a silent no-op.
  const pool = applyRouting([
    def('generate_image'),
    def('generate_video'),
    def('media_task'),
    def('read_text_file'),
  ]);
  for (const [intent, expected] of [
    ['生成视频', 'generate_video'],
    ['帮我画一张图片', 'generate_image'],
  ]) {
    const matched = pool.filter((t) => (t.keywords ?? []).some((k) => intent.includes(k)));
    assert.ok(
      matched.some((t) => t.name === expected),
      `"${intent}" must resolve to ${expected} via routing keywords`,
    );
  }
});

// ---------------------------------------------------------------------------
// B-2: on a pure "read this log file" prompt, bg_job used to outrank the reader
// that actually opens the file (bg_job owns 日志/log as status keywords).
// read_text_file now carries file/log keywords AND a dedicated read-intent
// weight; a job-status prompt must still keep bg_job first.
// ---------------------------------------------------------------------------
test('B-2 log-read prompt ranks read_text_file above bg_job', () => {
  const candidates = applyRouting([def('bg_job', { group: 'exec' }), def('read_text_file')]);
  const out = selectTools(candidates, {
    input: '读取 D:\\tmp\\build.log 最后 20 行，日志太大了，只看日志末尾',
    used: new Set(),
  });
  const n = names(out);
  const reader = n.indexOf('read_text_file');
  const job = n.indexOf('bg_job');
  assert.ok(reader !== -1 && job !== -1, `both tools must survive: ${n.join(', ')}`);
  assert.ok(reader < job, `read_text_file should lead on a read prompt: ${n.join(', ')}`);
});

test('B-2 a job-status prompt still ranks bg_job first', () => {
  const candidates = applyRouting([def('bg_job', { group: 'exec' }), def('read_text_file')]);
  const out = selectTools(candidates, {
    input: '后台任务完成了吗？还在跑还是要 kill 掉',
    used: new Set(),
  });
  assert.equal(names(out)[0], 'bg_job');
});

// ---------------------------------------------------------------------------
// Office authoring intent (A + B): a doc/word/report authoring prompt must
// surface the office write+read family instead of the model falling back to
// pandoc / hand-rolled scripts.
//
//   A (routing.ts): the CJK "doc文档" / "写入doc" / "md转doc" shapes now hit
//      docx.write / docx.read keywords, so the keyword channel is no longer
//      structurally blind to them.
//   B (tool-relevance.ts + service.ts): hasDocAuthoringIntent → force-pin the
//      office families (OFFICE_AUTHORING_PINS) so they survive the MAX_KEPT
//      cap on interactive rounds (AUTOMATION_OFFICE_PINS only covers headless).
// ---------------------------------------------------------------------------
const { OFFICE_AUTHORING_PINS, hasDocAuthoringIntent } = await import(
  pathToFileURL(join(dist, 'tools', 'tool-relevance.js'))
);

test('doc-authoring intent detector fires on authoring phrasings, not bare nouns', () => {
  for (const p of [
    '帮我测试doc文档编写生成能力',
    '验证读取md+写入doc',
    '帮我写一份季度总结报告',
    '把这个 md 转 word 发我',
  ]) {
    assert.ok(hasDocAuthoringIntent(p), `must fire: "${p}"`);
  }
  for (const p of ['看看这个文档的代码实现', '帮我修一下登录 bug', 'git 提交一下']) {
    assert.ok(!hasDocAuthoringIntent(p), `must NOT fire: "${p}"`);
  }
  // Code/meta-documentation markers: the office writer is irrelevant here —
  // pinning it would only evict a keyword-matched tool on a loaded round.
  for (const p of [
    '写文档注释补充 readme',
    '更新一下 README 和 changelog',
    '给这个函数加注释',
    '补一段 jsdoc 文档字符串',
  ]) {
    assert.ok(!hasDocAuthoringIntent(p), `negative marker must suppress the pin: "${p}"`);
  }
});

test('OFFICE_AUTHORING_PINS covers the office write + read families', () => {
  for (const n of ['docx.write', 'pptx.write', 'pdf.write', 'docx.read', 'office.read']) {
    assert.ok(OFFICE_AUTHORING_PINS.has(n), `missing pin: ${n}`);
  }
});

test('A: docx.write routing keywords widened for the incident CJK shapes', () => {
  const w = TOOL_ROUTING['docx.write'].keywords;
  for (const kw of ['doc文档', '写doc', '写入doc', '生成doc', '转docx', 'md转doc', 'md转word', 'markdown转', '出报告']) {
    assert.ok(w.includes(kw), `docx.write should route on "${kw}"`);
  }
  const r = TOOL_ROUTING['docx.read'].keywords;
  for (const kw of ['读doc', '读取doc', '读取md', '读md', '提取文档', '解析文档', '解析md']) {
    assert.ok(r.includes(kw), `docx.read should route on "${kw}"`);
  }
});

test('B: a doc-authoring prompt pins docx.write through a crowded pool (cap-safe)', () => {
  // Mirror service.ts: an interactive round with authoring intent force-pins the
  // office families, so even a MAX_KEPT-crowded pool keeps the writer.
  const mcpStand = Array.from({ length: 30 }, (_, i) =>
    def(`pyright_${i}`, { server: 'mcp:pyright', group: 'meta', keywords: ['python', '类型', '诊断'] }),
  );
  const pool = applyRouting([...BUILTIN_TOOLS, ...ALL_TOOL_DEFS, ...mcpStand]);
  const prompt = '帮我测试doc文档编写生成能力，就拿刚生成的md文件做素材就行';
  const force = hasDocAuthoringIntent(prompt) ? new Set(OFFICE_AUTHORING_PINS) : new Set();
  assert.ok(force.has('docx.write'), 'intent must resolve to the office write pin');
  const out = selectTools(pool, { input: prompt, used: new Set(), force });
  assert.ok(
    out.some((t) => t.name === 'docx.write'),
    'docx.write must survive a crowded pool when the authoring intent force-pins it',
  );
});

test('a non-doc prompt does not drag docx.write in (regression guard)', () => {
  const mcpStand = Array.from({ length: 30 }, (_, i) =>
    def(`pyright_${i}`, { server: 'mcp:pyright', group: 'meta', keywords: ['python', '类型', '诊断'] }),
  );
  const pool = applyRouting([...BUILTIN_TOOLS, ...ALL_TOOL_DEFS, ...mcpStand]);
  const out = selectTools(pool, { input: 'git 提交一下', used: new Set() });
  assert.equal(out.some((t) => t.name === 'docx.write'), false);
});
