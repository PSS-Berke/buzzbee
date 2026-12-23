// The SQL behind short links (mybusby.com/go/<name>): saving one, listing them
// with their click counts, looking one up when it is followed, and counting the
// click (tables `short_links` and `short_link_clicks`, lib/marketing-tables.mjs).
//
// Every function takes the database as its first argument (`q`, see
// lib/sql-types.ts). On the site lib/links.ts hands over the live one. In
// tests/tracking-links.spec.ts it is a real Postgres inside the test, so each
// statement here has been run for real before it ships.

import type { NewShortLink } from './link-shapes';
// Types only, so nothing from the server-only modules is loaded here.
import type { ShortLinkRow } from './marketing-db';
import type { Q } from './sql-types';

/** One short link with how often it was opened. */
export interface ShortLinkWithClicks extends ShortLinkRow {
  /** Clicks in the last 30 showroom days, today included. */
  clicks_30d: number;
  clicks_all: number;
}

/**
 * Save a new short link. Answers "taken" when the name is already in use,
 * archived links included: a name printed on a flyer must never come to mean
 * something else.
 */
export async function createShortLink(q: Q, link: NewShortLink): Promise<'created' | 'taken'> {
  const rows = await q`
    insert into short_links (slug, path, label, utm_source, utm_medium, utm_campaign, utm_content, utm_term)
    values (${link.slug}, ${link.path}, ${link.label}, ${link.utm_source}, ${link.utm_medium},
            ${link.utm_campaign}, ${link.utm_content}, ${link.utm_term})
    on conflict (slug) do nothing
    returning slug
  `;
  return rows.length ? 'created' : 'taken';
}

/**
 * Every short link with its clicks, links in use first, then newest first.
 * `today` is the showroom's date (YYYY-MM-DD), so "the last 30 days" ends on
 * the showroom's day and not on the database's.
 */
export async function listShortLinks(q: Q, today: string, limit = 300): Promise<ShortLinkWithClicks[]> {
  return q<ShortLinkWithClicks>`
    select l.slug, l.path, l.label, l.utm_source, l.utm_medium, l.utm_campaign, l.utm_content, l.utm_term,
           l.created_at, l.archived_at,
           coalesce(c.recent, 0)::int as clicks_30d,
           coalesce(c.total, 0)::int  as clicks_all
      from short_links l
      left join (
        select slug,
               sum(clicks) filter (where day > ${today}::date - 30 and day <= ${today}::date) as recent,
               sum(clicks) as total
          from short_link_clicks
         group by slug
      ) c on c.slug = l.slug
     order by (l.archived_at is not null), l.created_at desc, l.slug
     limit ${limit}::int
  `;
}

/** One short link by its name, archived or not, or null when there is none. */
export async function getShortLink(q: Q, slug: string): Promise<ShortLinkRow | null> {
  const rows = await q<ShortLinkRow>`
    select slug, path, label, utm_source, utm_medium, utm_campaign, utm_content, utm_term, created_at, archived_at
      from short_links
     where slug = ${slug}
  `;
  return rows[0] ?? null;
}

/**
 * Switch a short link off. From then on it leads to the home page and counts
 * nothing. Its name stays taken and its past clicks stay. Returns whether a
 * link was changed.
 */
export async function archiveShortLink(q: Q, slug: string): Promise<boolean> {
  const rows = await q`
    update short_links set archived_at = now()
     where slug = ${slug} and archived_at is null
    returning slug
  `;
  return rows.length > 0;
}

/** Switch an archived short link back on, for the flyer that turned out to be still in use. */
export async function restoreShortLink(q: Q, slug: string): Promise<boolean> {
  const rows = await q`
    update short_links set archived_at = null
     where slug = ${slug} and archived_at is not null
    returning slug
  `;
  return rows.length > 0;
}

/**
 * Point a short link at another page, for the typo found after the mailer was
 * printed. Nothing else about the link changes: its name, its tags, its clicks
 * and whether it is switched off all stay, so the printed piece keeps working
 * and only leads somewhere else. Returns whether there was such a link.
 *
 * `path` must already have passed lib/link-shapes.ts `validateDestination`.
 * The address is checked once more each time the link is followed.
 */
export async function changeShortLinkPage(q: Q, slug: string, path: string): Promise<boolean> {
  const rows = await q`
    update short_links set path = ${path}
     where slug = ${slug}
    returning slug
  `;
  return rows.length > 0;
}

/**
 * Count one click on a short link for one day (YYYY-MM-DD). Returns the day's
 * count so far, or null when nothing was counted: the link does not exist or is
 * archived.
 *
 * One statement, so two clicks at the same moment are both counted: the first
 * makes the day's row, the second adds to it. Only a number per link per day is
 * kept. Nothing about who clicked.
 */
export async function countClick(q: Q, slug: string, day: string): Promise<number | null> {
  const rows = await q<{ clicks: number }>`
    insert into short_link_clicks (slug, day, clicks)
    select l.slug, ${day}::date, 1
      from short_links l
     where l.slug = ${slug} and l.archived_at is null
    on conflict (slug, day) do update set clicks = short_link_clicks.clicks + 1
    returning clicks
  `;
  return rows.length ? Number(rows[0].clicks) : null;
}
