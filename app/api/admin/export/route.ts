import { NextRequest, NextResponse } from 'next/server';
import { isAdminAuthorized } from '@/lib/admin-auth';
import { csvResponse, toCsv } from '@/lib/csv';
import { listAllReservations, listAllSubscribes, listShopEvents, listWebOrders } from '@/lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const usd = (cents: number) => (cents / 100).toFixed(2);

// Every text cell in these files is checked for spreadsheet formulas by lib/csv.ts.

export async function GET(req: NextRequest) {
  // proxy.ts has already asked for the password. Asked again here because these
  // files hold every customer's name, email, phone and address in plain words:
  // if the proxy's list of guarded addresses ever changed, this route would
  // still not answer a stranger.
  if (!isAdminAuthorized(req.headers.get('authorization'))) {
    return new NextResponse('Authentication required.', { status: 401, headers: { 'Cache-Control': 'no-store' } });
  }

  const type = req.nextUrl.searchParams.get('type');
  const today = new Date().toISOString().slice(0, 10);

  if (type === 'subscribes') {
    const rows = await listAllSubscribes();
    const csv = toCsv(
      ['created_at', 'email', 'source', 'utm_source', 'utm_medium', 'utm_campaign'],
      rows as unknown as Array<Record<string, unknown>>
    );
    return csvResponse(`subscribes-${today}.csv`, csv);
  }

  if (type === 'reservations') {
    const rows = await listAllReservations();
    const csv = toCsv(
      [
        'created_at',
        'name',
        'email',
        'phone',
        'preferred_date',
        'time_slot',
        'mattresses',
        'notes',
        'source',
        'location',
      ],
      rows as unknown as Array<Record<string, unknown>>
    );
    return csvResponse(`reservations-${today}.csv`, csv);
  }

  if (type === 'orders') {
    const rows = (await listWebOrders(null)).map((o) => ({
      ...o,
      subtotal: usd(o.subtotal_cents),
      discount: usd(o.discount_cents),
      shipping: usd(o.shipping_cents),
      tax: usd(o.tax_cents),
      total: usd(o.total_cents),
      refunded: usd(o.refunded_cents),
      ship_to: [
        o.ship_name,
        o.ship_line1,
        o.ship_line2,
        [o.ship_city, o.ship_state, o.ship_postal_code].filter(Boolean).join(' '),
      ]
        .filter(Boolean)
        .join(', '),
    }));
    const csv = toCsv(
      [
        'paid_at',
        'order_number',
        'name',
        'email',
        'phone',
        'items',
        'fulfillment',
        'ship_to',
        'subtotal',
        'discount',
        'shipping',
        'tax',
        'total',
        'refunded',
        'currency',
        'channel',
        'utm_source',
        'utm_medium',
        'utm_campaign',
        'utm_content',
        'came_from',
        'stripe_payment_intent_id',
      ],
      rows
    );
    return csvResponse(`orders-${today}.csv`, csv);
  }

  if (type === 'shopping') {
    const rows = (await listShopEvents(null)).map((e) => ({ ...e, value: usd(e.value_cents) }));
    const csv = toCsv(
      [
        'created_at',
        'event',
        'items',
        'value',
        'order_number',
        'channel',
        'utm_source',
        'utm_medium',
        'utm_campaign',
        'utm_content',
        'utm_term',
        'referrer',
        'landing',
      ],
      rows
    );
    return csvResponse(`shopping-steps-${today}.csv`, csv);
  }

  return NextResponse.json(
    { ok: false, error: 'Pass ?type=orders, ?type=shopping, ?type=subscribes or ?type=reservations.' },
    { status: 400 }
  );
}
