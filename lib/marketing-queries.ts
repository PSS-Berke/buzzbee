// The SQL behind the tracking foundation: the log of sends to Google and Meta
// (`tracking_sends`), the saved origin of each booking, checkout and signup
// (`tracking_context`), and the nightly clean-up that keeps our promise about
// how long identifying details are held.
//
// Every function takes the database as its first argument (`q`, see
// lib/sql-types.ts). On the site that is the live connection, handed over by
// lib/send-once.ts, lib/marketing-db.ts and lib/marketing-jobs.ts. In
// tests/tracking-sql.spec.ts it is a real Postgres inside the test, so each
// statement here has been run for real before it ships.

// Types only, so nothing from the server-only modules is loaded here.
import type { ContextKind, TrackingContextInput, TrackingContextRow } from './marketing-db';
import type { Platform } from './send-once';
import type { Q } from './sql-types';
import { CLICK_ID_KEYS, CLICK_KINDS_KEY, RETENTION } from './tracking-config';

// ── The log of sends ────────────────────────────────────────────────────────

/** What one send is: which platform, which event, and which booking or order. */
export interface SendRef {
  platform: Platform;
  event: string;
  ref: string;
}

/**
 * What the log says of a try that was claimed and never heard from again: the
 * server that made it stopped before it could write down how the send went.
 */
export const NO_ANSWER = 'no_answer';

/**
 * Claim the right to send one conversion. Returns which try this is (1 for the
 * first), or null when it must not be sent: it already went out, it may have
 * gone out, or another request is sending it right now.
 *
 * The claim is one statement, so two requests arriving together cannot both
 * win: the database lets one of them at a time write the row, and the second
 * is answered by the row the first one left. A claim can be taken over in
 * three cases only:
 * - the last try failed, so nothing reached the platform
 * - the last try timed out and `dedupeSafe` says the platform drops a repeat by
 *   itself, so sending again does not count twice. Meta does that for 48 hours
 *   only, and this statement does not watch the clock: a caller that may still
 *   be trying after two days stops by itself (lib/order-shapes.ts `reportPurchase`)
 * - a try has been "pending" for over 10 minutes (the server that made it
 *   died), and `dedupeSafe` says the same
 * A send that worked, was skipped, or timed out without `dedupeSafe` is final.
 *
 * So is a try left "pending" for over 10 minutes without `dedupeSafe`. A server
 * can die after the platform took the event and before it wrote that down, so
 * nobody knows whether this one arrived. That is what "unknown" means, and a
 * refund or a lead sent to Google Analytics a second time would be counted a
 * second time. The same statement that refuses the claim therefore writes the
 * row down as "unknown" (reason "no_answer", the count of tries left as it
 * was, and the time of that try kept, so the health page goes on counting it
 * on the day it was made). From then on it is final like any timed-out send.
 * If the first server turns up after all and reports that the platform took
 * the event, `finishSend` still records that.
 */
export async function claimSend(q: Q, key: SendRef & { dedupeSafe?: boolean }): Promise<number | null> {
  const safe = Boolean(key.dedupeSafe);
  // Of the rows the "where" lets through, only one kind is not taken over: a
  // stale "pending" row whose send may not be repeated. `s` is the row as it
  // stood before this statement.
  const rows = await q<{ attempts: number; state: string }>`
    insert into tracking_sends as s (platform, event, ref, state)
    values (${key.platform}, ${key.event}, ${key.ref}, 'pending')
    on conflict (platform, event, ref) do update
      set state    = case when s.state = 'pending' and not ${safe}::boolean then 'unknown' else 'pending' end,
          attempts = case when s.state = 'pending' and not ${safe}::boolean then s.attempts else s.attempts + 1 end,
          last_at  = case when s.state = 'pending' and not ${safe}::boolean then s.last_at else now() end,
          detail   = case when s.state = 'pending' and not ${safe}::boolean then ${NO_ANSWER}::text else null end,
          status = null, ms = null
      where s.state = 'failed'
         or (s.state = 'pending' and s.last_at < now() - interval '10 minutes')
         or (s.state = 'unknown' and ${safe}::boolean)
    returning attempts, state
  `;
  // A row that came back "unknown" was written down, not won.
  return rows.length && rows[0].state === 'pending' ? Number(rows[0].attempts) : null;
}

