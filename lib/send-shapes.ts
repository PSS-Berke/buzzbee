// How the answer from Google or Meta is turned into one word for the log of
// sends (the `tracking_sends` table, written by lib/send-once.ts). Kept apart
// from the code that talks to the database so tests can check every case.
// Pure functions: the same input always gives the same output.

// A type only, so nothing from the server-only module is loaded here.
import type { SendResult } from './send-once';

/** How one send ended, as the log stores it. */
export type SendState = 'ok' | 'failed' | 'unknown' | 'skipped';

/**
 * Reasons a sender gives for not sending at all. These are decisions, not
 * failures: there is nothing to try again, so the log says "skipped".
 */
export const SKIP_DETAILS: readonly string[] = ['no_secret', 'not_production', 'too_old'];

/**
 * A short machine word, safe to store and to show on the admin health page:
 * letters, digits, underscores and hyphens, 60 at most, e.g. "opted_out" or
 * "OAuthException_190". Text of any other shape is not cleaned up, it is
 * replaced by "other": a web address or a sentence from a platform's error
 * message can hold a password or a customer's details, and must not get into
 * the log by accident.
 */
export function machineWord(detail: string | null | undefined): string | undefined {
  if (typeof detail !== 'string') return undefined;
  const word = detail.trim();
  if (!word) return undefined;
  return /^[A-Za-z0-9_-]{1,60}$/.test(word) ? word : 'other';
}

/**
 * What a sender's answer means for the log.
 * - ok: the platform took it.
 * - unknown: no answer in time. The platform may have it, so it is not sent
 *   again unless the platform is known to drop repeats by itself.
 * - skipped: deliberately not sent (no password set, not the live site, too old).
 * - failed: the platform refused it or could not be reached. Trying again is safe.
 */
export function sendOutcome(result: SendResult): { state: SendState; detail?: string } {
  if (result.ok) return { state: 'ok' };
  const detail = machineWord(result.detail);
  if (result.timeout) return { state: 'unknown', detail: detail ?? 'timeout' };
  if (detail && SKIP_DETAILS.includes(detail)) return { state: 'skipped', detail };
  return { state: 'failed', ...(detail ? { detail } : {}) };
}
