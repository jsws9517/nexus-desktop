import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ExcelJS from 'exceljs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

// Isolate the path-authorizer's persisted grant file so tests never read the
// developer's real ~/.nexus/path-auth.json (same trick as security-tools).
const tmp = mkdtempSync(join(tmpdir(), 'nexus-skills-'));
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
process.env.LLMA_DATA_DIR = tmp;

const { callSheetTool, SHEET_TOOLS, callChartTool, CHART_TOOLS } = await import(
  pathToFileURL(join(dist, 'tools', 'index.js'))
);
const { parseArtifactContent } = await import(pathToFileURL(join(dist, 'shared', 'artifact.js')));

// Force every out-of-sandbox path prompt to deny, so tests are deterministic
// under `node --test` (which gives the child no console to answer prompts on).
const { setPermissionPrompter } = await import(
  pathToFileURL(join(__dirname, '..', 'node_modules', 'nexus-coder', 'dist', 'src', 'security', 'path-authorizer.js')),
);
setPermissionPrompter(() => 'n');

const workDir = join(process.cwd(), '.sec-sheet');
mkdirSync(workDir, { recursive: true });

const csvPath = join(workDir, 'sales.csv');
writeFileSync(csvPath, 'month,amount\nJan,120\nFeb,260\nMar,90\n', 'utf8');

const xlsxPath = join(workDir, 'scores.xlsx');
{
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Data');
  ws.addRow(['name', 'score']);
  ws.addRow(['alice', 90]);
  ws.addRow(['bob', 80]);
  ws.addRow(['carol', 95]);
  await wb.xlsx.writeFile(xlsxPath);
}

const ctx = { getConfig: () => ({}), requestWriteApproval: async () => true };

