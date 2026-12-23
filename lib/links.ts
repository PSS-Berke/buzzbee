import 'server-only';
import {
  archiveShortLink,
  changeShortLinkPage,
  countClick,
  createShortLink,
  getShortLink,
  listShortLinks,
  restoreShortLink,
  type ShortLinkWithClicks,
} from './link-queries';
import { isSlug, randomSlug, reportDay, validateDestination, type NewShortLink } from './link-shapes';
import { mqSafe, mqWrite, type ShortLinkRow } from './marketing-db';
import type { Q } from './sql-types';

// Short links (mybusby.com/go/<name>) for ads, QR codes and printed pieces:
// made on the admin page "Links and QR", followed through app/go/[slug]/route.ts.
//
// This file hands the live database to the queries in lib/link-queries.ts.
// Nothing here throws: a read that fails answers null (the admin page says
// "could not load", a followed link goes to the home page), and a save says in
// one word how it went. The QR codes are drawn in lib/qr.ts, apart from this
// file, so that following a link never loads the drawing code.
//
// Only the live site saves anything, a click count included. Previews may share
// its database, so off the live site every save answers "not_live" and the
// database is not touched.

// One tag for links and ad spend alike (lib/spend.ts runs through the same two doors below).
const TAG = '[links-and-spend]';

/** How a save went. "not_live": nothing was saved, because this is not the live site. */
export type WriteStatus = 'saved' | 'not_live' | 'failed';

class NotLive extends Error {}
class Unreadable extends Error {}

/** The live database for reading. A failure is already logged by lib/marketing-db.ts. */
export const readDb: Q = async <T>(strings: TemplateStringsArray, ...values: unknown[]) => {
  const rows = await mqSafe<T>(strings, ...values);
  if (rows === null) throw new Unreadable();
  return rows;
};

/** The live database for saving. Off the live site it runs nothing. */
export const writeDb: Q = async <T>(strings: TemplateStringsArray, ...values: unknown[]) => {
  const rows = await mqWrite<T>(strings, ...values);
  if (rows === null) throw new NotLive();
  return rows;
};

/** Run a read. Null when the database could not be read. Never throws. */
export async function reading<T>(what: string, run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof Unreadable)) console.error(`${TAG} could not read ${what}`, err instanceof Error ? err.message : err);
    return null;
  }
}

/** Run a save and say how it went. Never throws. */
export async function saving<T>(
  what: string,
  run: () => Promise<T>
): Promise<{ status: 'saved'; result: T } | { status: 'not_live' | 'failed' }> {
  try {
    return { status: 'saved', result: await run() };
  } catch (err) {
    if (err instanceof NotLive) return { status: 'not_live' };
    console.error(`${TAG} could not save ${what}`, err instanceof Error ? err.message : err);
    return { status: 'failed' };
  }
}

// ── For the admin page ──────────────────────────────────────────────────────

/** Every short link with its clicks, or null when they could not be loaded. */
export function listLinks(): Promise<ShortLinkWithClicks[] | null> {
  return reading('the short links', () => listShortLinks(readDb, reportDay()));
}

/**
 * Save a new short link. With no name given, a random one is made, and made
 * again in the unlikely case that it is taken. "taken" is only ever the answer
 * for a name somebody chose.
 */
export async function createLink(
  link: Omit<NewShortLink, 'slug'>,
  chosenSlug: string | null
): Promise<{ status: 'saved'; slug: string } | { status: 'taken' | 'not_live' | 'failed' }> {
  const tries = chosenSlug ? 1 : 4;
  for (let i = 0; i < tries; i++) {
    const slug = chosenSlug ?? randomSlug();
    const outcome = await saving(`link ${slug}`, () => createShortLink(writeDb, { ...link, slug }));
    if (outcome.status !== 'saved') return outcome;
    if (outcome.result === 'created') return { status: 'saved', slug };
  }
  return { status: 'taken' };
}

/** Switch a link off (`archived` true) or back on. "saved" also when it was already that way. */
export async function setLinkArchived(slug: string, archived: boolean): Promise<WriteStatus> {
  if (!isSlug(slug)) return 'failed';
  const outcome = await saving(`link ${slug}`, () =>
    archived ? archiveShortLink(writeDb, slug) : restoreShortLink(writeDb, slug)
  );
  return outcome.status;
}

/**
 * Point a saved link at another page. Its name, tags and clicks stay.
 * "failed" also when there is no such link, or when the page is not one a
 * short link may point at: the admin page checks that first and says so in its
 * own words, and it is checked again here so that nothing else can save one.
 */
export async function setLinkPage(slug: string, path: string): Promise<WriteStatus> {
  if (!isSlug(slug)) return 'failed';
  const checked = validateDestination(path);
  if (!checked.ok) return 'failed';
  const outcome = await saving(`link ${slug}`, () => changeShortLinkPage(writeDb, slug, checked.path));
  if (outcome.status !== 'saved') return outcome.status;
  return outcome.result ? 'saved' : 'failed';
}

// ── For a followed link ─────────────────────────────────────────────────────

/** One short link by name, or null when there is none or the database could not be read. Never throws. */
export function findLink(slug: string): Promise<ShortLinkRow | null> {
  if (!isSlug(slug)) return Promise.resolve(null);
  return reading(`link ${slug}`, () => getShortLink(readDb, slug));
}

/** Count one click, on today's showroom date. Live site only. Never throws. */
export async function recordClick(slug: string): Promise<void> {
  if (!isSlug(slug)) return;
  await saving(`a click on ${slug}`, () => countClick(writeDb, slug, reportDay()));
}
