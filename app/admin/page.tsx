import Link from 'next/link';
import { requireAdminPage } from '@/lib/admin-auth';
import { listReservations, listSubscribes, listWebOrders, summarizeShopByChannel } from '@/lib/db';
import { formatSlot } from '@/lib/slots';
import { formatPhone } from '@/lib/submissions';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const metadata = {
  title: 'Admin · Busby',
  robots: { index: false, follow: false },
};

function fmtDate(value: string | Date): string {
  return new Date(value).toLocaleString('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

function fmtDateOnly(value: string | Date | null): string {
  if (!value) return '—';
  const d = value instanceof Date ? value : new Date(value);
  return d.toISOString().slice(0, 10);
}

function fmtVisitDate(value: string | Date | null): string {
  if (!value) return '—';
  const isoDay =
    value instanceof Date ? value.toISOString().slice(0, 10) : value.slice(0, 10);
  const [y, m, d] = isoDay.split('-').map(Number);
  if (!y || !m || !d) return isoDay;
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

function fmtChicago(value: Date): string {
  return new Date(value).toLocaleString('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'America/Chicago',
  });
}

function fmtMoney(cents: number): string {
  return (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

const SUMMARY_DAYS = 30;

/**
 * Null when the read failed, so the rest of the page still shows. Each of the
 * four tables is read this way: one that cannot be loaded says so in its own
 * place and the other three are still there.
 */
function orNull<T>(what: string, read: Promise<T>): Promise<T | null> {
  return read.catch((err) => {
    console.error(`[admin] could not load ${what}`, err);
    return null;
  });
}

export default async function AdminPage() {
  await requireAdminPage();
  const [subs, reservs, orders, channels] = await Promise.all([
    orNull('subscribes', listSubscribes(200)),
    orNull('reservations', listReservations(200)),
    orNull('orders', listWebOrders(200)),
    orNull('step counts', summarizeShopByChannel(SUMMARY_DAYS)),
  ]);

  return (
    <div className="min-h-screen bg-gray-50 p-6 md:p-10 font-sans">
      <div className="max-w-7xl mx-auto">
        <header className="mb-8 flex items-baseline justify-between flex-wrap gap-3">
          <div>
            <h1 className="text-3xl font-serif text-navy">Admin</h1>
            <p className="text-sm text-gray-600 mt-1">
              Latest 200 of each. Use CSV export for the full history.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link
              href="/admin/emails"
              className="px-4 py-2 bg-white border border-gray-200 text-navy rounded-full text-sm font-medium hover:bg-gray-50"
            >
              Email previews
            </Link>
            <Link
              href="/admin/notifications"
              className="px-4 py-2 bg-white border border-gray-200 text-navy rounded-full text-sm font-medium hover:bg-gray-50"
            >
              Notification recipients
            </Link>
            <a
              href="/api/admin/export?type=orders"
              className="px-4 py-2 bg-white border border-gray-200 text-navy rounded-full text-sm font-medium hover:bg-gray-50"
            >
              Export orders (CSV)
            </a>
            <a
              href="/api/admin/export?type=shopping"
              className="px-4 py-2 bg-white border border-gray-200 text-navy rounded-full text-sm font-medium hover:bg-gray-50"
            >
              Export shopping steps (CSV)
            </a>
            <a
              href="/api/admin/export?type=subscribes"
              className="px-4 py-2 bg-navy text-white rounded-full text-sm font-medium hover:bg-navy/90"
            >
              Export subscribes (CSV)
            </a>
            <a
              href="/api/admin/export?type=reservations"
              className="px-4 py-2 bg-gold text-navy rounded-full text-sm font-medium hover:bg-gold-light"
            >
              Export reservations (CSV)
            </a>
          </div>
        </header>

        <section className="mb-12">
          <h2 className="text-xl font-serif text-navy mb-3">
            Online orders <span className="text-gray-600 text-base">({orders?.length ?? '—'})</span>
          </h2>
          <div
            tabIndex={0}
            role="region"
            aria-label="Online orders table"
            className="bg-white rounded-xl border border-gray-200 overflow-x-auto"
          >
            <table className="w-full text-sm">
              <thead className="bg-gray-50 border-b border-gray-200 text-left">
                <tr>
                  <th className="px-4 py-3 font-semibold text-navy">Paid</th>
                  <th className="px-4 py-3 font-semibold text-navy">Customer</th>
                  <th className="px-4 py-3 font-semibold text-navy">Items</th>
                  <th className="px-4 py-3 font-semibold text-navy">Delivery</th>
                  <th className="px-4 py-3 font-semibold text-navy">Came from</th>
                  <th className="px-4 py-3 font-semibold text-navy text-right">Total</th>
                </tr>
              </thead>
              <tbody>
                {!orders?.length && (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-gray-600">
                      {orders ? 'No online orders yet.' : 'Orders could not be loaded. Try again in a minute.'}
                    </td>
                  </tr>
                )}
                {orders?.map((o) => (
                  <tr key={o.stripe_session_id} className="border-b border-gray-100 last:border-0 align-top">
                    <td className="px-4 py-2.5 text-navy whitespace-nowrap">
                      <div className="font-medium">{fmtChicago(o.paid_at)}</div>
                      <div className="text-xs text-gray-600 mt-0.5">{o.order_number}</div>
                    </td>
                    <td className="px-4 py-2.5 text-gray-600">
                      <div className="font-medium text-navy">{o.name || '—'}</div>
                      <div>{o.email}</div>
                      {o.phone && (
                        <div className="text-xs">
                          <a href={`tel:${o.phone}`} className="text-gray-600 hover:text-navy underline">
                            {formatPhone(o.phone)}
                          </a>
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-gray-600">
                      {o.items.map((item, i) => (
                        <div key={i}>{item}</div>
                      ))}
                    </td>
                    <td className="px-4 py-2.5 text-gray-600">
                      <div className="capitalize">{o.fulfillment}</div>
                      {o.ship_line1 && (
                        <div className="text-xs">
                          {[o.ship_line1, o.ship_line2, o.ship_city, o.ship_state, o.ship_postal_code]
                            .filter(Boolean)
                            .join(', ')}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-gray-600 text-xs max-w-xs">{o.came_from || '—'}</td>
                    <td className="px-4 py-2.5 text-navy font-medium text-right whitespace-nowrap">
                      {fmtMoney(o.total_cents)}
                      {o.refunded_cents > 0 && (
                        <div className="text-xs font-normal text-gray-600">
                          {fmtMoney(o.refunded_cents)} refunded
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="mb-12">
          {/* The heading says it outright: five views by one shopper are five here. */}
          <h2 className="text-xl font-serif text-navy mb-1">Step counts (events, not visitors)</h2>
          <p className="text-sm text-gray-600 mb-3">
            Last {SUMMARY_DAYS} days, by where the visitor came from. Sales are after refunds, tax included.
          </p>
          <div
            tabIndex={0}
            role="region"
            aria-label="Step counts table"
            className="bg-white rounded-xl border border-gray-200 overflow-x-auto"
          >
            <table className="w-full text-sm">
              <thead className="bg-gray-50 border-b border-gray-200 text-left">
                <tr>
                  <th className="px-4 py-3 font-semibold text-navy">Came from</th>
                  <th className="px-4 py-3 font-semibold text-navy text-right">Product views</th>
                  <th className="px-4 py-3 font-semibold text-navy text-right">Added to cart</th>
                  <th className="px-4 py-3 font-semibold text-navy text-right">Checkouts started</th>
                  {/* The two halves of a row are not counted alike: a step is only saved for a
                      shopper who may be counted, and an order is always saved. So a row can show
                      more orders than checkouts. Said on the heading itself, where the pointer
                      rests when the number looks wrong; the dotted line shows there is more to read. */}
                  <th
                    title="Every order, staff and opted-out shoppers included"
                    className="px-4 py-3 font-semibold text-navy text-right"
                  >
                    <span className="underline decoration-dotted underline-offset-4 cursor-help">Orders</span>
                  </th>
                  <th className="px-4 py-3 font-semibold text-navy text-right">Sales</th>
                </tr>
              </thead>
              <tbody>
                {!channels?.length && (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-gray-600">
                      {channels ? 'Nothing recorded yet.' : 'This could not be loaded. Try again in a minute.'}
                    </td>
                  </tr>
                )}
                {channels?.map((c) => (
                  <tr key={c.channel} className="border-b border-gray-100 last:border-0">
                    <td className="px-4 py-2.5 font-medium text-navy">{c.channel}</td>
                    <td className="px-4 py-2.5 text-gray-600 text-right">{c.views}</td>
                    <td className="px-4 py-2.5 text-gray-600 text-right">{c.carts}</td>
                    <td className="px-4 py-2.5 text-gray-600 text-right">{c.checkouts}</td>
                    <td className="px-4 py-2.5 text-gray-600 text-right">{c.orders}</td>
                    <td className="px-4 py-2.5 text-navy font-medium text-right">{fmtMoney(c.sales_cents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="mb-12">
          <h2 className="text-xl font-serif text-navy mb-3">
            Subscribes <span className="text-gray-600 text-base">({subs?.length ?? '—'})</span>
          </h2>
          <div
            tabIndex={0}
            role="region"
            aria-label="Subscribes table"
            className="bg-white rounded-xl border border-gray-200 overflow-x-auto"
          >
            <table className="w-full text-sm">
              <thead className="bg-gray-50 border-b border-gray-200 text-left">
                <tr>
                  <th className="px-4 py-3 font-semibold text-navy">When</th>
                  <th className="px-4 py-3 font-semibold text-navy">Email</th>
                  <th className="px-4 py-3 font-semibold text-navy">Source</th>
                  <th className="px-4 py-3 font-semibold text-navy">UTM</th>
                </tr>
              </thead>
              <tbody>
                {!subs?.length && (
                  <tr>
                    <td colSpan={4} className="px-4 py-8 text-center text-gray-600">
                      {subs ? 'No signups yet.' : 'Signups could not be loaded. Try again in a minute.'}
                    </td>
                  </tr>
                )}
                {subs?.map((s) => (
                  <tr key={s.id} className="border-b border-gray-100 last:border-0">
                    <td className="px-4 py-2.5 text-gray-600 whitespace-nowrap">
                      {fmtDate(s.created_at)}
                    </td>
                    <td className="px-4 py-2.5 font-medium text-navy">{s.email}</td>
                    <td className="px-4 py-2.5 text-gray-600">{s.source}</td>
                    <td className="px-4 py-2.5 text-gray-600 text-xs">
                      {[s.utm_source, s.utm_medium, s.utm_campaign].filter(Boolean).join(' · ') ||
                        '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section>
          <h2 className="text-xl font-serif text-navy mb-3">
            Reservations <span className="text-gray-600 text-base">({reservs?.length ?? '—'})</span>
          </h2>
          <div
            tabIndex={0}
            role="region"
            aria-label="Reservations table"
            className="bg-white rounded-xl border border-gray-200 overflow-x-auto"
          >
            <table className="w-full text-sm">
              <thead className="bg-gray-50 border-b border-gray-200 text-left">
                <tr>
                  <th className="px-4 py-3 font-semibold text-navy">Visit</th>
                  <th className="px-4 py-3 font-semibold text-navy">Name</th>
                  <th className="px-4 py-3 font-semibold text-navy">Contact</th>
                  <th className="px-4 py-3 font-semibold text-navy">Mattresses</th>
                  <th className="px-4 py-3 font-semibold text-navy">Notes</th>
                  <th className="px-4 py-3 font-semibold text-navy">Submitted</th>
                </tr>
              </thead>
              <tbody>
                {!reservs?.length && (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-gray-600">
                      {reservs ? 'No reservations yet.' : 'Reservations could not be loaded. Try again in a minute.'}
                    </td>
                  </tr>
                )}
                {reservs?.map((r) => (
                  <tr key={r.id} className="border-b border-gray-100 last:border-0 align-top">
                    <td className="px-4 py-2.5 text-navy whitespace-nowrap">
                      <div className="font-medium">{fmtVisitDate(r.preferred_date)}</div>
                      {r.time_slot && (
                        <div className="text-xs text-gray-600 mt-0.5">{formatSlot(r.time_slot)}</div>
                      )}
                    </td>
                    <td className="px-4 py-2.5 font-medium text-navy">{r.name}</td>
                    <td className="px-4 py-2.5 text-gray-600">
                      <div>{r.email}</div>
                      {r.phone && (
                        <div className="text-xs">
                          <a href={`tel:${r.phone}`} className="text-gray-600 hover:text-navy underline">
                            {formatPhone(r.phone)}
                          </a>
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-gray-600">
                      {r.mattresses.length ? r.mattresses.join(', ') : '—'}
                    </td>
                    <td className="px-4 py-2.5 text-gray-600 text-xs max-w-xs">
                      {r.notes || '—'}
                    </td>
                    <td className="px-4 py-2.5 text-gray-600 text-xs whitespace-nowrap">
                      {fmtDate(r.created_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}
