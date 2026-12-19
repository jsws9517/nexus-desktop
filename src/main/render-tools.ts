/**
 * In-process `render` MCP server — the model-facing surface of the perception
 * core.
 *
 * Tools:
 *   render_inspect  — render an HTML file (or inline html) in the offscreen
 *                     measurement window, run the deterministic design lint,
 *                     capture a PNG, and return the verdict + ahash + counts.
 *   render_compare  — inspect two renders and diff them: capture similarity
 *                     (aHash distance) + findings that appear on one side only.
 *
 * Both are read-only by construction (the window renders; nothing is written
 * except the capture PNG and temp copies), so the desktop seeds them into the
 * permission allowlist for unattended runs (src/main/render-permission-seed.ts)
 * and routes them readOnly in src/tools/routing.ts.
 *
 * The model only ever sees the compact summary (counts + top findings + hash +
 * screenshot path), never the full element snapshot — that stays on the main
 * process side where the visual acceptance gate consumes it.
 */

import {
  renderService,
  type CompareDiff,
  type RenderCompareResult,
  type RenderInspectResult,
  type RenderInspectSpec,
} from './render-service.js';
import {
  type RenderCompareView,
  type RenderInspectView,
  renderCompareContent,
  renderInspectContent,
  targetLabelOf,
} from '../shared/render-artifact.js';

export type RenderToolResult = { content: string; isError: boolean };

export const RENDER_TOOLS = new Set(['render_inspect', 'render_compare']);

export interface RenderToolDef {
  name: string;
  description: string;
  inputSchema: unknown;
  server: string;
}

const PACK_ENUM = ['page', 'slide', 'chart', 'docx', 'pdf'];
const KIND_ENUM = [...PACK_ENUM, 'pptx'];

