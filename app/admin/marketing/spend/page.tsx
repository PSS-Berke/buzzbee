import { adPlatformLabel, isOtherPlatform } from '@/lib/ad-platforms';
import { requireAdminPage } from '@/lib/admin-auth';
import { SAMPLE_SPEND_COVERAGE, SAMPLE_SPEND_MONTHS, SAMPLE_UNMATCHED_SPEND } from '@/lib/link-samples';
import { reportDay } from '@/lib/link-shapes';
import { sampleMode } from '@/lib/sample-mode';
import { readSpendByMonth, readSpendCoverage, readUnmatchedSpend } from '@/lib/spend';
import type { SpendCoverageRow } from '@/lib/spend-queries';
import { importSpendAction } from './actions';
import SpendImport from './SpendImport';

// Ad spend: import what each campaign cost per day from the files Google Ads
// and Meta export, so the reports can show what a booking costs. Below the
// import: how far each platform's spend reaches, spend by month, and the
// campaigns that cost money but match no booking, order or signup (usually an
// ad whose link does not carry the campaign's id or name). That last list is
// worked out by the overview's own rule (lib/spend.ts `readUnmatchedSpend`),
// so a campaign listed here is one the overview shows with nothing beside it.
//
// Staff only, and it reads the database on every visit: never built ahead of
// time. Without a database each part says it could not be loaded and the
// import still reads a file and reports on it. Open it with ?demo=1 anywhere
// but the live site to see made-up numbers (lib/link-samples.ts).
export const dynamic = 'force-dynamic';

export const metadata = { title: 'Ad spend · Admin · Busby' };

/** How far back the month table goes. */
const MONTHS_SHOWN = 12;
/** How many whole days back unmatched campaigns are looked for: the overview's "90 days". */
const UNMATCHED_DAYS = 90;
/** Spend older than this is marked as due for a new import. */
const STALE_DAYS = 7;

// A platform is named as the overview names it: one list for both screens (lib/ad-platforms.ts).
const platformName = adPlatformLabel;

