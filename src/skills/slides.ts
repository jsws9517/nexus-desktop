/**
 * `slides.write` — generates an HTML slide deck from structured slide
 * definitions, in two output modes:
 *
 *   single-file: one self-contained .html (no external CSS/JS; images inlined
 *                as data URLs or referenced as local file paths);
 *   multi-file : .html + a sibling .css linked relatively — the offscreen
 *                renderer resolves the link through file: subresources, so a
 *                deck with a separate stylesheet renders for real.
 *
 * The output is immediately compatible with `render_inspect`
 * (`kind: 'slide'`, `pageSelector: '[data-role="slide"]'`,
 * `focus: 'section[data-index=N]'` to drill into one slide) for
 * deterministic visual QA.
 *
 * PPT dual-track:
 *   1. HTML deck → `render_inspect` → fix findings → clean verdict
 *   2. `pptx.write` → native PptxGenJS package → real .pptx file
 *
 * Zero new npm dependencies; the skill writes plain .html/.css files.
 */

import { mkdirSync, writeFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { authorizePath, revalidateSymlinkGuard } from 'nexus-coder/dist/src/desktop-api.js';
import type { ToolDef, ToolResult, ToolContext } from '../tools/types.js';
import { toArtifactContent, type Artifact } from '../shared/artifact.js';

// ── types ───────────────────────────────────────────────────────────────────

interface SlideDef {
  /** Slide title (rendered as h1[data-role="title"]). Omitted on blank layout. */
  title?: string;
  /** Bullet list items. */
  bullets?: string[];
  /** Speaker notes (not rendered in the deck; stored in data-notes attr). */
  notes?: string;
  /**
   * Image path (absolute local path or data URL). Rendered as
   * `<img data-role="image">`. Position: 'left' | 'right' | 'center' (default).
   */
  image?: {
    path: string;
    position?: 'left' | 'right' | 'center';
  };
  /** Two-column layout: text on the left, image on the right. */
  layout?: 'title' | 'content' | 'two-column' | 'blank';
  /** Inline background color (CSS value). */
  background?: string;
}

interface ResolvedTheme {
  primary: string;
  background: string;
  fontFamily: string;
}

interface SlidesWriteInput {
  /** Absolute output .html path. */
  path: string;
  /** Deck title (first slide uses layout 'title'). */
  title?: string;
  /** Slide definitions. */
  slides: SlideDef[];
  /** Optional theme override. */
  theme?: {
    primary?: string;
    background?: string;
    fontFamily?: string;
  };
  /**
   * External stylesheet (the multi-file mode): written NEXT TO the deck as
   * `<stem>.css` (or `fileName`) and linked with a relative `<link>`. The
   * offscreen renderer resolves it through file: subresources, so a deck is
   * a real two-file project, not one inlined blob. When present, the theme
   * (font/background) moves into the CSS file; only the structural deck
   * rules stay inline.
   */
  css?: {
    /** The CSS text to write. */
    text: string;
    /** File name next to the deck (default `<stem>.css`). */
    fileName?: string;
  };
  /** Viewport width (CSS px). Default 960. */
  width?: number;
  /** Viewport height (CSS px). Default 540. */
  height?: number;
  /** Resolved css file name (dispatcher-computed; pure builder reads it). */
  cssFileName?: string;
}

// ── HTML generation (pure string build) ────────────────────────────────────

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function slideHtml(s: SlideDef, idx: number, theme: ResolvedTheme): string {
  const layout = s.layout ?? 'content';
  const bg = s.background ?? theme.background;
  const parts: string[] = [];
  parts.push(
    `<section data-role="slide" data-index="${idx}"` +
      (s.notes ? ` data-notes="${esc(s.notes)}"` : '') +
      // `display`/`position` are owned by the structural stylesheet: an inline
      // `display:flex` would override `[data-role="slide"] { display:none }`
      // and stack every slide down the page instead of showing one at a time.
      ` style="width:100%;height:100%;flex-direction:column;padding:48px 56px;background:${bg};color:#1a1a2e;">`,
  );
  if (layout !== 'blank' && s.title) {
    parts.push(`<h1 data-role="title" style="font-size:28px;font-weight:700;margin:0 0 16px;color:${theme.primary};">${esc(s.title)}</h1>`);
  }
  if (layout === 'two-column' && s.bullets?.length && s.image) {
    const colStyle = 'flex:1;display:flex;flex-direction:column;gap:8px;';
    parts.push(`<div style="display:flex;gap:24px;flex:1;">`);
    parts.push(`<div data-role="content" style="${colStyle}"><ul style="list-style:disc;padding-left:20px;margin:0;display:flex;flex-direction:column;gap:6px;">`);
    for (const b of s.bullets) parts.push(`<li style="font-size:16px;line-height:1.4;">${esc(b)}</li>`);
    parts.push(`</ul></div>`);
    parts.push(`<div data-role="image" style="${colStyle};align-items:center;justify-content:center;"><img src="${esc(s.image.path)}" alt="" style="max-width:100%;max-height:100%;object-fit:contain;" /></div>`);
    parts.push(`</div>`);
  } else {
    if (s.bullets?.length) {
      parts.push(`<div data-role="content" style="flex:1;overflow:auto;"><ul style="list-style:disc;padding-left:20px;margin:0;display:flex;flex-direction:column;gap:8px;">`);
      for (const b of s.bullets) parts.push(`<li style="font-size:18px;line-height:1.5;">${esc(b)}</li>`);
      parts.push(`</ul></div>`);
    }
    if (s.image) {
      const pos = s.image.position ?? 'center';
      parts.push(
        `<div data-role="image" style="position:absolute;${
          pos === 'right'
            ? 'right:48px;top:80px;max-width:320px;max-height:360px;'
            : pos === 'left'
              ? 'left:48px;top:80px;max-width:320px;max-height:360px;'
              : 'left:50%;top:50%;transform:translate(-50%,-50%);max-width:280px;max-height:280px;'
        }"><img src="${esc(s.image.path)}" alt="" style="max-width:100%;max-height:100%;object-fit:contain;" /></div>`,
      );
    }
  }
  parts.push('</section>');
  return parts.join('\n');
}

/**
 * Build the full standalone HTML deck. Pure string — no I/O, testable.
 *
 * When `input.css` is present the deck is multi-file: the CSS text is NOT
 * inlined; instead a relative `<link>` points at `input.cssFileName` (the
 * dispatcher writes that file next to the deck). The offscreen renderer
 * resolves the link through file: subresources. Only the structural deck
 * rules stay inline in that mode — the theme (font/background) belongs to
 * the external sheet.
 */
export function buildSlidesHtml(input: SlidesWriteInput): string {
  const width = input.width ?? 960;
  const height = input.height ?? 540;
  // `||` (not `??`): a caller may pass empty strings for "unspecified" fields.
  const theme: ResolvedTheme = {
    primary: input.theme?.primary || '#2563eb',
    background: input.theme?.background || '#ffffff',
    fontFamily: input.theme?.fontFamily || "'Segoe UI', system-ui, -apple-system, sans-serif",
  };
  // First slide is the title slide when no explicit title layout is given.
  const all: SlideDef[] = input.slides;
  const slides = all.map((s, i) => slideHtml(s, i, theme));
  const deckTitle = input.title ?? all[0]?.title ?? 'Untitled Deck';
  const cssHref = input.css?.fileName || input.cssFileName || 'deck.css';
  const hasCss = Boolean(input.css);
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    `<meta charset="utf-8" />`,
    `<title>${esc(deckTitle)}</title>`,
    hasCss
      ? `<link rel="stylesheet" href="${esc(cssHref)}" />`
      : '',
    `<style>`,
    `  * { box-sizing: border-box; margin: 0; }`,
    `  body {`,
    `    width: ${width}px; height: ${height}px;`,
    `    overflow: hidden;`,
    // Structural deck rules always stay inline (slide positioning/visibility).
    // In the multi-file mode the theme comes from the linked sheet instead.
    ...(hasCss ? [] : [
      `    font-family: ${theme.fontFamily};`,
      `    background: ${theme.background};`,
    ]),
    `  }`,
    // The deck box is the containing block for the absolutely positioned
    // slides, so each slide covers the fixed canvas regardless of its offset
    // in the DOM (absolute slides still paint above earlier siblings).
    `  .slides { position: relative; width: 100%; height: 100%; }`,
    `  [data-role="slide"] { position: absolute; inset: 0; display: none; }`,
    // Each slide is positioned absolutely; only the first is shown by default.
    `  [data-role="slide"][data-active="true"], [data-role="slide"]:first-child { display: flex; }`,
    `</style>`,
    '</head>',
    '<body>',
    `<div class="slides" data-role="slides" style="width:${width}px;height:${height}px;">`,
    ...slides,
    '</div>',
    '</body>',
    '</html>',
  ].filter((l) => l !== '').join('\n');
}

