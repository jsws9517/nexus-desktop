/**
 * Minimal-but-sufficient Markdown-ish renderer for chat output.
 *
 * Kept dependency-free (CSP `script-src 'self'`), unit-testable pure functions.
 * Supports: fenced code (+lang badge + copy button), diff blocks, headings,
 * lists, horizontal rules, inline code/bold/links, images (data:/blob:/local via
 * IPC hydration), GitHub-style tables, task checklists, and TeX math
 * (`$…$` / `$$…$$` / `\(…\)` inline, `$$…$$` / `\[…\]` block).
 *
 * Math is emitted as URL-encoded `data-math` placeholders and hydrated after
 * the innerHTML is set: `attachMath(container)` runs the vendored KaTeX
 * (`window.katex`, classic script in static/index.html) against those nodes.
 * When KaTeX is unavailable the placeholders fall back to raw TeX in <code>,
 * so content stays readable instead of blank.
 */

export function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeHtml(s: string): string {
  return esc(s);
}

const LINK_RE = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
const IMG_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/g;

/** True when the image target is an absolute local filesystem path.
 *  (IMG_RE excludes spaces, so the matched text is already one token.) */
export function isAbsoluteLocalPath(url: string): boolean {
  if (/^[A-Za-z]:[\\/]/.test(url)) return true; // C:\… or C:/…
  if (url.startsWith('\\\\')) return true; // UNC share
  if (url.startsWith('/')) return true; // POSIX
  return false;
}

/** Turn a TeX source into a data-math placeholder block. The source is
 *  URL-encoded so raw `&`, `<`, `>` in TeX are inert inside the HTML
 *  attribute; attachMath() decodes it back before handing it to KaTeX. */
export function mathBlockHtml(tex: string): string {
  return `<div class="math-block" data-math="${encodeURIComponent(tex)}"></div>`;
}

