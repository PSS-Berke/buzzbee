import { NextRequest, NextResponse } from 'next/server';
import { isAdminAuthorized } from '@/lib/admin-auth';
import { csvResponse } from '@/lib/csv';
import { dataManagerFile, googleAdsFile } from '@/lib/offline-conversions';
import { sampleSold } from '@/lib/outcome-sample';
import { soldForExport, storeSalesOn } from '@/lib/outcomes';
import { sampleMode } from '@/lib/sample-mode';
import { addDays, showroomToday } from '@/lib/slots';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// The two files that carry showroom sales to Google Ads (lib/offline-conversions.ts
// says what is in each):
//
//   /api/admin/marketing/offline-conversions?format=google-ads
//   /api/admin/marketing/offline-conversions?format=data-manager
//
// `days` is how far back to look by sale date (90 unless given, 365 at most).
// Staff only: proxy.ts asks for the admin password on every /api/admin address.
// Downloading sends nothing anywhere. The owner uploads the file to Google.
//
// The files exist only while the owner has showroom reporting switched on
// (TRACK_STORE_SALES=on, on the live site). They hold customers' hashed email
// addresses and phone numbers, made for handing to Google: with the switch off
// that is exactly what must not be made.

const DEFAULT_DAYS = 90;
const MAX_DAYS = 365;

/** How many days back to look. Anything that is not a plain number from 1 to 365 means the usual 90. */
function daysFrom(value: string | null): number {
  if (!value || !/^\d{1,3}$/.test(value)) return DEFAULT_DAYS;
  const days = Number(value);
  return days >= 1 && days <= MAX_DAYS ? days : DEFAULT_DAYS;
}

export async function GET(req: NextRequest) {
  // proxy.ts has already asked for the password. Asked again here because this
  // file holds customers' (hashed) contact details: if the proxy's list of
  // guarded addresses ever changed, this route would still not answer a stranger.
  if (!isAdminAuthorized(req.headers.get('authorization'))) {
    return new NextResponse('Authentication required.', { status: 401, headers: { 'Cache-Control': 'no-store' } });
  }

  const params = req.nextUrl.searchParams;
  const format = params.get('format');
  if (format !== 'google-ads' && format !== 'data-manager') {
    return NextResponse.json({ ok: false, error: 'Pass ?format=google-ads or ?format=data-manager.' }, { status: 400 });
  }

  // Made-up sales for checking the screen's links without a database. Never on
  // the live site: the same switch as the screens, read the same way.
  const demo = sampleMode(params.getAll('demo'));
  if (!demo && !storeSalesOn()) {
    return new NextResponse('Showroom sales are switched off, so there is no file to download.', {
      status: 403,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  const now = new Date();
  const today = showroomToday();
  const sales = demo
    ? sampleSold(now)
    : await soldForExport({ from: addDays(today, -daysFrom(params.get('days'))), to: today });
  if (!sales) {
    return new NextResponse('The sales could not be read. Try again in a minute.', {
      status: 503,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  const opts = { conversionName: process.env.GOOGLE_ADS_SALE_CONVERSION_NAME?.trim(), now };
  const file = format === 'google-ads' ? googleAdsFile(sales, opts) : dataManagerFile(sales, opts);
  return csvResponse(`showroom-sales-${format}-${today}.csv`, file.csv);
}
