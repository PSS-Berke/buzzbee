import { NextRequest, NextResponse } from 'next/server';
import { listAllReservations, listAllSubscribes, listShopEvents, listWebOrders } from '@/lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let s: string;
  if (value instanceof Date) s = value.toISOString();
  else if (Array.isArray(value)) s = value.join('; ');
  else s = String(value);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function toCsv(headers: string[], rows: Array<Record<string, unknown>>): string {
  const headerLine = headers.join(',');
  const lines = rows.map((row) => headers.map((h) => csvCell(row[h])).join(','));
  return [headerLine, ...lines].join('\r\n') + '\r\n';
}

function csvResponse(filename: string, body: string): NextResponse {
  return new NextResponse(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    },
  });
}

const usd = (cents: number) => (cents / 100).toFixed(2);

/**
 * Names, addresses and ad tags are whatever a visitor sent. A cell starting with
 * = + - @ runs as a formula in Excel or Sheets, so mark it as text. Phone numbers
 * and plain numbers are left alone.
 */
function noFormulas(row: Record<string, unknown>): Record<string, unknown> {
  const safe = (v: string) => (/^[=+\-@\t\r]/.test(v) && !/^\+?[\d.]+$/.test(v) ? `'${v}` : v);
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'string' ? safe(v) : v]));
}

export async function GET(req: NextRequest) {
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
    const rows = (await listWebOrders(null)).map((o) =>
      noFormulas({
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
      })
    );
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
    const rows = (await listShopEvents(null)).map((e) => noFormulas({ ...e, value: usd(e.value_cents) }));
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