/** The largest whole number an `int` column takes. */
const MAX_INT = 2_147_483_647;

function wholeNumber(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(Math.max(Math.round(value), 0), MAX_INT) : null;
}

/**
 * Write down how a claimed send ended. Returns whether the row was changed.
 *
 * Only a row still marked "pending" is changed, with one exception: "ok" always
 * wins. If a slow server's claim was taken over, its late "failed" must not
 * undo the other server's "ok" (that would invite a third send), while a late
 * "ok" is the truth and stops any further try. The same holds for a slow
 * server whose claim was written off as "unknown" (`claimSend`): its late "ok"
 * is recorded, its late "failed" is not, so nothing is ever sent on the
 * strength of it.
 */
export async function finishSend(
  q: Q,
  key: SendRef,
  result: { state: 'ok' | 'failed' | 'unknown' | 'skipped'; status?: number; detail?: string; ms?: number }
): Promise<boolean> {
  const rows = await q`
    update tracking_sends
       set state = ${result.state}, status = ${wholeNumber(result.status)}, detail = ${result.detail ?? null},
           ms = ${wholeNumber(result.ms)}, last_at = now()
     where platform = ${key.platform} and event = ${key.event} and ref = ${key.ref}
       and (state = 'pending' or ${result.state}::text = 'ok')
    returning ref
  `;
  return rows.length > 0;
}

/**
 * Record that a conversion was deliberately not sent (the visitor opted out, a
 * staff browser, not a person) and why. An existing row is left alone: a real
 * send is never replaced by a skip. Returns whether a row was written.
 */
export async function insertSkip(q: Q, key: SendRef, reason: string | null): Promise<boolean> {
  const rows = await q`
    insert into tracking_sends (platform, event, ref, state, detail)
    values (${key.platform}, ${key.event}, ${key.ref}, 'skipped', ${reason})
    on conflict (platform, event, ref) do nothing
    returning ref
  `;
  return rows.length > 0;
}

// ── Where a conversion came from ────────────────────────────────────────────

/** "Another row already holds this value", Postgres' answer when a unique index refuses a row. */
const DUPLICATE_KEY = '23505';

function errorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object' || !('code' in err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

/**
 * Save where one booking, checkout or signup came from. The first save for a
 * (kind, ref) wins and a repeat changes nothing, so a retried request cannot
 * overwrite it. Returns whether a row was written.
 *
 * `event_id` must be unique in the table. If another conversion already holds
 * this one (one form sent twice for two bookings), the row is still saved, with
 * no event id: losing where a real booking came from would be the worse outcome.
 *
 * The statement looks for the id before it writes, but two requests arriving at
 * the same moment can both look before either has written. The database then
 * refuses the second row. That row is saved on a second go, without the id. Any
 * other failure is passed on, and so is a refusal of the second go.
 */
export async function insertContext(q: Q, row: TrackingContextInput): Promise<boolean> {
  try {
    return await writeContext(q, row, row.event_id);
  } catch (err) {
    // The only unique value a row can lose is its event id. A repeat of
    // (kind, ref) is not an error: the statement itself steps aside for it.
    if (row.event_id === null || errorCode(err) !== DUPLICATE_KEY) throw err;
    return writeContext(q, row, null);
  }
}

