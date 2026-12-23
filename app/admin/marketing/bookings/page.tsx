import { Check, ChevronDown, CircleAlert, Download, Send, ShoppingBag } from 'lucide-react';
import Link from 'next/link';
import { requireAdminPage } from '@/lib/admin-auth';
import type { Touch } from '@/lib/attribution';
import { channelLabel } from '@/lib/channels';
import {
  dataManagerFile,
  googleAdsFile,
  leftOutCount,
  leftOutReasons,
  type FileFormat,
  type OfflineFile,
} from '@/lib/offline-conversions';
import type { BookingListRow, SoldRow } from '@/lib/outcome-queries';
import { sampleBookings, sampleSold } from '@/lib/outcome-sample';
import {
  AMOUNT_PATTERN,
  OUTCOME_LABELS,
  PAID_VIAS,
  PAID_VIA_LABELS,
  REPORTING_LABELS,
  cameFrom,
  chicagoDay,
  reportingState,
  storedPath,
  type Outcome,
} from '@/lib/outcome-shapes';
import { countBookings, listBookings, reportingFacts, soldForExport, storeSalesOn } from '@/lib/outcomes';
import { sampleMode } from '@/lib/sample-mode';
import { addDays, formatSlot, showroomToday } from '@/lib/slots';
import { REPORT_TZ } from '@/lib/tracking-config';
import { saveOutcome } from './actions';

// Staff only, and it reads the database on every visit: never built ahead of time.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const metadata = { title: 'Bookings · Admin · Busby' };

// Every booking with where it came from, and the buttons staff press after the
// visit: showed, no-show, cancelled, bought. A showroom sale recorded here is
// what gets reported back to Google and Meta (lib/outcomes.ts), so the ad that
// brought the guest is credited with it.
//
// Everything on this page is a plain form or a plain link, so it works on the
// showroom tablet even before the page's scripts have loaded.

const PATH = '/admin/marketing/bookings';
const PAGE_SIZE = 50;
/** The download links cover sales of this many days back. */
const FILE_DAYS = 90;

type View = 'all' | 'waiting';

/** The line shown next to a booking after one of its buttons was pressed (actions.ts sends the word). */
const STATUS: Readonly<Record<string, { text: string; good?: boolean }>> = {
  saved: { text: 'Saved', good: true },
  not_live: { text: 'Not saved: this is not the live site' },
  booking: { text: 'Not saved: booking not found' },
  outcome: { text: 'Not saved: not a valid choice' },
  amount: { text: 'Not saved: the amount must be from $1 to $25,000' },
  date: { text: 'Not saved: the sale date must be from the booking date to today' },
  paid: { text: 'Not saved: choose where it was paid' },
  error: { text: 'Not saved: the database did not answer. Try again in a minute.' },
};

function money(cents: number): string {
  return (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

/** "Mon, Dec 21" from a YYYY-MM-DD day, with no time zone in play. */
function dayLabel(day: string | null): string {
  if (!day) return 'No date';
  const [y, m, d] = day.split('-').map(Number);
  if (!y || !m || !d) return day;
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/** "Dec 21" on the showroom's calendar. Empty when the moment cannot be read. */
function shortDate(at: Date | string | null | undefined): string {
  if (!at) return '';
  const moment = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(moment.getTime())) return '';
  return moment.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: REPORT_TZ });
}

/** The address of this screen with the given page and list. Only known values go in. */
function hrefFor(opts: { page?: number; view: View; demo: boolean }): string {
  const query = new URLSearchParams();
  if (opts.page && opts.page > 1) query.set('page', String(opts.page));
  if (opts.view === 'waiting') query.set('view', 'waiting');
  if (opts.demo) query.set('demo', '1');
  const text = query.toString();
  return text ? `${PATH}?${text}` : PATH;
}

const PILL =
  'inline-flex items-center gap-1 px-2.5 sm:px-3 py-1.5 rounded-full border text-xs font-medium whitespace-nowrap cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-navy';