export function renderInline(src: string): string {
  // 1. Protect inline code spans first: math / bold / link / image rules must
  //    not fire inside `…` (GFM treats code spans as inert).
  const codes: string[] = [];
  let text = src.replace(/`([^`]+)`/g, (_, code) => {
    codes.push(`<code>${esc(code)}</code>`);
    return `\u0000C${codes.length - 1}\u0000`;
  });
  // 2. Extract math spans from the still-RAW text (TeX keeps its literal
  //    & / < / > characters; only the plain-text remainder gets escaped).
  //    Order matters: `$$…$$` before `\(…\)` before `$…$`. The `$…$` rule
  //    requires a non-space right after the opening $ and right before the
  //    closing $ (standard markdown-math heuristic, so a lone `$` or a
  //    currency-like `$ 5` does not open a span).
  const maths: string[] = [];
  const stashMath = (tex: string, display: boolean): string => {
    maths.push(encodeURIComponent(tex));
    return `\u0000M${maths.length - 1}${display ? 1 : 0}\u0000`;
  };
  text = text
    .replace(/\$\$([^\n$]+?)\$\$/g, (_, tex) => stashMath(tex, true))
    .replace(/\\\(([\s\S]*?)\\\)/g, (_, tex) => stashMath(tex, false))
    .replace(/(?<!\\)\$([^\s$][^$\n]*?)\$/g, (_, tex) => stashMath(tex, false));
  // 3. Escape the plain remainder, then images (data:/blob:/http inline,
  //    local paths get a data-src for hydration), bold, links.
  text = esc(text)
    .replace(IMG_RE, (m, alt, url) => {
      if (/^(data:image\/|blob:|https?:\/\/)/.test(url)) {
        return `<img alt="${alt}" src="${url}" loading="lazy" />`;
      }
      // Local references: the explicit `local:` prefix, plus raw absolute
      // paths (Windows drive / UNC / POSIX) that tools or models emit —
      // those need IPC hydration, not a same-origin <img>.
      if (url.startsWith('local:') || isAbsoluteLocalPath(url)) {
        const ref = url.startsWith('local:') ? url.slice(6) : url;
        return `<img alt="${alt}" data-src="${ref}" loading="lazy" />`;
      }
      return m;
    })
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(LINK_RE, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  // 4. Restore protected spans: code spans are already inert HTML; math
  //    becomes data-math placeholders that attachMath() hydrates.
  text = text
    .replace(/\u0000C(\d+)\u0000/g, (_, i) => codes[+i])
    .replace(/\u0000M(\d+)([01])\u0000/g, (_, i, f) => {
      const enc = maths[+i];
      return f === '1'
        ? `<div class="math-block" data-math="${enc}"></div>`
        : `<span class="math-inline" data-math="${enc}"></span>`;
    });
  return text;
}

function renderDiff(src: string): string {
  return src
    .split('\n')
    .map((line) => {
      const cls = line.startsWith('+')
        ? 'style="color:#7bc96f"'
        : line.startsWith('-')
          ? 'style="color:#e05a5a"'
          : line.startsWith('@@')
            ? 'style="color:#4f8cff"'
            : '';
      return cls ? `<div ${cls}>${escapeHtml(line)}</div>` : escapeHtml(line);
    })
    .join('\n');
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?[\s:|-]+\|?\s*$/.test(line) && line.includes('-');
}

/**
 * Split one `|…|` row into cells WITHOUT treating pipes inside inline code
 * spans (`…`) as column separators (GFM behavior). Also honors `\|` escapes.
 */
function splitRow(line: string): string[] {
  const s = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let cur = '';
  let inCode = false;
  for (let k = 0; k < s.length; k++) {
    const ch = s[k];
    if (ch === '\\' && s[k + 1] === '|' && !inCode) {
      cur += '|';
      k++;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur);
  return cells.map((c) => c.trim());
}

/** Match a `$$…$$` or `\[…\]` block starting at lines[i]. The markers may
 *  share a line with the content, and the pair may span multiple lines.
 *  Returns null when the open marker is not actually a block math open
 *  (e.g. `$$x$$ rest` — inline display math, handled by renderInline) or
 *  when no closing marker was found (content still streaming). */
function matchBlockMath(lines: string[], i: number): { tex: string; end: number } | null {
  const line = lines[i].trimStart();
  const marker = line.startsWith('$$') ? '$$' : line.startsWith('\\[') ? '\\[' : null;
  if (!marker) return null;
  const close = marker === '$$' ? '$$' : '\\]';
  const rest = line.slice(marker.length);
  if (rest.includes(close)) return null; // both markers on one line → inline path
  let content = rest;
  let j = i;
  while (!content.endsWith(close)) {
    j++;
    if (j >= lines.length) return null;
    content += '\n' + lines[j];
  }
  return { tex: content.slice(0, content.length - close.length), end: j + 1 };
}

/** Parse a run of consecutive `|…|` lines starting at index i. Returns rows. */
function collectTable(lines: string[], i: number): { rows: string[][]; end: number } | null {
  if (!lines[i].includes('|')) return null;
  const rows: string[][] = [];
  let j = i;
  while (j < lines.length && lines[j].trim() !== '' && lines[j].includes('|')) {
    rows.push(splitRow(lines[j]));
    j++;
  }
  if (rows.length < 2 || !isTableSeparator(rows[1].join('|'))) return null;
  return { rows, end: j };
}

function renderTable(rows: string[][]): string {
  const header = rows[0];
  const body = rows.slice(2);
  const thead = `<thead><tr>${header.map((h) => `<th>${renderInline(h)}</th>`).join('')}</tr></thead>`;
  const tbody = body.length
    ? `<tbody>${body
        .map(
          (r) =>
            `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join('')}</tr>`,
        )
        .join('')}</tbody>`
    : '';
  return `<table class="md-table">${thead}${tbody}</table>`;
}

export function renderBlocks(src: string): string {
  const lines = src.split('\n');
  const out: string[] = [];
  let i = 0;
  let inFence = false;
  let fenceLang = '';
  let code: string[] = [];

  const flushCode = () => {
    if (code.length > 0) {
      const joined = code.join('\n');
      if (fenceLang === 'diff') {
        out.push(`<div class="code-block"><pre>${renderDiff(joined)}</pre></div>`);
      } else {
        const lang = fenceLang || '';
        out.push(
          `<div class="code-block"><div class="code-head"><span class="code-lang">${escapeHtml(lang)}</span>` +
            `<button class="code-copy" type="button">Copy</button></div>` +
            `<pre><code>${escapeHtml(joined)}</code></pre></div>`,
        );
      }
      code = [];
    }
  };

  while (i < lines.length) {
    const line = lines[i];
    const fence = /^```([\w+-]*)\s*$/.exec(line.trim());
    if (fence) {
      if (inFence) {
        flushCode();
        inFence = false;
        fenceLang = '';
      } else {
        inFence = true;
        fenceLang = fence[1];
      }
      i++;
      continue;
    }
    if (inFence) {
      code.push(line);
      i++;
      continue;
    }
    // Block math: `$$ … $$` or `\[ … \]`, markers may share a line with the
    // content or span several lines. (A `$$x$$ rest` line falls through to
    // renderInline, which renders it as display math mid-paragraph.)
    const mb = matchBlockMath(lines, i);
    if (mb) {
      out.push(mathBlockHtml(mb.tex));
      i = mb.end;
      continue;
    }
    if (/^###\s/.test(line)) out.push(`<h3>${renderInline(line.replace(/^###\s/, ''))}</h3>`);
    else if (/^##\s/.test(line)) out.push(`<h2>${renderInline(line.replace(/^##\s/, ''))}</h2>`);
    else if (/^#\s/.test(line)) out.push(`<h1>${renderInline(line.replace(/^#\s/, ''))}</h1>`);
    else if (/^\s*[-*]\s\[[ xX]\]\s/.test(line)) {
      const checked = /^\s*[-*]\s\[[xX]\]\s/.test(line);
      out.push(
        `<div class="task-item"><input type="checkbox"${checked ? ' checked' : ''} disabled /> ` +
          `${renderInline(line.replace(/^\s*[-*]\s\[[ xX]\]\s/, ''))}</div>`,
      );
    } else if (/^\s*[-*]\s/.test(line)) out.push(`• ${renderInline(line.replace(/^\s*[-*]\s/, ''))}`);
    else if (/^\s*\d+\.\s/.test(line)) out.push(`&nbsp;&nbsp;${renderInline(line)}`);
    else if (/^---+\s*$/.test(line)) out.push('<hr>');
    else if (line.trim() === '') out.push('');
    else if (line.includes('|')) {
      const tbl = collectTable(lines, i);
      if (tbl) {
        out.push(renderTable(tbl.rows));
        i = tbl.end;
        continue;
      }
      out.push(renderInline(line));
    } else out.push(renderInline(line));
    i++;
  }
  flushCode();
  return out.join('\n');
}

/** Bind copy buttons inside `container` (after its innerHTML was set).
 *  `writeText` defaults to navigator.clipboard; pass the IPC variant in
 *  Electron so the call is not subject to user-activation / permission
 *  restrictions. */
export function attachCodeCopy(
  container: HTMLElement,
  writeText?: (text: string) => Promise<{ ok: boolean }>,
): void {
  const doCopy = writeText ?? ((text: string) =>
    navigator.clipboard.writeText(text).then(() => ({ ok: true })).catch(() => ({ ok: false })));
  container.querySelectorAll<HTMLButtonElement>('.code-copy').forEach((btn) => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', () => {
      const code = btn.closest('.code-block')?.querySelector('code, pre');
      const text = code ? code.textContent ?? '' : '';
      if (!text) return;
      void doCopy(text).then((res) => {
        if (res.ok) {
          btn.textContent = '✓';
          setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
        } else {
          console.warn('[codeCopy] writeText returned', res, 'for text length', text.length);
        }
      }).catch((e) => console.error('[codeCopy] writeText threw:', e));
    });
  });
}

