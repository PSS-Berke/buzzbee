// The SQL behind ad spend: what each campaign cost per day, as imported from
// the ad platforms' own files (table `ad_spend`, lib/marketing-tables.mjs).
//
// Every function takes the database as its first argument (`q`, see
// lib/sql-types.ts). On the site lib/spend.ts hands over the live one. In
// tests/tracking-links.spec.ts it is a real Postgres inside the test, so each
// statement here has been run for real before it ships.
//
// Totals come back as plain numbers. A sum is a "bigint" to the database, which
// the driver hands over as text, so each one is cast in the SQL.

import type { SpendPlatform, SpendRow } from './link-shapes';
// Types only, so nothing from the server-only modules is loaded here.
import type { AdSpendRow } from './marketing-db';
import type { Q } from './sql-types';
import { REPORT_TZ } from './tracking-config';

/** How many rows go to the database in one statement. Keeps each request small. */
const BATCH = 1000;

/** A row that was not saved, by what names it in the table. */
export interface SpendHeldRow {
  /** YYYY-MM-DD. */
  day: string;
  platform: string;
  campaign_key: string;
}

/** How saving spend rows went. */
export interface SpendSaveResult {
  /** Rows written: new ones, and ones that replaced what was there. */
  written: number;
  /** Rows saved earlier under a campaign's name that gave way to the same campaign under its id. */
  replaced: number;
  /**
   * Rows left out: they name their campaign by name only, and their day already
   * holds that campaign saved under its id. Saving them would count the day twice.
   */
  held: SpendHeldRow[];
}

/** One row on its way to the database, with what `upsertSpend` worked out about it. */
interface SpendRowOut extends SpendRow {
  /** For a row keyed by its campaign id: the key the same campaign has in a file without ids. Null: remove nothing. */
  name_key: string | null;
  /** For a row keyed by its campaign name: leave it out when the day already holds the campaign under an id. */
  hold: boolean;
}

/** The same day, platform and campaign key. */
const sameSpot = (row: { day: string; platform: string }, key: string) => `${row.day}\u0001${row.platform}\u0001${key}`;

/**
 * Save spend rows. Importing the same days again, from the same file, a
 * corrected one, or the same export laid out differently, leaves each day's
 * cost counted once:
 *
 * - A row for a day, platform and campaign that is already there is replaced,
 *   never added to.
 * - The same campaign can arrive under two keys. An export with the "Campaign
 *   ID" column files it under the id, one without files it under the name. So
 *   a row that carries an id and a name first removes that day's row filed
 *   under the name (`replaced`).
 * - The other way round, a row with a name only is left out when its day
 *   already holds a campaign of that name filed under an id (`held`). The id
 *   is the better key: it still matches after the campaign is renamed.
 *
 * What this cannot see: a campaign that was renamed between a file without
 * ids and a file with them. Exports with the "Campaign ID" column never have
 * that problem.
 *
 * The rows must not hold the same day, platform and campaign twice
 * (`parseSpendCsv` adds those up beforehand); the database refuses that.
 */
