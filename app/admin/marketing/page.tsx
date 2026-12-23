import Link from 'next/link';
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, ChevronsUpDown, FlaskConical, Minus } from 'lucide-react';
import { BookingTimes, TrendChart, WaitBars } from '@/components/admin/charts';
import {
  COLUMNS,
  CREDITS,
  DIMENSIONS,
  RANGES,
  fmtChange,
  fmtCount,
  fmtDay,
  fmtMoney,
  parseReportParams,
  reportHref,
  type ReportParams,
  type SortKey,
  type Tile,
} from '@/lib/marketing-report-math';
import { loadOverview } from '@/lib/marketing-reports';

// The marketing overview: what came in over a period (bookings, showroom
// sales, online orders, signups), what the ads cost, and which channel,
// campaign, ad, keyword or page it came through.
//
// Staff only, and it reads the database on every visit: never built ahead of
// time. Every number is worked out in lib/marketing-report-math.ts. This file
// only lays them out.
//
// The page opens whatever state the database is in. A part that cannot be read
// says "Could not load" in its own place, a part with nothing in it says "No
// data yet", and the rest of the page is shown as usual.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const metadata = { title: 'Marketing overview · Admin · Busby' };

const PILL = 'block px-3 py-1.5 border rounded-full text-sm font-medium';
const PILL_OFF = 'bg-white border-gray-200 text-navy hover:bg-gray-50';
const PILL_ON = 'bg-navy border-navy text-white hover:bg-navy/90';

