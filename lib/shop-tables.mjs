// Busby's own record of online orders and the shopping steps before them.
// Money is in cents. No card details and no IP addresses are kept.
//
// lib/db.ts creates these the first time the live site needs them;
// scripts/init-db.mjs creates them in a new database. Both only ever add: every
// statement is "if not exists".
//
// To change a table later, append an "alter table ... add column if not exists"
// here and run scripts/init-db.mjs.

export const SHOP_TABLES = [
  // One row per paid Stripe Checkout Session, however many times it is reported.
  `create table if not exists web_orders (
    stripe_session_id        text        primary key,
    order_number             text        not null,
    stripe_payment_intent_id text,
    paid_at                  timestamptz not null,
    fulfillment              text        not null,
    name                     text,
    email                    text,
    phone                    text,
    ship_name                text,
    ship_line1               text,
    ship_line2               text,
    ship_city                text,
    ship_state               text,
    ship_postal_code         text,
    currency                 text        not null,
    subtotal_cents           int         not null,
    discount_cents           int         not null,
    shipping_cents           int         not null,
    tax_cents                int         not null,
    total_cents              int         not null,
    channel                  text,
    utm_source               text,
    utm_medium               text,
    utm_campaign             text,
    utm_content              text,
    came_from                text,
    created_at               timestamptz not null default now()
  )`,
  `create index if not exists web_orders_paid_at_idx on web_orders (paid_at desc)`,
  `create index if not exists web_orders_payment_idx on web_orders (stripe_payment_intent_id)`,

  `create table if not exists web_order_items (
    stripe_session_id text not null references web_orders (stripe_session_id) on delete cascade,
    line_no           int  not null,
    product_id        text,
    name              text not null,
    size              text,
    quantity          int  not null,
    subtotal_cents    int  not null,
    discount_cents    int  not null,
    primary key (stripe_session_id, line_no)
  )`,

  // One row per Stripe refund. status follows Stripe: pending, succeeded, failed...
  `create table if not exists web_order_refunds (
    stripe_refund_id  text        primary key,
    stripe_session_id text        not null references web_orders (stripe_session_id) on delete cascade,
    amount_cents      int         not null,
    status            text        not null,
    reason            text,
    refunded_at       timestamptz not null
  )`,
  `create index if not exists web_order_refunds_order_idx on web_order_refunds (stripe_session_id)`,

  // Product views, cart adds and checkouts started. Holds nothing that says who
  // the visitor was. A checkout carries its order number, which is on the order
  // too if it gets paid.
  `create table if not exists shop_events (
    event_id     text        primary key,
    event        text        not null,
    items        jsonb       not null,
    value_cents  int         not null,
    order_number text,
    channel      text,
    utm_source   text,
    utm_medium   text,
    utm_campaign text,
    utm_content  text,
    utm_term     text,
    referrer     text,
    landing      text,
    created_at   timestamptz not null default now()
  )`,
  `create index if not exists shop_events_created_at_idx on shop_events (created_at desc)`,
];