/** The css file name for a deck written to `htmlPath` (pure; testable). */
export function cssFileNameFor(htmlPath: string, override?: string): string {
  if (override && override.trim()) return override.trim();
  const base = htmlPath.split(/[\\/]/).pop() ?? 'deck.html';
  const stem = base.replace(/\.(html?|xhtml)$/i, '');
  return `${stem || 'deck'}.css`;
}

// ── path guard ──────────────────────────────────────────────────────────────

async function guardOutputPath(raw: string): Promise<string | null> {
  const p = isAbsolute(raw) ? raw : resolve(process.cwd(), raw);
  const authorized = await authorizePath(p);
  if (!authorized) return null;
  if (!revalidateSymlinkGuard(p)) return null;
  return p;
}

// ── tool def ────────────────────────────────────────────────────────────────

const SLIDES_WRITE_SCHEMA = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'Absolute output .html path (the deck file to write).',
    },
    title: {
      type: 'string',
      description: 'Deck title. Used for the <title> tag and the first-slide title when omitted.',
    },
    slides: {
      type: 'array',
      description: 'Slide definitions. First slide defaults to layout "title".',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          bullets: { type: 'array', items: { type: 'string' } },
          notes: { type: 'string', description: 'Speaker notes (data attribute only, not rendered).' },
          image: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Image file path or data URL.' },
              position: { type: 'string', enum: ['left', 'right', 'center'] },
            },
            required: ['path'],
          },
          layout: { type: 'string', enum: ['title', 'content', 'two-column', 'blank'] },
          background: { type: 'string', description: 'Inline CSS background color for this slide.' },
        },
      },
      minItems: 1,
    },
    theme: {
      type: 'object',
      properties: {
        primary: { type: 'string', description: 'Primary accent color (CSS value). Default #2563eb.' },
        background: { type: 'string', description: 'Slide background. Default #ffffff.' },
        fontFamily: { type: 'string' },
      },
    },
    css: {
      type: 'object',
      description:
        'Multi-file mode: an external stylesheet written next to the deck and linked ' +
        'relatively (the offscreen renderer resolves it via file:). When set, the theme ' +
        '(font/background) must live in this sheet; only structural deck rules stay inline.',
      properties: {
        text: { type: 'string', description: 'The CSS text to write.' },
        fileName: { type: 'string', description: 'File name next to the deck (default `<stem>.css`).' },
      },
      required: ['text'],
    },
    width: { type: 'number', description: 'Viewport width in CSS px (default 960).' },
    height: { type: 'number', description: 'Viewport height in CSS px (default 540).' },
  },
  required: ['path', 'slides'],
} as const;