/**
 * Hydrate `[data-math]` placeholders with the vendored KaTeX (`window.katex`,
 * loaded by static/index.html; see scripts/copy-assets.mjs). Call after the
 * container's innerHTML was set, alongside attachCodeCopy(). Each node is
 * rendered once (`data-math-done` guard; streaming re-renders create fresh
 * nodes, which render on demand). When KaTeX is unavailable — or the build
 * shipped without the vendored bundle — the TeX source is shown as plain
 * `<code>` so the content stays readable instead of blank.
 */
let katexLoadPromise: Promise<void> | null = null;
async function ensureKatexLoaded(): Promise<void> {
  const w = window as unknown as { katex?: unknown };
  if (w.katex) return;
  if (katexLoadPromise) return katexLoadPromise;
  katexLoadPromise = new Promise<void>((resolve, reject) => {
    // CSS
    if (!document.querySelector('link[data-katex]')) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = './katex.min.css';
      link.setAttribute('data-katex', '1');
      document.head.appendChild(link);
    }
    // JS
    const existing = document.querySelector('script[data-katex]') as HTMLScriptElement | null;
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('KaTeX load failed')), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = './katex.min.js';
    script.async = true;
    script.setAttribute('data-katex', '1');
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('KaTeX load failed'));
    document.head.appendChild(script);
  }).catch((err) => {
    // allow retry on next attempt
    katexLoadPromise = null;
    throw err;
  });
  return katexLoadPromise;
}

