import 'server-only';
import { gaConfigured } from './ga-server';
import {
  failureReasons as failureReasonsQuery,
  identifierCoverage as coverageQuery,
  lastOkByPlatform as lastOkQuery,
  recentBookingsWithoutSend as unsentQuery,
  recentProblems as problemsQuery,
  sendStats as statsQuery,
  skipReasons as skipReasonsQuery,
  type FailureReason,
  type HealthPlatform,
  type IdentifierCoverage,
  type SendProblem,
  type SendStat,
  type SkipReason,
  type UnsentBookings,
} from './health-queries';
import { mqSafe } from './marketing-db';
import { metaConfigured } from './meta-server';
import type { Q } from './sql-types';

// The tracking health numbers, read from the live database: how the sends to
// Google and Meta went and why the ones that went wrong did, when each platform
// last took one, and how many bookings can be matched. The admin health page
// and the daily alert email both ask here.
//
// The SQL is in lib/health-queries.ts, where tests run it on a real database.
// This file hands it the live one. Every answer is null when the database could
// not be read (it is logged by lib/marketing-db.ts), so the page shows "could
// not load" for that part and the alert sends nothing, instead of either one
// treating "could not look" as "nothing wrong".

/** Passed through the query functions to say "the read failed", so one catch below turns it into null. */
class Unreadable extends Error {}

const live: Q = async <T>(strings: TemplateStringsArray, ...values: unknown[]) => {
  const rows = await mqSafe<T>(strings, ...values);
  if (rows === null) throw new Unreadable();
  return rows;
};

async function read<T>(run: (q: Q) => Promise<T>): Promise<T | null> {
  try {
    return await run(live);
  } catch (err) {
    // A failed query is already in the log. Anything else is a slip in the code around it.
    if (!(err instanceof Unreadable)) {
      console.error('[health] could not read', err instanceof Error ? err.message.slice(0, 200) : 'error');
    }
    return null;
  }
}

/** The platforms the server can report to: the ones whose password is set. */
export function configuredPlatforms(): HealthPlatform[] {
  const on: HealthPlatform[] = [];
  if (gaConfigured()) on.push('ga4');
  if (metaConfigured()) on.push('meta');
  return on;
}

/** The log of sends of the last `days` days, by platform, event and outcome. */
export function sendStats(days: number): Promise<SendStat[] | null> {
  return read((q) => statsQuery(q, days));
}

/** When each platform last took a send. */
export function lastOkByPlatform(): Promise<Array<{ platform: string; at: Date }> | null> {
  return read((q) => lastOkQuery(q));
}

/** The latest sends of the last `days` days that failed or got no answer, newest first. */
export function recentProblems(days: number): Promise<SendProblem[] | null> {
  return read((q) => problemsQuery(q, days));
}

/** The skipped sends of the last `days` days, counted by reason. */
export function skipReasons(days: number): Promise<SkipReason[] | null> {
  return read((q) => skipReasonsQuery(q, days));
}

/** Why the sends of the last `hours` hours went wrong, by platform and reason. */
export function failureReasons(hours: number): Promise<FailureReason[] | null> {
  return read((q) => failureReasonsQuery(q, hours));
}

/** How many of the last `days` days' bookings carry each thing a platform can match by. */
export function identifierCoverage(days: number): Promise<IdentifierCoverage | null> {
  return read((q) => coverageQuery(q, days));
}

/** For each platform that is switched on: the bookings of the last `hours` hours, and how many never reached it. */
export function recentBookingsWithoutSend(hours: number): Promise<UnsentBookings[] | null> {
  return read((q) => unsentQuery(q, hours, configuredPlatforms()));
}
