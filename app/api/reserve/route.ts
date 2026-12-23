import { randomUUID } from 'node:crypto';
import { after, NextRequest, NextResponse } from 'next/server';
import { isPlainEmail, tidyEmail } from '@/lib/plain-email';
import { canonicalizeEmail, normalizePhone } from '@/lib/submissions';
import { elmhurstStore } from '@/data/store';
import { insertReservation, setReservationMeeting, SlotTakenError } from '@/lib/db';
import { sendAdminReservationEmail, sendUserReservationEmail } from '@/lib/email';
import { bookingDateError, isValidSlot } from '@/lib/slots';
import { isOpenSlot } from '@/lib/availability';
import { getClientIp, rateLimit } from '@/lib/rate-limit';
import { sanitizeAttribution } from '@/lib/attribution';
import { describeAttribution } from '@/lib/attribution-describe';
import {
  bookingIdFromKey,
  bookingMatch,
  matchForOffer,
  reportBooking,
  serverOwnsLead,
  whoHoldsSlot,
} from '@/lib/booking-events';
import { isVirtualSource, knownSource, modeFromSource, offerFromSource } from '@/lib/consult';
import { requestContext, type RequestContext } from '@/lib/request-context';
import { createVideoMeeting } from '@/lib/teams';

export const runtime = 'nodejs';
// The customer has their answer in a second or two. The reports to Google and
// Meta start when the booking is saved and may still be going after that
// answer, and this gives them room to finish when one is slow.
export const maxDuration = 60;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// DATE_RE is structural only — '2026-13-45' passes it. Confirm the value is a
// real calendar date so a bad date 400s cleanly instead of 500-ing at the insert.
function isRealDate(s: string): boolean {
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

interface ReservePayload {
  name?: string;
  email?: string;
  phone?: string;
  date?: string;
  timeSlot?: string;
  mattresses?: string[];
  notes?: string;
  source?: string;
  preferredTime?: string; // free-text "when works for you" on request-a-visit
  attribution?: unknown; // where the visitor came from (lib/attribution.ts); cleaned below
  bookingKey?: unknown; // random key made by the form, once per time it is shown
  optedOut?: unknown; // the page's word that it treated the visitor as opted out; read by requestContext, nowhere else
  bb_check?: string; // honeypot
}

/**
 * Who is behind this request, for tracking: live site or not, opted out, staff,
 * a robot, and where they came from (lib/request-context.ts). Undefined if that
 * cannot be worked out. Then the booking is simply not reported: a booking must
 * never fail over its tracking.
 *
 * The whole of what the form sent is handed over. With it goes the page's word
 * that it treated the visitor as opted out, which the server cannot always see
 * for itself, and which is read there by the same rule as for a signup or a
 * checkout. A plain form post carries no such word and is read from its
 * headers alone.
 */
function visitorBehind(req: NextRequest, payload: ReservePayload): RequestContext | undefined {
  try {
    return requestContext(req, payload);
  } catch (err) {
    console.error('[reserve] could not read the visitor; this booking will not be reported', err);
    return undefined;
  }
}

function isFormPost(req: NextRequest): boolean {
  return req.headers.get('content-type')?.includes('form') ?? false;
}

const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * What the form sent, read once. A request's body can only be read one time:
 * trying it as JSON and then again as a form, as this route used to, failed on
 * the second read and answered every plain form post with a server error.
 *
 * So the request's own content type decides how it is read. Our pages send
 * JSON. A plain form post (a browser with JavaScript off) is read as a form.
 * Anything that cannot be read, or is not a set of fields, counts as an empty
 * form, and a field of the wrong kind (a number where text belongs) counts as
 * left out. Both are then turned away below like any other incomplete form,
 * instead of failing with a server error.
 */
async function readPayload(req: NextRequest): Promise<ReservePayload> {
  try {
    if (isFormPost(req)) {
      const form = await req.formData();
      return {
        name: form.get('name')?.toString(),
        email: form.get('email')?.toString(),
        phone: form.get('phone')?.toString(),
        date: form.get('date')?.toString(),
        timeSlot: form.get('timeSlot')?.toString() ?? form.get('time_slot')?.toString(),
        mattresses: form.getAll('mattresses').map((v) => v.toString()),
        notes: form.get('notes')?.toString(),
        source: form.get('source')?.toString(),
        preferredTime: form.get('preferredTime')?.toString(),
        bb_check: form.get('bb_check')?.toString(),
      };
    }
    const body: unknown = await req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
    const sent = body as Record<string, unknown>;
    return {
      name: text(sent.name),
      email: text(sent.email),
      phone: text(sent.phone),
      date: text(sent.date),
      timeSlot: text(sent.timeSlot),
      mattresses: Array.isArray(sent.mattresses)
        ? sent.mattresses.filter((m): m is string => typeof m === 'string')
        : undefined,
      notes: text(sent.notes),
      source: text(sent.source),
      preferredTime: text(sent.preferredTime),
      attribution: sent.attribution,
      bookingKey: sent.bookingKey,
      optedOut: sent.optedOut,
      // The hidden field, filled in any way at all, marks a robot.
      bb_check: typeof sent.bb_check === 'string' ? sent.bb_check : sent.bb_check ? 'on' : undefined,
    };
  } catch {
    return {};
  }
}

export async function POST(req: NextRequest) {
  const payload = await readPayload(req);

  // Honeypot — bot filled the hidden field. Pretend success, do nothing.
  // The answer carries no event id, and without one the confirmation page
  // counts nothing: a robot must never show up as a booking at Google or Meta.
  if (payload.bb_check && payload.bb_check.trim() !== '') {
    if (isFormPost(req)) {
      return NextResponse.redirect(new URL('/locations/elmhurst?reserve=ok', req.url), 303);
    }
    return NextResponse.json({ ok: true });
  }

  const rl = await rateLimit('reserve', getClientIp(req));
  if (!rl.allowed) {
    if (isFormPost(req)) {
      return NextResponse.redirect(new URL('/locations/elmhurst?reserve=error', req.url), 303);
    }
    return NextResponse.json(
      { ok: false, error: 'Too many requests. Please wait a moment and try again.' },
      { status: 429, headers: { 'Retry-After': String(rl.resetSec) } }
    );
  }

  const { name, email, phone, date, timeSlot, mattresses, notes, source, preferredTime } = payload;

  // Every booking claims a specific date+time and is guarded by the partial
  // unique index, whichever page it came from. `source` only records which page
  // that was, for attribution.
  // Every booking now claims a real date + slot, whichever page it came from —
  // showroom, paid landing page or the national video consult. That is what
  // makes the confirmation carry a calendar invite and the reminder emails fire
  // without a human in the loop. Historical 'request-visit' rows still hold a
  // null date/slot; the partial unique index tolerates them.

  // The address without what the customer cannot see (lib/plain-email.ts). This
  // one, never the one that was sent, is checked, saved, written to and counted.
  const normalizedEmail = tidyEmail(email ?? '');

  // Invalid input → 400 (JSON) or back to the page with an error flag (no-JS form).
  const bad = (msg: string) =>
    isFormPost(req)
      ? NextResponse.redirect(new URL('/locations/elmhurst?reserve=error', req.url), 303)
      : NextResponse.json({ ok: false, error: msg }, { status: 400 });

  // One plain address, with no name or brackets around it. Otherwise the daily
  // limit on confirmations below would take each new spelling for a new inbox.
  if (!name || !isPlainEmail(normalizedEmail)) {
    return bad('Name and a valid email are required.');
  }

  // Phone is required — it's how the showroom chases no-shows and reaches
  // someone who's running late. Stored E.164 so it's dialable as-is.
  const normalizedPhone = normalizePhone(phone ?? '');
  if (!normalizedPhone) {
    return bad('Please enter a valid 10-digit US phone number.');
  }

  // Date and slot are REQUIRED and validated here. They can't be optional: the
  // unique index that prevents double-booking is partial (only non-null
  // date+slot collide), so a null/invalid pair would insert an unconstrained row
  // on every request — previously an unlimited booking + confirmation-email flood.
  if (!date || !DATE_RE.test(date) || !isRealDate(date)) {
    return bad('Please choose a valid date.');
  }
  // No same-day (or past) bookings, nothing past the booking window.
  const dateError = bookingDateError(date);
  if (dateError) {
    return bad(dateError);
  }
  if (!isValidSlot(timeSlot)) {
    return bad('Please choose a valid time slot.');
  }
  // The slot must also be one the showroom is open for on that date (schedule
  // layer, separate from double-booking). Guards against stale forms, direct
  // POSTs to a closed time, and dates closed after someone loaded the page.
  if (!isOpenSlot(date, timeSlot)) {
    return bad('That time isn’t available on the selected date. Please choose an open slot.');
  }

  // The id this booking is known by at Google and Meta. It is built from a
  // random key the form makes once, so a second press of the same form (a lost
  // answer, a double tap) carries the same id and is never counted as a second
  // booking. A request without a usable key gets a fresh id.
  const eid = bookingIdFromKey(payload.bookingKey) ?? `booking-${randomUUID()}`;

  // Who is asking, for tracking only. Nothing below depends on it to save the booking.
  const ctx = visitorBehind(req, payload);
  // The server reports the booking to Google Analytics whenever it is set up
  // to, and the browser is told so it does not send a copy of its own.
  const leadSent = ctx ? serverOwnsLead(ctx) : false;

  // Where the visitor came from (ad, search, link), in plain words. The browser
  // records each arrival (lib/attribution.ts `captureArrival`, called from
  // components/analytics/SiteTracker.tsx) and every booking form sends them.
  // The words go into the saved notes and the team email. The ad click ids
  // themselves are never written there: they are kept apart, in our own record
  // of the booking (lib/booking-events.ts), where they can be removed on time.
  const cameFrom = describeAttribution(sanitizeAttribution(payload.attribution));
  const cleanNotes = notes?.trim() || '';
  const cleanPreferred = preferredTime?.trim().slice(0, 300) || '';
  // What the customer wrote, and nothing else. This is what the team reads.
  const customerNotes = [cleanPreferred ? `Prefers: ${cleanPreferred}` : '', cleanNotes]
    .filter(Boolean)
    .join('\n\n');
  // The saved booking keeps the source in its notes (fixed column set, no
  // migration); the team email shows it in its own "Came from" row instead.
  const notesToSave = [customerNotes, cameFrom ? `[came from: ${cameFrom.oneLine}]` : '']
    .filter(Boolean)
    .join('\n\n');

  const record = {
    name: name.trim(),
    email: normalizedEmail,
    phone: normalizedPhone,
    preferred_date: date,
    time_slot: timeSlot,
    mattresses: mattresses ?? [],
    notes: notesToSave || null,
    // Only a source we know. It decides whether a Teams meeting is made and
    // which page the booking counts under, so it is never taken on trust.
    source: knownSource(source),
    location: elmhurstStore.slug,
  };

  const offer = offerFromSource(record.source);
  const mode = modeFromSource(record.source);

  // The answer to a saved booking, and what the confirmation page needs to
  // count it once:
  // - eventId: the browser's Meta event carries it, so Meta keeps one of the two copies.
  // - leadSent: the server reports to Google Analytics, so the browser must not.
  // - match: the customer's contact details as hashes, for the Meta and Google
  //   tags on that page. Only for a visitor whose booking may be reported at
  //   all, and for the senior page without Meta's (lib/booking-shapes.ts).
  const savedAnswer = () => {
    const match = ctx?.sendable
      ? matchForOffer(bookingMatch({ email: record.email, phone: record.phone, name: record.name }), offer)
      : undefined;
    return NextResponse.json({ ok: true, leadSent, eventId: eid, ...(match ? { match } : {}) });
  };

  let reservationId: number;
  try {
    reservationId = await insertReservation(record);
  } catch (err) {
    if (err instanceof SlotTakenError) {
      // Taken by this same visitor a moment ago, with the same kind of booking?
      // Then they are booked, and are told so (lib/booking-report.ts
      // `whoHoldsSlotWith`). The booking was reported when it was saved, so the
      // server sends nothing again either way.
      const holder = await whoHoldsSlot({
        date,
        slot: timeSlot,
        email: normalizedEmail,
        source: record.source,
        eid,
      });
      if (holder !== 'someone_else') {
        if (isFormPost(req)) {
          return NextResponse.redirect(new URL('/locations/elmhurst?reserve=ok', req.url), 303);
        }
        // This very form's own booking: its first answer was lost on the way,
        // so here it is again, and the confirmation page counts the booking.
        if (holder === 'this_form') return savedAnswer();
        // Their booking from another form. It was counted then; `duplicate`
        // tells the confirmation page to count nothing now.
        return NextResponse.json({ ok: true, duplicate: true, eventId: eid, leadSent });
      }
      return NextResponse.json(
        { ok: false, error: 'That time was just booked. Please pick another.', code: 'slot_taken' },
        { status: 409 }
      );
    }
    console.error('[reserve] db insert failed', err);
    if (isFormPost(req)) {
      return NextResponse.redirect(
        new URL('/locations/elmhurst?reserve=error', req.url),
        303
      );
    }
    return NextResponse.json(
      { ok: false, error: 'Something on our end. Try again in a moment.' },
      { status: 500 }
    );
  }

  // The booking is saved. Keeping our own record of where it came from, and
  // reporting it to Google and Meta, starts right here and is waited for by
  // nobody (lib/booking-events.ts): a slow Google or Meta never keeps the
  // customer waiting, and `after` sees the report through once they have their
  // answer.
  //
  // It starts now, and not after that answer, because our record is how a
  // second press of this same form is recognised (`whoHoldsSlot` above). The
  // Teams meeting and the emails below take seconds. A visitor who lost their
  // signal and pressed again inside those seconds used to find no record yet,
  // and then their browser counted nothing for the booking.
  if (ctx) {
    reportBooking(
      {
        ctx,
        eid,
        reservationId,
        record: { email: record.email, phone: record.phone, name: record.name },
        offer,
        mode,
      },
      (work) => after(work)
    );
  }

  // Video bookings get a Teams meeting on the Busby calendar, and the link goes
  // into the emails below. Any failure here is logged and the booking carries on
  // without a link: the team alert then says to send one by hand, as before.
  let meetingUrl: string | null = null;
  if (isVirtualSource(record.source)) {
    try {
      const meeting = await createVideoMeeting({
        name: record.name,
        email: record.email,
        phone: record.phone,
        date: record.preferred_date,
        timeSlot: record.time_slot,
        mattresses: record.mattresses,
        // The kiosk calendar gets what the customer wrote, not the ad attribution.
        notes: customerNotes || null,
      });
      if (meeting) {
        meetingUrl = meeting.joinUrl;
        await setReservationMeeting(reservationId, meeting.joinUrl, meeting.eventId).catch((err) =>
          // The emails still carry the link; only the reminders will lack it.
          console.error('[reserve] could not save meeting link', err)
        );
      }
    } catch (err) {
      console.error('[reserve] Teams meeting failed; team must send a link by hand', err);
    }
  }
  const emailPayload = { ...record, meeting_url: meetingUrl };

  // Per-recipient cap on the CUSTOMER confirmation, applied only AFTER a
  // successful booking — so slot-taken/failed retries never burn a real
  // customer's daily allowance, and the booking is never blocked. Over the cap
  // the booking is still saved; we just skip the (duplicate-looking) email.
  // The team notification fires unconditionally (they want every booking).
  const emailRl = await rateLimit('reserveEmail', canonicalizeEmail(normalizedEmail));
  if (!emailRl.allowed) {
    // The booking's number, not the address: logs are no place for a customer's email.
    console.warn('[reserve] per-recipient email cap reached; booking saved without confirmation', {
      reservationId,
    });
  }

  // The two emails are independent and non-fatal. Run them together so the
  // booking response waits on the slower one, not the sum.
  await Promise.all([
    sendAdminReservationEmail({
      ...emailPayload,
      notes: customerNotes || null,
      came_from: cameFrom?.lines,
    }).catch((err) =>
      console.error('[reserve] admin notification failed', err)
    ),
    emailRl.allowed
      ? sendUserReservationEmail(emailPayload).catch((err) =>
          console.error('[reserve] user email failed', err)
        )
      : Promise.resolve(),
  ]);

  if (isFormPost(req)) {
    return NextResponse.redirect(new URL('/locations/elmhurst?reserve=ok', req.url), 303);
  }

  return savedAnswer();
}
