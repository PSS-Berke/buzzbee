import 'server-only';

// Sends one conversion to Google or Meta exactly once.
//
// What this module will do (Step B2 fills it in): before a send, claim a row in
// the `tracking_sends` table for (platform, event, ref). A second request for
// the same conversion (a reload, a webhook retry, two servers at once) finds the
// row taken and sends nothing. Afterwards the row records how the send went, so
// the admin health page can show what reached each platform and what did not.
//
// Step A (foundation): the types and signatures are final. The bodies below keep
// no record yet. `sendOnce` simply runs the send on the live site and reports
// how it went; nothing calls it until Step C.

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
   * duplicate: already sent or being sent. off: not the live site.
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
  /** The platform drops a repeat by itself (same event id), so a retry after a timeout is safe. */
  dedupeSafe?: boolean;
  /** If the claim itself cannot be made (database down): `send` anyway (default), or `skip`. */
  onClaimError?: 'send' | 'skip';
}

/** Never throws. Off the live site `send` is never called. */
export async function sendOnce(key: SendKey, send: () => Promise<SendResult>): Promise<SendOutcome> {
  void key;
  if (process.env.VERCEL_ENV !== 'production') return { state: 'off' };
  try {
    const result = await send();
    if (result.ok) return { state: 'ok' };
    return { state: result.timeout ? 'unknown' : 'failed', detail: result.detail };
  } catch {
    return { state: 'failed', detail: 'network' };
  }
}

/** Record that a conversion was deliberately not sent, and why. Never throws. Does nothing until Step B2. */
export async function recordSkip(key: Pick<SendKey, 'platform' | 'event' | 'ref'>, reason: string): Promise<void> {
  void key;
  void reason;
}
