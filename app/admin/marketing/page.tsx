import Link from 'next/link';
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, ChevronsUpDown, FlaskConical, Minus } from 'lucide-react';
import { BookingTimes, TREND_TITLES, TrendChart, WaitBars } from '@/components/admin/charts';
import { requireAdminPage } from '@/lib/admin-auth';
import {
  ALL_ROW_COST,
  CREDITS,
  DIMENSIONS,
  RANGES,
  WAIT_COUNTED_FROM,
  columnsFor,
  fmtChange,
  fmtCount,
  fmtDay,
  fmtMoney,
  fmtSpendDays,
  parseReportParams,
  reportHref,
  trendGrain,
  type ReportParams,
  type SortKey,
  type Tile,
} from '@/lib/marketing-report-math';
import { loadOverview } from '@/lib/marketing-reports';
import { sampleMode } from '@/lib/sample-mode';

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

/**
 * Stands in for a number that is not there. Usually there is none (no spend,
 * so no cost per booking). `unread` is the other case: the number exists and
 * could not be read, and a screen reader is told so.
 */
function Nothing({ unread = false }: { unread?: boolean }) {
  return (
    <>
      <span aria-hidden="true">–</span>
      <span className="sr-only">{unread ? 'Could not load' : 'None'}</span>
    </>
  );
}

