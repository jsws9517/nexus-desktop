/** Dump the pptx2html base CSS + a sample slide to inspect scoping/CSP needs. */
import JSZip from 'jszip';
import { writeFileSync, mkdirSync } from 'node:fs';
import { loadPresentation, renderSlides } from 'pptx2html';

const outDir = process.env.TMP ? `${process.env.TMP}\\nexus-office-test` : 'tmp/office-test';
mkdirSync(outDir, { recursive: true });

const zip = new JSZip();
zip.file(
  '[Content_Types].xml',
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>`,
);
zip.file(
  '_rels/.rels',
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`,
);
zip.file(
  'ppt/_rels/presentation.xml.rels',
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`,
);
zip.file(
  'ppt/presentation.xml',
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
<p:sldSz cx="9144000" cy="6858000"/>
<p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
</p:presentation>`,
);
zip.file(
  'ppt/slides/slide1.xml',
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
<p:cSld><p:spTree><p:sp>
<p:txBody><a:p><a:r><a:rPr lang="zh-CN" sz="4000" b="1"/><a:t>测试</a:t></a:r></a:p></p:txBody>
<p:spPr><a:xfrm><a:off x="457200" y="274638"/><a:ext cx="4572000" cy="1371672"/></a:xfrm></p:spPr>
</p:sp></p:spTree></p:cSld>
</p:sld>`,
);
const buf = await zip.generateAsync({ type: 'nodebuffer' });
writeFileSync(`${outDir}\\dump.pptx`, buf);

const pres = loadPresentation(buf, { strict: false });
const { slides, css } = renderSlides(pres, {});
console.log('=== BASE CSS ===');
console.log(css);
console.log('=== SLIDE 0 (first 500) ===');
console.log(slides[0].slice(0, 500));