/** One row of choices, as links: the open one is filled in. Every link is made of fixed words only (`reportHref`). */
function Pills<K extends string>({
  name,
  options,
  current,
  hrefFor,
}: {
  name: string;
  options: ReadonlyArray<{ key: K; label: string }>;
  current: K;
  hrefFor: (key: K) => string;
}) {
  return (
    <div role="group" aria-label={name} className="flex flex-wrap items-center gap-2">
      <span aria-hidden="true" className="w-16 text-xs font-semibold uppercase tracking-wider text-gray-600">
        {name}
      </span>
      <ul className="flex flex-wrap gap-2">
        {options.map((o) => (
          <li key={o.key}>
            {/* No fetching ahead: every one of these links would read the database. */}
            <Link
              href={hrefFor(o.key)}
              prefetch={false}
              scroll={false}
              aria-current={o.key === current ? 'true' : undefined}
              className={`${PILL} ${o.key === current ? PILL_ON : PILL_OFF}`}
            >
              {o.label}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Stands in for a number there is none of (no spend, so no cost per booking). */
function Nothing() {
  return (
    <>
      <span aria-hidden="true">–</span>
      <span className="sr-only">None</span>
    </>
  );
}

function shown(value: number | null, money: boolean) {
  if (value === null) return <Nothing />;
  return money ? fmtMoney(value) : fmtCount(value);
}

/** The line under a tile's number: up or down against the period before. Not shown when there is nothing to compare with. */
function Change({ tile, before }: { tile: Tile; before: string }) {
  if (tile.change === null) return null;
  const flat = tile.change === 0;
  const up = tile.change > 0;
  // Green for good news and red for bad: more bookings is good, a higher cost per booking is not. Ad spend is neither.
  const good = flat || tile.upIsGood === null ? null : up === tile.upIsGood;
  const tone = good === null ? 'text-gray-600' : good ? 'text-green-700' : 'text-red-700';
  const Icon = flat ? Minus : up ? ArrowUp : ArrowDown;
  return (
    <p className={`mt-1.5 flex items-center gap-1 text-xs font-semibold ${tone}`}>
      <Icon aria-hidden="true" size={14} className="shrink-0" />
      <span>
        {!flat && <span className="sr-only">{up ? 'Up ' : 'Down '}</span>}
        {flat ? 'No change' : fmtChange(tile.change)} <span className="font-normal text-gray-600">vs the {before} before</span>
      </span>
    </p>
  );
}

function Empty({ failed }: { failed: boolean }) {
  return <p className="px-4 py-10 text-center text-sm text-gray-600">{failed ? 'Could not load' : 'No data yet'}</p>;
}

const HEAD = 'px-4 py-3 font-semibold text-navy whitespace-nowrap';

/** A column heading that sorts the table by its column. Pressing the open one turns the order around. */
function SortHead({ params, column, label, numeric }: { params: ReportParams; column: SortKey; label: string; numeric: boolean }) {
  const open = params.sort === column;
  const usual = column === 'name' ? 'asc' : 'desc';
  const next = open ? (params.dir === 'asc' ? 'desc' : 'asc') : usual;
  const Icon = !open ? ChevronsUpDown : params.dir === 'asc' ? ChevronUp : ChevronDown;
  return (
    <th
      scope="col"
      aria-sort={open ? (params.dir === 'asc' ? 'ascending' : 'descending') : undefined}
      className={`${HEAD} ${numeric ? 'text-right' : 'text-left'}`}
    >
      <Link
        href={reportHref(params, { sort: column, dir: next })}
        prefetch={false}
        scroll={false}
        className={`inline-flex items-center gap-1 hover:underline ${numeric ? 'flex-row-reverse' : ''}`}
      >
        {label}
        <Icon aria-hidden="true" size={14} className={open ? 'text-navy' : 'text-gray-500'} />
      </Link>
    </th>
  );
}

export default async function MarketingOverviewPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const asked = parseReportParams(await searchParams);
  const { overview, sample } = await loadOverview(asked);
  // The links below only carry "sample" along when the sample is what is on screen.
  const params: ReportParams = { ...asked, demo: sample };

  const { periods, tiles, trend, table, wait, times } = overview;
  const range = RANGES.find((r) => r.key === params.range) ?? RANGES[1];
  const dimension = DIMENSIONS.find((d) => d.key === params.by) ?? DIMENSIONS[0];
  const twoYears = periods.from.slice(0, 4) !== periods.to.slice(0, 4);
  const trendEmpty = trend ? trend.every((d) => d.bookings === 0 && d.orders === 0) : false;

  return (
    <div className="min-h-screen bg-gray-50 p-6 md:p-10 font-sans">
      <div className="max-w-7xl mx-auto">
        <header className="mb-6 flex items-start justify-between flex-wrap gap-3">
          <div>
            <h1 className="text-3xl font-serif text-navy">Marketing overview</h1>
            <p className="text-sm text-gray-600 mt-1">
              {fmtDay(periods.from, { year: twoYears })} to {fmtDay(periods.to, { year: true })} · Chicago time
            </p>
          </div>
          {sample && (
            <p className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-amber-200 bg-amber-50 text-sm font-semibold text-amber-800">
              <FlaskConical aria-hidden="true" size={16} />
              Sample data
            </p>
          )}
        </header>

        <div className="mb-6">
          <Pills name="Range" options={RANGES} current={params.range} hrefFor={(key) => reportHref(params, { range: key })} />
        </div>

        <dl className="mb-10 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          {tiles.map((tile) => (
            <div key={tile.key} className="bg-white rounded-xl border border-gray-200 p-4">
              <dt className="text-sm text-gray-600">{tile.label}</dt>
              <dd className="mt-1">
                {tile.failed ? (
                  <span className="block py-1 text-sm text-gray-600">Could not load</span>
                ) : (
                  <span className="block text-2xl font-bold text-navy">{shown(tile.value, tile.money)}</span>
                )}
                <Change tile={tile} before={range.label} />
              </dd>
            </div>
          ))}
        </dl>

        <section className="mb-10">
          <h2 className="text-xl font-serif text-navy mb-3">Bookings and online orders per day</h2>
          <div className="bg-white rounded-xl border border-gray-200 p-4">
            {trend && !trendEmpty ? <TrendChart days={trend} /> : <Empty failed={!trend} />}
          </div>
        </section>

        <section className="mb-10">
          <h2 className="text-xl font-serif text-navy mb-3">By {dimension.label.toLowerCase()}</h2>
          <div className="mb-3 flex flex-col gap-2">
            <Pills name="Show by" options={DIMENSIONS} current={params.by} hrefFor={(key) => reportHref(params, { by: key })} />
            <Pills name="Credit" options={CREDITS} current={params.credit} hrefFor={(key) => reportHref(params, { credit: key })} />
          </div>
          {/* "relative" keeps the screen-reader-only words in the far columns inside this frame. Without it they sit past the edge of a phone screen and make the whole page scroll sideways. */}
          <div
            tabIndex={0}
            role="region"
            aria-label={`By ${dimension.label.toLowerCase()} table`}
            className="relative bg-white rounded-xl border border-gray-200 overflow-x-auto"
          >
            {table ? (
              <table className="w-full text-sm">
                <thead className="bg-gray-50 border-b border-gray-200">
                  <tr>
                    <SortHead params={params} column="name" label={dimension.label} numeric={false} />
                    {COLUMNS.map((c) => (
                      <SortHead key={c.key} params={params} column={c.key} label={c.label} numeric />
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {table.rows.length === 0 && (
                    <tr>
                      <td colSpan={COLUMNS.length + 1} className="px-4 py-10 text-center text-gray-600">
                        No data yet
                      </td>
                    </tr>
                  )}
                  {table.rows.map((row) => (
                    <tr key={row.key} className="border-b border-gray-100 last:border-0 align-top">
                      <th scope="row" className="px-4 py-2.5 text-left font-medium text-navy max-w-xs break-words">
                        {row.label}
                        {row.detail && <div className="text-xs font-normal text-gray-600 mt-0.5">{row.detail}</div>}
                      </th>
                      {COLUMNS.map((c) => (
                        <td key={c.key} className="px-4 py-2.5 text-right text-gray-600 tabular-nums whitespace-nowrap">
                          {shown(row[c.key], c.money)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
                {table.rows.length > 0 && (
                  <tfoot className="bg-gray-50 border-t border-gray-200">
                    <tr>
                      <th scope="row" className="px-4 py-3 text-left font-semibold text-navy">
                        All
                      </th>
                      {COLUMNS.map((c) => (
                        <td key={c.key} className="px-4 py-3 text-right font-semibold text-navy tabular-nums whitespace-nowrap">
                          {shown(table.total[c.key], c.money)}
                        </td>
                      ))}
                    </tr>
                  </tfoot>
                )}
              </table>
            ) : (
              <Empty failed />
            )}
          </div>
        </section>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <section>
            <h2 className="text-xl font-serif text-navy mb-1">Days from first visit to booking</h2>
            <p className="text-sm text-gray-600 mb-3">
              {wait
                ? `${fmtCount(wait.counted)} of ${fmtCount(wait.outOf)} bookings have a first visit on record`
                : 'Bookings with a first visit on record'}
            </p>
            <div className="bg-white rounded-xl border border-gray-200 p-4">
              {wait && wait.counted > 0 ? <WaitBars chart={wait} /> : <Empty failed={!wait} />}
            </div>
          </section>

          <section className="lg:col-span-2">
            <h2 className="text-xl font-serif text-navy mb-1">When people book</h2>
            <p className="text-sm text-gray-600 mb-3">Bookings by the weekday and hour they were made · Chicago time</p>
            <div className="bg-white rounded-xl border border-gray-200 p-4">
              {times && times.total > 0 ? <BookingTimes grid={times} /> : <Empty failed={!times} />}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
