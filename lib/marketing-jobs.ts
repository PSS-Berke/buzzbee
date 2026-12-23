import 'server-only';
import { sql } from './db';
import { sendTrackingAlert } from './health-alert';
import {
  blankOldContextIds,
  deleteExpiredRateLimits,
  deleteOldSends,
  scrubNotesClickIds,
} from './marketing-queries';
import { sweepSteps, type SweepResult } from './outcome-steps';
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
// reached the ad that earned it.
//
// Last it asks lib/health-alert.ts whether the team needs an email about
// tracking. That comes after the retry on purpose: a report that got through
// on the second try is no longer a failure to write about, and one that was
// refused again is.
//
// Each step stands alone: one that fails or runs long is logged and the next
// one still runs. Only the live site does any of this.

const TAG = '[marketing-jobs]';

/** One clean-up statement gets this long. Each changes only a few rows a night, so a slow one means a sick database. */
const STEP_MS = 5000;
/** The alert reads the log of sends and may send one email. */
const ALERT_MS = 10_000;
/**
 * The retry starts no further booking once this long has passed. A booking
 * takes well under a second when the platforms answer, so a usual night's few
 * are done long before. What is left over is found again the next night.
 */
const RETRY_MS = 8000;
/**
 * And this is how long the night's run waits for the retry at the very most. A
 * booking that was started is given time to finish (a platform may take ten
 * seconds to answer), but a call that hangs must not hold up the alert after it
 * or run the whole nightly check out of its one minute.
 */
const RETRY_WAIT_MS = 20_000;

/**
 * The plain connection, on purpose, not `mq` from lib/marketing-db.ts: `mq`
 * creates the tables when one is missing, and a database with no marketing
 * tables has nothing to clean.
 */
const plain: Q = async <T>(strings: TemplateStringsArray, ...values: unknown[]) =>
  (await sql()(strings, ...values)) as T[];

function isMissingTable(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && err.code === '42P01');
}

class TimedOut extends Error {}

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new TimedOut(`gave up after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type StepResult = number | 'no_table' | 'failed' | 'timed_out' | 'not_run';

function message(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

/** Run one clean-up statement. Answers how many rows it changed, or a word for why it did not. */
async function step(name: string, run: (q: Q) => Promise<number>): Promise<StepResult> {
  try {
    return await within(STEP_MS, run(plain));
  } catch (err) {
    // Before the first booking after this release the tables are not there yet.
    if (isMissingTable(err)) return 'no_table';
    console.error(`${TAG} ${name} failed`, message(err));
    return err instanceof TimedOut ? 'timed_out' : 'failed';
  }
}

/** The clean-up statements, in the order they run, with the name each reports under. */
const STEPS: Array<[key: string, name: string, run: (q: Q) => Promise<number>]> = [
  ['contextIdsCleared', 'clearing ids on saved origins', (q) => blankOldContextIds(q)],
  ['sendsDeleted', 'clearing the log of sends', (q) => deleteOldSends(q)],
  ['rateLimitsDeleted', 'clearing rate-limit counters', (q) => deleteExpiredRateLimits(q)],
  ['notesCleaned', 'cleaning click ids from notes', (q) => scrubNotesClickIds(q)],
];

/**
 * Report again what Google or Meta refused of the showroom visits and sales
 * (lib/outcome-steps.ts `sweepSteps` has the steps, lib/outcome-shapes.ts
 * `sweepList` the rule for who is tried). Answers a short count for the cron
 * log, or a word for why it did not run. Never throws.
 */
async function retryRefusedReports(): Promise<SweepResult | 'off' | 'failed' | 'timed_out'> {
  try {
    const facts = reportingFacts();
    // The owner's switch, on the live site. A run for one booking refuses by
    // itself without it. It is asked here as well so that with the switch off
    // not even the question "was anything refused?" is put to the database.
    if (!facts.switchOn || !facts.production) return 'off';
    // The plain connection: see `plain` above. `reportOutcome` brings its own.
    return await within(RETRY_WAIT_MS, sweepSteps({ ...facts, read: plain, report: reportOutcome, budgetMs: RETRY_MS }));
  } catch (err) {
    console.error(`${TAG} retry of refused reports failed`, message(err));
    return err instanceof TimedOut ? 'timed_out' : 'failed';
  }
}

/**
 * Runs every daily job and returns a short count of what each did, for the cron
 * log. Never throws: a housekeeping failure must not fail the order check it
 * rides on.
 */
export async function runDailyMarketingJobs(): Promise<Record<string, unknown>> {
  // Previews may share the live database. Its rows are not theirs to change.
  if (process.env.VERCEL_ENV !== 'production') return { ran: false };

  const result: Record<string, unknown> = { ran: true };
  let stuck = false;
  try {
    for (const [key, name, run] of STEPS) {
      // A database that did not answer one statement will not answer the next.
      // Waiting on each in turn could use up the whole nightly run; they are
      // all safe to leave for tomorrow night.
      const outcome: StepResult = stuck ? 'not_run' : await step(name, run);
      if (outcome === 'timed_out') stuck = true;
      result[key] = outcome;
    }
  } catch (err) {
    // `step` catches everything it runs. This is only here so the promise in
    // the comment above holds whatever changes later.
    console.error(`${TAG} clean-up stopped`, message(err));
  }

  // After the clean-up, so a line the log has just dropped is not looked at,
  // and before the alert (see the top of this file). Left for tomorrow night
  // when the database has just stopped answering.
  result.refusedReports = stuck ? 'not_run' : await retryRefusedReports();

  try {
    await within(ALERT_MS, sendTrackingAlert());
    result.alert = 'checked';
  } catch (err) {
    console.error(`${TAG} tracking alert failed`, message(err));
    result.alert = 'failed';
  }

  console.log(`${TAG} done`, JSON.stringify(result));
  return result;
}
