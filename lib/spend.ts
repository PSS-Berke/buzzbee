import 'server-only';
import type { SpendRow } from './link-shapes';
import { readDb, reading, saving, writeDb } from './links';
import {
  spendByMonth,
  spendCoverage,
  unmatchedSpend,
  upsertSpend,
  type SpendCoverageRow,
  type SpendHeldRow,
  type SpendMonthRow,
  type UnmatchedSpendRow,
} from './spend-queries';

// Ad spend: what each campaign cost per day, imported on the admin page "Ad
// spend" from the files Google Ads and Meta export. The reports divide it by
// bookings to show what a booking costs.
//
// This file hands the live database to the queries in lib/spend-queries.ts.
// Nothing here throws: a read that fails answers null, so the page shows "could
// not load" for that part and carries on, and an import says in one word how it
// went.
//
// Only the live site saves. Previews may share its database, so off the live
// site an import answers "not_live" and the database is not touched.

/**
 * Save imported spend rows. A day that was imported before is replaced, so the
 * same file can be imported again, or a corrected one, or the same days exported
 * with other columns, without counting any day's cost twice. `held` lists the
 * rows that were left out for that reason (lib/spend-queries.ts `upsertSpend`).
 *
 * Large imports are saved in parts. If one part fails the answer is "failed"
 * and the parts before it stay saved; importing the file again finishes the job.
 */
export async function saveSpend(
  rows: readonly SpendRow[]
): Promise<{ status: 'saved'; written: number; held: SpendHeldRow[] } | { status: 'not_live' | 'failed' }> {
  const outcome = await saving('ad spend', () => upsertSpend(writeDb, rows));
  if (outcome.status !== 'saved') return outcome;
  return { status: 'saved', written: outcome.result.written, held: outcome.result.held };
}

/** Spend by month and platform, or null when it could not be loaded. */
export function readSpendByMonth(from: string, to: string): Promise<SpendMonthRow[] | null> {
  return reading('spend by month', () => spendByMonth(readDb, from, to));
}

/** How far each platform's imported spend reaches, or null when it could not be loaded. */
export function readSpendCoverage(): Promise<SpendCoverageRow[] | null> {
  return reading('how far spend reaches', () => spendCoverage(readDb));
}

/** Campaigns with spend that match no booking, order or signup, or null when it could not be loaded. */
export function readUnmatchedSpend(from: string, to: string): Promise<UnmatchedSpendRow[] | null> {
  return reading('unmatched spend', () => unmatchedSpend(readDb, from, to));
}
