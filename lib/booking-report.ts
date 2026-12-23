// What the server does about tracking once a booking is saved: keep our own
// record of where it came from, and tell Google Analytics and Meta about it,
// each exactly once and only for a visitor who may be reported.
//
// lib/booking-events.ts is the door the booking route uses; it hands these
// steps the real database and the real senders. They live here, with those
// handed in, so tests/tracking-booking-sql.spec.ts can run every case with
// plain values: no server, no network, no password.

import { leadParams, scheduleData, type BookingFacts } from './booking-shapes';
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
 * The browser can know the visitor is opted out when the server cannot: its
 * rule for Europe reads the device's time zone, the server's reads the
 * country of the connection, and a traveller or a VPN makes the two disagree.
 * The page loaded no Google or Meta tag for that visitor, so the server must
 * not report their booking instead. The form says so, and this makes the
 * request opted out, with every id taken off it.
 *
 * It only ever tightens: what the form says can switch reporting off, never on.
 */
export function withBrowserOptOut(ctx: RequestContext, browserOptedOut: unknown): RequestContext {
  if (browserOptedOut !== true || ctx.optedOut) return ctx;
  return { ...ctx, optedOut: true, sendable: false, ga: {}, meta: { optedOut: true }, clickIds: {} };
}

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
 * Runs after the customer has their answer. Never throws.
 *
 * - Our own record (`tracking_context`) is kept for every booking, with the ids
 *   left out for a visitor who opted out.
 * - Google Analytics gets `generate_lead` and Meta gets `Schedule`, each only
 *   when its password is set, each at most once per booking (lib/send-once.ts).
 * - Nothing is sent for staff, robots or a visitor who opted out. On the live
 *   site that is written to the send log as a skip with the reason, so the
 *   health page can tell "chose not to send" from "failed to send".
 * - Off the live site nothing is sent and nothing is logged.
 *
 * Google cannot merge two copies of a lead, so a send that timed out is never
 * repeated. Meta drops a repeat with the same event id, so its send may be.
 */
export async function reportBookingWith(deps: BookingReportDeps, b: BookingReportInput): Promise<void> {
  const { ctx, eid } = b;
  const facts: BookingFacts = { mode: b.mode, offer: b.offer, value: deps.value };

  const ours = () =>
    deps.recordContext(
      contextRowFrom('booking', String(b.reservationId), ctx, {
        eventId: eid,
        valueCents: deps.value ? Math.round(deps.value * 100) : undefined,
      })
    );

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
        sourceUrl: ctx.pageUrl,
        visitor: ctx.meta,
        contact: metaContact(b.record),
        customData: scheduleData(facts),
      })
    );
  };

  await Promise.all([safely('our record', eid, ours), safely('generate_lead', eid, google), safely('Schedule', eid, meta)]);
}