export const RENDER_TOOL_DEFS: RenderToolDef[] = [
  {
    name: 'render_inspect',
    description:
      'Visually QA a rendered surface: HTML pages, slide decks, .pptx presentations, charts, ' +
      '.docx documents, docx previews, and .pdf files (via the pdf-qa native package: the pdfjs text ' +
      'layer, no pixels). ' +
      'Renders it in an isolated offscreen window (except .pdf), runs the deterministic design-lint ' +
      'rule pack (overflow / contrast / tiny font / failed media / out-of-bounds / empty pages), ' +
      'captures a PNG screenshot, and returns a structured render artifact whose body holds ' +
      'ok/blocking/summary (error + warning counts with the top findings) / screenshotPath / ' +
      'ahash / fonts (injected @font-face families) / a repair hint. ' +
      'Use it to check layout (溢出/截断), readability (对比度/字号), and visual acceptance ' +
      '(visual acceptance) of generated HTML/decks. source=file accepts .html/.htm/.xhtml, .docx, AND .pptx ' +
      '(inside an allowed root): a .docx is measured through its paged .docx__page preview ' +
      '(sectPr page box + margins, explicit page breaks honored, docx rule pack by default); a .pptx ' +
      'is measured through its paged .pptx__slide preview (OOXML shape geometry, slide rule pack ' +
      'by default), so beautification/typography fixes in an existing deck can be visually accepted. ' +
      'source=html takes the markup inline. capture defaults to true (screenshotPath in the result). ' +
      'fonts: pass absolute paths to woff2/ttf/otf files to inject as @font-face rules, ensuring ' +
      'deterministic text layout regardless of installed system fonts. ' +
      'focus: drill into one element subtree (a single slide of a deck) instead of the whole ' +
      'document — the interactive half of perception: re-lint one slide after fixing it, ' +
      'without re-capturing every page. Hidden targets (a deck slide past the first is ' +
      'display:none) are revealed for the measurement and capture, then restored. ' +
      'With pageSelector (or kind="slide") every page is measured individually, so a broken ' +
      'slide anywhere in the deck blocks acceptance — not just the visible first one. ' +
      '.pdf files are measured from their pdfjs text layer through the pdf-qa native package ' +
      '(no offscreen window, no pixels): a missing or disabled package returns errorCode ' +
      "'needs_package' / 'disabled' with an actionable install/enable hint (Settings → Native " +
      'Packages → PDF QA) instead of pretending a visual check ran.',
    inputSchema: {
      type: 'object',
      properties: {
        source: {
          type: 'string',
          enum: ['file', 'html'],
          description: "'file' renders a local .html/.htm, .docx, .pptx, or .pdf path; 'html' renders an inline markup string.",
        },
        path: {
          type: 'string',
          description:
            'Absolute .html/.htm/.xhtml, .docx, .pptx, or .pdf file path (required when source=file). ' +
            '.docx is measured through its paged preview (docx pack, sectPr page box). ' +
            '.pptx is measured through its paged .pptx__slide preview (slide pack, OOXML shape geometry). ' +
            '.pdf is measured from its pdfjs text layer (pdf pack) when the pdf-qa package is installed.',
        },
        html: { type: 'string', description: 'Inline HTML markup (required when source=html).' },
        kind: {
          type: 'string',
          enum: KIND_ENUM,
          description:
            'Content kind that picks the default rule pack and viewport (slide/pptx → the deck canvas; ' +
            'docx → the .docx sectPr page box, A4 for inline HTML). `pptx` files default to this kind.',
        },
        pack: { type: 'string', enum: PACK_ENUM, description: 'Explicit rule pack override, wins over kind.' },
        width: { type: 'number', description: 'Measurement viewport width in CSS px (defaults per kind).' },
        height: { type: 'number', description: 'Measurement viewport height in CSS px (defaults per kind).' },
        pageSelector: {
          type: 'string',
          description:
            'Per-page element selector (docx-preview pages, e.g. .docx__page; deck slides, ' +
            'e.g. [data-role=slide]). Hidden pages are revealed one at a time for measurement. ' +
            'Defaults to [data-role=slide] when kind="slide".',
        },
        maxElements: { type: 'number', description: 'Element cap per page (default 300).' },
        capture: { type: 'boolean', description: 'Write the PNG capture to disk and compute its aHash (default true).' },
        settleMs: { type: 'number', description: 'Extra settle time for chart rAFs after load (default 400).' },
        fonts: {
          type: 'array',
          items: { type: 'string' },
          description: 'Absolute paths to font files (woff2/ttf/otf). Injected as @font-face rules so measurement is deterministic regardless of installed system fonts.',
        },
        focus: {
          type: 'string',
          description: 'Interactive drill-down: a CSS selector restricting the measurement to one element subtree (e.g. "section[data-index=3]" for the third slide of a deck). Replaces pageSelector; a no-match focus falls back to the full document. Use it to inspect a single slide of a large deck without re-capturing all pages.',
        },
      },
      required: ['source'],
    },
    server: 'render',
  },
  {
    name: 'render_compare',
    description:
      'Compare two renders (visual regression / 前后对比): runs render_inspect on each side, ' +
      'then reports capture similarity (aHash distance, "similar" when <= 8 of 64 cells differ) ' +
      'and the lint findings that exist on only one side. Use after an auto-fix loop to prove ' +
      'the layout actually changed as intended and did not drift.',
    inputSchema: {
      type: 'object',
      properties: {
        a: { $ref: '#/$defs/spec', description: 'First render spec (the "before" side).' },
        b: { $ref: '#/$defs/spec', description: 'Second render spec (the "after" side).' },
        similarMaxDistance: {
          type: 'number',
          description: 'aHash Hamming-distance threshold for "same render" (default 8).',
        },
      },
      required: ['a', 'b'],
      $defs: {
        spec: {
          type: 'object',
          properties: {
            source: { type: 'string', enum: ['file', 'html'] },
            path: { type: 'string' },
            html: { type: 'string' },
            kind: { type: 'string', enum: PACK_ENUM },
            width: { type: 'number' },
            height: { type: 'number' },
            focus: { type: 'string', description: 'Drill into one element subtree on this side.' },
          },
          required: ['source'],
        },
      },
    },
    server: 'render',
  },
];

// ── arg → spec coercion ────────────────────────────────────────────────────

function specFromArgs(a: Record<string, unknown>): RenderInspectSpec {
  const source = a.source;
  if (source !== 'file' && source !== 'html') {
    throw new Error('source must be "file" or "html"');
  }
  const base: RenderInspectSpec = {
    target:
      source === 'html'
        ? { source: 'html', html: typeof a.html === 'string' ? a.html : '' }
        : { source: 'file', path: typeof a.path === 'string' ? a.path : '' },
    kind: typeof a.kind === 'string' ? a.kind : undefined,
    pack: typeof a.pack === 'string' ? a.pack : undefined,
    width: typeof a.width === 'number' ? a.width : undefined,
    height: typeof a.height === 'number' ? a.height : undefined,
    pageSelector: typeof a.pageSelector === 'string' ? a.pageSelector : undefined,
    maxElements: typeof a.maxElements === 'number' ? a.maxElements : undefined,
    capture: typeof a.capture === 'boolean' ? a.capture : undefined,
    settleMs: typeof a.settleMs === 'number' ? a.settleMs : undefined,
    fonts: Array.isArray(a.fonts)
      ? a.fonts.filter((v): v is string => typeof v === 'string' && v.length > 0)
      : undefined,
    focusSelector: typeof a.focus === 'string' && a.focus ? a.focus : undefined,
  };
  if (base.target.source === 'file' && !base.target.path) {
    throw new Error('source=file requires a non-empty path');
  }
  if (base.target.source === 'html' && !base.target.html) {
    throw new Error('source=html requires a non-empty html string');
  }
  return base;
}

