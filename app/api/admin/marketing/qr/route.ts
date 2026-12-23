import type { NextRequest } from 'next/server';
import { isAdminAuthorized } from '@/lib/admin-auth';
import { isSlug, qrSvg } from '@/lib/link-shapes';
import { qrFor } from '@/lib/qr';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The QR code of one short link as a file to download and hand to a printer:
 * /api/admin/marketing/qr?slug=<name>. It is the same drawing the "Links and
 * QR" page shows, as a picture that stays sharp at any size (SVG).
 *
 * Staff only (proxy.ts asks for the password on every /api/admin address, and
 * the route asks again itself). It reads nothing from the database: the code
 * holds the short link's address and nothing else.
 *
 * The file is built from the code's squares, which are numbers. The name in
 * the address is checked to be a plain short link name before it is used, and
 * no other text from the request goes into the file.
 */
export async function GET(req: NextRequest) {
  // proxy.ts has already asked for the password. Asked again here, as every
  // /api/admin route does: if the proxy's list of guarded addresses ever
  // changed, this route would still not answer a stranger.
  if (!isAdminAuthorized(req.headers.get('authorization'))) {
    return new Response('Authentication required.', { status: 401, headers: { 'Cache-Control': 'no-store' } });
  }

  const slug = req.nextUrl.searchParams.get('slug') ?? '';
  const drawing = isSlug(slug) ? qrFor(slug) : null;
  const svg = drawing ? qrSvg(drawing.size, drawing.path) : '';
  if (!svg) {
    return new Response('No such short link name.', {
      status: 400,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
  return new Response(svg, {
    status: 200,
    headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      // `slug` passed `isSlug`: letters, digits and hyphens only, so it is safe in a file name.
      'Content-Disposition': `attachment; filename="busby-qr-${slug}.svg"`,
      'Cache-Control': 'no-store',
      // A picture and nothing more, even if a browser is talked into opening it as a page.
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