const PILL_OFF = 'bg-white border-gray-300 text-navy hover:bg-gray-50';
const PILL_ON = 'bg-navy border-navy text-white hover:bg-navy/90';
const LINK_PILL =
  'px-4 py-2 border rounded-full text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-navy';
const FIELD = 'w-full px-3 py-2 border-2 border-gray-200 rounded-lg text-sm text-navy bg-white focus:border-gold';
/** The small name above each value when a booking is shown as a card (narrow screens). */
const CARD_LABEL = 'lg:hidden block text-xs font-semibold uppercase tracking-wide text-gray-600 mb-0.5';
const CELL = 'block lg:table-cell py-1.5 lg:px-4 lg:py-3 align-top';

/** What every outcome form sends along, so the browser comes back to the same place. */
interface Place {
  page: number;
  view: View;
  demo: boolean;
}

// The booking's field is not called "id" on purpose. A form field with that name
// hides the form's own `id` from scripts, and React then loses track of which
// button was pressed: every press arrived with no outcome.
function PlaceFields({ id, place }: { id: number; place: Place }) {
  return (
    <>
      <input type="hidden" name="booking" value={id} />
      <input type="hidden" name="page" value={place.page} />
      <input type="hidden" name="view" value={place.view} />
      {place.demo && <input type="hidden" name="demo" value="1" />}
    </>
  );
}

/** The arrivals that led to a booking, oldest first: the date and the plain name of each. */
function PathList({ touches }: { touches: Touch[] }) {
  return (
    <details className="mt-1.5 group/path">
      <summary className="inline-flex items-center gap-1 cursor-pointer text-xs font-medium text-navy underline underline-offset-2 list-none [&::-webkit-details-marker]:hidden focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-navy">
        Path
        <span className="text-gray-600 no-underline">({touches.length})</span>
        <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 group-open/path:rotate-180" />
      </summary>
      <ol className="mt-1.5 space-y-1 text-xs text-gray-600">
        {touches.map((touch, i) => (
          <li key={i} className="flex gap-2">
            <span className="w-12 shrink-0 text-navy">{shortDate(touch.at) || '·'}</span>
            <span>{channelLabel(touch)}</span>
          </li>
        ))}
      </ol>
    </details>
  );
}

function CameFrom({ row }: { row: BookingListRow }) {
  if (!row.has_context) return <span className="text-gray-600">Unknown</span>;
  // The list is whatever was saved with the booking. It is cleaned before it is
  // shown, so one odd value in one row cannot take the whole screen down.
  const touches = storedPath(row.touches);
  // The channel under the same plain name the overview gives it.
  const from = cameFrom(row);
  const detail = [row.utm_campaign, row.utm_term].filter(Boolean);
  return (
    <>
      <div className="font-medium text-navy">{from.group}</div>
      {from.detail && <div className="text-gray-600">{from.detail}</div>}
      {detail.length > 0 && <div className="text-xs text-gray-600 break-words">{detail.join(' · ')}</div>}
      {row.opted_out && (
        <span className="inline-block mt-1 px-2 py-0.5 rounded-full bg-gray-100 border border-gray-200 text-xs text-gray-700">
          Opted out
        </span>
      )}
      {touches.length > 0 && <PathList touches={touches} />}
    </>
  );
}

