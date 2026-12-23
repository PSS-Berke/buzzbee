// The two statements an email signup writes with: the signup itself, and the
// claim on the one guide email an inbox ever gets.
//
// Each function takes the database as its first argument (`q`, see
// lib/sql-types.ts). On the site that is the live connection, handed over by
// lib/db.ts, which is where the signup route finds them. In
// tests/tracking-signup.spec.ts it is a real Postgres inside the test. That
// test used to run its own typed-out copies of these two statements, because
// lib/db.ts can only be loaded by the server, and a copy can drift from the
// statement that ships. Now the statements that ship are the ones that are run.

import type { Q } from './sql-types';

export interface SubscribeInput {
  email: string;
  source: string;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
}

/**
 * Record a subscribe row for attribution. Idempotent on (email, source);
 * `inserted` is false when that exact pair already existed. This is just the
 * log: whether to actually send the welcome email is decided by `claimWelcome`.
 *
 * `id` is the new row's id, so where the signup came from can be saved next to
 * it. Null when nothing was inserted.
 */
export async function insertSubscribe(q: Q, input: SubscribeInput): Promise<{ inserted: boolean; id: number | null }> {
  const rows = await q<{ id: number | string }>`
    insert into subscribes (email, source, utm_source, utm_medium, utm_campaign)
    values (${input.email}, ${input.source}, ${input.utm_source}, ${input.utm_medium}, ${input.utm_campaign})
    on conflict (email, source) do nothing
    returning id
  `;
  // bigserial comes back from the driver as a string.
  return rows.length > 0 ? { inserted: true, id: Number(rows[0].id) } : { inserted: false, id: null };
}

/**
 * Atomically claim the one-and-only welcome email for a canonical address.
 * Returns true exactly once per address, for the first caller. Every later
 * call (any source, any alias mapping to the same canonical form) returns false.
 *
 * The send-once guarantee lives in the unique constraint, so it is race-proof:
 * concurrent requests for a brand-new victim all hit the same INSERT and only
 * one wins the row. This is what actually closes the mail-bomb vector; a prior
 * SELECT-then-INSERT in the app layer is not atomic on the Neon HTTP driver.
 */
export async function claimWelcome(q: Q, emailCanonical: string): Promise<boolean> {
  const rows = await q<{ email_canonical: string }>`
    insert into welcomed_emails (email_canonical)
    values (${emailCanonical})
    on conflict (email_canonical) do nothing
    returning email_canonical
  `;
  return rows.length > 0;
}
