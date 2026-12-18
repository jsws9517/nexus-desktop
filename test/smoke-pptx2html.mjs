/**
 * Smoke test: run g21589 pptx2html (loadPresentation + renderSlides) on a
 * small JSZip-built pptx and inspect the output shape + slide HTML.
 */
import JSZip from 'jszip';

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYAABAAEAAR6p4VcAAAAZdEVYdFNvZnR3YXJlAEdlYXRpbWczLjQuM//aw4kAAAAJcEhZcwAAAEsAAABLABOQk2QAAAAHdElNRQfkHhEcOQYB5XnLAAAAF0lEQVQI12NgAAAAigAAAxkYh3QAAAAASUVORK5CYII=',
  'base64',
);

const zip = new JSZip();
zip.file(
  '[Content_Types].xml',
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Default Extension="png" ContentType="image/png"/>
<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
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
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>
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
  'ppt/theme/theme1.xml',
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
<a:themeElements>
<a:clrScheme name="Office">
<a:dk1><a:srgbClr val="000000"/></a:dk1>
<a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
<a:accent1><a:srgbClr val="1F497D"/></a:accent1>
<a:accent2><a:srgbClr val="ED7D31"/></a:accent2>
<a:dk2><a:srgbClr val="444444"/></a:dk2>
<a:lt2><a:srgbClr val="DDDDDD"/></a:lt2>
</a:clrScheme>
</a:themeElements>
</a:theme>`,
);
zip.file(
  'ppt/slides/slide1.xml',
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
<p:cSld>
<p:spTree>
<p:sp>
<p:txBody><a:p><a:r><a:rPr lang="zh-CN" sz="4000" b="1"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:rPr><a:t>标题 A</a:t></a:r></a:p><a:p><a:r><a:rPr lang="zh-CN" sz="1800"/><a:t>正文一行</a:t></a:r></a:p></p:txBody>
<p:spPr><a:xfrm><a:off x="457200" y="274638"/><a:ext cx="4572000" cy="1371672"/></a:xfrm><a:solidFill><a:srgbClr val="1F497D"/></a:solidFill><a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom></p:spPr>
</p:sp>
</p:spTree>
</p:cSld>
</p:sld>`,
);
const buf = await zip.generateAsync({ type: 'nodebuffer' });
console.log('fixture bytes:', buf.length);

const { loadPresentation, renderSlides } = await import('pptx2html');
const pres = loadPresentation(buf, { strict: false });
console.log('width px:', pres.width, 'height px:', pres.height, 'slides:', pres.slides.length);
const { slides, css, data } = renderSlides(pres, {});
console.log('css bytes:', css.length, 'slide html bytes:', slides[0].length);
console.log('--- slide html head ---');
console.log(slides[0].slice(0, 1200));
console.log('--- data ---');
console.log(JSON.stringify(data).slice(0, 300));
console.log('diagnostics:', pres.diagnostics?.list?.() ?? 'n/a');
