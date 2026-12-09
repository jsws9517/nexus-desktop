/**
 * `render` Artifact builders — the model- and UI-facing envelope for the
 * offscreen render perception tools.
 *
 * `render_inspect` / `render_compare` return their verdicts as a `render`
 * Artifact envelope (the same protocol office skills use), which buys two
 * consumers for free:
 *
 *   - chat: `tryMountArtifact` recognizes the envelope and mounts a dedicated
 *     render card (verdict badge + capture thumbnail + findings list) instead
 *     of a wall of JSON;
 *   - My Artifacts: the session-db index already lists every tool message
 *     carrying an envelope, so a `render` row (with the capture PNG in
 *     `refs`) appears under its own type filter, deduped against the
 *     file-reference rows via the same refs.
 *
 * The model-facing view (compact summary + hint, never the full element
 * snapshot) is the envelope's `body`. This module is pure — no Electron, no
 * DOM — so both the main process (render-tools) and the unit tests import the
 * compiled dist copy.
 */

import { toArtifactContent, type Artifact, type ArtifactStatus } from './artifact.js';

/** A slim findings entry the model and the card both need. */
export interface RenderFindingSlim {
  id: string;
  severity: string;
  message: string;
  selector?: string;
  /** 0-based page/slide index the finding belongs to, when known. */
  page?: number;
}

/** Model-facing shape of one inspection (the `body` of an inspect envelope). */
export interface RenderInspectView {
  ok: boolean;
  error?: string;
  /** Machine-readable error code ('needs_package' | 'disabled' …) when !ok. */
  errorCode?: string;
  /** Zero error-severity findings? `true` = the visual gate blocks. */
  blocking?: boolean;
  summary?: {
    errors: number;
    warnings: number;
    infos: number;
    top?: RenderFindingSlim[];
  };
  screenshotPath?: string;
  ahash?: string;
  /** Number of pages/slides the measurement covered. */
  pages?: number;
  durationMs?: number;
  hint?: string;
  /** Font family names that were injected for this render (deterministic layout). */
  fonts?: string[];
  /** Focus selector that restricted this measurement to an element subtree. */
  focus?: string;
}

/** Model-facing shape of a compare (side `b` is the "after" verdict). */
export interface RenderCompareView {
  ok: boolean;
  error?: string;
  a?: RenderInspectView;
  b?: RenderInspectView;
  /** True when the captures are "the same render" (distance <= threshold). */
  similar?: boolean | null;
  /** aHash Hamming distance 0..64; null when no capture. */
  hashDistance?: number | null;
  /** Findings that exist only on side B (the "after"). */
  newFindingsInB?: RenderFindingSlim[];
  /** Findings that existed on side A only (now gone). */
  resolvedInB?: RenderFindingSlim[];
  verdict?: string;
  durationMs?: number;
}

const isRec = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** Short label for the render target, used in artifact titles. */
export function targetLabelOf(spec: unknown): string {
  if (!isRec(spec)) return 'render target';
  const target = isRec(spec.target) ? spec.target : spec;
  if (target.source === 'file' && typeof target.path === 'string' && target.path) {
    return target.path.split(/[\\/]/).filter(Boolean).pop() ?? target.path;
  }
  const kind = typeof spec.kind === 'string' && spec.kind ? spec.kind : 'page';
  return `inline html (${kind})`;
}

/** Add the model-facing `hint` (repair loop guidance) when absent. */
export function withInspectHint(view: RenderInspectView): RenderInspectView {
  if (view.hint) return view;
  const out: RenderInspectView = { ...view };
  if (out.ok && !out.blocking) {
    out.hint =
      'No error-severity findings. Warnings are advisory; re-run after layout edits if anything moved.';
  } else if (out.ok) {
    out.hint =
      'Fix the error findings, then re-run render_inspect on the same target to verify (blocking must become false).';
  }
  return out;
}

/** Add the compare `verdict` line when absent. */
export function withCompareVerdict(view: RenderCompareView): RenderCompareView {
  if (view.verdict) return view;
  const out: RenderCompareView = { ...view };
  out.verdict =
    view.similar === null
      ? 'no capture similarity available (capture disabled?)'
      : view.similar
        ? 'renders look the same (aHash distance within threshold)'
        : 'renders differ (aHash distance exceeds threshold) — review newFindingsInB / resolvedInB';
  return out;
}

// ── Artifact construction ───────────────────────────────────────────────────

function errorCountOf(view: RenderInspectView | undefined): number | undefined {
  return view?.summary && typeof view.summary.errors === 'number' ? view.summary.errors : undefined;
}

/**
 * The `render` Artifact for one inspection. `status` mirrors the verdict:
 * a failed render is `error`, a clean one is `done`, and blocking error
 * findings are `partial` (the measurement succeeded; the surface does not).
 */
export function renderInspectArtifact(
  view: RenderInspectView,
  targetLabel: string,
): Artifact {
  const v = withInspectHint(view);
  let status: ArtifactStatus;
  let suffix: string;
  if (!v.ok) {
    status = 'error';
    suffix = 'failed';
  } else if (v.blocking) {
    status = 'partial';
    suffix = `${errorCountOf(v) ?? '?'} error(s)`;
  } else {
    status = 'done';
    suffix = 'clean';
  }
  const refs: Artifact['refs'] = [];
  if (v.screenshotPath) refs.push({ kind: 'file', path: v.screenshotPath });
  return {
    id: `render-${v.ahash ?? 'failed'}`,
    type: 'render',
    title: `${targetLabel} · ${suffix}`,
    version: 1,
    status,
    meta: { sessionId: '', skill: 'render', origin: 'main' },
    body: v,
    refs: refs.length ? refs : undefined,
    error: v.ok ? undefined : v.error,
  };
}

/**
 * The `render` Artifact for a compare. One row for the pair: both captures
 * become refs so the file-reference index never duplicates them.
 */
export function renderCompareArtifact(
  view: RenderCompareView,
  labelA: string,
  labelB: string,
): Artifact {
  const v = withCompareVerdict(view);
  let status: ArtifactStatus;
  let suffix: string;
  if (!v.ok) {
    status = 'error';
    suffix = 'failed';
  } else if (v.similar === null) {
    status = 'done';
    suffix = 'no capture';
  } else if (v.similar) {
    status = 'done';
    suffix = `match (Δ${v.hashDistance ?? '?'})`;
  } else {
    status = 'done';
    suffix = `differ (Δ${v.hashDistance ?? '?'})`;
  }
  const refs: Artifact['refs'] = [];
  for (const p of [v.a?.screenshotPath, v.b?.screenshotPath]) {
    if (p) refs.push({ kind: 'file', path: p });
  }
  return {
    id: `render-cmp-${v.hashDistance ?? -1}`,
    type: 'render',
    title: `${labelA} → ${labelB} · ${suffix}`,
    version: 1,
    status,
    meta: { sessionId: '', skill: 'render', origin: 'main' },
    body: v,
    refs: refs.length ? refs : undefined,
    error: v.ok ? undefined : v.error,
  };
}

// ── Tool-result content (the strings the MCP layer returns) ────────────────

/** The render_inspect tool result: a `render` artifact envelope. */
export function renderInspectContent(view: RenderInspectView, targetLabel: string): string {
  return toArtifactContent(renderInspectArtifact(view, targetLabel));
}

/** The render_compare tool result: a `render` artifact envelope. */
export function renderCompareContent(
  view: RenderCompareView,
  labelA: string,
  labelB: string,
): string {
  return toArtifactContent(renderCompareArtifact(view, labelA, labelB));
}