export const SLIDES_TOOL_DEFS: ToolDef[] = [
  {
    name: 'slides.write',
    description:
      'Write an HTML slide deck. Single-file mode: self-contained .html (no external deps). ' +
      'Multi-file mode: pass `css` and the deck becomes `<stem>.html` + `<stem>.css` linked ' +
      'relatively, rendered through file: subresources. ' +
      'Each slide is a <section data-role="slide"> with title/bullets/image. ' +
      'The output is immediately QA-able with render_inspect (kind="slide" measures ' +
      'every slide; focus="section[data-index=N]" to drill into one slide) ' +
      'and exportable via pptx.write for PPTX. ' +
      'Use for presenting data, building pitch decks, or producing presentation deliverables. ' +
      'Returns a ppt artifact with the written file paths in refs — preview the deck in the ' +
      'inline card, run visual QA, then call pptx.write for the native PPTX file.',
    inputSchema: SLIDES_WRITE_SCHEMA,
    server: 'slides',
    group: 'data',
    keywords: ['幻灯片', 'PPT', '演示文稿', 'slide', 'deck', 'presentation', 'pptx', 'slides'],
  },
];

export const SLIDES_TOOLS: Set<string> = new Set(SLIDES_TOOL_DEFS.map((d) => d.name));

// ── dispatch ────────────────────────────────────────────────────────────────

