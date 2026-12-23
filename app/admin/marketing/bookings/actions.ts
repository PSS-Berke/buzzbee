'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { after } from 'next/server';
import { requireAdmin } from '@/lib/admin-auth';
import { parseOutcomeForm, soldOnAllowed, type OutcomeInput } from '@/lib/outcome-shapes';
import { getBooking, linkedOrderFor, reportOutcome, setOutcome } from '@/lib/outcomes';
import { showroomToday } from '@/lib/slots';

// What the outcome buttons on /admin/marketing/bookings do: save what staff saw
// (showed, no-show, cancelled, bought) and, for a showroom sale, tell Google and
// Meta once the page has answered.
//
// A press here can end up as a sale reported to the ad platforms, which cannot
// be taken back. So every press is checked twice over: that it comes from our
// own admin page with the password (`requireAdmin`), and that every value in it
// is one the form could really have sent. The amount and the date are read as
// if a stranger had typed them.

const PATH = '/admin/marketing/bookings';

/** How a press ended, as one word. The page turns it into a short line next to the booking. */
type Status = 'saved' | 'not_live' | 'booking' | 'outcome' | 'amount' | 'date' | 'paid' | 'error';

/**
 * Where to send the browser afterwards: the same page of the same list, at the
 * booking that was pressed. Only values this code recognises go into the address.
 */
function backTo(form: FormData, status: Status): string {
  const text = (name: string) => {
    const value = form.get(name);
    return typeof value === 'string' ? value.trim() : '';
  };
  const query = new URLSearchParams();
  if (/^[1-9]\d{0,3}$/.test(text('page')) && text('page') !== '1') query.set('page', text('page'));
  if (text('view') === 'waiting') query.set('view', 'waiting');
  if (text('demo') === '1') query.set('demo', '1');
  query.set('status', status);
  const row = /^[1-9]\d{0,14}$/.test(text('booking')) ? text('booking') : '';
  if (row) query.set('row', row);
  return `${PATH}?${query}${row ? `#booking-${row}` : ''}`;
}

async function save(input: OutcomeInput, today: string): Promise<Status> {
  // Only the live site saves: a preview may share its database. Said here,
  // before anything is read, so a preview needs no database to say it.
  if (process.env.VERCEL_ENV !== 'production') return 'not_live';
  try {
    const record = await getBooking(input.reservationId);
    if (!record) return 'booking';
    if (input.outcome === 'sold' && !soldOnAllowed(input.soldOn, record.booking.created_at, today)) return 'date';

    // Which online order a website sale belongs to is looked up here, never
    // taken from the form.
    const webOrder = input.paidVia === 'website' ? await linkedOrderFor(input.reservationId) : null;
    const result = await setOutcome({ ...input, webOrderNumber: webOrder?.order_number ?? null });
    if (!result.saved) return result.reason === 'not_live' ? 'not_live' : 'booking';
  } catch (err) {
    // Only the start of the message: after a colon Postgres quotes the value it
    // choked on, and the values here are a customer's booking.
    const message = err instanceof Error ? err.message : String(err);
    console.error('[bookings] outcome not saved', message.split(':')[0].slice(0, 200));
    return 'error';
  }

  // Staff do not wait for Google and Meta. `reportOutcome` reads the saved row
  // itself, never throws, and sends each report once however often it is called,
  // so a double press cannot report a sale twice. A report a platform refused
  // earlier is tried again by this same call, and by the nightly job
  // (lib/marketing-jobs.ts) when nobody presses.
  after(() => reportOutcome(input.reservationId));
  revalidatePath(PATH);
  revalidatePath('/admin/marketing');
  return 'saved';
}

/** One press of an outcome button, or of "Save" under "Bought". Works as a plain form post, with or without scripts. */
export async function saveOutcome(form: FormData): Promise<void> {
  await requireAdmin();

  const field = (name: string) => {
    const value = form.get(name);
    return typeof value === 'string' ? value : null;
  };
  const today = showroomToday();
  const parsed = parseOutcomeForm(
    { booking: field('booking'), outcome: field('outcome'), amount: field('amount'), sold_on: field('sold_on'), paid_via: field('paid_via') },
    today
  );
  const status = parsed.ok ? await save(parsed.value, today) : parsed.error;
  redirect(backTo(form, status));
}
