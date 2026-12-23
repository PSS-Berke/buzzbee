// How a route on a customer's path asks the rate limiter (lib/rate-limit.ts):
// with a short wait, and with "yes" for an answer whenever the limiter cannot
// give one. Kept apart from the limiter itself, which needs the database, so
// tests can run every case with a made-up limiter.

/** What a limiter answers, as far as a route needs it. */
export interface LimitAnswer {
  allowed: boolean;
  /** Seconds until the window ends and the count starts again. */
  resetSec: number;
}

/**
 * The limiter asks the database, which may be asleep. Nobody on the way to
 * pay, or looking at their order confirmation, waits on it for longer than this.
 */
export const LIMIT_WAIT_MS = 2000;

/**
 * Ask the limiter, and wait at most `waitMs` for it. A limiter that is slow,
 * down or broken lets everyone through: turning a real customer away because
 * our own counter is unwell would be the worse mistake. Never throws.
 */
export async function underLimitWith(ask: () => Promise<LimitAnswer>, waitMs: number = LIMIT_WAIT_MS): Promise<LimitAnswer> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const decision = await Promise.race([
      ask(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), waitMs);
      }),
    ]);
    return decision ?? { allowed: true, resetSec: 0 };
  } catch {
    return { allowed: true, resetSec: 0 };
  } finally {
    clearTimeout(timer);
  }
}

/** The header that tells a turned-away caller when to come back, when the limiter said when. */
export function retryAfter(limit: LimitAnswer): Record<string, string> | undefined {
  return limit.resetSec > 0 ? { 'Retry-After': String(limit.resetSec) } : undefined;
}
