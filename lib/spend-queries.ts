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

/**
 * Save spend rows. A row for a day, platform and campaign that is already there
 * is replaced, never added to, so importing the same file twice (or a corrected
 * one) leaves each day's cost counted once. Returns how many rows were written.
 *
 * The rows must not hold the same day, platform and campaign twice
 * (`parseSpendCsv` adds those up beforehand); the database refuses that.
 */
export async function upsertSpend(q: Q, rows: readonly SpendRow[]): Promise<number> {
  let written = 0;
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    // The rows travel as one value and are unpacked by the database, so the
    // statement is the same whether there is one row or a thousand.
    const done = await q<{ n: number }>`
      with done as (
        insert into ad_spend (day, platform, campaign_key, campaign, cost_cents, clicks, impressions)
        select r.day, r.platform, r.campaign_key, r.campaign, r.cost_cents, r.clicks, r.impressions
          from jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
               as r(day date, platform text, campaign_key text, campaign text, cost_cents int, clicks int, impressions int)
        on conflict (day, platform, campaign_key) do update
          set campaign = excluded.campaign, cost_cents = excluded.cost_cents,
              clicks = excluded.clicks, impressions = excluded.impressions
        returning 1
      )
      select count(*)::int as n from done
    `;
    written += Number(done[0]?.n ?? 0);
  }
  return written;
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
