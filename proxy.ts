import { NextRequest, NextResponse } from 'next/server';
import { isAdminAuthorized } from '@/lib/admin-auth';
import { COOKIES, INTERNAL_MAX_AGE_SEC } from '@/lib/tracking-config';

// Guards the admin pages and their data routes with the browser's own sign-in
// box (one shared name and password, checked in lib/admin-auth.ts).
//
// A browser that signs in is also marked as a staff browser, with a cookie the
// rest of the site can read. From then on its visits, test bookings and test
// orders are left out of what is reported to Google and Meta and are shown as
// "entered by staff" in our own reports. The mark lasts a year and is renewed
// on every admin visit.

export function proxy(req: NextRequest) {
  const user = process.env.ADMIN_USER;
  const password = process.env.ADMIN_PASSWORD;

  if (!user || !password) {
    return new NextResponse('Admin credentials not configured.', { status: 500 });
  }

  if (!isAdminAuthorized(req.headers.get('authorization'))) {
    return new NextResponse('Authentication required.', {
      status: 401,
      headers: {
        'WWW-Authenticate': 'Basic realm="Busby Admin", charset="UTF-8"',
      },
    });
  }

  const res = NextResponse.next();
  res.cookies.set(COOKIES.internal, '1', {
    path: '/',
    maxAge: INTERNAL_MAX_AGE_SEC,
    sameSite: 'lax',
    // Vercel ends the https connection itself and says so in this header.
    secure: req.headers.get('x-forwarded-proto') === 'https' || req.nextUrl.protocol === 'https:',
    // Readable by the page: the script in the page head checks it before any tag loads.
    httpOnly: false,
  });
  return res;
}

export const config = {
  matcher: ['/admin/:path*', '/api/admin/:path*'],
};
