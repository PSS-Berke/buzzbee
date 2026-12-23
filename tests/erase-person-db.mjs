// Stands in for the live database when tests/tracking-policy.spec.ts runs
// scripts/erase-person.mjs the way an operator does, as its own program:
//
//   node --import ./tests/erase-person-db.mjs scripts/erase-person.mjs pat@example.com
//
// Loaded before the script starts, it makes a Postgres inside that one process,
// holding every table of the site and one made-up customer, and answers the
// script's queries from it. The script itself is run unchanged. Nothing is sent
// anywhere: with this file loaded the database driver never opens a connection.
//
// The same idea as tests/pg.ts, which does it for tests that call the query
// functions directly. That file is TypeScript and this one must load in plain
// Node, so the few lines that answer the driver are repeated here.

import { PGlite } from '@electric-sql/pglite';
import { neonConfig } from '@neondatabase/serverless';
import { BASE_TABLES } from '../lib/base-tables.mjs';
import { MARKETING_TABLES } from '../lib/marketing-tables.mjs';
import { SHOP_TABLES } from '../lib/shop-tables.mjs';

const db = await PGlite.create();
for (const statement of [...BASE_TABLES, ...SHOP_TABLES, ...MARKETING_TABLES]) await db.exec(statement);

// Pat: two bookings (the first from before this release, with the Google click
// id in its notes, and later a showroom sale), one signup and one web order,
// part of which was refunded.
// Eight lines in the log of sends are Pat's, the last of them the refund's. It
// is filed under the order's payment id and the total refunded, as the site
// files it. Two more lines are not Pat's: one is filed under Pat's second
// booking number but is some other event, and one is a refund on another
// customer's payment, whose id only begins like Pat's.
await db.exec(`
  insert into reservations (name, email, location, notes, created_at) values
    ('Pat Example', 'pat@example.com', 'elmhurst', 'firm please [gclid: Cj0OLDNOTE] [came from: Google ad]', now() - interval '20 days'),
    ('Pat Example', 'Pat@Example.com', 'elmhurst', null, now() - interval '2 days');
  insert into subscribes (email, source) values ('pat@example.com', 'sleep-guide-lp');
  insert into web_orders (stripe_session_id, order_number, stripe_payment_intent_id, paid_at, fulfillment, email, currency,
                          subtotal_cents, discount_cents, shipping_cents, tax_cents, total_cents)
    values ('cs_BB-261220-PAT001', 'BB-261220-PAT001', 'pi_BB-261220-PAT001', now() - interval '3 days', 'ship',
            'PAT@example.com', 'USD', 100000, 0, 0, 10000, 110000);
  insert into web_order_refunds (stripe_refund_id, stripe_session_id, amount_cents, status, refunded_at)
    values ('re_PAT001', 'cs_BB-261220-PAT001', 5000, 'succeeded', now() - interval '1 day');
  insert into tracking_context (kind, ref, event_id, ga_client_id, fbp, click_ids, channel) values
    ('booking', '1', 'booking-0b0c7d0e-1111-4222-8333-000000000001', '1.2', 'fb.1.1.1', '{"gclid":"Cj0"}', 'Google ad'),
    ('booking', '2', 'booking-0b0c7d0e-1111-4222-8333-000000000002', null, null, '{}', 'Direct'),
    ('signup', '1', null, null, null, '{}', 'Direct'),
    ('checkout', 'BB-261220-PAT001', null, '1.2', null, '{}', 'Google ad');
  insert into booking_outcomes (reservation_id, outcome, sale_cents, sold_on, paid_via)
    values (1, 'sold', 250000, current_date, 'showroom');
  insert into tracking_sends (platform, event, ref, state) values
    ('ga4', 'generate_lead', 'booking-0b0c7d0e-1111-4222-8333-000000000001', 'ok'),
    ('meta', 'Schedule', 'booking-0b0c7d0e-1111-4222-8333-000000000001', 'ok'),
    ('meta', 'Schedule', 'booking-0b0c7d0e-1111-4222-8333-000000000002', 'failed'),
    ('ga4', 'purchase', 'BB-261220-PAT001', 'ok'),
    ('meta', 'Purchase', 'BB-261220-PAT001', 'ok'),
    ('meta', 'Lead', 'signup-1', 'ok'),
    ('meta', 'store_purchase', '1', 'ok'),
    ('ga4', 'refund', 'pi_BB-261220-PAT001:5000', 'ok'),
    ('ga4', 'some_future_event', '2', 'ok'),
    ('ga4', 'refund', 'pi_BB-261220-PAT0019:5000', 'ok');
`);

// Values pass through untouched in both directions: the driver has already
// turned each one into text, and it reads the answers itself.
const asText = {};
for (const id of [...Object.keys(db.parsers), ...Object.keys(db.serializers)]) {
  if (/^\d+$/.test(id)) asText[Number(id)] = (value) => value;
}

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Takes the driver's post, runs the query here, and answers in the form the Neon service uses. */
neonConfig.fetchFunction = async (_url, init) => {
  const sent = JSON.parse(String(init.body));
  try {
    const result = await db.query(sent.query, sent.params ?? [], { rowMode: 'array', parsers: asText, serializers: asText });
    return json(200, {
      fields: result.fields.map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })),
      rows: result.rows,
      rowCount: result.rows.length || (result.affectedRows ?? 0),
    });
  } catch (err) {
    return json(400, { message: err instanceof Error ? err.message : String(err), code: err?.code, severity: err?.severity });
  }
};
