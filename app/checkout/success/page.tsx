'use client';

import { Suspense, useEffect } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { CheckCircle, ArrowRight } from 'lucide-react';
import { useCart } from '@/contexts/CartContext';
import { trackPurchase, type ConfirmedOrder } from '@/lib/track';

export default function CheckoutSuccessPage() {
  const { clearCart } = useCart();

  useEffect(() => {
    clearCart();
  }, []);

  return (
    <div className="min-h-screen bg-[#faf8f5] linen-texture relative">
      <div
        className="fixed inset-0 pointer-events-none z-0"
        style={{
          background:
            'radial-gradient(ellipse 100% 60% at 50% 0%, rgba(255, 220, 180, 0.4) 0%, rgba(255, 200, 150, 0.2) 30%, transparent 60%)',
        }}
      />
      <div className="relative z-10 max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-10 pb-20">
        <div className="max-w-md mx-auto text-center">
          <div className="w-24 h-24 bg-gold/10 rounded-full flex items-center justify-center mx-auto mb-8">
            <CheckCircle className="w-12 h-12 text-gold-dark" />
          </div>
          <h1 className="text-4xl font-serif text-navy mb-4">Thank You!</h1>
          <p className="text-lg text-gray-600 mb-2">Your order has been placed successfully.</p>
          <p className="text-gray-600 mb-10">
            A confirmation email will be sent to you shortly. If you have any questions, feel free to reach out to us.
          </p>
          <Suspense fallback={null}>
            <FulfillmentNote />
            <OrderAlert />
          </Suspense>
          <Link
            href="/"
            className="inline-flex items-center gap-2 bg-navy hover:bg-navy-light text-white font-medium py-4 px-8 rounded-full transition-all group"
          >
            Back to Home
            <ArrowRight className="w-5 h-5 group-hover:translate-x-1 transition-transform" />
          </Link>
        </div>
      </div>
    </div>
  );
}

// Set by the Studio Go checkout, which offers store pickup or delivery. It only
// words the note. Nothing is counted from the address: anyone can type one.
function FulfillmentNote() {
  const fulfillment = useSearchParams().get('fulfillment');
  const isOffer = fulfillment === 'pickup' || fulfillment === 'delivery';

  if (!isOffer) return null;

  return (
    <div className="bg-white rounded-2xl border-2 border-gold/15 p-6 mb-10 text-left">
      <p className="font-semibold text-navy mb-1">
        {fulfillment === 'pickup' ? 'Store pickup in 72 hours' : 'Delivery in 96 hours'}
      </p>
      <p className="text-gray-600 text-sm leading-relaxed">
        {fulfillment === 'pickup'
          ? 'Your mattress will be ready at our Elmhurst showroom, 665 W North Ave. We will reach out to set a pickup time.'
          : 'We will reach out to set a delivery window that works for you.'}
      </p>
    </div>
  );
}

// Tells the server the order is paid so the team gets the order email and the
// sale is counted. The server checks the session with Stripe and answers with
// the order, which is then counted from the browser too, under the same order
// number. Both sides deduplicate, so a refresh is fine. This page counts
// nothing by itself: no order in the answer means nothing is sent. The server
// leaves the order out for an old link, an unpaid session, a buyer who opted
// out or asked to be forgotten, and a browser other than the one that opened
// the checkout. It also says when its own copy is the one Google Analytics
// should get (`purchaseSent`), and that one event is then left out here. An
// answer with no order in it at all (the server is busy, or turned this address
// away for asking too often) is simply ignored: the order is finished without
// the page.
function OrderAlert() {
  const sessionId = useSearchParams().get('session_id');

  useEffect(() => {
    if (!sessionId) return;
    fetch('/api/checkout/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId }),
      keepalive: true,
    })
      .then((res) => res.json())
      .then((data: Partial<ConfirmedOrder>) => {
        if (data.order) {
          trackPurchase({
            livemode: data.livemode === true,
            order: data.order,
            ads: data.ads,
            purchaseSent: data.purchaseSent === true,
          });
        }
      })
      .catch(() => {});
  }, [sessionId]);

  return null;
}
