import 'server-only';
import { mq } from './marketing-db';
import { recordSkipWith, sendOnceWith } from './send-steps';

// Sends one conversion to Google or Meta exactly once.
//
// Before a send, `sendOnce` claims a row in the `tracking_sends` table for
// (platform, event, ref). A second request for the same conversion (a reload, a
// webhook retry, two servers at once) finds the row taken and sends nothing.
// Afterwards the row records how the send went, so the admin health page can
// show what reached each platform and what did not.
//
// A send that failed can be claimed again later. One that timed out cannot: the
// platform may have it, and a second copy would count the booking twice. Nor
// can one whose server died before it wrote down how the send went: after ten
// minutes it is marked as never answered, and left at that. The exception to
// both is `dedupeSafe`, for events the platform itself drops a repeat of.
// Meta only does that for 48 hours after the first copy it received, so a
// caller whose tries can go on for longer stops them itself before then
// (lib/order-shapes.ts `reportPurchase`).
//
// Only the live site sends or writes. No customer waits for this: each caller
// runs it beside their answer or after it, and nothing here can throw.
//
// The steps themselves (claim, send, write down) are in lib/send-steps.ts, where
// tests run them against a real database. This file gives them the live one.

export type Platform = 'ga4' | 'meta';

/** What a sender (lib/ga-server.ts `sendGa`, lib/meta-server.ts `sendMeta`) answers. */
export interface SendResult {
  ok: boolean;
  /** The platform's HTTP status, when it answered. */
  status?: number;
  /** No answer in time: the platform may or may not have the event. */
  timeout?: boolean;
  /**
   * A short machine word for why it was not sent or not accepted: `no_secret`,
   * `not_production`, `too_old`, `timeout`, `network`, or the platform's own
   * error code. Never the response text, the address or a password.
   */
  detail?: string;
}

/** How one conversion's send ended up. */
export interface SendOutcome {
  /**
   * ok: the platform took it. failed: it did not, and a retry is safe.
   * unknown: timed out, it may have arrived. skipped: deliberately not sent.
   * duplicate: already sent, being sent, or tried once with no word of how it
   * went. Nothing was sent this time. off: not the live site.
   */
  state: 'ok' | 'failed' | 'unknown' | 'skipped' | 'duplicate' | 'off';
  detail?: string;
}

export interface SendKey {
  platform: Platform;
  /** The event name, e.g. `generate_lead` or `Schedule`. */
  event: string;
  /** What the conversion is: a booking's event id, an order number... */
  ref: string;
  /**
   * The platform drops a repeat by itself (same event id), so trying again is
   * safe after a timeout, and after a try that was never heard from again.
   *
   * Not for ever: Meta drops a repeat only within 48 hours of the first copy
   * it received. This flag does not watch the clock. A caller that may still
   * be trying two days on has to stop by itself.
   */
  dedupeSafe?: boolean;
  /** If the claim itself cannot be made (database down): `send` anyway (default), or `skip`. */
  onClaimError?: 'send' | 'skip';
}

/** Never throws. Off the live site `send` is never called and the database is not touched. */
export async function sendOnce(key: SendKey, send: () => Promise<SendResult>): Promise<SendOutcome> {
  if (process.env.VERCEL_ENV !== 'production') return { state: 'off' };
  return sendOnceWith(mq, key, send);
}

/**
 * Record that a conversion was deliberately not sent, and why (`opted_out`,
 * `internal`, `bot`...), so the health page can count skips apart from
 * failures. The reason is kept only if it is one short word. Live site only.
 * Never throws.
 */
export async function recordSkip(key: Pick<SendKey, 'platform' | 'event' | 'ref'>, reason: string): Promise<void> {
  if (process.env.VERCEL_ENV !== 'production') return;
  await recordSkipWith(mq, key, reason);
}
