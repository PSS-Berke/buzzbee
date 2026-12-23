// The SQL behind the tracking health page (/admin/marketing/health) and the
// daily "tracking needs a look" email: how the sends to Google and Meta went
// and why the ones that went wrong did, when each platform last took a send,
// how many bookings carry something a platform can match, and which recent
// bookings never reached a platform at all.
//
// Every function takes the database as its first argument (`q`, see
// lib/sql-types.ts). On the site that is the live connection, handed over by
// lib/health.ts. In tests/tracking-policy.spec.ts it is a real Postgres inside
// the test, so each statement here has been run for real before it ships.
//
// Nothing here changes a row.

import { NO_ANSWER } from './marketing-queries';
import type { Q } from './sql-types';
import { RETENTION } from './tracking-config';

/** The two places the server reports to, as the log of sends names them. */
export type HealthPlatform = 'ga4' | 'meta';

/** How a send ended. A send still in flight is not one of these yet. */
export type SendEnd = 'ok' | 'failed' | 'unknown' | 'skipped';

/** How many sends of one event to one platform ended one way. */
export interface SendStat {
  platform: string;
  event: string;
  state: SendEnd;
  n: number;
}

/** A whole number between `min` and `max`, whatever was passed in. */
function whole(value: number, min: number, max: number): number {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : min;
}

/**
 * A send is given this long before it counts for or against anything: the
 * platforms are told beside the customer's answer or after it, and a server that
 * dies mid-send leaves its line marked "pending" for the next ten minutes
 * (lib/marketing-queries.ts `claimSend`).
 */
export const SEND_GRACE_MINUTES = 10;

/**
 * The log of sends of the last `days` days, counted by platform, event and how
 * each ended.
 *
 * A line still marked "pending" after ten minutes belongs to a server that
 * stopped before it could write the outcome. Nobody knows whether that send
 * arrived, which is what "unknown" means, so it is counted there. A fresher
 * "pending" line is a send going out right now and is left out.
 */
export async function sendStats(q: Q, days: number): Promise<SendStat[]> {
  // The log itself is cleared after 90 days, so a longer window has nothing more in it.
  const span = whole(days, 1, RETENTION.sendsDays);
  return q<SendStat>`
    select platform, event,
           case when state = 'pending' then 'unknown' else state end as state,
           count(*)::int as n
      from tracking_sends
     where last_at > now() - (${span}::int * interval '1 day')
       and (state <> 'pending' or last_at < now() - (${SEND_GRACE_MINUTES}::int * interval '1 minute'))
     group by 1, 2, 3
     order by 1, 2, 3
  `;
}

/**
 * When each platform last took a send. A platform with no accepted send left in
 * the log is absent.
 *
 * "Took" is all the log can say. Google Analytics answers "fine" to anything it
 * is sent, a wrong password included, so for Google this is the last time it
 * answered, not proof that the booking shows up in its reports.
 */
export async function lastOkByPlatform(q: Q): Promise<Array<{ platform: string; at: Date }>> {
  return q<{ platform: string; at: Date }>`
    select platform, max(last_at) as at
      from tracking_sends
     where state = 'ok'
     group by platform
     order by platform
  `;
}

/**
 * One send that went wrong, as the health page lists it. There is no `ref`
 * here on purpose: that column names a booking or an order, and the page has no
 * use for it.
 */
export interface SendProblem {
  at: Date;
  platform: string;
  event: string;
  /** Refused or unreachable, or no answer at all. */
  state: 'failed' | 'unknown';
  /** The platform's HTTP status, when it answered. */
  status: number | null;
  /** The one word the log kept for why ("OAuthException_190", "timeout"), when it kept one. */
  reason: string | null;
}

/**
 * The latest `limit` sends of the last `days` days that failed or got no
 * answer, newest first: what the red counts in the table are made of.
 *
 * A line left "pending" for over ten minutes is one of them, for the reason
 * `sendStats` gives, and it is listed under the same word the log itself writes
 * when it gives up on such a line (`NO_ANSWER`).
 */
export async function recentProblems(q: Q, days: number, limit: number = 10): Promise<SendProblem[]> {
  const span = whole(days, 1, RETENTION.sendsDays);
  const most = whole(limit, 1, 100);
  const rows = await q<{ at: Date; platform: string; event: string; state: string; status: number | null; reason: string | null }>`
    select last_at as at, platform, event,
           case when state = 'pending' then 'unknown' else state end as state,
           status::int as status,
           case when state = 'pending' then ${NO_ANSWER}::text else detail end as reason
      from tracking_sends
     where last_at > now() - (${span}::int * interval '1 day')
       and (state in ('failed', 'unknown')
            or (state = 'pending' and last_at < now() - (${SEND_GRACE_MINUTES}::int * interval '1 minute')))
     order by last_at desc, platform, event
     limit ${most}::int
  `;
  return rows.map((r) => ({
    at: r.at,
    platform: r.platform,
    event: r.event,
    state: r.state === 'failed' ? 'failed' : 'unknown',
    status: r.status === null || r.status === undefined ? null : Number(r.status),
    reason: r.reason || null,
  }));
}

