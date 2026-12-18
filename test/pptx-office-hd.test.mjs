/**
 * PPTX high-fidelity preview — the two opt-in render paths behind the
 * hand-parsed slide model:
 *   - A: the pptx2html library HTML/CSS fields the main process attaches to
 *     PptxDoc (slideHtml/slideCss/slideHtmlW/H), plus the graceful-fallback
 *     behavior when the library bails on a part it cannot parse.
 *   - D: the Office "HD" provider (src/main/office-pdf) — provider detection,
 *     the pure COM-export PowerShell builder, and the export-failure contract.
 *
 * Runs under `node --test` against dist/ (after `npm run build`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import JSZip from 'jszip';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

const { parsePptx } = await import(pathToFileURL(join(dist, 'main', 'preview-docs.js')));
const {
  buildComExportScript,
  detectOfficeHd,
  exportPptxToPdf,
} = await import(pathToFileURL(join(dist, 'main', 'office-pdf.js')));

// ── fixture: minimal pptx (mirrors scripts/make-test-pptx.mjs) ─────────────

const SLIDE1_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
<p:cSld>
<p:spTree>
<p:sp>
<p:txBody><a:p><a:r><a:rPr lang="zh-CN" sz="4000" b="1"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:rPr><a:t>Office 导出测试</a:t></a:r></a:p></p:txBody>
<p:spPr><a:xfrm><a:off x="457200" y="274638"/><a:ext cx="4572000" cy="1371672"/></a:xfrm><a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom></p:spPr>
</p:sp>
</p:spTree>
</p:cSld>
</p:sld>`;

const PRESENTATION_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
<p:sldSz cx="9144000" cy="6858000"/>
<p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
</p:presentation>`;

function minimalPptx({ withPresentation = true } = {}) {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
${withPresentation ? '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' : ''}
<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>`,
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`,
  );
  if (withPresentation) {
    zip.file(
      'ppt/_rels/presentation.xml.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`,
    );
    zip.file('ppt/presentation.xml', PRESENTATION_XML);
  }
  zip.file('ppt/slides/slide1.xml', SLIDE1_XML);
  return zip;
}

// ── A: pptx2html library fields ────────────────────────────────────────────

test('parsePptx: attaches pptx2html library fields (slideHtml/slideCss/dimensions)', async () => {
  const buf = await minimalPptx().generateAsync({ type: 'nodebuffer' });
  const doc = await parsePptx(buf, 'hd.pptx');
  assert.equal(doc.slides.length, 1);
  assert.ok(doc.slideHtml, 'slideHtml should be present for a well-formed minimal deck');
  assert.equal(doc.slideHtml.length, 1);
  assert.match(doc.slideHtml[0], /pp-slide/);
  assert.ok(doc.slideCss && doc.slideCss.includes('pp-slide'), 'shared library CSS attached');
  // 9144000 × 6858000 EMU at 96 dpi → 960 × 720 px box.
  assert.equal(doc.slideHtmlW, 960);
  assert.equal(doc.slideHtmlH, 720);
});

test('parsePptx: library bail → hand-parsed model intact, lib fields absent', async () => {
  // No ppt/presentation.xml: the hand parser defaults the slide size and
  // still walks the slide text; the library cannot build a presentation and
  // the attach step must degrade to "no lib fields".
  const buf = await minimalPptx({ withPresentation: false }).generateAsync({ type: 'nodebuffer' });
  const doc = await parsePptx(buf, 'no-pres.pptx');
  assert.equal(doc.slides.length, 1);
  assert.equal(doc.slides[0].title, 'Office 导出测试');
  assert.equal(doc.slideHtml, undefined);
  assert.equal(doc.slideCss, undefined);
});

test('parsePptx: { skipLibHtml: true } omits the lib pass (render_inspect QA path)', async () => {
  const buf = await minimalPptx().generateAsync({ type: 'nodebuffer' });
  const skipped = await parsePptx(buf, 'qa.pptx', { skipLibHtml: true });
  assert.equal(skipped.slideHtml, undefined, 'lib HTML must not be attached when skipped');
  assert.equal(skipped.slideCss, undefined);
  // The hand-parsed model is complete and identical to the default path.
  const defaultDoc = await parsePptx(buf, 'qa.pptx');
  assert.equal(JSON.stringify(skipped.slides), JSON.stringify(defaultDoc.slides));
  assert.equal(skipped.sizeW, defaultDoc.sizeW);
  assert.equal(skipped.sizeH, defaultDoc.sizeH);
});

// ── D: office-pdf provider module ──────────────────────────────────────────

test('office-pdf: buildComExportScript emits provider-specific COM commands', () => {
  const ppt = buildComExportScript('C:\\in\\a.pptx', 'C:\\out\\a.pdf', 'powerpoint');
  assert.match(ppt, /PowerPoint\.Application/);
  assert.match(ppt, /SaveAs\(\$dst, 32\)/);
  // Headless + read-only open: WithWindow=$false, Untitled=$false, ReadOnly=$true.
  assert.match(ppt, /Presentations\.Open\(\$src, \$false, \$false, \$true\)/);
  assert.match(ppt, /"C:\\\\in\\\\a\.pptx"/); // JSON-stringified paths (literal backslashes doubled)
  const wps = buildComExportScript('c.pptx', 'c.pdf', 'wps');
  assert.match(wps, /Kwpp\.Application/);
  assert.doesNotMatch(wps, /PowerPoint\.Application/);
});

test('office-pdf: exportPptxToPdf fails cleanly for a missing source', async () => {
  const res = await exportPptxToPdf(`${join(__dirname, 'does-not-exist')}/a.pptx`, 'powerpoint');
  assert.equal(res.ok, false);
  assert.equal(res.error, 'source not found');
});

test('office-pdf: detectOfficeHd returns a provider record or undefined (never throws)', async () => {
  const info = await detectOfficeHd();
  assert.ok(
    info === undefined || (typeof info === 'object' &&
      (info.provider === 'powerpoint' || info.provider === 'wps') &&
      typeof info.label === 'string' && info.label.length > 0),
  );
});
