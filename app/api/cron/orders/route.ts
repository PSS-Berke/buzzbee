import { NextRequest, NextResponse } from 'next/server';
import { JOB_WORST_MS } from '@/lib/marketing-job-steps';
import { runDailyMarketingJobs } from '@/lib/marketing-jobs';
import { finishMissedOrders, reportMissedRefunds } from '@/lib/order-alert';
import { authorizeCron } from '@/lib/reminder-runner';
import { saveRefunds } from '@/lib/shop-record';

export const runtime = 'nodejs';
// Reads live Stripe orders and sends mail. Never serve this from cache.
export const dynamic = 'force-dynamic';
// A slow answer from Stripe, Google or Meta must not cut the night's work short.
export const maxDuration = 60;

/**
 * What the night's parts plan with: the minute above, less five seconds. The
 * host stops the run at the minute whatever it is doing, so the last part must
 * be done a little before, with time for the answer to get out.
 */
const RUN_MS = (maxDuration - 5) * 1000;

const LABEL = 'cron/orders';

/** How far back the night's look at refunds goes: saved, and then checked against what Google was told. */
const REFUND_DAYS = 30;

/**
 * Nightly order check (see vercel.json): 10:30 PM in Chicago in winter, 11:30 PM
 * in summer. Emails, counts and saves any paid order that neither the order-confirmed
 * page nor the Stripe webhook handled. It runs late in the evening, not early
 * morning, because Google only ties a server event to the visit it came from
 * within 24 hours of that visit starting.
 *
 * It then saves the last month of refunds to our own tables, so those are kept
 * with or without the webhook, and a pending refund gets its final status.
 *
 * Then it tells Google Analytics about any of those refunds the Stripe webhook
 * did not report (lib/order-alert.ts `reportMissedRefunds`). Google otherwise
 * hears of a refund from the webhook alone, and with the webhook down or never
 * set up, a refunded sale would stay in its revenue. An order whose buyer had
 * their tracking erased (scripts/erase-person.mjs) is left out. The count is
 * in the answer under `refunds`. Like the housekeeping below, it cannot fail
 * the run.
 *
 * Last comes the daily housekeeping for the marketing tables
 * (lib/marketing-jobs.ts), which rides on this run because the site has no
 * other nightly one: the clean-up, then one more try for showroom reports
 * Google or Meta refused (under `marketing.refusedReports`), then the alert
 * email. The answer's status says how the order work went and nothing else:
 * housekeeping reports under `marketing` and cannot fail the run.
 *
 * All of it shares one minute. On an ordinary night the whole run takes a few
 * seconds. Each part has a time limit of its own, but those were set part by
 * part and add up to more than the minute, so on a night when Stripe, Google
 * and the database are all slow the host would cut the run off before its
 * last step, which is the alert email. So the time is noted when the run
 * starts, and each later part is told what is left:
 * - the look at refunds gets what is left once the housekeeping's own worst
 *   case is set aside (never more than its usual time), and is left for
 *   tomorrow night when that is next to nothing
 * - the housekeeping starts a clean-up statement, and the retry of refused
 *   showroom reports, only while there is still time for that and the alert
 * What is skipped is found again the next night. What this does not promise:
 * the order work at the top has no limit of its own, and a refund whose send
 * has begun is always seen through. A night with very many missed orders can
 * still use the minute up before the alert.
 */
export async function GET(req: NextRequest) {
  const denied = authorizeCron(req, LABEL);
  if (denied) return denied;

  const started = Date.now();
  /** How much of the run's time is left, in milliseconds. */
  const left = () => RUN_MS - (Date.now() - started);

  let body: Record<string, unknown>;
  let status = 200;
  let refundsSaved = false;
  try {
    const result = await finishMissedOrders(3);
    if (result.finished) console.log(`[${LABEL}] finished ${result.finished} missed order(s)`);
    // After the orders: a refund is only saved next to its order.
    refundsSaved = await saveRefunds({ created: { gte: Math.floor(Date.now() / 1000) - REFUND_DAYS * 86_400 } });
    body = { ok: true, ...result };
  } catch (err) {
    console.error(`[${LABEL}] failed`, err);
    body = { ok: false };
    status = 500;
  }

  // Only when every refund of those days was saved just above. The check adds
  // up each payment's refunds, and with one missing it would report a refund
  // under the wrong total, then again under the right one a night later.
  let refunds: object = { ran: false };
  if (refundsSaved) {
    try {
      refunds = await reportMissedRefunds(REFUND_DAYS, left() - JOB_WORST_MS);
    } catch (err) {
      // It does not throw. Should that ever change, the orders' answer still stands.
      console.error(`[${LABEL}] refund check failed`, err);
      refunds = { ran: false, error: true };
    }
  }

  // Runs whether or not the order work succeeded. If it only ran after a clean
  // order check, a night when Stripe is unreachable would also be a night when
  // old ids are not cleared.
  let marketing: Record<string, unknown>;
  try {
    marketing = await runDailyMarketingJobs(left());
  } catch (err) {
    // It does not throw. Should that ever change, the orders' answer still stands.
    console.error(`[${LABEL}] marketing housekeeping failed`, err);
    marketing = { ran: false, error: true };
  }

  return NextResponse.json({ ...body, refunds, marketing }, { status });
}