/** How many sends were deliberately not made for one reason. `reason` is null where the log kept none. */
export interface SkipReason {
  reason: string | null;
  n: number;
}

/**
 * The skipped sends of the last `days` days, counted by the reason the log
 * kept, most common first. They add up to the "Skipped" column of the table,
 * and say what it is made of: visitors who opted out, staff, robots.
 */
export async function skipReasons(q: Q, days: number): Promise<SkipReason[]> {
  const span = whole(days, 1, RETENTION.sendsDays);
  const rows = await q<{ reason: string | null; n: number }>`
    select nullif(detail, '') as reason, count(*)::int as n
      from tracking_sends
     where state = 'skipped'
       and last_at > now() - (${span}::int * interval '1 day')
     group by 1
     order by 2 desc, 1 nulls last
  `;
  return rows.map((r) => ({ reason: r.reason ?? null, n: Number(r.n) }));
}

/** How many sends to one platform went wrong for one reason. */
export interface FailureReason {
  platform: string;
  reason: string | null;
  n: number;
}

/**
 * Why the sends of the last `hours` hours went wrong: the ones that failed or
 * got no answer, counted by platform and reason, each platform's most common
 * reason first. The alert email names that one, so the person reading it knows
 * a password that stopped working from a platform that was down.
 */
export async function failureReasons(q: Q, hours: number): Promise<FailureReason[]> {
  const span = whole(hours, 1, RETENTION.sendsDays * 24);
  const rows = await q<{ platform: string; reason: string | null; n: number }>`
    select platform,
           nullif(case when state = 'pending' then ${NO_ANSWER}::text else detail end, '') as reason,
           count(*)::int as n
      from tracking_sends
     where last_at > now() - (${span}::int * interval '1 hour')
       and (state in ('failed', 'unknown')
            or (state = 'pending' and last_at < now() - (${SEND_GRACE_MINUTES}::int * interval '1 minute')))
     group by 1, 2
     order by 1, 3 desc, 2 nulls last
  `;
  return rows.map((r) => ({ platform: r.platform, reason: r.reason ?? null, n: Number(r.n) }));
}

/**
 * Of the bookings made in the last `days` days, how many carry each thing a
 * platform can match a booking to an ad with.
 */
export interface IdentifierCoverage {
  /** Bookings made in the window. */
  bookings: number;
  /** Bookings whose origin was saved next to them (a `tracking_context` row). */
  saved: number;
  /** Saved bookings from a visitor who opted out. Nothing about them is sent or kept for matching. */
  optedOut: number;
  /** Saved bookings made in a staff browser. */
  internal: number;
  /** Saved bookings that are neither: the ones Google and Meta may be told about. The four counts below are out of these. */
  matchable: number;
  /** ...with Google Analytics' id for the browser. */
  gaClientId: number;
  /** ...with Meta's id for the browser. */
  fbp: number;
  /** ...with Meta's record of a click in Facebook or Instagram, on an ad or on an ordinary post. */
  fbc: number;
  /** ...with a click id from any platform. */
  clickId: number;
  /**
   * Saved bookings that came by a Facebook or Instagram link with no tags,
   * whoever made them. Out of all the bookings, not of the matchable ones:
   * the question is how often an ad could not be told from a post.
   */
  untagged: number;
}

/**
 * How the saved name of a channel ends when the visitor came by a Facebook or
 * Instagram link that carried Meta's click id and no tags: "Instagram
 * (untagged link)". Meta adds that id to every link, ads and ordinary posts
 * alike, so such a booking cannot be told apart. lib/channels.ts writes the
 * names; these are the exact words they end with.
 */
export const UNTAGGED_LINK_ENDING = '(untagged link)';

const NO_COVERAGE: IdentifierCoverage = {
  bookings: 0,
  saved: 0,
  optedOut: 0,
  internal: 0,
  matchable: 0,
  gaClientId: 0,
  fbp: 0,
  fbc: 0,
  clickId: 0,
  untagged: 0,
};

/**
 * Counted from the bookings themselves, so a booking whose origin was never
 * saved still shows up (in `bookings`, not in `saved`). The ids are blanked
 * after 100 days, so a longer window would only count what the clean-up removed.
 */