/** What is known about a booking's outcome beyond the lit button: the sale, the report, an online order. */
function OutcomeFacts({ row }: { row: BookingListRow }) {
  const sold = row.outcome === 'sold' && row.sale_cents !== null;
  const order = row.linked_order;
  // Once the sale is recorded as paid with this very order, the line above already names it.
  const showOrder = order && !(sold && row.paid_via === 'website' && row.web_order_number === order.order_number);
  if (!sold && row.reported_cents === null && !showOrder) return null;
  return (
    <ul className="mb-2 space-y-1 text-xs text-gray-600">
      {sold && row.sale_cents !== null && (
        // Each part stays in one piece, so a line never breaks in the middle of a date.
        <li>
          <span className="font-semibold text-navy whitespace-nowrap">Bought {money(row.sale_cents)}</span>
          {row.paid_via && (
            <>
              {' · '}
              <span className="whitespace-nowrap">{PAID_VIA_LABELS[row.paid_via]}</span>
            </>
          )}
          {row.paid_via === 'website' && row.web_order_number && ` · ${row.web_order_number}`}
          {row.sold_on && (
            <>
              {' · '}
              <span className="whitespace-nowrap">{dayLabel(row.sold_on)}</span>
            </>
          )}
        </li>
      )}
      {row.reported_cents !== null && (
        <li className="flex items-center gap-1.5 text-green-800">
          <Send aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
          <span>
            Reported {money(row.reported_cents)}
            {shortDate(row.updated_at) && ` on ${shortDate(row.updated_at)}`}
          </span>
        </li>
      )}
      {showOrder && (
        <li className="flex items-center gap-1.5">
          <ShoppingBag aria-hidden="true" className="w-3.5 h-3.5 shrink-0 text-navy" />
          <span>
            Bought online · {order.order_number} · {money(order.goods_cents)}
          </span>
        </li>
      )}
    </ul>
  );
}

const QUICK_OUTCOMES: readonly Outcome[] = ['showed', 'no_show', 'cancelled'];
const SUMMARY_PILL = `${PILL} list-none [&::-webkit-details-marker]:hidden`;

/** The three outcomes that take one press: Showed, No-show, Cancelled. */
function QuickOutcomes({ row, place, className }: { row: BookingListRow; place: Place; className: string }) {
  return (
    <form action={saveOutcome} className={className}>
      <PlaceFields id={row.id} place={place} />
      {QUICK_OUTCOMES.map((outcome) => {
        const on = row.outcome === outcome;
        return (
          <button
            key={outcome}
            type="submit"
            name="outcome"
            value={outcome}
            aria-pressed={on}
            className={`${PILL} ${on ? PILL_ON : PILL_OFF}`}
          >
            {on && <Check aria-hidden="true" className="w-3.5 h-3.5" />}
            {OUTCOME_LABELS[outcome]}
          </button>
        );
      })}
    </form>
  );
}

