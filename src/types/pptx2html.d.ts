/**
 * Ambient types for the pptx2html dependency (g21589/PPTX2HTML v1.0.0).
 *
 * The package ships ESM source with no bundled .d.ts, so NodeNext + strict
 * would reject the import. Only the surface the main-process parser uses is
 * declared here; keep it minimal and structural.
 */
declare module 'pptx2html' {
  export interface Pptx2HtmlOptions {
    strict?: boolean;
    liveDates?: boolean;
    /** 0-based slide indices to build; absent = all. */
    slides?: number[];
    includeHidden?: boolean;
  }

  /** The presentation model (only the fields the preview pipeline reads). */
  export interface Pptx2HtmlPresentation {
    /** Slide box width in CSS px at 96 dpi (p:sldSz EMU → px). */
    width: number;
    /** Slide box height in CSS px at 96 dpi. */
    height: number;
    slides: unknown[];
    diagnostics: { list(): Array<{ kind: string; message: string; count?: number }> };
  }

  export function loadPresentation(
    data: ArrayBuffer | Uint8Array,
    options?: Pptx2HtmlOptions,
  ): Pptx2HtmlPresentation;

  export interface Pptx2HtmlRenderedSlides {
    /** One `<section class="pp-slide">…</section>` string per slide, px-boxed
     *  and absolutely positioned, media inlined as data URIs. */
    slides: string[];
    /** Shared CSS (base rules + embedded font faces) for every slide. */
    css: string;
    /** Runtime-player payload (timing/notes) — unused by the static preview. */
    data: unknown;
  }

  export function renderSlides(
    pres: Pptx2HtmlPresentation,
    options?: Record<string, unknown>,
  ): Pptx2HtmlRenderedSlides;

  export function convert(
    data: ArrayBuffer | Uint8Array,
    options?: Record<string, unknown>,
  ): { html: string; presentation: Pptx2HtmlPresentation; diagnostics: unknown[] };
}
