import 'server-only';
import { sql } from './db';
import { sendTrackingAlert } from './health-alert';
import {
  blankOldContextIds,
  deleteExpiredRateLimits,
  deleteOldSends,
  scrubNotesClickIds,
} from './marketing-queries';
import type { Q } from './sql-types';

// Once-a-day housekeeping for the marketing tables, run at the end of the
// nightly order check (app/api/cron/orders).
//
// It keeps our promise about how long identifying details are held. After 100
// days a saved booking, order or signup loses its Google and Meta browser ids
// and its ad click ids; the log of sends is cleared after 90 days; the counters
// of finished rate-limit windows and the old "[gclid: ...]" tags in reservation
// notes go too. Then it asks lib/health-alert.ts whether the team needs an
// email about tracking.
//
// Each step stands alone: one that fails or runs long is logged and the next
// one still runs. Only the live site does any of this.

const TAG = '[marketing-jobs]';

/** One clean-up statement gets this long. Each changes only a few rows a night, so a slow one means a sick database. */
const STEP_MS = 5000;
/** The alert reads the log of sends and may send one email. */
const ALERT_MS = 10_000;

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
 * Runs every daily job and returns a short count of what each did, for the cron
 * log. Never throws: a housekeeping failure must not fail the order check it
 * rides on.
 */
export async function runDailyMarketingJobs(): Promise<Record<string, unknown>> {
  // Previews may share the live database. Its rows are not theirs to change.
  if (process.env.VERCEL_ENV !== 'production') return { ran: false };

  const result: Record<string, unknown> = { ran: true };
  try {
    let stuck = false;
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
