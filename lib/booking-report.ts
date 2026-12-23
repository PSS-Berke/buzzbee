// What the server does about tracking once a booking is saved: keep our own
// record of where it came from, and tell Google Analytics and Meta about it,
// each exactly once and only for a visitor who may be reported. When that
// starts (`startReport`). And what the server answers when a booking is
// refused because its time slot is already held.
//
// lib/booking-events.ts is the door the booking route uses; it hands these
// steps the real database and the real senders. They live here, with those
// handed in, so tests/tracking-booking-sql.spec.ts can run every case with
// plain values: no server, no network, no password.

import type { OwnBooking } from './booking-queries';
import { leadParams, metaPageAddress, scheduleData, type BookingFacts } from './booking-shapes';
import type { BookingOffer, ConsultMode } from './consult';
import { googleContact, metaContact } from './order-events';
import { contextRowFrom } from './request-shapes';
import { syntheticClientId, type GaEventInput, type MetaEventInput } from './server-event-shapes';
import { HASH_RE, type UserMatch } from './tracking-config';
// Types only, so nothing from the server-only modules is loaded here.
import type { TrackingContextInput } from './marketing-db';
import type { RequestContext } from './request-context';
import type { SendKey, SendOutcome, SendResult } from './send-once';

const TAG = '[booking-events]';

// ── The customer's contact details, hashed ──────────────────────────────────

export interface BookingContact {
  email: string;
  phone: string;
  name: string;
}

/**
 * The customer's contact details as SHA-256 hashes, for the confirmation page
 * to hand to the Meta pixel (`em`, `ph`, `fn`, `ln`) and to the Google tag
 * (`gem`, `gph`). Made with the same rules as the server's own copies
 * (lib/order-events.ts), because both platforms match on the hash alone: one
 * stray capital and the booking matches nobody. A detail that is missing is
 * left out.
 */
export function bookingMatch(c: BookingContact): UserMatch {
  const meta = metaContact(c);
  const google = googleContact(c) ?? {};
  const found: Record<keyof UserMatch, unknown> = {
    em: meta.em?.[0],
    ph: meta.ph?.[0],
    fn: meta.fn?.[0],
    ln: meta.ln?.[0],
    gem: google.sha256_email_address,
    gph: google.sha256_phone_number,
  };
  const out: UserMatch = {};
  for (const key of Object.keys(found) as Array<keyof UserMatch>) {
    const hash = found[key];
    if (typeof hash === 'string' && HASH_RE.test(hash)) out[key] = hash;
  }
  return out;
}

// ── Who may be reported ─────────────────────────────────────────────────────

/**
 * Why a booking on the live site is not reported, as the one word the send log
 * keeps. A staff booking is "internal" whatever else is true of it, so staff
 * tests never read as customers opting out.
 */
export function skipReason(ctx: RequestContext): 'internal' | 'bot' | 'opted_out' | 'other' {
  if (ctx.internal) return 'internal';
  if (ctx.bot) return 'bot';
  if (ctx.optedOut) return 'opted_out';
  return 'other';
}

// ── A time slot that is already held ────────────────────────────────────────

/**
 * Who holds a time slot that a booking was just refused for.
 *
 * - `someone_else`: another person. Also this visitor's own booking when it is
 *   of another kind (a showroom visit already booked is not a video call
 *   booked, and a plain visit is not one with the senior discount), or when it
 *   was made more than 30 minutes ago. The visitor is told the time is taken.
 * - `this_form`: the booking this very form made a moment ago. The form sent
 *   the same key again, so its first answer never reached the visitor (a lost
 *   signal). They get that answer now, and their browser counts the booking.
 *   It can only count it once (lib/tracker.ts `firstTime`), and the server
 *   reported it the first time, so nothing is counted twice.
 * - `this_visitor`: the visitor's own booking, made from another form (a
 *   reloaded page, another tab or device), or one whose form we cannot name.
 *   They are told they are booked. That booking was counted when it was made,
 *   so this time nothing is.
 *
 * A booking with no record of its form is never taken for this very form: that
 * would count a booking twice whenever a record was lost. So the record has to
 * be there by the time a second press can arrive, which is why it is written
 * the moment the booking is saved (`startReport`).
 */
