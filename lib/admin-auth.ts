import 'server-only';
import { createHash, timingSafeEqual } from 'node:crypto';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';

// Who may use the admin pages: one shared name and password (ADMIN_USER and
// ADMIN_PASSWORD), asked for by the browser's own sign-in box.
//
// proxy.ts stands in front of every /admin page and /api/admin route and brings
// up that box. It is the front door, not the lock: several ways to reach a page
// without passing a proxy have been found in Next over the years, and Next
// itself says not to rely on one alone. So whatever shows or changes something
// asks for the password again itself, before it does anything else:
//
// - a page, and what it says about itself in its title: `requireAdminPage`;
// - a data route under /api/admin: `isAdminAuthorized`, with its own 401 answer;
// - a button that changes something (a Server Action): `requireAdmin`. That one
//   also has to prove that it was pressed on our own admin page, and not sent by
//   a form on someone else's site that a signed-in staff browser was tricked
//   into sending.
//
// tests/tracking-admin-actions.spec.ts reads every such file and fails when one
// does not ask first.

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
 * First line of every admin page, and of its `generateMetadata` when it has one.
 * Without the admin password the page is not there: nothing after this line
 * runs, so nothing is read and nothing is shown, and the answer is the site's
 * own "page not found". (A tab title that is the same for everybody, like "Ad
 * spend", can still be found inside that answer.) A visitor who comes in by the
 * front door never gets that far: proxy.ts has asked for the password by then.
 *
 * It has to be in the page itself. A layout is not enough: Next can be asked for
 * a page without its layout, and it starts on the page without waiting for the
 * layout to finish.
 *
 * Only the password is asked for, not where the request came from (`requireAdmin`
 * does both): an ordinary visit to a page names no site it was sent by.
 */
export async function requireAdminPage(): Promise<void> {
  const h = await headers();
  if (!isAdminAuthorized(h.get('authorization'))) notFound();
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