function shown(value: number | null, money: boolean, unread = false) {
  if (value === null) return <Nothing unread={unread} />;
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

// Ten columns have to fit a laptop screen. So the number columns are kept
// narrow, and their headings break onto a second line ("Online / sales")
// before the table is made to scroll sideways.
const HEAD = 'py-3 font-semibold text-navy align-bottom leading-tight';
const NAME_CELL = 'px-4';
const NUMBER_CELL = 'px-2.5 last:pr-4 text-right';
/**
 * A row's name up to this length stays on one line on a laptop or wider
 * ("Entered by staff", "Typed the address or a bookmark"). Only a longer one,
 * such as a campaign's full name or a long page address, may wrap there. On a
 * narrower screen any name may wrap, to leave the numbers their room.
 */
const ONE_LINE_CHARS = 32;
const SHORT_NAME = 'max-xl:min-w-36 xl:whitespace-nowrap';
const LONG_NAME = 'min-w-36 xl:min-w-56 max-w-xs break-words';

/**
 * The two lines a number column's heading is written on. It breaks in one
 * place only: after its opening words when it has them ("Of these: / showed
 * up"), else before its last word ("Cost per / booking"). A one-word heading
 * has no second line.
 */
function headLines(label: string): [string, string | undefined] {
  const opening = label.indexOf(': ');
  if (opening !== -1) return [label.slice(0, opening + 1), label.slice(opening + 2)];
  const words = label.split(' ');
  const lastWord = words.length > 1 ? words.pop() : undefined;
  return [words.join(' '), lastWord];
}

/**
 * A column heading that sorts the table by its column. Pressing the open one
 * turns the order around.
 *
 * Over a number column the arrow sits before the heading and never leaves it,
 * and the heading breaks in one place only (`headLines`). Both lines then end
 * where the numbers under them end. `note` is a smaller line under the heading
 * and part of it: the days the ad spend is known for ("through Dec 20").
 */
function SortHead({
  params,
  column,
  label,
  numeric,
  note,
}: {
  params: ReportParams;
  column: SortKey;
  label: string;
  numeric: boolean;
  note?: string;
}) {
  const open = params.sort === column;
  const usual = column === 'name' ? 'asc' : 'desc';
  const next = open ? (params.dir === 'asc' ? 'desc' : 'asc') : usual;
  const Icon = !open ? ChevronsUpDown : params.dir === 'asc' ? ChevronUp : ChevronDown;
  const arrow = <Icon aria-hidden="true" size={14} className={`inline-block align-[-2px] ${open ? 'text-navy' : 'text-gray-500'}`} />;
  const [firstLine, secondLine] = headLines(label);
  return (
    <th
      scope="col"
      aria-sort={open ? (params.dir === 'asc' ? 'ascending' : 'descending') : undefined}
      className={`${HEAD} ${numeric ? NUMBER_CELL : `${NAME_CELL} text-left whitespace-nowrap`}`}
    >
      <Link
        href={reportHref(params, { sort: column, dir: next })}
        prefetch={false}
        scroll={false}
        className="hover:underline"
      >
        {numeric ? (
          <>
            <span className="whitespace-nowrap">
              {arrow} {firstLine}
            </span>
            {secondLine && <> <span className="whitespace-nowrap">{secondLine}</span></>}
          </>
        ) : (
          <>
            {label} {arrow}
          </>
        )}
      </Link>
      {/* The space keeps the two apart when the heading is read out as one name. */}
      {note && (
        <>
          {' '}
          <span className="block mt-0.5 text-xs font-normal text-gray-600 whitespace-nowrap">{note}</span>
        </>
      )}
    </th>
  );
}

export default async function MarketingOverviewPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireAdminPage();
  const address = await searchParams;
  // Whether the sample is asked for is read the way every other admin screen
  // reads it (lib/sample-mode.ts): "demo=1", given once, and never on the live site.
  const asked: ReportParams = { ...parseReportParams(address), demo: sampleMode(address.demo) };
  const { overview, sample } = await loadOverview(asked);
  // The links below only carry "sample" along when the sample is what is on screen.
  const params: ReportParams = { ...asked, demo: sample };

  const { periods, tiles, trend, table, wait, times } = overview;
  const range = RANGES.find((r) => r.key === params.range) ?? RANGES[1];
  const dimension = DIMENSIONS.find((d) => d.key === params.by) ?? DIMENSIONS[0];
  // A breakdown that spend cannot be split by has no spend columns.
  const columns = columnsFor(params.by);
  const twoYears = periods.from.slice(0, 4) !== periods.to.slice(0, 4);
  // The days the ad spend is known for, in words, when those are not the whole
  // period. They stand beside every name of a number built on that spend, and
  // are all the page says about it: the number under it is for those days.
  const spendNote = fmtSpendDays({ since: overview.spendSince, through: overview.spendThrough }, periods.to);
  const trendEmpty = trend ? trend.points.every((p) => p.bookings === 0 && p.orders === 0) : false;
  const trendTitle = TREND_TITLES[trend?.grain ?? trendGrain(periods.days)];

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
          {tiles.map((tile) => {
            const spendDays = fmtSpendDays(tile, periods.to);
            return (
              <div key={tile.key} className="bg-white rounded-xl border border-gray-200 p-4">
                <dt className="text-sm text-gray-600">
                  {tile.label}
                  {/* On a line of its own under the name, as over the table's two spend columns. The space keeps the two apart when read out. */}
                  {spendDays && (
                    <>
                      {' '}
                      <span className="block text-xs">{spendDays}</span>
                    </>
                  )}
                </dt>
                <dd className="mt-1">
                  {tile.failed ? (
                    <span className="block py-1 text-sm text-gray-600">Could not load</span>
                  ) : (
                    <span className="block text-2xl font-bold text-navy">{shown(tile.value, tile.money)}</span>
                  )}
                  <Change tile={tile} before={range.label} />
                </dd>
              </div>
            );
          })}
        </dl>

        <section className="mb-10">
          <h2 className="text-xl font-serif text-navy mb-3">{trendTitle}</h2>
          <div className="bg-white rounded-xl border border-gray-200 p-4">
            {trend && !trendEmpty ? <TrendChart trend={trend} /> : <Empty failed={!trend} />}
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
                    {columns.map((c) => (
                      <SortHead
                        key={c.key}
                        params={params}
                        column={c.key}
                        label={c.label}
                        numeric
                        note={c.key === 'spend' || c.key === 'cost' ? spendNote : undefined}
                      />
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {table.rows.length === 0 && (
                    <tr>
                      <td colSpan={columns.length + 1} className="px-4 py-10 text-center text-gray-600">
                        No data yet
                      </td>
                    </tr>
                  )}
                  {table.rows.map((row) => (
                    <tr key={row.key} className="border-b border-gray-100 last:border-0 align-top">
                      <th
                        scope="row"
                        className={`${NAME_CELL} py-2.5 text-left font-medium text-navy ${
                          row.label.length <= ONE_LINE_CHARS ? SHORT_NAME : LONG_NAME
                        }`}
                      >
                        {row.label}
                        {row.detail && <div className="text-xs font-normal text-gray-600 mt-0.5">{row.detail}</div>}
                      </th>
                      {columns.map((c) => (
                        <td key={c.key} className={`${NUMBER_CELL} py-2.5 text-gray-600 tabular-nums whitespace-nowrap`}>
                          {shown(row[c.key], c.money, table.unread.includes(c.key))}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
                {table.rows.length > 0 && (
                  <tfoot className="bg-gray-50 border-t border-gray-200">
                    <tr>
                      <th scope="row" className={`${NAME_CELL} py-3 text-left font-semibold text-navy`}>
                        All
                      </th>
                      {columns.map((c) =>
                        table.unread.includes(c.key) ? (
                          // The same words as on this number's tile, so an empty column is not read as "no ad spend".
                          <td key={c.key} className={`${NUMBER_CELL} py-3 text-xs text-gray-600`}>
                            Could not load
                          </td>
                        ) : (
                          // Under "Cost per booking" this row holds all ad spend over every booking, as its tile does. The title says so.
                          <td
                            key={c.key}
                            title={c.key === 'cost' ? ALL_ROW_COST : undefined}
                            className={`${NUMBER_CELL} py-3 font-semibold text-navy tabular-nums whitespace-nowrap`}
                          >
                            {shown(table.total[c.key], c.money)}
                          </td>
                        )
                      )}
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
            {/* Says what "first visit" is counted from: `daysToBook` in lib/marketing-report-math.ts. */}
            <p className="text-sm text-gray-600 mb-3">
              {WAIT_COUNTED_FROM}
              {wait ? ` · ${fmtCount(wait.counted)} of ${fmtCount(wait.outOf)} bookings` : ''}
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
