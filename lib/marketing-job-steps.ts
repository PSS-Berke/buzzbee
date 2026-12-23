// The steps of the once-a-day housekeeping for the marketing tables, in the
// order they run: the clean-up statements, the retry of the showroom reports a
// platform refused or that never left a line in the log, and the check for the "tracking needs a look" email. Each
// has its own time limit, and each is only started while enough of the nightly
// run's minute is left for it and for the alert that comes last.
//
// lib/marketing-jobs.ts is the door the nightly run uses; it says what the job
// is for and hands these steps the live database, the real report and the real
// alert. They live here, with all of that passed in, so
// tests/tracking-outcomes.spec.ts can run a whole night against a real
// Postgres: that nothing at all happens off the live site, that with the
// owner's switch off the database is not even asked what was refused, and that
// the retry comes after the clean-up and before the alert.

import { blankOldContextIds, deleteExpiredRateLimits, deleteOldSends, scrubNotesClickIds } from './marketing-queries';
import { isMissingTable } from './outcome-queries';
import { sweepSteps, type SweepResult, type SweepTools } from './outcome-steps';
import type { Q } from './sql-types';

const TAG = '[marketing-jobs]';

/**
 * How long each part of the night may take, in milliseconds.
 *
 * The job rides on the nightly order check, which is cut off after one minute
 * (app/api/cron/orders), and the alert comes last, so the parts before it must
 * not use the minute up. At the very worst they take 33 seconds together:
 * - a slow database: four clean-up statements of up to 5 seconds each, no
 *   retry, then the alert's 10. That is 30.
 * - a quick database: a clean-up of 5 seconds at most (a longer one cancels
 *   the retry), the retry's 18, then the alert's 10. That is 33.
 *
 * That holds when the job starts with those 33 seconds in hand. The parts of
 * the night before it can run long (many missed orders, a refund whose send is
 * slow), so the job is also told how much of the minute is left when it starts
 * (`JobTools.leftMs`), and keeps the alert safe by that: a clean-up statement
 * is only started while there is time for it and the alert, and the retry only
 * while there is time for the retry and the alert. What is skipped is left for
 * tomorrow night, which loses nothing. The alert is what must not be lost: it
 * is how the team hears that sales have stopped reaching the ads.
 */
export const JOB_TIMING = {
  /** One clean-up statement gets this long. Each changes only a few rows a night, so a slow one means a sick database. */
  stepMs: 5000,
  /**
   * The retry is only started when the whole clean-up took no longer than
   * this. It usually takes well under a second. On a night when the database
   * is slow every booking of the retry would be slow too, and the alert at
   * the end matters more than a retry that loses nothing by waiting a night.
   */
  quickMs: 5000,
  /**
   * The retry starts no further booking once this long has passed. A booking
   * takes well under a second when the platforms answer, so a usual night's
   * few are done long before. What is left over is found again the next night.
   */
  retryMs: 8000,
  /**
   * How long the night waits for the retry at the very most: the time above,
   * and the ten seconds a platform is given to answer (lib/ga-server.ts,
   * lib/meta-server.ts) for the booking that was started last. A report that
   * is on its way is not walked away from: left half done, its line in the log
   * of sends would say neither "taken" nor "refused", and the retry only picks
   * up what was refused or left no line at all. A call that hangs longer than that must not hold up
   * the alert or run the nightly check out of its minute.
   */
  retryWaitMs: 18_000,
  /** The alert reads the log of sends and may send one email. */
  alertMs: 10_000,
} as const;

export type JobTiming = Record<keyof typeof JOB_TIMING, number>;

/**
 * The job's worst case with a quick database, from the list above: 33
 * seconds. The nightly run sets this much of its minute aside for the job
 * before it lets the look at refunds start (app/api/cron/orders).
 */
export const JOB_WORST_MS = JOB_TIMING.quickMs + JOB_TIMING.retryWaitMs + JOB_TIMING.alertMs;