function fmtMoney(cents: number): string {
  return (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

const count = (n: number | null) => (n === null ? '-' : n.toLocaleString('en-US'));

function utc(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function fmtDay(day: string): string {
  return utc(day).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

function fmtMonth(month: string): string {
  return utc(`${month}-01`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** The first day of the month `months` before the month of `day`. */
function monthsBefore(day: string, months: number): string {
  const d = utc(day);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - months, 1)).toISOString().slice(0, 10);
}

function Coverage({ rows, today }: { rows: SpendCoverageRow[] | null; today: string }) {
  if (!rows) {
    return <p className="mb-10 text-sm text-gray-600">The imported days could not be loaded. Try again in a minute.</p>;
  }
  if (!rows.length) return <p className="mb-10 text-sm text-gray-600">No spend imported yet.</p>;
  return (
    <ul className="mb-10 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
      {rows.map((row) => {
        const behind = Math.round((utc(today).getTime() - utc(row.last_day).getTime()) / 86_400_000);
        const stale = behind > STALE_DAYS;
        // What is on no list is a mailer's bill or a radio spot: single lines, not a platform's
        // file that runs up to a day. Nothing is due for it, so it is not marked as behind (the
        // overview leaves it out of "through" for the same reason).
        const hasFile = !isOtherPlatform(row.platform);
        return (
          <li key={row.platform} className="bg-white rounded-xl border border-gray-200 p-4 text-sm">
            <div className="text-xs uppercase tracking-wider text-gray-600 font-semibold">{platformName(row.platform)}</div>
            <div className="text-navy mt-1 font-medium">Through {fmtDay(row.last_day)}</div>
            <div className="text-xs text-gray-600 mt-0.5">Since {fmtDay(row.first_day)}</div>
            {hasFile && (
              <div
                className={`mt-2 inline-block px-2 py-0.5 rounded-full text-xs font-medium border ${
                  stale ? 'bg-amber-50 text-amber-800 border-amber-200' : 'bg-green-50 text-green-700 border-green-200'
                }`}
              >
                {behind <= 0 ? 'Up to date' : behind === 1 ? '1 day behind' : `${behind} days behind`}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export default async function MarketingSpendPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireAdminPage();
  const demo = sampleMode((await searchParams).demo);
  const today = reportDay();
  const monthsFrom = monthsBefore(today, MONTHS_SHOWN - 1);

  const [coverage, months, unmatched] = demo
    ? [SAMPLE_SPEND_COVERAGE, SAMPLE_SPEND_MONTHS, SAMPLE_UNMATCHED_SPEND]
    : await Promise.all([
        readSpendCoverage(),
        readSpendByMonth(monthsFrom, today),
        readUnmatchedSpend(UNMATCHED_DAYS),
      ]);

  return (
    <div className="min-h-screen bg-gray-50 p-6 md:p-10 font-sans">
      <div className="max-w-7xl mx-auto">
        <header className="mb-8 flex items-center flex-wrap gap-3">
          <h1 className="text-3xl font-serif text-navy">Ad spend</h1>
          {demo && (
            <span className="px-3 py-1 rounded-full text-xs font-semibold uppercase tracking-wider bg-amber-50 text-amber-800 border border-amber-200">
              Sample data
            </span>
          )}
        </header>

        <h2 className="text-xl font-serif text-navy mb-3">Import</h2>
        <SpendImport action={importSpendAction} />

        <h2 className="text-xl font-serif text-navy mb-3">Imported so far</h2>
        <Coverage rows={coverage} today={demo ? '2026-12-22' : today} />

        <section className="mb-12">
          <h2 className="text-xl font-serif text-navy mb-3">Spend by month, last {MONTHS_SHOWN} months</h2>
          {/* "relative" keeps the texts for screen readers inside this scrolling box, so they cannot widen the page. */}
          <div
            tabIndex={0}
            role="region"
            aria-label="Spend by month table"
            className="relative bg-white rounded-xl border border-gray-200 overflow-x-auto"
          >
            <table className="w-full text-sm">
              <thead className="bg-gray-50 border-b border-gray-200 text-left">
                <tr>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy">Month</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy">Platform</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy text-right">Spend</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy text-right">Clicks</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy text-right">Times shown</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy text-right">Campaigns</th>
                </tr>
              </thead>
              <tbody>
                {!months?.length && (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-gray-600">
                      {months ? 'No spend in these months.' : 'Spend could not be loaded. Try again in a minute.'}
                    </td>
                  </tr>
                )}
                {months?.map((row, i) => {
                  // The month is written once, on the first of its rows.
                  const first = i === 0 || months[i - 1].month !== row.month;
                  return (
                    <tr key={`${row.month}-${row.platform}`} className="border-b border-gray-100 last:border-0">
                      <th scope="row" className="px-4 py-2.5 font-medium text-navy text-left whitespace-nowrap">
                        <span className={first ? '' : 'sr-only'}>{fmtMonth(row.month)}</span>
                      </th>
                      <td className="px-4 py-2.5 text-gray-600">{platformName(row.platform)}</td>
                      <td className="px-4 py-2.5 text-navy font-medium text-right">{fmtMoney(row.cost_cents)}</td>
                      <td className="px-4 py-2.5 text-gray-600 text-right">{count(row.clicks)}</td>
                      <td className="px-4 py-2.5 text-gray-600 text-right">{count(row.impressions)}</td>
                      <td className="px-4 py-2.5 text-gray-600 text-right">{count(row.campaigns)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        <section className="mb-12">
          <h2 className="text-xl font-serif text-navy mb-3">
            Campaigns with spend and no booking, order or signup, last {UNMATCHED_DAYS} days{' '}
            <span className="text-gray-600 text-base">({unmatched ? unmatched.length : 'not loaded'})</span>
          </h2>
          <div
            tabIndex={0}
            role="region"
            aria-label="Campaigns with spend and no booking, order or signup table"
            className="relative bg-white rounded-xl border border-gray-200 overflow-x-auto"
          >
            <table className="w-full text-sm">
              <thead className="bg-gray-50 border-b border-gray-200 text-left">
                <tr>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy">Campaign</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy">Platform</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy">Id or name looked for</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy">Days with spend</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy text-right">Spend</th>
                </tr>
              </thead>
              <tbody>
                {!unmatched?.length && (
                  <tr>
                    <td colSpan={5} className="px-4 py-8 text-center text-gray-600">
                      {unmatched
                        ? 'Every campaign with spend matches a booking, an order or a signup.'
                        : 'This could not be loaded. Try again in a minute.'}
                    </td>
                  </tr>
                )}
                {unmatched?.map((row) => (
                  <tr key={`${row.platform}-${row.campaign_key}`} className="border-b border-gray-100 last:border-0">
                    <td className="px-4 py-2.5 font-medium text-navy break-words max-w-sm">
                      {row.campaign || row.campaign_key}
                    </td>
                    <td className="px-4 py-2.5 text-gray-600">{platformName(row.platform)}</td>
                    <td className="px-4 py-2.5 text-gray-600 font-mono text-xs break-all">{row.campaign_key}</td>
                    <td className="px-4 py-2.5 text-gray-600 whitespace-nowrap">
                      {row.first_day === row.last_day
                        ? fmtDay(row.first_day)
                        : `${fmtDay(row.first_day)} to ${fmtDay(row.last_day)}`}
                    </td>
                    <td className="px-4 py-2.5 text-navy font-medium text-right">{fmtMoney(row.cost_cents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}
