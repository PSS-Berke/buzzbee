import 'server-only';
import { create as createQr } from 'qrcode';
import { isSlug, qrPath, shortUrl } from './link-shapes';

// Draws the QR code of a short link, for the "Links and QR" admin page and the
// file it offers for download (app/api/admin/marketing/qr/route.ts).
//
// Server only: the library that works out the squares is large, and no visitor
// needs it. The page and the file get the finished drawing.

export interface QrDrawing {
  /** Squares per side, without the white margin. */
  size: number;
  /** The dark squares as one SVG path (lib/link-shapes.ts `qrPath`). */
  path: string;
}

/**
 * The QR code for a short link. It holds the short link's own address and
 * nothing else, so where the link leads can be seen (and switched off) on the
 * admin page long after the code is printed. Null for a name that is not a
 * valid short link name. Never throws.
 */
export function qrFor(slug: string): QrDrawing | null {
  if (!isSlug(slug)) return null;
  try {
    // Level M survives a scuffed or slightly curved print without making the code denser than it needs to be.
    const { modules } = createQr(shortUrl(slug), { errorCorrectionLevel: 'M' });
    return { size: modules.size, path: qrPath(modules.size, (row, column) => Boolean(modules.get(row, column))) };
  } catch (err) {
    console.error(`[qr] could not draw the code for ${slug}`, err instanceof Error ? err.message : err);
    return null;
  }
}
