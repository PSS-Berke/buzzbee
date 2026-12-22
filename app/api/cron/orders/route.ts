import { NextRequest, NextResponse } from 'next/server';
import { finishMissedOrders } from '@/lib/order-alert';
import { authorizeCron } from '@/lib/reminder-runner';

export const runtime = 'nodejs';
// Reads live Stripe orders and sends mail. Never serve this from cache.
export const dynamic = 'force-dynamic';

const LABEL = 'cron/orders';

/**
 * Nightly order check (see vercel.json): 10:30 PM in Chicago in winter, 11:30 PM
 * in summer. Emails and counts any paid order that neither the order-confirmed
 * page nor the Stripe webhook handled. It runs late in the evening, not early
 * morning, because Google only ties a server event to the visit it came from
 * within 24 hours of that visit starting.
 */
export async function GET(req: NextRequest) {
  const denied = authorizeCron(req, LABEL);
  if (denied) return denied;
  try {
    const result = await finishMissedOrders(3);
    if (result.finished) console.log(`[${LABEL}] finished ${result.finished} missed order(s)`);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    console.error(`[${LABEL}] failed`, err);
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
