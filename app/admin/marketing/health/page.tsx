import { Check, Minus, Square } from 'lucide-react';
import { identifierCoverage, lastOkByPlatform, sendStats } from '@/lib/health';
import type { IdentifierCoverage } from '@/lib/health-queries';
import {
  HEALTH_SAMPLE,
  OWNER_CHECKLIST,
  PLATFORMS,
  SEND_ENDS,
  coverageRows,
  platformName,
  sendName,
  sendTable,
  switchStates,
  type HealthData,
  type SendCounts,
} from '@/lib/health-shapes';
import { sampleMode } from '@/lib/sample-mode';
import { REPORT_TZ, RETENTION } from '@/lib/tracking-config';

// Staff only, and it reads the database on every visit: never built ahead of time.
export const dynamic = 'force-dynamic';

export const metadata = { title: 'Tracking health · Admin · Busby' };

// Is the tracking working? Four answers on one page: which parts are switched
// on, how the sends to Google and Meta went, how many bookings carry something
// a platform can match, and the account settings only the owner can check.
//
// Each part reads the database by itself (lib/health.ts). One that fails says so
// and the rest still show, so the page opens even with no database at all.

/** The window for "Bookings we could match". */
const COVERAGE_DAYS = 30;

async function load(): Promise<HealthData> {
  const [week, month, lastOk, coverage] = await Promise.all([
    sendStats(7),
    sendStats(30),
    lastOkByPlatform(),
    identifierCoverage(COVERAGE_DAYS),
  ]);
  // Only "on" or "off" leaves `switchStates`. No setting's value reaches the page.
  return { switches: switchStates(process.env), week, month, lastOk, coverage };
}

function fmtWhen(at: Date): string {
  return new Date(at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: REPORT_TZ });
}

const COULD_NOT_LOAD = 'This could not be loaded. Try again in a minute.';

const CARD = 'bg-white rounded-xl border border-gray-200';

function OnOff({ on }: { on: boolean }) {
  // A word and an icon as well as a colour, so the state never rests on colour alone.
  return (
    <span
      className={`inline-flex w-16 flex-shrink-0 items-center justify-center gap-1 rounded-full border px-2 py-1 text-xs font-semibold ${
        on ? 'border-green-200 bg-green-50 text-green-800' : 'border-gray-200 bg-gray-100 text-gray-600'
      }`}
    >
      {on ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Minus className="h-3.5 w-3.5" aria-hidden="true" />}
      {on ? 'On' : 'Off'}
    </span>
  );
}

/** The four counts of one period, as four cells. A failure or a missing answer stands out; a zero steps back. */
function CountCells({ counts }: { counts: SendCounts }) {
  return (
    <>
      {SEND_ENDS.map(({ state }, i) => {
        const n = counts[state];
        const bad = (state === 'failed' || state === 'unknown') && n > 0;
        return (
          <td
            key={state}
            className={`px-3 py-2.5 text-right tabular-nums ${i === 0 ? 'border-l border-gray-200' : ''} ${
              bad ? 'font-semibold text-red-700' : n > 0 ? 'text-navy' : 'text-gray-600'
            }`}
          >
            {n}
          </td>
        );
      })}
    </>
  );
}

function Tile({ label, value }: { label: string; value: number }) {
  return (
    <div className={`${CARD} px-4 py-3`}>
      <dt className="text-xs uppercase tracking-wider text-gray-600 font-semibold">{label}</dt>
      <dd className="mt-1 text-2xl font-semibold text-navy">{value.toLocaleString('en-US')}</dd>
    </div>
  );
}

/**
 * A name, a bar and a figure per row. On a narrow screen the bar drops under the
 * name, so the figure is never pushed off the side.
 */