function OutcomeControls({ row, today, place }: { row: BookingListRow; today: string; place: Place }) {
  const sold = row.outcome === 'sold';
  const amount = sold && row.sale_cents !== null ? (row.sale_cents / 100).toFixed(2) : '';
  const bookedOn = chicagoDay(row.created_at);
  // The visit date, unless the visit is still to come: a sale cannot be dated in the future.
  const soldOn = row.sold_on ?? (row.visit_date && row.visit_date >= bookedOn && row.visit_date <= today ? row.visit_date : today);
  const paidVia = row.paid_via ?? (row.linked_order ? 'website' : 'showroom');
  return (
    // The buttons are named for what they record. The group is named after the
    // guest, by pointing at the name cell, so a screen reader says whose they are.
    <div role="group" aria-labelledby={`booking-${row.id}-name`} className="flex flex-wrap items-start gap-1.5">
      {!sold && <QuickOutcomes row={row} place={place} className="contents" />}
      <details className="group/sale open:basis-full">
        <summary className={`${SUMMARY_PILL} ${sold ? PILL_ON : PILL_OFF}`}>
          {sold && <Check aria-hidden="true" className="w-3.5 h-3.5" />}
          {OUTCOME_LABELS.sold}
          <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 group-open/sale:rotate-180" />
        </summary>
        <form
          action={saveOutcome}
          className="mt-2 max-w-sm grid grid-cols-2 gap-3 p-3 bg-gray-50 border border-gray-200 rounded-lg"
        >
          <PlaceFields id={row.id} place={place} />
          <input type="hidden" name="outcome" value="sold" />
          <label className="block">
            <span className="block text-xs font-medium text-navy mb-1">Amount ($)</span>
            <input
              name="amount"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              required
              pattern={AMOUNT_PATTERN}
              placeholder="1299.00"
              defaultValue={amount}
              className={FIELD}
            />
          </label>
          <label className="block">
            <span className="block text-xs font-medium text-navy mb-1">Sale date</span>
            <input name="sold_on" type="date" required min={bookedOn} max={today} defaultValue={soldOn} className={FIELD} />
          </label>
          <fieldset className="col-span-2">
            <legend className="text-xs font-medium text-navy mb-1">Paid</legend>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {PAID_VIAS.map((via) => (
                <label key={via} className="inline-flex items-center gap-1.5 text-sm text-navy">
                  <input type="radio" name="paid_via" value={via} required defaultChecked={paidVia === via} className="accent-navy" />
                  {PAID_VIA_LABELS[via]}
                </label>
              ))}
            </div>
          </fieldset>
          <button
            type="submit"
            className="col-span-2 justify-self-start px-4 py-2 bg-gold hover:bg-gold-light text-navy text-sm font-semibold rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-navy"
          >
            Save sale
          </button>
        </form>
      </details>
      {sold && (
        // A recorded sale is not undone by one stray tap: the other three
        // outcomes, each of which wipes the amount, sit one press further away.
        <details className="group/change open:basis-full">
          <summary className={`${SUMMARY_PILL} ${PILL_OFF}`}>
            Change outcome
            <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 group-open/change:rotate-180" />
          </summary>
          <QuickOutcomes row={row} place={place} className="mt-2 flex flex-wrap gap-1.5" />
        </details>
      )}
    </div>
  );
}

function StatusLine({ status }: { status: { text: string; good?: boolean } }) {
  return (
    <p
      role={status.good ? 'status' : 'alert'}
      className={`mb-2 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-medium ${
        status.good ? 'bg-green-50 border-green-200 text-green-800' : 'bg-red-50 border-red-200 text-red-800'
      }`}
    >
      {status.good ? (
        <Check aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
      ) : (
        <CircleAlert aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
      )}
      {status.text}
    </p>
  );
}

function BookingRow({
  row,
  today,
  place,
  status,
}: {
  row: BookingListRow;
  today: string;
  place: Place;
  status?: { text: string; good?: boolean };
}) {
  return (
    <tr
      id={`booking-${row.id}`}
      className="block lg:table-row mb-3 lg:mb-0 p-4 lg:p-0 bg-white border border-gray-200 lg:border-0 lg:border-b lg:border-gray-100 lg:last:border-0 rounded-xl lg:rounded-none scroll-mt-36 target:bg-amber-50"
    >
      <td className={`${CELL} lg:whitespace-nowrap text-navy`}>
        <span className="font-medium">{dayLabel(row.visit_date)}</span>
        {row.time_slot && <span className="lg:block text-xs text-gray-600 lg:mt-0.5"> {formatSlot(row.time_slot)}</span>}
      </td>
      <td id={`booking-${row.id}-name`} className={`${CELL} font-medium text-navy text-base lg:text-sm`}>
        {row.name}
      </td>
      <td className={`${CELL} text-gray-600 lg:whitespace-nowrap`}>
        <span className={CARD_LABEL}>Booked</span>
        {shortDate(row.created_at)}
      </td>
      <td className={`${CELL} lg:max-w-xs`}>
        <span className={CARD_LABEL}>Came from</span>
        <CameFrom row={row} />
      </td>
      <td className={`${CELL} text-gray-600 break-words lg:max-w-[10rem]`}>
        <span className={CARD_LABEL}>Booking page</span>
        {row.page ?? row.source}
      </td>
      <td className={`${CELL} lg:w-[25rem]`}>
        <span className={CARD_LABEL}>Outcome</span>
        {status && <StatusLine status={status} />}
        <OutcomeFacts row={row} />
        <OutcomeControls row={row} today={today} place={place} />
      </td>
    </tr>
  );
}