after(() => {
  rmSync(workDir, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

test('sheet tools are registered', () => {
  assert.ok(SHEET_TOOLS.has('sheet.read'));
  assert.ok(SHEET_TOOLS.has('sheet.analyze'));
  assert.ok(SHEET_TOOLS.has('sheet.write'));
  assert.ok(CHART_TOOLS.has('bi.chart'));
});

test('sheet.read parses a CSV file into a sheet artifact', async () => {
  const res = await callSheetTool('sheet.read', { path: csvPath }, ctx);
  assert.ok(!res.isError, res.content);
  const art = parseArtifactContent(res.content);
  assert.equal(art?.type, 'sheet');
  assert.deepEqual(art?.body.columns, ['month', 'amount']);
  assert.equal(art?.body.rowCount, 3);
  assert.deepEqual(art?.body.rows, [['Jan', 120], ['Feb', 260], ['Mar', 90]]);
});

test('sheet.read parses an XLSX workbook (first sheet)', async () => {
  const res = await callSheetTool('sheet.read', { path: xlsxPath }, ctx);
  assert.ok(!res.isError, res.content);
  const art = parseArtifactContent(res.content);
  assert.deepEqual(art?.body.columns, ['name', 'score']);
  assert.equal(art?.body.rowCount, 3);
});

test('sheet.read denies a path outside allowed roots', async () => {
  const res = await callSheetTool('sheet.read', { path: join(tmpdir(), 'nexus-outside.csv') }, ctx);
  assert.ok(res.isError, 'expected denial');
});

test('sheet.analyze profiles numeric columns deterministically', async () => {
  const res = await callSheetTool(
    'sheet.analyze',
    {
      data: {
        columns: ['month', 'amount'],
        rows: [['Jan', 120], ['Feb', 260], ['Mar', 90]],
      },
    },
    ctx,
  );
  assert.ok(!res.isError, res.content);
  const art = parseArtifactContent(res.content);
  const amount = art?.body.analysis.find((c) => c.name === 'amount');
  assert.equal(amount.type, 'number');
  assert.equal(amount.min, 90);
  assert.equal(amount.max, 260);
  assert.equal(amount.sum, 470);
  assert.equal(amount.avg, 470 / 3);
  const month = art?.body.analysis.find((c) => c.name === 'month');
  assert.equal(month.type, 'string');
  assert.equal(month.unique, 3);
});

test('unknown skill names error out', async () => {
  const res = await callSheetTool('nope', {}, ctx);
  assert.ok(res.isError);
});

test('bi.chart compiles a convenience-form spec into a chart artifact', async () => {
  const res = await callChartTool(
    'bi.chart',
    {
      data: { columns: ['month', 'amount'], rows: [['Jan', 120], ['Feb', 260]] },
      mark: 'bar',
      x: 'month',
      y: 'amount',
      title: 'Sales',
    },
    ctx,
  );
  assert.ok(!res.isError, res.content);
  const art = parseArtifactContent(res.content);
  assert.equal(art?.type, 'chart');
  assert.equal(art?.body.mark, 'bar');
  assert.equal(art?.body.spec?.marks?.[0]?.type, 'rect');
  assert.equal(art?.body.columns.length, 2);
});

test('bi.chart rejects untracked encoding channels', async () => {
  const res = await callChartTool(
    'bi.chart',
    {
      data: { columns: ['a'], rows: [[1]] },
      encoding: { gradient: { field: 'a', type: 'quantitative' } },
    },
    ctx,
  );
  assert.ok(res.isError, 'expected rejection');
  assert.ok(String(res.content).includes('untracked'), res.content);
});

test('bi.chart rejects unknown field types', async () => {
  const res = await callChartTool(
    'bi.chart',
    {
      data: { columns: ['a'], rows: [[1]] },
      mark: 'bar',
      x: 'a',
      y: 'a',
      encoding: { x: { field: 'a', type: 'quantitative' }, y: { field: 'a', type: 'mystical' } },
    },
    ctx,
  );
  assert.ok(res.isError, 'expected rejection');
});

test('bi.chart validates the final spec with vega-lite compile', async () => {
  const res = await callChartTool(
    'bi.chart',
    { data: { columns: ['a'], rows: [[1, 2, 3]] }, mark: 'line', x: 'a', y: 'a' },
    ctx,
  );
  assert.ok(!res.isError, res.content);
  const art = parseArtifactContent(res.content);
  assert.equal(art?.body.spec?.marks?.[0]?.type, 'line');
});

// ── T7 sheet.write ────────────────────────────────────────────────────────────

test('T7: sheet.write writes an .xlsx file to an authorized path', async () => {
  const outPath = join(workDir, 't7-written.xlsx');
  const res = await callSheetTool(
    'sheet.write',
    {
      path: outPath,
      data: {
        columns: ['name', 'score'],
        rows: [['alice', 90], ['bob', 80]],
      },
      sheet: 'T7Sheet',
    },
    ctx,
  );
  assert.ok(!res.isError, res.content);
  const art = parseArtifactContent(res.content);
  assert.equal(art?.type, 'sheet');
  assert.equal(art?.body.outputPath, outPath);
  assert.equal(art?.body.sheetName, 'T7Sheet');
  assert.equal(art?.body.rowCount, 2);
  // Verify the file actually exists
  const { existsSync } = await import('node:fs');
  assert.ok(existsSync(outPath), 'xlsx file must exist on disk');
  // Clean up
  const { rmSync } = await import('node:fs');
  rmSync(outPath, { force: true });
});

test('T7: sheet.write rejects without data', async () => {
  const res = await callSheetTool('sheet.write', { path: join(workDir, 'x.xlsx') }, ctx);
  assert.ok(res.isError, 'must fail when data is missing');
});

test('T7: sheet.write refuses to overwrite an existing file without overwrite=true', async () => {
  const outPath = join(workDir, 'no-overwrite.xlsx');
  const { writeFileSync: wf } = await import('node:fs');
  wf(outPath, 'existing', 'utf-8');
  const res = await callSheetTool(
    'sheet.write',
    {
      path: outPath,
      data: { columns: ['a'], rows: [[1]] },
    },
    ctx,
  );
  assert.ok(res.isError, 'must fail when file exists and overwrite is not set');
  assert.ok(String(res.content).includes('already exists'), res.content);
  const { rmSync } = await import('node:fs');
  rmSync(outPath, { force: true });
});

test('T7: office-write tools return needs_package when package is not installed', async () => {
  const { callOfficeWriteTool } = await import(
    pathToFileURL(join(dist, 'skills', 'office-write.js'))
  );
  for (const tool of ['docx.write', 'pptx.write', 'pdf.write']) {
    const res = await callOfficeWriteTool(tool, { path: join(workDir, 'out') });
    assert.ok(res.isError, `${tool} must error when package is missing`);
    const parsed = JSON.parse(res.content);
    assert.equal(parsed.code, 'needs_package', `${tool}: expected needs_package code`);
    assert.equal(parsed.install, 'office-write');
  }
});

// ── T8 slides.write (HTML deck, render-inspectable, pptx dual-track) ─────

const { callSlidesTool, SLIDES_TOOLS, buildSlidesHtml, cssFileNameFor } = await import(
  pathToFileURL(join(dist, 'skills', 'slides.js'))
);

test('T8: slides.write is registered as a skill tool', () => {
  assert.ok(SLIDES_TOOLS.has('slides.write'));
});

test('T8: buildSlidesHtml emits a self-contained, render-inspectable deck', () => {
  const html = buildSlidesHtml({
    path: 'unused.html',
    title: 'Q3 Report',
    slides: [
      { title: 'Q3 Report', bullets: ['Growth'] },
      {
        title: 'Sales',
        bullets: ['Jan <b>120</b>', 'Feb &amp; more'],
        layout: 'content',
        notes: 'speaker says this',
      },
      { layout: 'blank' },
    ],
  });
  // Deterministic structure render_inspect(kind='slide') expects.
  assert.equal((html.match(/<section data-role="slide"/g) ?? []).length, 3);
  assert.match(html, /data-role="slides"/);
  // Visibility/positioning belong to the structural rules: an inline
  // `display:flex` on each slide would defeat `[data-role="slide"] { display:none }`
  // and stack every slide down the page (only slide 1 would ever be a "page").
  const sectionTags = html.match(/<section data-role="slide"[^>]*>/g) ?? [];
  assert.equal(sectionTags.length, 3);
  for (const tag of sectionTags) assert.doesNotMatch(tag, /display\s*:/);
  for (const tag of sectionTags) assert.doesNotMatch(tag, /position\s*:/);
  assert.match(html, /\.slides \{ position: relative;/);
  // Default viewport: 960x540 fixed canvas.
  assert.match(html, /width:\s*960px;\s*height:\s*540px/);
  // First slide is the title layout (h1[data-role=title]).
  assert.match(html, /<h1 data-role="title"[^>]*>Q3 Report<\/h1>/);
  // HTML escaping: bullet markup must not inject DOM.
  assert.match(html, /Jan &lt;b&gt;120&lt;\/b&gt;/);
  assert.match(html, /Feb &amp;amp; more/);
  // Speaker notes ride in a data attribute only.
  assert.match(html, /data-notes="speaker says this"/);
  // No external resources — fully self-contained.
  assert.doesNotMatch(html, /<link|<script src|url\(\s*["']?https?:/i);
  // Theme defaults are materialized, never empty.
  assert.match(html, /background:#2563eb|color:#2563eb/);
});

test('T8: custom viewport and partial theme never emit empty CSS values', () => {
  const html = buildSlidesHtml({
    path: 'unused.html',
    slides: [{ title: 'S', layout: 'content' }],
    theme: { primary: '#ff0000' }, // background/fontFamily intentionally omitted
    width: 800,
    height: 450,
  });
  assert.match(html, /width:\s*800px;\s*height:\s*450px/);
  assert.match(html, /color:#ff0000/);
  // Omitted theme fields fall back to defaults — no `background:;`-style
  // empty declarations (colon + optional spaces straight into a terminator).
  assert.doesNotMatch(html, /:\s*;|:\s*$/, 'no empty CSS values');
});

test('T8: slides.write writes a deck to an authorized path', async () => {
  const outPath = join(workDir, 't8-deck.html');
  const res = await callSlidesTool(
    'slides.write',
    {
      path: outPath,
      title: 'T8 Deck',
      slides: [
        { title: 'T8 Deck' },
        { title: 'Data', bullets: ['a', 'b'], layout: 'two-column' },
      ],
    },
    ctx,
  );
  assert.ok(!res.isError, res.content);
  const art = parseArtifactContent(res.content);
  assert.equal(art?.type, 'ppt');
  assert.equal(art?.body.slideCount, 2);
  assert.equal(art?.body.path, outPath);
  assert.deepEqual(art?.refs, [{ kind: 'file', path: outPath }]);
  const { existsSync: ex, readFileSync: rf, rmSync: rm } = await import('node:fs');
  assert.ok(ex(outPath), 'deck file must exist on disk');
  const html = rf(outPath, 'utf-8');
  assert.match(html, /<title>T8 Deck<\/title>/);
  // The QA hint tells the model how to close the loop deterministically.
  assert.match(String(art?.body.qaHint), /render_inspect/);
  assert.match(String(art?.body.qaHint), /slide/);
  rm(outPath, { force: true });
});

test('T8: slides.write rejects an empty slide list', async () => {
  const res = await callSlidesTool('slides.write', { path: join(workDir, 'x.html'), slides: [] }, ctx);
  assert.ok(res.isError, 'must fail without slides');
  const art = parseArtifactContent(res.content);
  assert.equal(art?.status, 'error');
  assert.match(String(art?.error ?? art?.body.error), /at least one slide/i);
});

test('T8: cssFileNameFor derives the sibling sheet name', () => {
  assert.equal(cssFileNameFor('C:/decks/q3-report.html'), 'q3-report.css');
  assert.equal(cssFileNameFor('/tmp/deck/index.htm'), 'index.css');
  assert.equal(cssFileNameFor('a.xhtml', 'theme.css'), 'theme.css');
});

test('T8: multi-file mode links an external stylesheet, dropping the inline theme', () => {
  const html = buildSlidesHtml({
    path: 'unused.html',
    slides: [{ title: 'S', layout: 'content' }],
    css: { text: 'body { background: #111; }', fileName: 'theme.css' },
    cssFileName: 'theme.css',
  });
  assert.match(html, /<link rel="stylesheet" href="theme.css" \/>/);
  // The theme moved to the sheet: no inline font-family/background on body…
  assert.doesNotMatch(html, /font-family:\s*'Segoe UI'/);
  // …but the structural deck rules stay inline (slide positioning/visibility).
  assert.match(html, /\[data-role="slide"\] \{ position: absolute/);
  assert.match(html, /\[data-role="slide"\]:first-child \{ display: flex/);
});

test('T8: slides.write multi-file mode writes .html + .css as sibling files', async () => {
  const outPath = join(workDir, 't8-multi-deck.html');
  const res = await callSlidesTool(
    'slides.write',
    {
      path: outPath,
      title: 'Multi',
      slides: [{ title: 'Multi' }, { title: 'Two', layout: 'content' }],
      css: { text: 'h1[data-role="title"] { color: #0f0 !important; }' },
    },
    ctx,
  );
  assert.ok(!res.isError, res.content);
  const art = parseArtifactContent(res.content);
  const cssPath = art?.body.cssPath;
  assert.ok(cssPath && cssPath.endsWith('.css'), 'cssPath reported in body');
  assert.equal(art?.body.multiFile, true);
  assert.deepEqual(art?.refs, [
    { kind: 'file', path: outPath },
    { kind: 'file', path: cssPath },
  ]);
  const { existsSync: ex, readFileSync: rf, rmSync: rm } = await import('node:fs');
  assert.ok(ex(outPath) && ex(cssPath), 'both files on disk');
  const html = rf(outPath, 'utf-8');
  // The link is RELATIVE — the offscreen renderer resolves it via file:.
  assert.match(html, /<link rel="stylesheet" href="t8-multi-deck\.css" \/>/);
  assert.match(rf(cssPath, 'utf-8'), /h1\[data-role="title"\]/);
  rm(outPath, { force: true });
  rm(cssPath, { force: true });
});

test('T8: slides.write unknown tool name errors', async () => {
  const res = await callSlidesTool('slides.read', {}, ctx);
  assert.ok(res.isError);
});