/** One go at saving `row`, under the event id given (null for none). */
async function writeContext(q: Q, row: TrackingContextInput, eventId: string | null): Promise<boolean> {
  const rows = await q`
    insert into tracking_context (
      kind, ref, event_id, opted_out, internal,
      ga_client_id, ga_session_id, fbp, fbc, click_ids,
      channel_group, channel,
      utm_source, utm_medium, utm_campaign, utm_content, utm_term, utm_id,
      campaign_id, adset_id, ad_id, referrer, landing,
      touches, page, device, region, value_cents
    ) values (
      ${row.kind}, ${row.ref},
      case when exists (select 1 from tracking_context taken where taken.event_id = ${eventId}::text)
           then null else ${eventId}::text end,
      ${row.opted_out}, ${row.internal},
      ${row.ga_client_id}, ${row.ga_session_id}, ${row.fbp}, ${row.fbc}, ${JSON.stringify(row.click_ids)}::jsonb,
      ${row.channel_group}, ${row.channel},
      ${row.utm_source}, ${row.utm_medium}, ${row.utm_campaign}, ${row.utm_content}, ${row.utm_term}, ${row.utm_id},
      ${row.campaign_id}, ${row.adset_id}, ${row.ad_id}, ${row.referrer}, ${row.landing},
      ${JSON.stringify(row.touches)}::jsonb, ${row.page}, ${row.device}, ${row.region}, ${row.value_cents}
    )
    on conflict (kind, ref) do nothing
    returning ref
  `;
  return rows.length > 0;
}

/** The saved origin of one conversion, or null when none was saved. */
export async function selectContext(q: Q, kind: ContextKind, ref: string): Promise<TrackingContextRow | null> {
  const rows = await q<TrackingContextRow>`
    select kind, ref, event_id, opted_out, internal,
           ga_client_id, ga_session_id, fbp, fbc, click_ids,
           channel_group, channel,
           utm_source, utm_medium, utm_campaign, utm_content, utm_term, utm_id,
           campaign_id, adset_id, ad_id, referrer, landing,
           touches, page, device, region, value_cents, created_at
      from tracking_context
     where kind = ${kind} and ref = ${ref}
  `;
  return rows[0] ?? null;
}

// ── Nightly clean-up ────────────────────────────────────────────────────────
// Each statement answers with how many rows it changed, and each is safe to run
// again: a row it has already dealt with no longer matches.

/**
 * How far past the age limit the clean-up of saved origins looks back. Rows
 * older than that were dealt with on an earlier night, so reading them again
 * every night would only get slower as the table grows. Most of a year leaves
 * room for the nightly run to be off for months without anything slipping by.
 */
export const CONTEXT_SWEEP_DAYS = 265;

/**
 * Take the identifying parts out of saved origins older than 100 days: Google's
 * and Meta's browser ids, the ad click ids, and the click ids inside each
 * arrival. What stays is what the reports need: the channel, the campaign, the
 * page, the device.
 *
 * Each arrival also keeps the names of the kinds of click id it had, in
 * `click_kinds` ("gclid fbclid"), never a value. An ad whose link carried
 * nothing but a click id would otherwise read as a typed address from then on,
 * and a report by first visit would file it there. The names are written here
 * exactly as lib/attribution.ts `withoutClickIds` writes them for an opted-out
 * visitor: the kinds in the order of the one list, added to any the arrival
 * already kept. A click id counts when it is a text that is not empty, which is
 * the only form the site saves one in.
 */
