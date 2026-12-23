import { NextRequest, NextResponse } from 'next/server';
import { runDailyMarketingJobs } from '@/lib/marketing-jobs';
import { finishMissedOrders } from '@/lib/order-alert';
import { authorizeCron } from '@/lib/reminder-runner';
import { saveRefunds } from '@/lib/shop-record';

export const runtime = 'nodejs';
// Reads live Stripe orders and sends mail. Never serve this from cache.
export const dynamic = 'force-dynamic';
// A slow answer from Stripe, Google or Meta must not cut the night's work short.
export const maxDuration = 60;

const LABEL = 'cron/orders';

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
 * Last comes the daily housekeeping for the marketing tables
 * (lib/marketing-jobs.ts), which rides on this run because the site has no
 * other nightly one. The answer's status says how the order work went and
 * nothing else: housekeeping reports under `marketing` and cannot fail the run.
 */
export async function GET(req: NextRequest) {
  const denied = authorizeCron(req, LABEL);
  if (denied) return denied;

  let body: Record<string, unknown>;
  let status = 200;
  try {
    const result = await finishMissedOrders(3);
    if (result.finished) console.log(`[${LABEL}] finished ${result.finished} missed order(s)`);
    // After the orders: a refund is only saved next to its order.
    await saveRefunds({ created: { gte: Math.floor(Date.now() / 1000) - 30 * 86_400 } });
    body = { ok: true, ...result };
  } catch (err) {
    console.error(`[${LABEL}] failed`, err);
    body = { ok: false };
    status = 500;
  }

  // Runs whether or not the order work succeeded. If it only ran after a clean
  // order check, a night when Stripe is unreachable would also be a night when
  // old ids are not cleared.
  let marketing: Record<string, unknown>;
  try {
    marketing = await runDailyMarketingJobs();
  } catch (err) {
    // It does not throw. Should that ever change, the orders' answer still stands.
    console.error(`[${LABEL}] marketing housekeeping failed`, err);
    marketing = { ran: false, error: true };
  }

  return NextResponse.json({ ...body, marketing }, { status });
}