export type SlotHolder = 'someone_else' | 'this_form' | 'this_visitor';

export interface SlotQuestion {
  date: string;
  slot: string;
  email: string;
  /** The `source` this booking would have been saved with (lib/consult.ts `knownSource`). */
  source: string;
  /** This request's booking id: "booking-<the form's key>". */
  eid: string;
}

/** The two lookups `whoHoldsSlotWith` needs (lib/booking-queries.ts), handed in by lib/booking-events.ts. */
export interface SlotLookups {
  findOwn(date: string, slot: string, email: string): Promise<OwnBooking | null>;
  savedEventId(reservationId: number): Promise<string | null>;
}

/**
 * Answer "who holds this slot?" Never throws. A lookup that fails is read the
 * careful way round: if we cannot find the visitor's own booking the slot is
 * simply taken, and if we cannot tell which form made it nothing is counted.
 */
export async function whoHoldsSlotWith(look: SlotLookups, ask: SlotQuestion): Promise<SlotHolder> {
  let own: OwnBooking | null;
  try {
    own = await look.findOwn(ask.date, ask.slot, ask.email);
  } catch {
    return 'someone_else';
  }
  if (!own || own.source !== ask.source) return 'someone_else';
  try {
    return (await look.savedEventId(own.id)) === ask.eid ? 'this_form' : 'this_visitor';
  } catch {
    return 'this_visitor';
  }
}

// ── After the booking is saved ──────────────────────────────────────────────

export interface BookingReportInput {
  /** The visitor behind the booking request (lib/request-context.ts). */
  ctx: RequestContext;
  /** The booking's id at Google and Meta: "booking-<the form's key>". */
  eid: string;
  reservationId: number;
  /** As saved on the reservation. */
  record: BookingContact;
  offer?: BookingOffer;
  mode: ConsultMode;
}

/** The real things `reportBookingWith` works with, handed in by lib/booking-events.ts (or stand-ins, in a test). */
export interface BookingReportDeps {
  recordContext(row: TrackingContextInput): Promise<boolean>;
  sendOnce(key: SendKey, send: () => Promise<SendResult>): Promise<SendOutcome>;
  recordSkip(key: Pick<SendKey, 'platform' | 'event' | 'ref'>, reason: string): Promise<void>;
  sendGa(opts: GaEventInput): Promise<SendResult>;
  sendMeta(opts: MetaEventInput): Promise<SendResult>;
  gaConfigured(): boolean;
  metaConfigured(): boolean;
  /** What a booking is worth, when a value is set (lib/booking-shapes.ts `bookingValueUsd`). */
  value?: number;
  /** The time, passed in so tests can fix the clock. */
  nowMs?: number;
}

/** One step that must not take the others down with it. Only the booking's id is logged, never the customer. */
async function safely(what: string, eid: string, step: () => Promise<unknown>): Promise<void> {
  try {
    await step();
  } catch (err) {
    console.error(`${TAG} ${what} for ${eid} failed`, err instanceof Error ? err.name : 'error');
  }
}

/**
 * Save where the booking came from and send it to Google Analytics and Meta.
 * Started the moment the booking is saved and waited for by nobody
 * (`startReport`). Never throws.
 *
 * - Our own record (`tracking_context`) is kept for every booking made on the
 *   live site, with the ids left out for a visitor who opted out.
 * - Google Analytics gets `generate_lead` and Meta gets `Schedule`, each only
 *   when its password is set, each at most once per booking (lib/send-once.ts).
 * - Nothing is sent for staff, robots or a visitor who opted out. On the live
 *   site that is written to the send log as a skip with the reason, so the
 *   health page can tell "chose not to send" from "failed to send".
 * - Off the live site nothing is saved, nothing is sent and nothing is logged.
 *   "Live" is the live deployment asked for by its real name: the same
 *   deployment reached by its vercel.app address is somebody testing, and a
 *   record of that would later be read as a customer's booking.
 *
 * Google cannot merge two copies of a lead, so a send that timed out is never
 * repeated. Meta drops a repeat with the same event id, so its send may be.
 */