function compareSide(v: unknown, side: 'a' | 'b'): Record<string, unknown> {
  if (typeof v !== 'object' || v === null) throw new Error(`${side}: expected an object spec`);
  const o = v as Record<string, unknown>;
  if (typeof o.source !== 'string' || (o.source !== 'file' && o.source !== 'html')) {
    throw new Error(`${side}: source must be "file" or "html"`);
  }
  return o;
}

// ── model-facing result shaping ────────────────────────────────────────────
// These build the compact view (counts + top findings + hash + hint) that
// rides inside the `render` Artifact envelope's `body`. The full element
// snapshot never crosses to the model — it stays on the main-process side
// where the visual acceptance gate consumes it.

function inspectForModel(r: RenderInspectResult, spec?: RenderInspectSpec): RenderInspectView {
  const out: RenderInspectView = {
    ok: r.ok,
    durationMs: r.durationMs,
  };
  if (!r.ok) {
    out.error = r.error;
    if (r.errorCode) out.errorCode = r.errorCode;
    return out;
  }
  out.blocking = r.blocking ?? false;
  out.summary = r.summary as RenderInspectView['summary'];
  out.pages = r.pages ?? (r.snapshot ? r.snapshot.pages.length : undefined);
  if (r.screenshotPath) out.screenshotPath = r.screenshotPath;
  if (r.ahash) out.ahash = r.ahash;
  if (spec?.fonts?.length) {
    out.fonts = spec.fonts.map((p) =>
      p.split(/[\\/]/).pop()?.replace(/\.(woff2?|ttf|otf|eot)$/i, '') ?? p,
    );
  }
  if (spec?.focusSelector) out.focus = spec.focusSelector;
  return out;
}

function compareForModel(
  r: RenderCompareResult,
  specA?: RenderInspectSpec,
  specB?: RenderInspectSpec,
): RenderCompareView {
  const out: RenderCompareView = { ok: r.ok, durationMs: r.durationMs };
  if (!r.ok) {
    out.error = r.error;
    out.a = r.a ? inspectForModel(r.a, specA) : undefined;
    out.b = r.b ? inspectForModel(r.b, specB) : undefined;
    return out;
  }
  out.a = r.a ? inspectForModel(r.a, specA) : undefined;
  out.b = r.b ? inspectForModel(r.b, specB) : undefined;
  out.similar = r.similar;
  out.hashDistance = r.hashDistance;
  const diff = r.diff as CompareDiff | undefined;
  if (diff) {
    out.newFindingsInB = diff.onlyB as RenderCompareView['newFindingsInB'];
    out.resolvedInB = diff.onlyA as RenderCompareView['resolvedInB'];
  }
  return out;
}

// ── dispatch ───────────────────────────────────────────────────────────────

export async function callRenderTool(name: string, args: unknown): Promise<RenderToolResult> {
  try {
    const a = (args ?? {}) as Record<string, unknown>;
    if (name === 'render_inspect') {
      const spec = specFromArgs(a);
      const r = await renderService.inspect(spec);
      // Envelope, not bare JSON: chat mounts a render card and the My
      // Artifacts index picks the row up through the shared protocol.
      return {
        content: renderInspectContent(inspectForModel(r, spec), targetLabelOf(spec)),
        isError: !r.ok,
      };
    }
    if (name === 'render_compare') {
      const specA = specFromArgs(compareSide(a.a, 'a'));
      const specB = specFromArgs(compareSide(a.b, 'b'));
      const maxDist = typeof a.similarMaxDistance === 'number' ? a.similarMaxDistance : 8;
      const r = await renderService.compare(specA, specB, maxDist);
      return {
        content: renderCompareContent(
          compareForModel(r, specA, specB),
          targetLabelOf(specA),
          targetLabelOf(specB),
        ),
        isError: !r.ok,
      };
    }
    return { content: `Unknown tool: ${name}`, isError: true };
  } catch (e) {
    return {
      content: `render tool error: ${e instanceof Error ? e.message : String(e)}`,
      isError: true,
    };
  }
}