/** Everything the night's steps reach outside themselves for. */
export interface JobTools {
  /** This is the live site. Anywhere else the job does nothing at all. */
  production: boolean;
  /** The database. */
  q: Q;
  /**
   * The owner's switch for reporting showroom sales, and which platforms have
   * a password (lib/outcomes.ts `reportingFacts`). Asked when the retry is due.
   */
  reporting: () => Pick<SweepTools, 'switchOn' | 'production' | 'gaReady' | 'metaReady'>;
  /** Report one booking again (lib/outcomes.ts `reportOutcome`). */
  report: SweepTools['report'];
  /** Check the log of sends and email the team if something is wrong (lib/health-alert.ts `sendTrackingAlert`). */
  alert: () => Promise<void>;
  /**
   * How much of the nightly run's time is left when the job starts, in
   * milliseconds. Left out, the job runs as if it had all the time it wants.
   */
  leftMs?: number;
  /** Other time limits, for tests. */
  timing?: Partial<JobTiming>;
  /** The time in milliseconds, for tests that fix the clock. */
  clock?: () => number;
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
async function step(q: Q, ms: number, name: string, run: (q: Q) => Promise<number>): Promise<StepResult> {
  try {
    return await within(ms, run(q));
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
async function retryRefusedReports(tools: JobTools, timing: JobTiming): Promise<SweepResult | 'off' | 'failed' | 'timed_out'> {
  try {
    const facts = tools.reporting();
    // The owner's switch, on the live site. A run for one booking refuses by
    // itself without it. It is asked here as well so that with the switch off
    // not even the question "was anything refused?" is put to the database.
    if (!facts.switchOn || !facts.production) return 'off';
    return await within(
      timing.retryWaitMs,
      sweepSteps({ ...facts, read: tools.q, report: tools.report, budgetMs: timing.retryMs, clock: tools.clock })
    );
  } catch (err) {
    console.error(`${TAG} retry of refused reports failed`, message(err));
    return err instanceof TimedOut ? 'timed_out' : 'failed';
  }
}

/**
 * Runs every daily job and returns a short count of what each did, for the cron
 * log. Never throws: a housekeeping failure must not fail the order check it
 * rides on.
 *
 * Each step stands alone: one that fails or runs long is logged and the next
 * one still runs.
 */
export async function dailyJobSteps(tools: JobTools): Promise<Record<string, unknown>> {
  // Previews may share the live database. Its rows are not theirs to change.
  if (!tools.production) return { ran: false };

  const timing: JobTiming = { ...JOB_TIMING, ...tools.timing };
  const clock = tools.clock ?? Date.now;
  const result: Record<string, unknown> = { ran: true };
  const started = clock();
  // Is too little of the nightly run left to start something that can take
  // `needMs`, with the alert still to come after it? Never, when the run did
  // not say how much it had to give.
  const leftAtStart = tools.leftMs;
  const noTimeFor = (needMs: number) =>
    leftAtStart !== undefined && leftAtStart - (clock() - started) < needMs + timing.alertMs;
  let stuck = false;
  try {
    for (const [key, name, run] of STEPS) {
      // A database that did not answer one statement will not answer the next.
      // Waiting on each in turn could use up the whole nightly run; they are
      // all safe to leave for tomorrow night. So is a statement there is no
      // longer time for, with the alert still to come.
      const skip = stuck || noTimeFor(timing.stepMs);
      const outcome: StepResult = skip ? 'not_run' : await step(tools.q, timing.stepMs, name, run);
      if (outcome === 'timed_out') stuck = true;
      result[key] = outcome;
    }
  } catch (err) {
    // `step` catches everything it runs. This is only here so the promise in
    // the comment above holds whatever changes later.
    console.error(`${TAG} clean-up stopped`, message(err));
  }

  // After the clean-up, so a line the log has just dropped is not looked at,
  // and before the alert (lib/marketing-jobs.ts says why). Left for tomorrow
  // night when the database has stopped answering or is slow tonight
  // (`quickMs` above), and when the run has too little time left for the
  // retry at its longest and the alert after it.
  const slow = stuck || clock() - started > timing.quickMs;
  result.refusedReports =
    slow || noTimeFor(timing.retryWaitMs) ? 'not_run' : await retryRefusedReports(tools, timing);

  try {
    await within(timing.alertMs, tools.alert());
    result.alert = 'checked';
  } catch (err) {
    console.error(`${TAG} tracking alert failed`, message(err));
    result.alert = 'failed';
  }

  console.log(`${TAG} done`, JSON.stringify(result));
  return result;
}
