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

import { BILLS_APART_DAYS } from './ad-platforms';
// Types only, so nothing from these two is loaded here.
import type { SpendPlatform, SpendRow, SpendRowKey } from './link-shapes';
import type { Q } from './sql-types';

/** How many rows go to the database in one statement. Keeps each request small. */
const BATCH = 1000;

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
  held: SpendRowKey[];
  /**
   * Rows written whose day held another amount for that campaign, also when it
   * was filed under its name before. Usually the platform has corrected a day.
   * But a list typed by hand can hold the same campaign once as Facebook and
   * once as Instagram, which are both Meta. Imported one after the other, the
   * second takes the place of the first, and only this says so.
   */
  changed: SpendRowKey[];
}

/** One row on its way to the database, with what `upsertSpend` worked out about it. */
interface SpendRowOut extends SpendRow {
  /** For a row keyed by its campaign id: the key the same campaign has in a file without ids. Null: remove nothing. */
  name_key: string | null;
  /** For a row keyed by its campaign name: leave it out when the day already holds the campaign under an id. */
  hold: boolean;
}

/** The driver hands jsonb over already read. Text is read here, in case another driver does not. */
const readKeys = (value: SpendRowKey[] | string | undefined): SpendRowKey[] =>
  typeof value === 'string' ? (JSON.parse(value) as SpendRowKey[]) : (value ?? []);

/** The same day, platform and campaign key. */
const sameSpot = (row: { day: string; platform: string }, key: string) => `${row.day}\u0001${row.platform}\u0001${key}`;

/**
 * Save spend rows. Importing the same days again, from the same file, a
 * corrected one, or the same export laid out differently, leaves each day's
 * cost counted once:
 *
 * - A row for a day, platform and campaign that is already there is replaced,
 *   never added to. When its cost was another one, the row is listed (`changed`).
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

  const result: SpendSaveResult = { written: 0, replaced: 0, held: [], changed: [] };
  for (let i = 0; i < out.length; i += BATCH) {
    const batch = out.slice(i, i + BATCH);
    // The rows travel as one value and are unpacked by the database, so the
    // statement is the same whether there is one row or a thousand. One
    // statement also means the old row goes and the new one comes together or
    // not at all, and that every part of it sees the table as it was before.
    const done = await q<{ written: number; replaced: number; held: SpendRowKey[] | string; changed: SpendRowKey[] | string }>`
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
        returning a.day, a.platform, a.campaign_key, a.cost_cents
      ), changed as (
        select i.day, i.platform, i.campaign_key
          from incoming i
         where not exists (
           select 1 from held h
            where h.day = i.day and h.platform = i.platform and h.campaign_key = i.campaign_key
         ) and (
           exists (
             select 1 from ad_spend a
              where a.day = i.day and a.platform = i.platform and a.campaign_key = i.campaign_key
                and a.cost_cents <> i.cost_cents
           ) or exists (
             select 1 from gone g
              where g.day = i.day and g.platform = i.platform and g.campaign_key = i.name_key
                and g.cost_cents <> (
                  select sum(k.cost_cents) from incoming k
                   where k.day = g.day and k.platform = g.platform and k.name_key = g.campaign_key
                )
           )
         )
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
                from held h) as held,
             (select coalesce(jsonb_agg(jsonb_build_object(
                       'day', to_char(c.day, 'YYYY-MM-DD'), 'platform', c.platform, 'campaign_key', c.campaign_key)
                       order by c.day, c.platform, c.campaign_key), '[]'::jsonb)
                from changed c) as changed
    `;
    const answer = done[0];
    result.written += Number(answer?.written ?? 0);
    result.replaced += Number(answer?.replaced ?? 0);
    result.held.push(...readKeys(answer?.held));
    result.changed.push(...readKeys(answer?.changed));
  }
  return result;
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
  /**
   * The day with spend before the last one, null when there is only one. By it
   * the overview tells a platform's file, which has a line for nearly every
   * day, from a bill that comes once a month (`PlatformReach.bill` in
   * lib/marketing-report-math.ts). Left out where nothing asks for it.
   */
  before_last_day?: string | null;
  /**
   * The first day of the platform's file: the earliest one that has another day
   * with spend close behind it (`BILLS_APART_DAYS`). Null when no two of its
   * days are that close, so all it has are bills. By it the overview says from
   * which day ad spend is known, and a bill typed in for June does not pass for
   * the start of a file that begins in October. Left out where nothing asks for it.
   */
  file_from?: string | null;
}

/** The first and last day with spend, per platform, so the page can say when the next import is due. */
export async function spendCoverage(q: Q): Promise<SpendCoverageRow[]> {
  // Two campaigns on one day are one day with spend, so the days are told apart first.
  return q<SpendCoverageRow>`
    select platform,
           to_char(min(day), 'YYYY-MM-DD') as first_day,
           to_char(max(day), 'YYYY-MM-DD') as last_day,
           to_char(max(day) filter (where next_day is not null), 'YYYY-MM-DD') as before_last_day,
           to_char(min(day) filter (where next_day - day < ${BILLS_APART_DAYS}::int), 'YYYY-MM-DD') as file_from
      from (select platform, day, lead(day) over (partition by platform order by day) as next_day
              from (select distinct platform, day from ad_spend) days) spend
     group by platform
     order by platform
  `;
}

/**
 * A campaign that cost money and that no booking, order or signup can be tied
 * to, as the Ad spend screen lists it.
 *
 * There is no query for these. Which campaign a visit belongs to is decided in
 * one place, the overview's own sums (`unmatchedSpend` in
 * lib/marketing-report-math.ts), from the rows lib/marketing-report-queries.ts
 * reads. A second rule written in SQL lived here once, and the two screens
 * contradicted each other: a campaign with a booking on the overview was
 * listed here as having none.
 */
export interface UnmatchedSpendRow {
  platform: SpendPlatform | string;
  campaign_key: string;
  campaign: string | null;
  cost_cents: number;
  /** The first and last day with spend in the days looked at, YYYY-MM-DD. */
  first_day: string;
  last_day: string;
}