export async function upsertSpend(q: Q, rows: readonly SpendRow[]): Promise<SpendSaveResult> {
  // Which rows are filed under an id, which under the name. `parseSpendCsv`
  // makes the key from the id when there is one, else from the name in lower
  // case, so a key that is not the name in lower case is an id.
  const nameOf = (row: SpendRow) => (row.campaign === null ? null : row.campaign.toLowerCase());
  const byName = new Set<string>();
  const byId = new Set<string>();
  for (const row of rows) {
    const name = nameOf(row);
    if (name === null) continue;
    (name === row.campaign_key ? byName : byId).add(sameSpot(row, name));
  }
  // A file can hold both kinds for one name on one day (two campaigns that
  // share a name, one without an id). Then both are what the file says, and
  // neither pushes the other out, on this import or the next.
  const out: SpendRowOut[] = rows.map((row) => {
    const name = nameOf(row);
    const mixed = name !== null && byName.has(sameSpot(row, name)) && byId.has(sameSpot(row, name));
    const keyedById = name !== null && name !== row.campaign_key;
    return {
      ...row,
      name_key: keyedById && !mixed ? name : null,
      hold: name !== null && !keyedById && !mixed,
    };
  });

  const result: SpendSaveResult = { written: 0, replaced: 0, held: [] };
  for (let i = 0; i < out.length; i += BATCH) {
    const batch = out.slice(i, i + BATCH);
    // The rows travel as one value and are unpacked by the database, so the
    // statement is the same whether there is one row or a thousand. One
    // statement also means the old row goes and the new one comes together or
    // not at all.
    const done = await q<{ written: number; replaced: number; held: SpendHeldRow[] | string }>`
      with incoming as (
        select r.day, r.platform, r.campaign_key, r.campaign, r.cost_cents, r.clicks, r.impressions, r.name_key, r.hold
          from jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
               as r(day date, platform text, campaign_key text, campaign text, cost_cents int, clicks int,
                    impressions int, name_key text, hold boolean)
      ), held as (
        select i.day, i.platform, i.campaign_key
          from incoming i
         where i.hold
           and exists (
             select 1 from ad_spend a
              where a.day = i.day and a.platform = i.platform
                and a.campaign_key <> i.campaign_key
                and lower(a.campaign) in (i.campaign_key, lower(i.campaign))
           )
      ), gone as (
        delete from ad_spend a
         using incoming i
         where a.day = i.day and a.platform = i.platform
           and i.name_key is not null and a.campaign_key = i.name_key
           and not exists (
             select 1 from incoming k
              where k.day = a.day and k.platform = a.platform and k.campaign_key = a.campaign_key
           )
        returning 1
      ), done as (
        insert into ad_spend (day, platform, campaign_key, campaign, cost_cents, clicks, impressions)
        select i.day, i.platform, i.campaign_key, i.campaign, i.cost_cents, i.clicks, i.impressions
          from incoming i
         where not exists (
           select 1 from held h
            where h.day = i.day and h.platform = i.platform and h.campaign_key = i.campaign_key
         )
        on conflict (day, platform, campaign_key) do update
          set campaign = excluded.campaign, cost_cents = excluded.cost_cents,
              clicks = excluded.clicks, impressions = excluded.impressions
        returning 1
      )
      select (select count(*)::int from done) as written,
             (select count(*)::int from gone) as replaced,
             (select coalesce(jsonb_agg(jsonb_build_object(
                       'day', to_char(h.day, 'YYYY-MM-DD'), 'platform', h.platform, 'campaign_key', h.campaign_key)
                       order by h.day, h.platform, h.campaign_key), '[]'::jsonb)
                from held h) as held
    `;
    const answer = done[0];
    result.written += Number(answer?.written ?? 0);
    result.replaced += Number(answer?.replaced ?? 0);
    // The driver hands jsonb over already read. Text is read here, in case another driver does not.
    const held = typeof answer?.held === 'string' ? (JSON.parse(answer.held) as SpendHeldRow[]) : (answer?.held ?? []);
    result.held.push(...held);
  }
  return result;
}

/** Every spend row from `from` to `to` (YYYY-MM-DD, both included), newest day first. */
export async function listSpend(q: Q, from: string, to: string, limit = 5000): Promise<AdSpendRow[]> {
  return q<AdSpendRow>`
    select to_char(day, 'YYYY-MM-DD') as day, platform, campaign_key, campaign, cost_cents, clicks, impressions
      from ad_spend
     where day between ${from}::date and ${to}::date
     order by day desc, platform, campaign_key
     limit ${limit}::int
  `;
}

/** One month of one platform. */
export interface SpendMonthRow {
  /** YYYY-MM. */
  month: string;
  platform: SpendPlatform | string;
  cost_cents: number;
  /** Null when no row of the month says. */
  clicks: number | null;
  impressions: number | null;
  campaigns: number;
}

