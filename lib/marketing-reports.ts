import 'server-only';
import { mq, mqSafe, type AdSpendRow } from './marketing-db';
import {
  buildOverview,
  reportPeriods,
  type Overview,
  type PeriodRows,
  type Periods,
  type ReportParams,
} from './marketing-report-math';
import {
  bookingRows,
  orderRows,
  signupRows,
  spendRows as spendRowsFrom,
  type BookingReportRow,
  type OrderReportRow,
  type ReadOptions,
  type SignupReportRow,
} from './marketing-report-queries';
import { sampleRows } from './marketing-report-sample';
import { sampleMode } from './sample-mode';
import { spendCoverage, type SpendCoverageRow } from './spend-queries';
import type { Q } from './sql-types';

// Reads the marketing overview (/admin/marketing) from the live database.
//
// The SQL is in lib/marketing-report-queries.ts and every sum is in
// lib/marketing-report-math.ts, where tests run both. This file only hands them
// the live connection and the time.
//
// The page must open whatever state the database is in. Each read stands alone:
// one that fails is logged and comes back as null, and the page shows "Could
// not load" for the tiles and sections built from it and carries on with the
// rest. A read that meets more rows than it may hold fails the same way: part
// of the rows would look like an answer and read low. Nothing here writes.

const TAG = '[marketing-reports]';

/** A read that `mqSafe` gave up on. Caught below, never passed on. */
class NotRead extends Error {}

/**
 * `mqSafe` as a plain "run this query" function, which is what the query
 * functions take. `mqSafe` answers null for a failed query (and has logged it);
 * here that stops the read it belongs to.
 */
const safe: Q = async <T>(strings: TemplateStringsArray, ...values: unknown[]) => {
  const rows = await mqSafe<T>(strings, ...values);
  if (rows === null) throw new NotRead();
  return rows;
};

function isMissingTable(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && err.code === '42P01');
}

/** A failure in a few words for the log: no query text and no values. */
function describe(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split(':')[0].slice(0, 200);
}

async function read<T>(what: string, run: (q: Q) => Promise<T[]>): Promise<T[] | null> {
  try {
    return await run(safe);
  } catch (err) {
    if (!(err instanceof NotRead)) console.error(`${TAG} ${what} not read`, describe(err));
    return null;
  }
}

/**
 * Online orders are read through `mq` itself, for one case `mqSafe` would
 * report as a failure: the shop tables are only made when the first order is
 * saved (lib/db.ts), so until then they do not exist. That reads the same as
 * "no orders yet", as it does on the main admin page.
 */
async function readOrders(from: string, to: string, opts: ReadOptions): Promise<OrderReportRow[] | null> {
  try {
    return await orderRows(mq, from, to, opts);
  } catch (err) {
    if (isMissingTable(err)) return [];
    console.error(`${TAG} orders not read`, describe(err));
    return null;
  }
}

export interface ConversionRead {
  bookings: BookingReportRow[] | null;
  orders: OrderReportRow[] | null;
  signups: SignupReportRow[] | null;
}

/**
 * Bookings, online orders and signups from `from` to `to` (showroom days as
 * YYYY-MM-DD, both included), each with where it came from. A part that could
 * not be read is null. Never throws.
 */
export async function conversionRows(from: string, to: string, opts: ReadOptions = {}): Promise<ConversionRead> {
  const [bookings, orders, signups] = await Promise.all([
    read('bookings', (q) => bookingRows(q, from, to, opts)),
    readOrders(from, to, opts),
    read('signups', (q) => signupRows(q, from, to, opts)),
  ]);
  return { bookings, orders, signups };
}

/** What the ads cost from `from` to `to`, per campaign per day. Null when it could not be read. Never throws. */
export function spendRows(from: string, to: string): Promise<AdSpendRow[] | null> {
  return read('ad spend', (q) => spendRowsFrom(q, from, to));
}

async function readPeriod(from: string, to: string, opts: ReadOptions): Promise<PeriodRows> {
  const [conversions, spend] = await Promise.all([conversionRows(from, to, opts), spendRows(from, to)]);
  return { ...conversions, spend };
}

/**
 * How far each platform's imported ad spend reaches. Spend is imported by
 * hand, so its newest days are usually missing, and the overview says so
 * (`spendThrough` in lib/marketing-report-math.ts). Null when it could not be
 * read: the overview then goes by the spend rows of the two periods alone.
 * Never throws.
 */
function spendReach(): Promise<SpendCoverageRow[] | null> {
  return read('how far ad spend reaches', (q) => spendCoverage(q));
}

const NOTHING_READ: PeriodRows = { bookings: null, orders: null, signups: null, spend: null };

/**
 * The sums, with a net under them. A row in a shape nobody foresaw must not
 * take the whole page down: it is logged and every part says "Could not load".
 */
function build(
  current: PeriodRows,
  previous: PeriodRows | null,
  params: ReportParams,
  periods: Periods,
  reach: SpendCoverageRow[] | null = null
): Overview {
  try {
    return buildOverview(current, previous, params, periods, reach);
  } catch (err) {
    console.error(`${TAG} overview not built`, describe(err));
    return buildOverview(NOTHING_READ, null, params, periods);
  }
}

/**
 * Everything the overview shows for the settings in the page's address.
 * `sample` says the made-up rows were used instead of the database, which
 * happens only when the address asks for them and this is not the live site.
 * Never throws.
 */
export async function loadOverview(params: ReportParams): Promise<{ overview: Overview; sample: boolean }> {
  // The time is read here and not in the page: a page's own code must give the
  // same answer every time it runs.
  const periods = reportPeriods(params.range, new Date());

  // The one switch every admin screen asks (lib/sample-mode.ts): never on the live site.
  if (sampleMode(params.demo)) {
    const { current, previous } = sampleRows(periods);
    return { overview: build(current, previous, params, periods), sample: true };
  }

  const [current, previous, reach] = await Promise.all([
    readPeriod(periods.from, periods.to, {}),
    // The period before is only added up, so its visitors' paths stay in the database.
    readPeriod(periods.prevFrom, periods.prevTo, { paths: false }),
    spendReach(),
  ]);
  return { overview: build(current, previous, params, periods, reach), sample: false };
}