export async function identifierCoverage(q: Q, days: number): Promise<IdentifierCoverage> {
  const span = whole(days, 1, RETENTION.contextIdsDays);
  const rows = await q<{
    bookings: number;
    saved: number;
    opted_out: number;
    internal: number;
    matchable: number;
    ga_client_id: number;
    fbp: number;
    fbc: number;
    click_id: number;
    untagged: number;
  }>`
    with booked as (
      select c.ref is not null as saved,
             coalesce(c.opted_out, false) as opted_out,
             coalesce(c.internal, false) as internal,
             (c.ref is not null and not c.opted_out and not c.internal) as matchable,
             c.ga_client_id, c.fbp, c.fbc,
             (jsonb_typeof(c.click_ids) = 'object' and c.click_ids <> '{}'::jsonb) as has_click_id,
             coalesce(right(c.channel, char_length(${UNTAGGED_LINK_ENDING}::text)) = ${UNTAGGED_LINK_ENDING}::text, false) as untagged
        from reservations r
        left join tracking_context c on c.kind = 'booking' and c.ref = r.id::text
       where r.created_at > now() - (${span}::int * interval '1 day')
    )
    select count(*)::int                                                        as bookings,
           count(*) filter (where saved)::int                                   as saved,
           count(*) filter (where opted_out)::int                               as opted_out,
           count(*) filter (where internal)::int                                as internal,
           count(*) filter (where matchable)::int                               as matchable,
           count(*) filter (where matchable and ga_client_id is not null)::int  as ga_client_id,
           count(*) filter (where matchable and fbp is not null)::int           as fbp,
           count(*) filter (where matchable and fbc is not null)::int           as fbc,
           count(*) filter (where matchable and has_click_id)::int              as click_id,
           count(*) filter (where untagged)::int                                as untagged
      from booked
  `;
  const r = rows[0];
  if (!r) return NO_COVERAGE;
  return {
    bookings: Number(r.bookings),
    saved: Number(r.saved),
    optedOut: Number(r.opted_out),
    internal: Number(r.internal),
    matchable: Number(r.matchable),
    gaClientId: Number(r.ga_client_id),
    fbp: Number(r.fbp),
    fbc: Number(r.fbc),
    clickId: Number(r.click_id),
    untagged: Number(r.untagged),
  };
}

/**
 * The event each platform is sent for a booking (the booking route sends these
 * through lib/send-once.ts under the booking's event id).
 */
export const BOOKING_SEND_EVENTS: Record<HealthPlatform, string> = {
  ga4: 'generate_lead',
  meta: 'Schedule',
};

/** Recent bookings held against one platform. */
export interface UnsentBookings {
  platform: HealthPlatform;
  /** Bookings in the window that this platform should have been told about. */
  bookings: number;
  /** Those with nothing to show for it in the log of sends. */
  missing: number;
}

/**
 * For each platform in `platforms` (the ones that are switched on): the bookings
 * of the last `hours` hours it should have been told about, and how many of
 * them it was not.
 *
 * A booking is expected at a platform when its saved origin says the visitor
 * had not opted out and was not staff. Bookings with no saved origin are left
 * out: without it there is no telling whether they were ever meant to be sent.
 * So are bookings of the last ten minutes, whose send may still be on its way,
 * and the rare booking saved without an event id (one form sent for two
 * bookings), which no line in the log could be matched to.
 *
 * A booking is accounted for by a log line that says the platform took it, or
 * one that says it was deliberately not sent (a robot, say). Failed, timed out,
 * still pending or no line at all: missing.
 */
export async function recentBookingsWithoutSend(
  q: Q,
  hours: number,
  platforms: readonly HealthPlatform[]
): Promise<UnsentBookings[]> {
  const wanted = [...new Set(platforms)].filter((p) => p in BOOKING_SEND_EVENTS);
  if (!wanted.length) return [];
  const events = wanted.map((p) => BOOKING_SEND_EVENTS[p]);
  const span = whole(hours, 1, RETENTION.sendsDays * 24);
  const rows = await q<{ platform: HealthPlatform; bookings: number; missing: number }>`
    with booked as (
      select r.id, c.event_id
        from reservations r
        join tracking_context c on c.kind = 'booking' and c.ref = r.id::text
       where r.created_at > now() - (${span}::int * interval '1 hour')
         and r.created_at < now() - (${SEND_GRACE_MINUTES}::int * interval '1 minute')
         and not c.opted_out and not c.internal
         and c.event_id is not null
    ), wanted as (
      select * from unnest(${wanted}::text[], ${events}::text[]) as w(platform, event)
    )
    select w.platform,
           count(b.id)::int as bookings,
           count(b.id) filter (where not exists (
             select 1 from tracking_sends s
              where s.platform = w.platform and s.event = w.event and s.ref = b.event_id
                and s.state in ('ok', 'skipped')
           ))::int as missing
      from wanted w
      left join booked b on true
     group by w.platform
     order by w.platform
  `;
  return rows.map((r) => ({ platform: r.platform, bookings: Number(r.bookings), missing: Number(r.missing) }));
}
