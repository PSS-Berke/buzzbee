import 'server-only';

// Once-a-day housekeeping for the marketing tables, run at the end of the
// existing nightly order check (app/api/cron/orders).
//
// What this module will do (Step B2 fills it in): keep our promise about how
// long identifying details are held. After 100 days a saved booking, order or
// signup loses its Google and Meta browser ids and its ad click ids; the log of
// sends is cleared after 90 days; expired rate-limit rows and the old
// "[gclid: ...]" tags in reservation notes go too. Then it asks
// lib/health-alert.ts whether the team needs an email about tracking.
//
// Step A (foundation): the signature is final. Nothing runs yet.

/**
 * Runs every daily job and returns a short count of what each did, for the cron
 * log. Never throws: a housekeeping failure must not fail the order check it
 * rides on. Placeholder until Step B2: does nothing and returns {}.
 */
export async function runDailyMarketingJobs(): Promise<Record<string, unknown>> {
  return {};
}
