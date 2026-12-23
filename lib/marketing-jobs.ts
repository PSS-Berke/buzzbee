import 'server-only';
import { sql } from './db';
import { sendTrackingAlert } from './health-alert';
import { dailyJobSteps } from './marketing-job-steps';
import { reportOutcome, reportingFacts } from './outcomes';
import type { Q } from './sql-types';

// Once-a-day housekeeping for the marketing tables, run at the end of the
// nightly order check (app/api/cron/orders).
//
// It keeps our promise about how long identifying details are held. After 100
// days a saved booking, order or signup loses its Google and Meta browser ids
// and its ad click ids; the log of sends is cleared after 90 days; the counters
// of finished rate-limit windows and the old "[gclid: ...]" tags in reservation
// notes go too.
//
// Then it reports again the showroom visits and sales that Google or Meta
// refused (an expired password, a bad hour at the platform). Until now such a
// report was only tried again when staff pressed that booking's button a second
// time, which nobody does for a booking that looks finished, so the sale never
// reached the ad that earned it. It also reports the ones that never got as far
// as the log of sends (the log could not be reached, or the run ended first), for
// three days after the outcome was saved (lib/outcome-shapes.ts
// RETRY_UNLOGGED_DAYS).
//
// Last it asks lib/health-alert.ts whether the team needs an email about
// tracking. That comes after the retry on purpose: a report that got through
// on the second try is no longer a failure to write about, and one that was
// refused again is. So while a platform keeps refusing three or more reports,
// the email comes again every night, until the cause is fixed or their
// reporting window closes: a reminder that sales are still not reaching the
// ads, where before the team heard of a refusal once and then nothing.
//
// Only the live site does any of this. The steps themselves, their order and
// their time limits are in lib/marketing-job-steps.ts, where tests run them
// against a real database. This file hands them the live one, and what the
// nightly run says is left of its minute, so that a night that ran long
// before this point costs the retry and not the alert.

/**
 * The plain connection, on purpose, not `mq` from lib/marketing-db.ts: `mq`
 * creates the tables when one is missing, and a database with no marketing
 * tables has nothing to clean and nothing to retry. `reportOutcome` brings its
 * own connection for the booking it reports.
 */
const plain: Q = async <T>(strings: TemplateStringsArray, ...values: unknown[]) =>
  (await sql()(strings, ...values)) as T[];

/**
 * Runs every daily job and returns a short count of what each did, for the cron
 * log. Never throws: a housekeeping failure must not fail the order check it
 * rides on. `leftMs` is how much of the nightly run's time is left for it.
 */
export async function runDailyMarketingJobs(leftMs?: number): Promise<Record<string, unknown>> {
  return dailyJobSteps({
    production: process.env.VERCEL_ENV === 'production',
    q: plain,
    reporting: reportingFacts,
    report: reportOutcome,
    alert: sendTrackingAlert,
    leftMs,
  });
}
