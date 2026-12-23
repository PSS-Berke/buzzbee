// The steps of sending one conversion to Google or Meta exactly once: claim it
// in the log of sends, send it, write down how it went.
//
// lib/send-once.ts is the door the routes use; it hands these steps the live
// database. They live here, with the database passed in, so
// tests/tracking-sql.spec.ts can run every path against a real Postgres: the
// second request that must not send, the failure that may be retried, the
// database that is down, and the database that answers late.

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
 *
 * A claim that takes longer than its wait is not forgotten. It can still reach
 * the database a moment later, and would then sit in the log as "being sent"
 * with nobody sending it: for ten minutes every other try is told "duplicate",
 * and after that the line is written off as "no answer" for good, although
 * nothing ever went out. So the claim is kept hold of, and whichever way this
 * request goes on, the line it may have made is finished:
 * - A caller that asked for `skip` sends nothing. It waits once more for the
 *   late claim, and if that claim won the line, hands the line back as
 *   "failed", so the next try sends it.
 * - Everyone else sends anyway, and writes down how it went once the claim has
 *   come back, not before: a note written ahead of the line finds nothing to
 *   change.
 * Both stay attached to the claim after this function has stopped waiting, so
 * a claim that lands later still, on a server that is still running, is
 * finished too.
 */
export async function sendOnceWith(
  q: Q,
  key: SendKey,
  send: () => Promise<SendResult>,
  opts: { ledgerMs?: number } = {}
): Promise<SendOutcome> {
  const ledgerMs = opts.ledgerMs ?? LEDGER_MS;

  const claim = claimSend(q, key);
  let claimed = true;
  try {
    const attempt = await within(ledgerMs, claim);
    // No claim: this conversion already went out, may have gone out, or is going out right now.
    if (attempt === null) return { state: 'duplicate' };
  } catch (err) {
    console.error(`${TAG} could not claim ${label(key)}`, why(err));
    // Without the log there is no telling whether this was sent before. For
    // most events a rare second copy is better than a lost conversion. A caller
    // whose event must never go twice asks for `skip`.
    if (key.onClaimError === 'skip') {
      await handBack(q, key, claim, ledgerMs);
      return { state: 'failed', detail: 'ledger_unavailable' };
    }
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
  const note = () =>
    finishSend(q, key, {
      state: outcome.state,
      status: result.status,
      detail: outcome.detail,
      ms: Date.now() - started,
    });

  try {
    await within(
      ledgerMs,
      claimed
        ? note()
        : claim.then(
            // The late claim came back "not yours": the line is another
            // request's, which may be sending at this moment. Only "the
            // platform has it" is written onto it. That is true whoever sent
            // it, and it stops any further try. Anything else would hand the
            // other request's line back while it is still in use.
            (attempt) => (attempt === null && outcome.state !== 'ok' ? false : note()),
            // The claim failed outright. It may have reached the database all
            // the same, so the note is still tried. If there is no line, this
            // changes nothing.
            () => note()
          )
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
 * For a caller that sends nothing without the log: see a claim that outlasted
 * its wait through for one more wait, and if it won the line after all, hand
 * the line back as "failed" (nothing was sent, so trying again is safe).
 *
 * Only a line this claim won is handed back. A late claim that comes back
 * "not yours" found another request's line, and that request may be sending
 * right now: its line is not touched. Never throws.
 */
async function handBack(q: Q, key: SendKey, claim: Promise<number | null>, ledgerMs: number): Promise<void> {
  const handedBack = claim
    .then(
      (attempt) => (attempt === null ? false : finishSend(q, key, { state: 'failed', detail: 'ledger_unavailable' })),
      // The claim failed outright. Nearly always that means it never reached
      // the database and there is no line. If there is one, nothing tells
      // whether it is this claim's or another request's, so it is not touched.
      () => false
    )
    .catch((err) => {
      console.error(`${TAG} could not hand back ${label(key)}`, why(err));
      return false;
    });
  // A claim that is later than this second wait is still handed back when it
  // lands, as long as this server is running. Nobody waits for it any longer.
  await within(ledgerMs, handedBack).catch(() => {});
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
