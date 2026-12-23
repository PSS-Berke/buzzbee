// The one question lib/order-tracking.ts asks the log of sends (`tracking_sends`)
// directly. The database is the first argument (`q`, see lib/sql-types.ts): on
// the site that is the live connection, in tests/tracking.spec.ts a real
// Postgres inside the test.

// Types only, so nothing from the server-only modules is loaded here.
import type { SendKey } from './send-once';
import type { Q } from './sql-types';

/**
 * How the log has one conversion right now: "pending" while a request is
 * sending it, then "ok", "failed", "unknown" or "skipped". Null when it was
 * never claimed.
 */
export async function sendStateOf(q: Q, key: Pick<SendKey, 'platform' | 'event' | 'ref'>): Promise<string | null> {
  const rows = await q<{ state: string }>`
    select state from tracking_sends
     where platform = ${key.platform} and event = ${key.event} and ref = ${key.ref}
  `;
  return rows[0]?.state ?? null;
}