function CoverageList({ coverage }: { coverage: IdentifierCoverage }) {
  if (coverage.matchable === 0) {
    // The tiles above say why: every booking was opted out, staff, or saved without its origin.
    return <p className={`${CARD} px-4 py-8 text-center text-sm text-gray-600`}>None of these bookings can be matched.</p>;
  }
  return (
    <ul aria-label="What bookings carry" className={`${CARD} divide-y divide-gray-100`}>
      {coverageRows(coverage).map((row) => (
        <li
          key={row.name}
          className="grid grid-cols-[1fr_auto_auto] items-center gap-x-4 gap-y-2 px-4 py-3 text-sm md:grid-cols-[16rem_1fr_3rem_6rem]"
        >
          <span className="font-medium text-navy">{row.name}</span>
          {/* The track is a lighter step of the bar's own colour, so the whole reads as one measure. */}
          <div
            className="col-span-3 row-start-2 h-2 rounded-full bg-navy/15 md:col-span-1 md:col-start-2 md:row-start-1"
            aria-hidden="true"
          >
            <div className="h-2 rounded-full bg-navy" style={{ width: `${row.percent ?? 0}%` }} />
          </div>
          <span className="text-right font-semibold text-navy tabular-nums">{row.percent ?? 0}%</span>
          <span className="text-right text-gray-600 tabular-nums whitespace-nowrap">
            {row.count.toLocaleString('en-US')} of {row.of.toLocaleString('en-US')}
          </span>
        </li>
      ))}
    </ul>
  );
}

