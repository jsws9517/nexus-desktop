/**
 * Vertical PNG stitching for full-page captures.
 *
 * Full-page capture works by scrolling the page in viewport-sized steps and
 * capturing each frame (webContents.capturePage for external tabs, a window
 * region capture for local iframe tabs). The frames are stitched back
 * together here: each frame is decoded through nativeImage (PNG → BGRA
 * bitmap) and the rows are copied into one tall buffer, then re-encoded to
 * PNG.
 *
 * `overlapPx` covers the seams: the window-region path scales its DIP clip
 * to device pixels (±1px rounding), so consecutive frames can overlap by a
 * pixel; non-last frames drop their bottom `overlapPx` rows, which the next
 * frame re-covers. The webview path tiles exactly and passes 0.
 *
 * The decoder is injectable so the geometry can be unit-tested without
 * Electron's nativeImage (the test electron stub ships no real bitmaps).
 */
import { nativeImage } from 'electron';
import type { NativeImage } from 'electron';

export interface DecodedFrame {
  /** Native 32-bit BGRA bitmap. */
  bitmap: Buffer;
  width: number;
  height: number;
}

type DecodeFn = (png: Buffer) => DecodedFrame | null;

function defaultDecode(png: Buffer): DecodedFrame | null {
  try {
    const img: NativeImage = nativeImage.createFromBuffer(png);
    if (img.isEmpty()) return null;
    const size = img.getSize();
    const bitmap = img.toBitmap();
    if (!bitmap || bitmap.length === 0 || size.width <= 0 || size.height <= 0) return null;
    return { bitmap, width: size.width, height: size.height };
  } catch {
    return null;
  }
}

export function stitchVerticalPngs(
  frames: Buffer[],
  opts: { overlapPx?: number; decode?: DecodeFn } = {},
):
  | { ok: true; png: Buffer; width: number; height: number; frames: number }
  | { ok: false; error: string } {
  if (frames.length === 0) return { ok: false, error: 'no frames to stitch' };
  const decode = opts.decode ?? defaultDecode;
  const overlap = Math.max(0, Math.round(opts.overlapPx ?? 0));

  const decoded = frames.map((f) => decode(f));
  if (decoded.some((d) => !d)) {
    return { ok: false, error: 'a capture frame could not be decoded' };
  }
  const solid = decoded as DecodedFrame[];
  const width = solid[0]!.width;
  for (const d of solid) {
    if (d.width !== width) {
      return { ok: false, error: 'capture frames have mismatched widths' };
    }
  }

  // Non-last frames drop their bottom `overlap` rows (re-covered by the next
  // frame); the last frame contributes everything it has.
  const visible = solid.map((d, i) =>
    i === solid.length - 1 ? d.height : Math.max(1, d.height - overlap),
  );
  const totalH = visible.reduce((a, v) => a + v, 0);
  if (totalH <= 0) return { ok: false, error: 'degenerate stitch geometry' };

  const out = Buffer.alloc(width * totalH * 4);
  let offset = 0;
  for (let i = 0; i < solid.length; i++) {
    const d = solid[i]!;
    const rows = visible[i];
    for (let r = 0; r < rows; r++) {
      const src = r * d.width * 4;
      const dst = (offset + r) * width * 4;
      d.bitmap.copy(out, dst, src, src + d.width * 4);
    }
    offset += rows;
  }

  const img = nativeImage.createFromBitmap(out, { width, height: totalH });
  const png = img.toPNG();
  if (!png || png.length === 0) {
    return { ok: false, error: 'stitched image could not be re-encoded to PNG' };
  }
  return { ok: true, png, width, height: totalH, frames: frames.length };
}
