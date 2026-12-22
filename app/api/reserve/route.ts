import { NextRequest, NextResponse } from 'next/server';
import { canonicalizeEmail, isValidEmail, normalizePhone } from '@/lib/submissions';
import { elmhurstStore } from '@/data/store';
import { insertReservation, setReservationMeeting, SlotTakenError } from '@/lib/db';
import { sendAdminReservationEmail, sendUserReservationEmail } from '@/lib/email';
import { bookingDateError, isValidSlot } from '@/lib/slots';
import { isOpenSlot } from '@/lib/availability';
import { getClientIp, rateLimit } from '@/lib/rate-limit';
import { describeAttribution, sanitizeAttribution } from '@/lib/attribution';
import { BOOKING_OFFERS, isVirtualSource, offerFromSource } from '@/lib/consult';
import { sendServerLead } from '@/lib/ga-server';
import { bookingEventId, sendServerSchedule } from '@/lib/meta-server';
import { SITE_URL } from '@/lib/site';
import { createVideoMeeting } from '@/lib/teams';

export const runtime = 'nodejs';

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
  gclid?: string; // Google Ads click id, for per-lead attribution
  attribution?: unknown; // first and latest touch (lib/attribution.ts); cleaned below
  bb_check?: string; // honeypot
}

// The page the booking was made on, origin + path only (no query, which can
// carry click ids), for Meta's event_source_url.
function bookingPageUrl(referer: string | null): string {
  try {
    if (referer) {
      const u = new URL(referer);
      return `${u.origin}${u.pathname}`;
    }
  } catch {
    // fall through
  }
  return `${SITE_URL.replace(/\/$/, '')}/appointment`;
}

function isFormPost(req: NextRequest): boolean {
  return req.headers.get('content-type')?.includes('form') ?? false;
}

export async function POST(req: NextRequest) {
  let payload: ReservePayload;
  try {
    payload = (await req.json()) as ReservePayload;
  } catch {
    const form = await req.formData();
    payload = {
      name: form.get('name')?.toString(),
      email: form.get('email')?.toString(),
      phone: form.get('phone')?.toString(),
      date: form.get('date')?.toString(),
      timeSlot: form.get('timeSlot')?.toString() ?? form.get('time_slot')?.toString(),
      mattresses: form.getAll('mattresses').map((v) => v.toString()),
      notes: form.get('notes')?.toString(),
      source: form.get('source')?.toString(),
      preferredTime: form.get('preferredTime')?.toString(),
      gclid: form.get('gclid')?.toString(),
      bb_check: form.get('bb_check')?.toString(),
    };
  }

  // Honeypot — bot filled the hidden field. Pretend success, do nothing.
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

  const { name, email, phone, date, timeSlot, mattresses, notes, source, gclid, preferredTime } =
    payload;

  // Every booking claims a specific date+time and is guarded by the partial
  // unique index, whichever page it came from. `source` only records which page
  // that was, for attribution.
  // Every booking now claims a real date + slot, whichever page it came from —
  // showroom, paid landing page or the national video consult. That is what
  // makes the confirmation carry a calendar invite and the reminder emails fire
  // without a human in the loop. Historical 'request-visit' rows still hold a
  // null date/slot; the partial unique index tolerates them.
  const normalizedEmail = email?.trim().toLowerCase() ?? '';

  // Invalid input → 400 (JSON) or back to the page with an error flag (no-JS form).
  const bad = (msg: string) =>
    isFormPost(req)
      ? NextResponse.redirect(new URL('/locations/elmhurst?reserve=error', req.url), 303)
      : NextResponse.json({ ok: false, error: msg }, { status: 400 });

  if (!name || !normalizedEmail || !isValidEmail(normalizedEmail)) {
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

  // Stash the Google Ads click id alongside the notes. The reservations table
  // has a fixed column set, so folding it in here gives us per-lead attribution
  // (which campaign / keyword produced this booking) without a schema migration.
  // Where the visitor came from (ad, search, link), captured on arrival by
  // AttributionCapture and sent by every booking form. The click id falls back
  // to the one remembered site-wide, so a visitor who landed from an ad and
  // booked on another page still carries it.
  const cleanAttribution = sanitizeAttribution(payload.attribution);
  const cameFrom = describeAttribution(cleanAttribution);
  const cleanNotes = notes?.trim() || '';
  const cleanGclid =
    (gclid?.trim() || cleanAttribution?.last?.gclid || cleanAttribution?.first?.gclid || '').slice(
      0,
      200
    );
  const cleanPreferred = preferredTime?.trim().slice(0, 300) || '';
  const notesParts = [
    cleanPreferred ? `Prefers: ${cleanPreferred}` : '',
    cleanNotes,
    cleanGclid ? `[gclid: ${cleanGclid}]` : '',
  ].filter(Boolean);
  const notesWithAttribution = notesParts.join('\n\n');
  // The saved booking keeps the source in its notes (fixed column set, no
  // migration); the team email shows it in its own "Came from" row instead.
  const notesToSave = [notesWithAttribution, cameFrom ? `[came from: ${cameFrom.oneLine}]` : '']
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
    source: source || 'reserve-elmhurst',
    location: elmhurstStore.slug,
  };

  let reservationId: number;
  try {
    reservationId = await insertReservation(record);
  } catch (err) {
    if (err instanceof SlotTakenError) {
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
        notes: notesWithAttribution || null,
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
    console.warn('[reserve] per-recipient email cap reached; booking saved without confirmation', {
      email: canonicalizeEmail(normalizedEmail),
    });
  }

  // The GA4 booking conversion goes out from here, where no browser setting can
  // drop it (lib/ga-server.ts). The page tells the browser not to send its own.
  const offer = offerFromSource(record.source);
  const leadPromise = sendServerLead({
    cookieHeader: req.headers.get('cookie'),
    leadSource: offer ? BOOKING_OFFERS[offer].source : 'booking',
    bookingType: isVirtualSource(record.source) ? 'virtual' : 'in-person',
  });

  // Same for Meta's Schedule (lib/meta-server.ts). The browser pixel sends it too,
  // with the same event id, and Meta keeps one.
  const eventId = bookingEventId(reservationId);
  const schedulePromise = sendServerSchedule({
    eventId,
    cookieHeader: req.headers.get('cookie'),
    ip: getClientIp(req),
    userAgent: req.headers.get('user-agent'),
    sourceUrl: bookingPageUrl(req.headers.get('referer')),
    email: record.email,
    phone: record.phone,
    firstName: record.name,
    fbclid: cleanAttribution?.last?.fbclid || cleanAttribution?.first?.fbclid,
    optedOut: req.headers.get('sec-gpc') === '1',
    bookingType: isVirtualSource(record.source) ? 'virtual' : 'in-person',
    contentCategory: offer ? BOOKING_OFFERS[offer].source : undefined,
  });

  // Both sends are independent and non-fatal — run them concurrently so the
  // booking response waits on the slower one, not the sum.
  const [leadSent] = await Promise.all([
    leadPromise,
    schedulePromise,
    sendAdminReservationEmail({
      ...emailPayload,
      notes: notesWithAttribution || null,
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

  // leadSent: the GA4 conversion is already recorded, so the confirmation page
  // must not send a second one.
  // eventId: the browser pixel sends its Schedule with this id so Meta keeps one.
  return NextResponse.json({ ok: true, leadSent, eventId });
}
