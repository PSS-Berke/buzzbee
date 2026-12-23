// The tables the site has had from the start: email signups, showroom bookings,
// and the three small tables that keep forms from being abused or answered twice.
//
// scripts/init-db.mjs creates these in a new database, and the tests create them
// in their own throwaway database (tests/pg.ts). Both read this one list, so a
// query that passes its test runs against the same tables the live site has.
// Every statement is "if not exists": running the list again changes nothing.
//
// The live site never creates these by itself. To change a table, write a small
// script like scripts/migrate-meeting-url.mjs, run it on the live database, and
// make the same change here.

export const BASE_TABLES = [
  // One row per email address per form it was entered in.
  `create table if not exists subscribes (
    id           bigserial primary key,
    email        text        not null,
    source       text        not null default 'unknown',
    utm_source   text,
    utm_medium   text,
    utm_campaign text,
    created_at   timestamptz not null default now(),
    unique (email, source)
  )`,
  `create index if not exists subscribes_created_at_idx on subscribes (created_at desc)`,

  // One row per booking. The reminder and meeting columns were added after
  // launch (scripts/migrate-*.mjs) and are part of the table here.
  //   reminder_sent_at        the morning-of reminder went out
  //   final_reminder_sent_at  the "starting soon" reminder went out
  //   meeting_url, meeting_event_id  the Teams meeting of a video booking
  `create table if not exists reservations (
    id             bigserial primary key,
    name           text        not null,
    email          text        not null,
    phone          text,
    preferred_date date,
    time_slot      text,
    mattresses     text[]      not null default '{}',
    notes          text,
    source         text        not null default 'reserve-elmhurst',
    location       text        not null,
    created_at     timestamptz not null default now(),
    reminder_sent_at       timestamptz,
    final_reminder_sent_at timestamptz,
    meeting_url            text,
    meeting_event_id       text
  )`,
  `create index if not exists reservations_created_at_idx on reservations (created_at desc)`,
  `create index if not exists reservations_reminder_pending_idx
     on reservations (preferred_date)
     where reminder_sent_at is null`,
  `create index if not exists reservations_final_reminder_pending_idx
     on reservations (preferred_date, time_slot)
     where final_reminder_sent_at is null`,
  // Two people can never hold the same time slot. The booking form relies on this.
  `create unique index if not exists reservations_date_slot_uniq
     on reservations (preferred_date, time_slot)
     where preferred_date is not null and time_slot is not null`,

  // How many times each form was used from one place in the current window (lib/rate-limit.ts).
  `create table if not exists rate_limits (
    bucket     text        primary key,
    count      int         not null default 1,
    expires_at timestamptz not null
  )`,
  `create index if not exists rate_limits_expires_idx on rate_limits (expires_at)`,

  // Addresses that already got the welcome email, so nobody gets it twice.
  `create table if not exists welcomed_emails (
    email_canonical text        primary key,
    created_at      timestamptz not null default now()
  )`,

  // Staff who are emailed about each new booking (managed at /admin/notifications).
  `create table if not exists notification_recipients (
    id         bigserial   primary key,
    email      text        not null unique,
    label      text,
    created_at timestamptz not null default now()
  )`,
];