/** Spend added up by month and platform from `from` to `to`, newest month first. */
export async function spendByMonth(q: Q, from: string, to: string): Promise<SpendMonthRow[]> {
  return q<SpendMonthRow>`
    select to_char(day, 'YYYY-MM')          as month,
           platform,
           sum(cost_cents)::float8           as cost_cents,
           sum(clicks)::float8               as clicks,
           sum(impressions)::float8          as impressions,
           count(distinct campaign_key)::int as campaigns
      from ad_spend
     where day between ${from}::date and ${to}::date
     group by 1, 2
     order by 1 desc, 3 desc, 2
  `;
}

/** How far the imported spend of one platform reaches. */
export interface SpendCoverageRow {
  platform: SpendPlatform | string;
  /** YYYY-MM-DD. */
  first_day: string;
  last_day: string;
}

/** The first and last day with spend, per platform, so the page can say when the next import is due. */
export async function spendCoverage(q: Q): Promise<SpendCoverageRow[]> {
  return q<SpendCoverageRow>`
    select platform,
           to_char(min(day), 'YYYY-MM-DD') as first_day,
           to_char(max(day), 'YYYY-MM-DD') as last_day
      from ad_spend
     group by platform
     order by platform
  `;
}

/** A campaign that cost money and that no booking, order or signup can be tied to. */
export interface UnmatchedSpendRow {
  platform: SpendPlatform | string;
  campaign_key: string;
  campaign: string | null;
  cost_cents: number;
  /** YYYY-MM-DD. */
  first_day: string;
  last_day: string;
}

/**
 * Campaigns with spend from `from` to `to` (showroom days, both included) that
 * match no booking, order or signup saved in those days, costliest first.
 *
 * A campaign matches when its key (the campaign id, else its name, lower case)
 * is found on a saved conversion: as the campaign id an ad link carried
 * (`utm_id`, `campaign_id`, Google's `gad_campaignid`) or as the campaign name
 * (`utm_campaign`), on the arrival that got the credit or on any earlier
 * arrival of the same visitor. Staff test bookings do not count.
 *
 * What is left is spend the reports cannot connect to anything: usually an ad
 * whose link does not carry the campaign's id or name.
 */
export async function unmatchedSpend(
  q: Q,
  from: string,
  to: string,
  opts: { timeZone?: string; limit?: number } = {}
): Promise<UnmatchedSpendRow[]> {
  const timeZone = opts.timeZone ?? REPORT_TZ;
  return q<UnmatchedSpendRow>`
    with spend as (
      select platform, campaign_key,
             max(campaign)   as campaign,
             sum(cost_cents) as cost_cents,
             min(day)        as first_day,
             max(day)        as last_day
        from ad_spend
       where day between ${from}::date and ${to}::date
       group by platform, campaign_key
      having sum(cost_cents) > 0
    ), conversions as (
      select ref, kind, utm_id, campaign_id, utm_campaign,
             case when jsonb_typeof(touches) = 'array' then touches else '[]'::jsonb end as touches
        from tracking_context
       where not internal
         and (created_at at time zone ${timeZone}::text)::date between ${from}::date and ${to}::date
    ), seen as (
      select lower(btrim(utm_id)) as key from conversions where utm_id is not null
      union
      select lower(btrim(campaign_id)) from conversions where campaign_id is not null
      union
      select lower(btrim(utm_campaign)) from conversions where utm_campaign is not null
      union
      select lower(btrim(t.touch ->> f.field))
        from conversions c
        cross join lateral jsonb_array_elements(c.touches) as t(touch)
        cross join (values ('utm_id'), ('campaign_id'), ('gad_campaignid'), ('utm_campaign')) as f(field)
       where jsonb_typeof(t.touch) = 'object' and t.touch ->> f.field is not null
    )
    select s.platform, s.campaign_key, s.campaign,
           s.cost_cents::float8               as cost_cents,
           to_char(s.first_day, 'YYYY-MM-DD') as first_day,
           to_char(s.last_day, 'YYYY-MM-DD')  as last_day
      from spend s
     where not exists (select 1 from seen where seen.key = s.campaign_key)
     order by s.cost_cents desc, s.platform, s.campaign_key
     limit ${opts.limit ?? 200}::int
  `;
}