export async function blankOldContextIds(
  q: Q,
  opts: { days?: number; sweepDays?: number } = {}
): Promise<number> {
  const days = opts.days ?? RETENTION.contextIdsDays;
  const oldest = days + (opts.sweepDays ?? CONTEXT_SWEEP_DAYS);
  // The click-id names travel as one list value, so the statement always
  // follows the one list in lib/tracking-config.ts.
  const keys = [...CLICK_ID_KEYS];
  // For each arrival the statement takes the click ids out and lays
  // `{"click_kinds": "gclid fbclid"}` over what is left, made from the ids the
  // arrival held and the kinds it already named. An arrival that had neither
  // gets nothing laid over it.
  const rows = await q<{ n: number }>`
    with done as (
      update tracking_context
         set ga_client_id = null, ga_session_id = null, fbp = null, fbc = null,
             click_ids = '{}'::jsonb,
             touches = case when jsonb_typeof(touches) = 'array' then coalesce((
                 select jsonb_agg(
                          case when jsonb_typeof(t.touch) = 'object'
                               then (t.touch - ${keys}::text[]) || coalesce((
                                      select jsonb_build_object(${CLICK_KINDS_KEY}::text, string_agg(k.name, ' ' order by k.place))
                                        from unnest(${keys}::text[]) with ordinality as k(name, place)
                                       where (jsonb_typeof(t.touch -> k.name) = 'string' and t.touch ->> k.name <> '')
                                          or (jsonb_typeof(t.touch -> ${CLICK_KINDS_KEY}::text) = 'string'
                                              and k.name = any(string_to_array(t.touch ->> ${CLICK_KINDS_KEY}::text, ' ')))
                                      having count(*) > 0
                                    ), '{}'::jsonb)
                               else t.touch end
                          order by t.position)
                   from jsonb_array_elements(touches) with ordinality as t(touch, position)
               ), '[]'::jsonb) else '[]'::jsonb end
       where created_at < now() - (${days}::int * interval '1 day')
         and created_at >= now() - (${oldest}::int * interval '1 day')
         and (
           ga_client_id is not null or ga_session_id is not null or fbp is not null or fbc is not null
           or click_ids <> '{}'::jsonb
           or case when jsonb_typeof(touches) = 'array'
                   then exists (
                     select 1 from jsonb_array_elements(touches) as e(touch)
                      where jsonb_typeof(e.touch) = 'object' and e.touch ?| ${keys}::text[])
                   else touches <> '[]'::jsonb end
         )
      returning 1
    )
    select count(*)::int as n from done
  `;
  return Number(rows[0]?.n ?? 0);
}

/**
 * Clear the log of sends older than 90 days. By then every retry is long over
 * and the health page no longer shows them.
 */
export async function deleteOldSends(q: Q, days: number = RETENTION.sendsDays): Promise<number> {
  const rows = await q<{ n: number }>`
    with gone as (
      delete from tracking_sends where last_at < now() - (${days}::int * interval '1 day') returning 1
    )
    select count(*)::int as n from gone
  `;
  return Number(rows[0]?.n ?? 0);
}

/**
 * Drop the counters of finished rate-limit windows (lib/rate-limit.ts). Their
 * names hold visitors' IP addresses, which are not ours to keep once a window
 * is over.
 */
export async function deleteExpiredRateLimits(q: Q): Promise<number> {
  const rows = await q<{ n: number }>`
    with gone as (delete from rate_limits where expires_at < now() returning 1)
    select count(*)::int as n from gone
  `;
  return Number(rows[0]?.n ?? 0);
}

/** The "[gclid: ...]" tag bookings used to carry in their notes, with the space before it. */
const NOTES_CLICK_ID_TAG = '\\s*\\[gclid: [^\\]]*\\]';

/**
 * Take the old "[gclid: ...]" tag out of the notes of bookings older than 100
 * days. Bookings no longer get that tag; this clears the ones written before.
 * The rest of the notes stays, and notes that held nothing else become empty.
 */
export async function scrubNotesClickIds(q: Q, days: number = RETENTION.notesClickIdDays): Promise<number> {
  const rows = await q<{ n: number }>`
    with done as (
      update reservations
         set notes = nullif(btrim(regexp_replace(notes, ${NOTES_CLICK_ID_TAG}, '', 'g')), '')
       where notes like '%[gclid: %'
         and created_at < now() - (${days}::int * interval '1 day')
      returning 1
    )
    select count(*)::int as n from done
  `;
  return Number(rows[0]?.n ?? 0);
}