export async function callSlidesTool(
  name: string,
  args: unknown,
  _ctx?: ToolContext,
): Promise<ToolResult> {
  if (name !== 'slides.write') {
    return { content: `Unknown slides tool: ${name}`, isError: true };
  }

  const a = (args ?? {}) as Record<string, unknown>;
  const rawPath = typeof a.path === 'string' ? a.path.trim() : '';
  if (!rawPath) {
    return artifactError('slides.write', 'No output path provided.');
  }
  const p = await guardOutputPath(rawPath).catch(() => null);
  if (!p) {
    return artifactError('slides.write', `Access denied: ${rawPath}`);
  }

  // First slide defaults to the title layout; later slides to content.
  const slides = (Array.isArray(a.slides)
    ? (a.slides as unknown[])
    : []
  )
    .map((s, i): SlideDef | null => {
      if (typeof s !== 'object' || s === null) return null;
      const o = s as Record<string, unknown>;
      const img = o.image && typeof o.image === 'object' ? (o.image as Record<string, unknown>) : undefined;
      const imgPos = String(img?.position ?? 'center');
      return {
        title: typeof o.title === 'string' ? o.title : undefined,
        bullets: Array.isArray(o.bullets) ? o.bullets.filter((b): b is string => typeof b === 'string') : undefined,
        notes: typeof o.notes === 'string' ? o.notes : undefined,
        image:
          img && typeof img.path === 'string' && img.path
            ? {
                path: img.path,
                position: (['left', 'right', 'center'].includes(imgPos)
                  ? imgPos
                  : 'center') as 'left' | 'right' | 'center',
              }
            : undefined,
        layout: (o.layout
          ? (['title', 'content', 'two-column', 'blank'].includes(String(o.layout))
            ? String(o.layout)
            : 'content')
          : i === 0
            ? 'title'
            : 'content') as 'title' | 'content' | 'two-column' | 'blank',
        background: typeof o.background === 'string' ? o.background : undefined,
      };
    })
    .filter((s): s is SlideDef => s !== null);
  if (slides.length === 0) {
    return artifactError('slides.write', 'At least one slide is required.');
  }

  try {
    const cssSrc = a.css && typeof a.css === 'object' ? (a.css as Record<string, unknown>) : undefined;
    const cssText =
      cssSrc && typeof cssSrc.text === 'string' && cssSrc.text ? cssSrc.text : undefined;
    // The css file lives next to the deck (same authorized directory).
    const cssFileName =
      cssText !== undefined
        ? cssFileNameFor(
            p,
            typeof cssSrc?.fileName === 'string' ? cssSrc.fileName : undefined,
          )
        : undefined;
    const input: SlidesWriteInput = {
      path: p,
      title: typeof a.title === 'string' ? a.title : undefined,
      slides,
      theme:
        a.theme && typeof a.theme === 'object'
          ? (() => {
              const t = a.theme as Record<string, unknown>;
              return {
                primary: typeof t.primary === 'string' && t.primary ? t.primary : undefined,
                background: typeof t.background === 'string' && t.background ? t.background : undefined,
                fontFamily: typeof t.fontFamily === 'string' && t.fontFamily ? t.fontFamily : undefined,
              };
            })()
          : undefined,
      css: cssText !== undefined ? { text: cssText, fileName: cssFileName } : undefined,
      cssFileName,
      width: typeof a.width === 'number' ? a.width : undefined,
      height: typeof a.height === 'number' ? a.height : undefined,
    };
    const html = buildSlidesHtml(input);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, html, 'utf-8');
    const size = statSync(p).size;
    // Multi-file mode: write the linked sheet next to the deck.
    const cssPath =
      cssText !== undefined && cssFileName ? join(dirname(p), cssFileName) : undefined;
    if (cssPath && cssText !== undefined) {
      writeFileSync(cssPath, cssText, 'utf-8');
    }
    const multiFile = cssPath !== undefined;
    const artifact: Artifact = {
      id: `slides-${randomUUID().slice(0, 8)}`,
      type: 'ppt',
      title: `Slides · ${slides.length} slide(s)${multiFile ? ' · multi-file' : ''}`,
      version: 1,
      status: 'done',
      meta: { sessionId: '', skill: 'slides.write', origin: 'main' },
      body: {
        path: p,
        slideCount: slides.length,
        width: input.width ?? 960,
        height: input.height ?? 540,
        size,
        multiFile,
        ...(cssPath ? { cssPath } : {}),
        qaHint:
          'QA before export: render_inspect({ source:"file", path:<this file>, kind:"slide" }) ' +
          'measures every slide (pageSelector defaults to [data-role=slide]); add ' +
          'focus:"section[data-index=N]" — drill into ' +
          'one slide, fix blocking findings, then call ' +
          'pptx.write with the same slides (title/bullets/notes) for the native PPTX file.' +
          (multiFile
            ? ' The linked CSS resolves via file: — keep the .css next to the .html.'
            : ''),
      },
      refs: [
        { kind: 'file', path: p },
        ...(cssPath ? [{ kind: 'file' as const, path: cssPath }] : []),
      ],
    };
    return { content: toArtifactContent(artifact) };
  } catch (e) {
    return artifactError('slides.write', e instanceof Error ? e.message : String(e));
  }
}

function artifactError(skill: string, message: string): ToolResult {
  const artifact: Artifact = {
    id: `slides-err-${randomUUID().slice(0, 8)}`,
    type: 'ppt',
    title: 'Slides write failed',
    version: 1,
    status: 'error',
    meta: { sessionId: '', skill, origin: 'main' },
    body: { error: message },
    error: message,
  };
  return { content: toArtifactContent(artifact), isError: true };
}
