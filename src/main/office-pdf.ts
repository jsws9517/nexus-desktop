/**
 * Office "high-fidelity" PDF export — the optional D path of the PPTX preview.
 *
 * The pptx2html renderer (A) is the default. This module adds a pixel-accurate
 * fallback: when PowerPoint or WPS Presentation is installed locally, export
 * the .pptx to a PDF through the provider's COM automation (PowerShell), then
 * let the renderer preview that PDF via the existing Chromium PDF viewer. This
 * is the only path to true Office-grade rendering without bundling
 * LibreOffice, and it is opt-in (the viewer's HD toggle) — never run
 * automatically.
 *
 * Keep the pure parts (detection + script building) separate from execution so
 * `node --test` can exercise them without a live Office install.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir, platform } from 'node:os';

export type OfficeProvider = 'powerpoint' | 'wps';

export interface OfficeHdInfo {
  provider: OfficeProvider;
  /** Human label for the UI (i18n resolves around this when needed). */
  label: string;
}

/** Result of a PPTX→PDF export attempt. */
export interface OfficePdfResult {
  ok: boolean;
  /** Absolute path of the exported PDF (tmpdir, caller-managed). */
  pdfPath?: string;
  provider?: OfficeProvider;
  error?: string;
}

// ── Detection ───────────────────────────────────────────────────────────────

/**
 * Discover an installed Office provider. PowerPoint wins (more reliable COM
 * `SaveAs`); WPS Presentation is the fallback. `undefined` when neither is
 * found or the platform is not Windows (COM automation is Windows-only here).
 */
export async function detectOfficeHd(): Promise<OfficeHdInfo | undefined> {
  if (platform() !== 'win32') return undefined;
  try {
    const ppt = await findExe(
      process.env['ProgramFiles'] ? [
        join(process.env['ProgramFiles'], 'Microsoft Office', 'root', 'Office16', 'POWERPNT.EXE'),
        join(process.env['ProgramFiles(x86)'] ?? '', 'Microsoft Office', 'root', 'Office16', 'POWERPNT.EXE'),
      ] : [],
    );
    if (ppt) return { provider: 'powerpoint', label: 'Microsoft PowerPoint' };
    const wps = await findExe(wpsCandidates());
    if (wps) return { provider: 'wps', label: 'WPS Presentation' };
    return undefined;
  } catch {
    return undefined;
  }
}

/** Glob-ish WPS search: Kingsoft\WPS Office\<version>\office6\wpp.exe. */
function wpsCandidates(): string[] {
  const roots = [
    process.env['ProgramFiles(x86)'] ? join(process.env['ProgramFiles(x86)'] ?? '', 'Kingsoft', 'WPS Office') : '',
    process.env['ProgramFiles'] ? join(process.env['ProgramFiles'] ?? '', 'Kingsoft', 'WPS Office') : '',
  ].filter(Boolean);
  // We cannot glob without an extra dep; the version dir is usually a single
  // install. Probe the known `office6\wpp.exe` relative to each root.
  const out: string[] = [];
  for (const r of roots) out.push(join(r, 'office6', 'wpp.exe'));
  return out;
}

async function findExe(candidates: string[]): Promise<string | undefined> {
  for (const c of candidates) {
    if (!c) continue;
    try {
      await access(c);
      return c;
    } catch { /* keep looking */ }
  }
  return undefined;
}

// ── PowerShell COM script (pure, testable) ──────────────────────────────────

/**
 * Build the PowerShell that drives the provider's COM object to export
 * `src` → `dst` (PDF). Kept as a string so tests can assert the exact
 * commands without a live Office install.
 */
export function buildComExportScript(src: string, dst: string, provider: OfficeProvider): string {
  const open =
    provider === 'powerpoint'
      // Open(FileName, WithWindow=$false, Untitled=$false, ReadOnly=$true):
      // headless, and read-only so the source .pptx is never mutated — the
      // PDF lands at a different path, which a read-only open still allows.
      ? `$pres = $app.Presentations.Open($src, $false, $false, $true)`
      : `$pres = $app.Presentations.Open($src)`;
  const progId = provider === 'powerpoint' ? 'PowerPoint.Application' : 'Kwpp.Application';
  return [
    '$ErrorActionPreference = "Stop"',
    'try {',
    `  $app = New-Object -ComObject "${progId}"`,
    `  $src = ${JSON.stringify(src)}`,
    `  $dst = ${JSON.stringify(dst)}`,
    `  ${open}`,
    '  $pres.SaveAs($dst, 32)  # 32 = msoMediaFormatPDF / ppSaveAsPDF',
    '  $pres.Close()',
    '  $app.Quit()',
    '} catch {',
    '  Write-Output ("EXPORT_FAILED " + $_.Exception.Message)',
    '  exit 1',
    '}',
    'exit 0',
  ].join('\n');
}

// ── Export execution ────────────────────────────────────────────────────────

/** Export `src` (.pptx) to a PDF in tmpdir via the provider's COM. Reuses a
 *  cached PDF when the source mtime+size are unchanged. */
export async function exportPptxToPdf(
  src: string,
  provider: OfficeProvider,
  opts: { timeoutMs?: number } = {},
): Promise<OfficePdfResult> {
  const timeoutMs = opts.timeoutMs ?? 90_000;
  let st;
  try { st = await stat(src); } catch { return { ok: false, error: 'source not found' }; }
  const key = createHash('sha1')
    .update(`${src}|${st.mtimeMs}|${st.size}`)
    .digest('hex')
    .slice(0, 16);
  const dir = join(tmpdir(), 'nexus-office-hd');
  await mkdir(dir, { recursive: true }).catch(() => {});
  const dst = join(dir, `${key}.pdf`);

  // Reuse the cached export when the source is unchanged.
  try { await access(dst); const cached = await stat(dst); if (cached.size > 0) {
    return { ok: true, pdfPath: dst, provider }; }
  } catch { /* fall through to a fresh export */ }

  if (platform() !== 'win32') return { ok: false, error: 'Office export is Windows-only' };
  const script = buildComExportScript(src, dst, provider);
  let out = '';
  try {
    out = await runPowershell(script, timeoutMs);
  } catch (err) {
    return { ok: false, error: `export failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (out.trim().startsWith('EXPORT_FAILED')) return { ok: false, error: out.replace(/^EXPORT_FAILED\s*/, '').trim() };
  try {
    const f = await stat(dst);
    if (f.size <= 0) return { ok: false, error: 'export produced an empty PDF' };
    return { ok: true, pdfPath: dst, provider };
  } catch {
    return { ok: false, error: 'export did not produce a PDF' };
  }
}

function runPowershell(script: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    // -NoProfile -NonInteractive keep it headless; the COM object does the work.
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) reject(err);
        else resolve(`${stdout}\n${stderr}`.trim());
      },
    );
  });
}

/** Remove a previously exported PDF (called when a preview tab closes). */
export async function cleanupOfficePdf(pdfPath: string): Promise<void> {
  try { await rm(pdfPath, { force: true }); } catch { /* best-effort */ }
}

/** The stable export dir (for tests / cleanup sweeps). */
export const OFFICE_HD_DIR = () => join(tmpdir(), 'nexus-office-hd');