export async function reportBookingWith(deps: BookingReportDeps, b: BookingReportInput): Promise<void> {
  const { ctx, eid } = b;
  const facts: BookingFacts = { mode: b.mode, offer: b.offer, value: deps.value };

  const ours = async () => {
    if (!ctx.live) return;
    await deps.recordContext(
      contextRowFrom('booking', String(b.reservationId), ctx, {
        eventId: eid,
        valueCents: deps.value ? Math.round(deps.value * 100) : undefined,
      })
    );
  };

  const google = async () => {
    if (!ctx.live || !deps.gaConfigured()) return;
    const key = { platform: 'ga4', event: 'generate_lead', ref: eid } as const;
    if (!ctx.sendable) return deps.recordSkip(key, skipReason(ctx));
    const nowSec = Math.floor((deps.nowMs ?? Date.now()) / 1000);
    await deps.sendOnce(key, () =>
      deps.sendGa({
        // A browser that blocked Google's tag has no id. The stand-in is made
        // from the booking itself, so it is the same every time it is asked for.
        clientId: ctx.ga.clientId ?? syntheticClientId(eid, nowSec),
        sessionId: ctx.ga.sessionId,
        events: [{ name: 'generate_lead', params: leadParams(eid, facts) }],
      })
    );
  };

  const meta = async () => {
    if (!ctx.live || !deps.metaConfigured()) return;
    const key = { platform: 'meta', event: 'Schedule', ref: eid } as const;
    if (!ctx.sendable) return deps.recordSkip(key, skipReason(ctx));
    await deps.sendOnce({ ...key, dedupeSafe: true }, () =>
      deps.sendMeta({
        name: 'Schedule',
        // The pixel on the confirmation page sends the same id, and Meta keeps one.
        eventId: eid,
        // The page the booking was made on. The senior page is not named here,
        // because this event carries the customer's hashed contact details.
        // Every event to Meta is held to that by its address
        // (lib/server-event-shapes.ts `metaEventBody`). A booking is also held
        // to it by its offer, whatever page the request says it came from.
        sourceUrl: metaPageAddress(ctx.pageUrl, b.offer),
        visitor: ctx.meta,
        contact: metaContact(b.record),
        customData: scheduleData(facts),
      })
    );
  };

  await Promise.all([safely('our record', eid, ours), safely('generate_lead', eid, google), safely('Schedule', eid, meta)]);
}

// ── When the report starts ──────────────────────────────────────────────────

/**
 * Start a saved booking's report now, and have it seen through once the
 * customer has their answer.
 *
 * `report` begins the moment this is called, and the booking route calls it as
 * soon as the booking is saved. Our own record of the booking, which says
 * which form made it, is then one database call behind the booking itself.
 *
 * It used to be written only after the Teams meeting and the emails, seconds
 * later. A visitor whose answer was lost on the way, and who pressed again
 * inside those seconds, found no record yet. They were told "duplicate"
 * (`whoHoldsSlotWith`), and their browser counted nothing for a real booking.
 *
 * Nothing here waits for the report, so the customer waits no longer than
 * before. `later` is Next's `after`: it keeps the server going, once the
 * answer is sent, until the report is done. Never throws.
 */
export function startReport(report: () => Promise<void>, later: (work: () => Promise<void>) => void): void {
  let reporting: Promise<void>;
  try {
    // A report that fails logs that itself. It is caught here as well: while
    // the customer still waits, nobody else is there to catch it.
    reporting = report().catch(() => undefined);
  } catch {
    return;
  }
  try {
    later(() => reporting);
  } catch (err) {
    // The booking is saved and its report is on its way. Failing to line up
    // the wait for it must not undo either.
    console.error(`${TAG} report not seen through`, err instanceof Error ? err.name : 'error');
  }
}