function FileLink({ format, label, file, demo }: { format: FileFormat; label: string; file: OfflineFile | null; demo: boolean }) {
  const leftOut = file ? leftOutCount(file) : 0;
  // Why sales are not in the file, each reason with its count: what "1 left
  // out" stands for, and why a file can hold fewer sales than were made.
  const reasons = file ? leftOutReasons(file, format) : [];
  return (
    <a
      href={`/api/admin/marketing/offline-conversions?format=${format}&days=${FILE_DAYS}${demo ? '&demo=1' : ''}`}
      title={reasons.length ? `Not in the file: ${reasons.join(', ')}` : undefined}
      className={`${LINK_PILL} inline-flex items-center gap-2 bg-white border-gray-200 text-navy hover:bg-gray-50`}
    >
      <Download aria-hidden="true" className="w-4 h-4" />
      <span>{label}</span>
      {file && (
        <span className="text-xs font-normal text-gray-600">
          {file.rows} {file.rows === 1 ? 'sale' : 'sales'}
          {leftOut > 0 && `, ${leftOut} left out`}
        </span>
      )}
    </a>
  );
}

export default async function MarketingBookingsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireAdminPage();
  const params = await searchParams;
  const one = (name: string) => {
    const value = params[name];
    return typeof value === 'string' ? value : '';
  };

  // Made-up bookings for checking the layout. Never on the live site.
  const demo = sampleMode(params.demo);
  const view: View = one('view') === 'waiting' ? 'waiting' : 'all';
  const page = /^[1-9]\d{0,3}$/.test(one('page')) ? Number(one('page')) : 1;
  const status = Object.hasOwn(STATUS, one('status')) ? STATUS[one('status')] : undefined;
  const statusRow = /^[1-9]\d{0,14}$/.test(one('row')) ? Number(one('row')) : undefined;
  const place: Place = { page, view, demo };

  const now = new Date();
  const today = showroomToday();
  const waiting = view === 'waiting';

  const reporting = reportingState(reportingFacts());
  const sending = reporting !== 'off' && reporting !== 'not_set_up';
  // The upload files carry showroom sales to Google, so they hang on the same
  // switch as the automatic reports. The sample has its own made-up files.
  const files = demo || storeSalesOn();

  let rows: BookingListRow[] | null;
  let total: number | null;
  let sold: SoldRow[] | null;
  if (demo) {
    const sample = sampleBookings(now);
    rows = waiting ? sample.filter((r) => !r.outcome && r.visit_date !== null && r.visit_date <= today) : sample;
    total = rows.length;
    sold = sampleSold(now);
  } else {
    [rows, total, sold] = await Promise.all([
      listBookings({ limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE, waiting, today }),
      countBookings({ waiting, today }),
      files ? soldForExport({ from: addDays(today, -FILE_DAYS), to: today }) : null,
    ]);
  }

  const pages = total === null ? null : Math.max(1, Math.ceil(total / PAGE_SIZE));
  const fileOpts = { conversionName: process.env.GOOGLE_ADS_SALE_CONVERSION_NAME?.trim(), now };
  const statusShownOnRow = Boolean(status && statusRow && rows?.some((r) => r.id === statusRow));

  return (
    <div className="min-h-screen bg-gray-50 p-6 md:p-10 font-sans">
      <div className="max-w-7xl mx-auto">
        <header className="mb-6 flex items-start justify-between flex-wrap gap-4">
          <div>
            <h1 className="text-3xl font-serif text-navy flex items-center flex-wrap gap-3">
              Bookings
              {demo && (
                <span className="px-3 py-1 rounded-full bg-amber-100 border border-amber-300 text-amber-900 text-xs font-sans font-semibold uppercase tracking-wide">
                  Sample data
                </span>
              )}
            </h1>
            <p className="mt-2 inline-flex items-center gap-2 text-sm text-gray-600">
              <span
                aria-hidden="true"
                className={`w-2.5 h-2.5 rounded-full ${sending ? 'bg-green-600' : 'bg-white border-2 border-gray-500'}`}
              />
              Showroom sales to Google and Meta: <strong className="text-navy">{REPORTING_LABELS[reporting]}</strong>
            </p>
          </div>
          {files && (
            <div className="flex flex-wrap gap-2">
              <FileLink
                format="google-ads"
                label="Google Ads file (CSV)"
                file={sold ? googleAdsFile(sold, fileOpts) : null}
                demo={demo}
              />
              <FileLink
                format="data-manager"
                label="Data Manager file (CSV)"
                file={sold ? dataManagerFile(sold, fileOpts) : null}
                demo={demo}
              />
            </div>
          )}
        </header>

        {status && !statusShownOnRow && (
          <div className="mb-4">
            <StatusLine status={status} />
          </div>
        )}

        <nav aria-label="Which bookings" className="mb-4">
          <ul className="flex flex-wrap gap-2">
            {(
              [
                ['all', 'All'],
                ['waiting', 'Needs an outcome'],
              ] as const
            ).map(([key, label]) => (
              <li key={key}>
                <Link
                  href={hrefFor({ view: key, demo })}
                  aria-current={view === key ? 'true' : undefined}
                  className={`${LINK_PILL} block ${view === key ? PILL_ON : 'bg-white border-gray-200 text-navy hover:bg-gray-50'}`}
                >
                  {label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>

        {!rows?.length ? (
          <p className="bg-white rounded-xl border border-gray-200 px-4 py-8 text-center text-sm text-gray-600">
            {!rows
              ? 'Bookings could not be loaded. Try again in a minute.'
              : page > 1
                ? 'No bookings on this page.'
                : waiting
                  ? 'No visit is waiting for an outcome.'
                  : 'No bookings yet.'}
          </p>
        ) : (
          <div
            tabIndex={0}
            role="region"
            aria-label="Bookings table"
            className="lg:bg-white lg:rounded-xl lg:border lg:border-gray-200 lg:overflow-x-auto"
          >
            <table className="block lg:table w-full text-sm">
              <thead className="hidden lg:table-header-group bg-gray-50 border-b border-gray-200 text-left">
                <tr>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy">Visit</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy">Name</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy">Booked</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy">Came from</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy">Booking page</th>
                  <th scope="col" className="px-4 py-3 font-semibold text-navy">Outcome</th>
                </tr>
              </thead>
              <tbody className="block lg:table-row-group">
                {rows.map((row) => (
                  <BookingRow
                    key={row.id}
                    row={row}
                    today={today}
                    place={place}
                    status={status && statusRow === row.id ? status : undefined}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}

        {pages !== null && (pages > 1 || page > 1) && (
          <nav aria-label="Pages" className="mt-5 flex items-center justify-between gap-3 text-sm">
            {page > 1 ? (
              <Link
                // From a page past the end (an old link, a typed number), straight back to the last real one.
                href={hrefFor({ page: Math.min(page - 1, pages), view, demo })}
                rel="prev"
                className={`${LINK_PILL} bg-white border-gray-200 text-navy hover:bg-gray-50`}
              >
                Later visits
              </Link>
            ) : (
              <span />
            )}
            <span className="text-gray-600">
              Page {page} of {pages}
            </span>
            {page < pages ? (
              <Link
                href={hrefFor({ page: page + 1, view, demo })}
                rel="next"
                className={`${LINK_PILL} bg-white border-gray-200 text-navy hover:bg-gray-50`}
              >
                Earlier visits
              </Link>
            ) : (
              <span />
            )}
          </nav>
        )}
      </div>
    </div>
  );
}
