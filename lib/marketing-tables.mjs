// Busby's own record of where bookings, orders and signups came from, what
// happened in the showroom afterwards, and what was reported to Google and Meta.
// Money is in cents.
//
// What is kept: the ad tags and click ids a visitor arrived with, the Google and
// Meta browser ids (blanked after 100 days), the page, phone / tablet / desktop,
// and the state. What is never kept: IP addresses, the browser's user agent, and
// anything a visitor typed.
//
// lib/marketing-db.ts creates these the first time the live site needs them;
// scripts/init-db.mjs creates them in a new database. Both only ever add: every
// statement is "if not exists".
//
// To change a table later, append an "alter table ... add column if not exists"
// here and run scripts/init-db.mjs.

export const MARKETING_TABLES = [
  // One row per booking, checkout or signup: where that visitor came from.
  //   kind      'booking' | 'checkout' | 'signup'
  //   ref       the reservation id, the order number or the subscribes id
  //   event_id  the id shared with Google and Meta for this conversion
  //   touches   every arrival of that visitor, oldest first
  // A row with opted_out set and everything else empty is what
  // scripts/erase-person.mjs leaves for an erased person's booking or order:
  // it means "never report this one", and holds nothing about them.
  `create table if not exists tracking_context (
    kind          text        not null,
    ref           text        not null,
    event_id      text,
    opted_out     boolean     not null default false,
    internal      boolean     not null default false,
    ga_client_id text, ga_session_id text, fbp text, fbc text,
    click_ids     jsonb       not null default '{}',
    channel_group text, channel text,
    utm_source text, utm_medium text, utm_campaign text, utm_content text, utm_term text, utm_id text,
    campaign_id text, adset_id text, ad_id text,
    referrer text, landing text,
    touches       jsonb       not null default '[]',
    page          text,
    device text, region text,
    value_cents   int,
    created_at    timestamptz not null default now(),
    primary key (kind, ref)
  )`,
  `create unique index if not exists tracking_context_event_idx on tracking_context (event_id) where event_id is not null`,
  `create index if not exists tracking_context_created_idx on tracking_context (created_at desc)`,

  // What happened after a booking: did they come, did they buy. Entered by staff.
  //   outcome         'showed' | 'no_show' | 'cancelled' | 'sold'
  //   paid_via        'showroom' | 'website'
  //   reported_cents  the amount that went to Google and Meta, once reported
  `create table if not exists booking_outcomes (
    reservation_id  bigint      primary key,
    outcome         text        not null,
    sale_cents      int,
    sold_on         date,
    paid_via        text,
    web_order_number text,
    reported_cents  int,
    outcome_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now()
  )`,

  // One row per send to Google or Meta. The row is also the claim that stops a
  // second send of the same thing.
  //   state  pending | ok | failed | unknown | skipped
  `create table if not exists tracking_sends (
    platform text not null, event text not null, ref text not null,
    state    text not null,
    attempts int  not null default 1,
    status int, detail text, ms int,
    first_at timestamptz not null default now(), last_at timestamptz not null default now(),
    primary key (platform, event, ref)
  )`,
  `create index if not exists tracking_sends_last_idx on tracking_sends (last_at desc)`,

  // Short links (mybusby.com/go/<slug>) for ads, QR codes and printed pieces.
  `create table if not exists short_links (
    slug text primary key, path text not null, label text,
    utm_source text, utm_medium text, utm_campaign text, utm_content text, utm_term text,
    created_at timestamptz not null default now(), archived_at timestamptz
  )`,
  // A count per link per day. Holds nothing about who clicked.
  `create table if not exists short_link_clicks (
    slug text not null, day date not null, clicks int not null default 0, primary key (slug, day)
  )`,

  // What each campaign cost per day, from the ad platforms' own exports.
  `create table if not exists ad_spend (
    day date not null, platform text not null, campaign_key text not null, campaign text,
    cost_cents int not null, clicks int, impressions int,
    primary key (day, platform, campaign_key)
  )`,
];
