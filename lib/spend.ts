import 'server-only';
import type { SpendRow } from './link-shapes';
import { readDb, reading, saving, writeDb } from './links';
import { lastWholeDays, toConversions, unmatchedSpend } from './marketing-report-math';
import { conversionRows, spendRows } from './marketing-reports';
import {
  spendByMonth,
  spendCoverage,
  upsertSpend,
  type SpendCoverageRow,
  type SpendMonthRow,
  type SpendSaveResult,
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
 * rows that were left out for that reason, and `changed` the ones that replaced
 * another amount (lib/spend-queries.ts `upsertSpend`).
 *
 * Large imports are saved in parts. If one part fails the answer is "failed"
 * and the parts before it stay saved; importing the file again finishes the job.
 */
export async function saveSpend(
  rows: readonly SpendRow[]
): Promise<({ status: 'saved' } & Pick<SpendSaveResult, 'written' | 'held' | 'changed'>) | { status: 'not_live' | 'failed' }> {
  const outcome = await saving('ad spend', () => upsertSpend(writeDb, rows));
  if (outcome.status !== 'saved') return outcome;
  const { written, held, changed } = outcome.result;
  return { status: 'saved', written, held, changed };
}

/** Spend by month and platform, or null when it could not be loaded. */
export function readSpendByMonth(from: string, to: string): Promise<SpendMonthRow[] | null> {
  return reading('spend by month', () => spendByMonth(readDb, from, to));
}

/** How far each platform's imported spend reaches, or null when it could not be loaded. */
export function readSpendCoverage(): Promise<SpendCoverageRow[] | null> {
  return reading('how far spend reaches', () => spendCoverage(readDb));
}

/**
 * Campaigns with spend in the last `days` whole days that brought no booking,
 * no paid order and no signup, or null when it could not be loaded.
 *
 * It is worked out by the overview's own rule, from the very rows the overview
 * reads for the same days (lib/marketing-reports.ts), so the two screens
 * cannot disagree about a campaign. A checkout that was opened and never paid
 * is not among those rows, and a staff test booking is never a campaign's.
 */
export async function readUnmatchedSpend(days: number): Promise<UnmatchedSpendRow[] | null> {
  // The time is read here and not in the page, as lib/marketing-reports.ts does.
  const { from, to } = lastWholeDays(days, new Date());
  const [conversions, spend] = await Promise.all([conversionRows(from, to), spendRows(from, to)]);
  const { bookings, orders, signups } = conversions;
  // A part that could not be read would make every campaign look as if it brought nobody.
  if (!spend || !bookings || !orders || !signups) return null;
  return reading('campaigns that brought nobody', async () => unmatchedSpend(toConversions({ bookings, orders, signups }), spend));
}
