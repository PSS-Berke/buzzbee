import 'server-only';
import { createHash, timingSafeEqual } from 'node:crypto';
import { headers } from 'next/headers';

// Who may use the admin pages: one shared name and password (ADMIN_USER and
// ADMIN_PASSWORD), asked for by the browser's own sign-in box.
//
// proxy.ts guards every /admin page and /api/admin route. A button on an admin
// page that changes something (a Server Action) checks again here, because that
// request must be proven to come from our own admin page and not from a form on
// someone else's site that a signed-in staff browser was tricked into sending.

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/**
 * True when the browser's `Authorization` header carries the admin name and
 * password. False when either is not set up: no password means nobody gets in.
 */
export function isAdminAuthorized(authorization: string | null): boolean {
  // Read as typed, with no trimming, exactly as proxy.ts compares them today.
  const user = process.env.ADMIN_USER;
  const password = process.env.ADMIN_PASSWORD;
  if (!user || !password || !authorization) return false;
  const expected = `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;
  // Both sides are hashed to the same length first, and the compare takes the
  // same time whether the first letter is wrong or the last. A plain === stops
  // at the first wrong letter, which lets a patient guesser time their way in.
  return timingSafeEqual(digest(authorization), digest(expected));
}

function hostOf(origin: string): string | undefined {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * First line of every admin Server Action. Throws unless the request carries
 * the admin password and was sent by a page on this same site: browsers add
 * `Origin` to every form post, and it must name the host that was asked.
 */
export async function requireAdmin(): Promise<void> {
  const h = await headers();
  if (!isAdminAuthorized(h.get('authorization'))) throw new Error('Not authorised');
  const origin = h.get('origin');
  const host = h.get('host')?.toLowerCase();
  if (!origin || !host || hostOf(origin) !== host) throw new Error('Not authorised');
}
