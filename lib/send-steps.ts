// The steps of sending one conversion to Google or Meta exactly once: claim it
// in the log of sends, send it, write down how it went.
//
// lib/send-once.ts is the door the routes use; it hands these steps the live
// database. They live here, with the database passed in, so
// tests/tracking-sql.spec.ts can run every path against a real Postgres: the
// second request that must not send, the failure that may be retried, the
// database that is down.

import { claimSend, finishSend, insertSkip } from './marketing-queries';
// Types only, so nothing from the server-only module is loaded here.
import type { SendKey, SendOutcome, SendResult } from './send-once';
import { machineWord, sendOutcome } from './send-shapes';
import type { Q } from './sql-types';

const TAG = '[send-once]';

/** The database gets this long for the claim, and again for the note afterwards. */
export const LEDGER_MS = 4000;

/** Run a database step, giving up after `ms`: a stuck database must not hold the send back for good. */
async function within<T>(ms: number, step: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      step,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`gave up after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function label(key: Pick<SendKey, 'platform' | 'event' | 'ref'>): string {
  return `${key.platform} ${key.event} ${key.ref}`;
}

/** Only the kind of failure is logged, never a query. */
function why(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}

/**
 * Claim, send, write down. Never throws.
 *
 * `send` is called at most once, and not at all when another request already
 * sent this conversion or is sending it now (`duplicate`).
 */
export async function sendOnceWith(
  q: Q,
  key: SendKey,
  send: () => Promise<SendResult>,
  opts: { ledgerMs?: number } = {}
): Promise<SendOutcome> {
  const ledgerMs = opts.ledgerMs ?? LEDGER_MS;

  let claimed = true;
  try {
    const attempt = await within(ledgerMs, claimSend(q, key));
    // No claim: this conversion already went out, may have gone out, or is going out right now.
    if (attempt === null) return { state: 'duplicate' };
  } catch (err) {
    console.error(`${TAG} could not claim ${label(key)}`, why(err));
    // Without the log there is no telling whether this was sent before. For
    // most events a rare second copy is better than a lost conversion. A caller
    // whose event must never go twice asks for `skip`.
    if (key.onClaimError === 'skip') return { state: 'failed', detail: 'ledger_unavailable' };
    claimed = false;
  }

  const started = Date.now();
  let result: SendResult;
  try {
    result = await send();
  } catch (err) {
    // The senders do not throw. If one ever does, it counts as not sent.
    console.error(`${TAG} ${label(key)} threw`, err instanceof Error ? err.name : 'error');
    result = { ok: false, detail: 'error' };
  }
  const outcome = sendOutcome(result);

  try {
    // Also tried when the claim failed: the claim may have reached the database
    // after we stopped waiting, and its row must not stay "pending". If there is
    // no such row, this changes nothing.
    await within(
      ledgerMs,
      finishSend(q, key, {
        state: outcome.state,
        status: result.status,
        detail: outcome.detail,
        ms: Date.now() - started,
      })
    );
  } catch (err) {
    // The send itself is done. Only its line in the log is missing. If the
    // claim was made, the "pending" row it leaves is dealt with after ten
    // minutes by the next claim: taken over where the platform drops a repeat
    // by itself, written down as "no answer" and left alone where it does not.
    console.error(`${TAG} could not record ${label(key)} as ${outcome.state}${claimed ? '' : ' (no claim)'}`, why(err));
  }
  return outcome;
}

/**
 * Write down that a conversion was deliberately not sent, and why. A row that
 * is already there is left alone. Never throws.
 */
export async function recordSkipWith(
  q: Q,
  key: Pick<SendKey, 'platform' | 'event' | 'ref'>,
  reason: string,
  opts: { ledgerMs?: number } = {}
): Promise<void> {
  try {
    await within(opts.ledgerMs ?? LEDGER_MS, insertSkip(q, key, machineWord(reason) ?? null));
  } catch (err) {
    console.error(`${TAG} could not record skip of ${label(key)}`, why(err));
  }
}