export default async function MarketingHealthPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const live = process.env.VERCEL_ENV === 'production';
  // The sample can never show on the live site, whatever the address says.
  const demo = sampleMode((await searchParams).demo);
  const data = demo ? HEALTH_SAMPLE : await load();

  const sends = data.week && data.month ? sendTable(data.week, data.month) : null;
  const coverage = data.coverage;

  return (
    <div className="min-h-screen bg-gray-50 p-6 md:p-10 font-sans">
      <div className="max-w-7xl mx-auto">
        <header className="mb-8 flex items-center justify-between flex-wrap gap-3">
          <h1 className="text-3xl font-serif text-navy">Tracking health</h1>
          {demo && (
            <span className="rounded-full border border-amber-200 bg-amber-50 px-3 py-1 text-sm font-medium text-amber-800">
              Sample data
            </span>
          )}
        </header>

        {!live && !demo && (
          <p role="status" className="mb-8 text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-4">
            Not the live site. Nothing is sent to Google or Meta from here.
          </p>
        )}

        <section className="mb-12" aria-labelledby="switched-on">
          <h2 id="switched-on" className="text-xl font-serif text-navy mb-3">
            Switched on
          </h2>
          <ul className={`${CARD} grid md:grid-cols-2 md:gap-x-8 px-4 py-1`}>
            {data.switches.map((s) => (
              <li
                key={s.name}
                className="flex items-center gap-3 border-b border-gray-100 py-3 last:border-0 md:[&:nth-last-child(2):nth-child(odd)]:border-0"
              >
                <OnOff on={s.on} />
                <div className="min-w-0">
                  <div className="font-medium text-navy text-sm">{s.label}</div>
                  <code className="text-xs text-gray-600 break-all">{s.name}</code>
                </div>
              </li>
            ))}
          </ul>
        </section>

        <section className="mb-12" aria-labelledby="sends">
          <h2 id="sends" className="text-xl font-serif text-navy mb-3">
            Sends
          </h2>
          <dl className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {PLATFORMS.map((p) => {
              const last = data.lastOk?.find((row) => row.platform === p);
              return (
                <div key={p} className={`${CARD} px-4 py-3`}>
                  <dt className="text-xs uppercase tracking-wider text-gray-600 font-semibold">
                    {platformName(p)}, last delivered
                  </dt>
                  <dd className="mt-1 text-navy font-medium">
                    {data.lastOk === null
                      ? 'Could not be loaded'
                      : last
                        ? fmtWhen(last.at)
                        : `None in the last ${RETENTION.sendsDays} days`}
                  </dd>
                </div>
              );
            })}
          </dl>
          <div tabIndex={0} role="region" aria-label="Sends table" className={`${CARD} overflow-x-auto`}>
            <table className="w-full text-sm">
              <thead className="bg-gray-50 border-b border-gray-200 text-left">
                <tr>
                  <th rowSpan={2} scope="col" className="px-4 py-3 font-semibold text-navy align-bottom">
                    Sent to
                  </th>
                  <th rowSpan={2} scope="col" className="px-4 py-3 font-semibold text-navy align-bottom">
                    What
                  </th>
                  <th colSpan={SEND_ENDS.length} scope="colgroup" className="px-3 pt-3 pb-1 font-semibold text-navy text-center border-l border-gray-200">
                    Last 7 days
                  </th>
                  <th colSpan={SEND_ENDS.length} scope="colgroup" className="px-3 pt-3 pb-1 font-semibold text-navy text-center border-l border-gray-200">
                    Last 30 days
                  </th>
                </tr>
                <tr>
                  {['7 days', '30 days'].map((span) =>
                    SEND_ENDS.map(({ state, name }, i) => (
                      <th
                        key={`${span}-${state}`}
                        scope="col"
                        className={`px-3 pb-3 pt-1 text-xs font-semibold text-gray-600 text-right whitespace-nowrap ${
                          i === 0 ? 'border-l border-gray-200' : ''
                        }`}
                      >
                        {name}
                      </th>
                    ))
                  )}
                </tr>
              </thead>
              <tbody>
                {!sends?.length && (
                  <tr>
                    <td colSpan={2 + SEND_ENDS.length * 2} className="px-4 py-8 text-center text-gray-600">
                      {sends ? 'Nothing sent yet.' : COULD_NOT_LOAD}
                    </td>
                  </tr>
                )}
                {sends?.map((row) => (
                  <tr key={`${row.platform} ${row.event}`} className="border-b border-gray-100 last:border-0">
                    <th scope="row" className="px-4 py-2.5 text-left font-medium text-navy whitespace-nowrap">
                      {platformName(row.platform)}
                    </th>
                    <td className="px-4 py-2.5 text-gray-600 whitespace-nowrap">
                      <span className="text-navy">{sendName(row.platform, row.event) ?? row.event}</span>
                      {sendName(row.platform, row.event) && <code className="ml-2 text-xs">{row.event}</code>}
                    </td>
                    <CountCells counts={row.week} />
                    <CountCells counts={row.month} />
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="mb-12" aria-labelledby="matched">
          <h2 id="matched" className="text-xl font-serif text-navy mb-1">
            Bookings we could match
          </h2>
          <p className="text-sm text-gray-600 mb-3">Last {COVERAGE_DAYS} days</p>
          {!coverage || coverage.bookings === 0 ? (
            <p className={`${CARD} px-4 py-8 text-center text-sm text-gray-600`}>
              {coverage ? `No bookings in the last ${COVERAGE_DAYS} days.` : COULD_NOT_LOAD}
            </p>
          ) : (
            <>
              <dl className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
                <Tile label="Bookings" value={coverage.bookings} />
                <Tile label="Origin saved" value={coverage.saved} />
                <Tile label="Opted out" value={coverage.optedOut} />
                <Tile label="Entered by staff" value={coverage.internal} />
                <Tile label="Can be matched" value={coverage.matchable} />
              </dl>
              <CoverageList coverage={coverage} />
            </>
          )}
        </section>

        <section aria-labelledby="checklist">
          <h2 id="checklist" className="text-xl font-serif text-navy mb-3">
            Account checklist
          </h2>
          <div className="grid gap-4 md:grid-cols-2">
            {OWNER_CHECKLIST.map((group) => (
              <div key={group.account} className={`${CARD} p-5`}>
                <h3 className="font-semibold text-navy mb-3">{group.account}</h3>
                <ul className="space-y-3">
                  {group.items.map((item) => (
                    <li key={item.check} className="flex gap-3 text-sm">
                      <Square className="mt-0.5 h-4 w-4 flex-shrink-0 text-gray-600" aria-hidden="true" />
                      <div>
                        <div className="text-navy">{item.check}</div>
                        <div className="mt-0.5 text-xs text-gray-600">{item.where}</div>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