export function attachMath(container: HTMLElement): void {
  const w = window as unknown as {
    katex?: {
      render?(
        tex: string,
        el: HTMLElement,
        opts?: { displayMode?: boolean; throwOnError?: boolean },
      ): void;
    };
  };
  const nodes = Array.from(container.querySelectorAll<HTMLElement>('[data-math]')).filter((el) => !el.dataset.mathDone);
  if (nodes.length === 0) return;

  const renderNodes = (katex: NonNullable<typeof w.katex> | undefined) => {
    for (const el of nodes) {
      if (el.dataset.mathDone) continue;
      el.dataset.mathDone = '1';
      const tex = decodeURIComponent(el.getAttribute('data-math') ?? '');
      if (katex?.render) {
        try {
          katex.render(tex, el, {
            displayMode: el.classList.contains('math-block'),
            throwOnError: false,
          });
          continue;
        } catch {
          /* fall through */
        }
      }
      const code = el.ownerDocument?.createElement('code') ?? document.createElement('code');
      code.textContent = tex;
      el.replaceChildren(code);
    }
  };

  if (w.katex?.render) {
    renderNodes(w.katex);
    return;
  }

  // No KaTeX yet: write the readable <code> fallback FIRST (the documented
  // contract — content never goes blank while the bundle loads), then
  // lazy-load the bundle and upgrade the fallback nodes in place.
  for (const el of nodes) {
    if (el.dataset.mathDone) continue;
    el.dataset.mathDone = '1';
    el.dataset.mathFallback = '1';
    const tex = decodeURIComponent(el.getAttribute('data-math') ?? '');
    const code = el.ownerDocument?.createElement('code') ?? document.createElement('code');
    code.textContent = tex;
    el.replaceChildren(code);
  }

  void ensureKatexLoaded()
    .then(() => {
      const k = (window as unknown as typeof w).katex;
      if (!k?.render) return; // resolved without a renderer — keep the <code>
      for (const el of nodes) {
        if (!el.dataset.mathFallback) continue;
        const tex = decodeURIComponent(el.getAttribute('data-math') ?? '');
        try {
          k.render(tex, el, { displayMode: el.classList.contains('math-block'), throwOnError: false });
          delete el.dataset.mathFallback;
        } catch {
          /* keep the readable <code> fallback */
        }
      }
    })
    .catch(() => {
      /* bundle unavailable: the <code> fallback written above stays in place */
    });
  return;
}

/**
 * Resolve `<img data-src="path">` (local images the core referenced) to data
 * URLs via the main process. Only images that are already in the DOM get
 * hydrated; failures leave the placeholder (or remove the broken node).
 * Every hydrated node keeps `data-preview-path` so the chat's delegated
 * click handler can open an inline preview card for it.
 */
export function hydrateImages(container: HTMLElement): void {
  container.querySelectorAll<HTMLImageElement>('img[data-src]').forEach((img) => {
    if (img.dataset.hydrated) return;
    img.dataset.hydrated = '1';
    const path = img.dataset.src!;
    img.dataset.previewPath = path;
    const api = (window as unknown as { nexusDesktop?: { readImagePreview?: (p: string) => Promise<string> } })
      .nexusDesktop;
    if (!api?.readImagePreview) {
      img.remove();
      return;
    }
    void api
      .readImagePreview(path)
      .then((dataUrl) => {
        img.src = dataUrl;
      })
      .catch(() => {
        img.remove();
      });
  });
}
