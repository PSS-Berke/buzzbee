import 'server-only';
import Stripe from 'stripe';
import https from 'https';

// One client per server instance. keepAlive off matches the checkout route:
// reused sockets to Stripe were getting reset between serverless invocations.
const agent = new https.Agent({ keepAlive: false });
let _stripe: Stripe | null = null;

export function stripeClient(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error('STRIPE_SECRET_KEY is not set');
  if (!_stripe) _stripe = new Stripe(key, { httpAgent: agent });
  return _stripe;
}
