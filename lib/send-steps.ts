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
 * nothing ever went out. So the claim is kept hold of, and the line it may
 * have made is finished when the claim answers:
 * - A caller that asked for `skip` sends nothing. It waits once more for the
 *   late claim, and if that claim won the line, hands the line back as
 *   "failed", so the next try sends it.
 * - Everyone else sends anyway. A send the platform took is written down at
 *   once, in case the line is there and only the claim's answer is slow. If
 *   that finds no line, or the send did not go through, the claim's answer is
 *   waited for: only it says that there is a line, and whose it is.
 * Both stay attached to the claim after this function has stopped waiting, so
 * a claim that answers later still, on a server that is still running, is
 * finished too.
 *
 * It cannot be finished when the claim made its line and that never becomes
 * known here: the connection broke, no answer ever came, or the server stopped
 * before it did. Nothing then tells this claim's line from another request's,
 * so the line of an unsent refund or showroom sale, and of any send that did
 * not go through, can stay "being sent". Ten minutes later it is dealt with
 * like any other line nobody finished: tried again where the platform drops a
 * repeat by itself, written off as "no answer" and not sent again where it
 * does not.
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
  // How long the send itself took, without any wait for the database after it.
  const ms = Date.now() - started;
  const note = () => finishSend(q, key, { state: outcome.state, status: result.status, detail: outcome.detail, ms });

  /** The note of a send that went without its claim. Returns whether a line was changed. */
  const noteWithoutClaim = async (): Promise<boolean> => {
    // "The platform has it" does not wait for the claim's answer. The line may
    // be there already, and this request may end before the answer comes: the
    // line would stay "being sent" and later read as "no answer", for a send
    // that arrived. It is true whoever holds the line, and stops any further
    // try. An error here is not the end of it: the note is tried again below.
    if (outcome.state === 'ok' && (await note().catch(() => false))) return true;
    // Anything else is written only onto a line known to be this request's own:
    // the late claim answered, and it had won. If it came back "not yours", the
    // line is another request's. If it failed outright, it may have made a line
    // before it broke or may have met another request's, and nothing tells
    // which. That other request may be sending at this moment, and "failed" on
    // its line would let a third one send as well.
    const ours = await claim.then(
      (attempt) => attempt !== null,
      () => false
    );
    return ours || outcome.state === 'ok' ? note() : false;
  };

  try {
    await within(ledgerMs, claimed ? note() : noteWithoutClaim());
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
      // The same goes for a claim that never answers: this never runs.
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
