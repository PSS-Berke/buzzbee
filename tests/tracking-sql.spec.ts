import { sanitizeTouch, withoutClickIds, type Touch } from '../lib/attribution';
import { creditPath } from '../lib/attribution-models';
import { channelGroup, channelLabel, isDirect, standsBack } from '../lib/channels';
import type { TrackingContextInput } from '../lib/marketing-db';
import {
  CONTEXT_SWEEP_DAYS,
  NO_ANSWER,
  blankOldContextIds,
  claimSend,
  deleteExpiredRateLimits,
  deleteOldSends,
  finishSend,
  insertContext,
  insertSkip,
  scrubNotesClickIds,
  selectContext,
  type SendRef,
} from '../lib/marketing-queries';
import { MARKETING_TABLES } from '../lib/marketing-tables.mjs';
import type { SendKey, SendResult } from '../lib/send-once';
import { recordSkipWith, sendOnceWith } from '../lib/send-steps';
import type { Q } from '../lib/sql-types';
import { CLICK_ID_KEYS, RETENTION } from '../lib/tracking-config';
import { test, expect } from './helpers';
import { makeTestDb, type TestDb } from './pg';

/**
 * Runs the SQL of the tracking foundation (lib/marketing-queries.ts) against a
 * real Postgres inside the test: the log that stops a conversion being sent to
 * Google or Meta twice, the saved origin of each conversion, and the nightly
 * clean-up that takes identifying details out after their time.
 *
 * Run with: npm run build && npm run test:tracking
 */

let db: TestDb;

// One database for the file, and the tests in order: each uses its own rows.
test.describe.configure({ mode: 'default' });
test.beforeAll(async () => {
  db = await makeTestDb();
});
test.afterAll(async () => {
  await db.close();
});

interface SendLine {
  state: string;
  attempts: number;
  status: number | null;
  detail: string | null;
  ms: number | null;
}

/** How long ago a send's line was last changed, in whole minutes. */
async function minutesSince(key: SendRef): Promise<number> {
  const rows = await db.q<{ minutes: number }>`
    select round(extract(epoch from (now() - last_at)) / 60)::int as minutes from tracking_sends
     where platform = ${key.platform} and event = ${key.event} and ref = ${key.ref}
  `;
  return Number(rows[0].minutes);
}

async function sendLine(key: SendRef): Promise<SendLine | undefined> {
  const rows = await db.q<SendLine>`
    select state, attempts, status, detail, ms from tracking_sends
     where platform = ${key.platform} and event = ${key.event} and ref = ${key.ref}
  `;
  return rows[0];
}

/** Move a send's last change into the past, as if that long had gone by. */
async function ageSend(key: SendRef, interval: string): Promise<void> {
  await db.q`
    update tracking_sends set last_at = now() - ${interval}::interval
     where platform = ${key.platform} and event = ${key.event} and ref = ${key.ref}
  `;
}

test('the marketing tables can be created, and creating them twice more changes nothing', async () => {
  const shape = () => db.q`
    select table_name, column_name, data_type, is_nullable, column_default
      from information_schema.columns
     where table_schema = 'public'
       and table_name in ('tracking_context', 'booking_outcomes', 'tracking_sends', 'short_links', 'short_link_clicks', 'ad_spend')
     order by table_name, ordinal_position
  `;
  const indexes = () => db.q<{ indexname: string }>`
    select indexname from pg_indexes where schemaname = 'public' and tablename like 'tracking_%' order by 1
  `;

  // makeTestDb already ran the list once: a statement that Postgres refuses would have failed there.
  const before = await shape();
  expect(before.length).toBeGreaterThan(60);
  for (const statement of [...MARKETING_TABLES, ...MARKETING_TABLES]) await db.exec(statement);
  expect(await shape()).toEqual(before);

  expect((await indexes()).map((r) => r.indexname)).toEqual([
    'tracking_context_created_idx',
    'tracking_context_event_idx',
    'tracking_context_pkey',
    'tracking_sends_last_idx',
    'tracking_sends_pkey',
  ]);
});

test.describe('the log that stops a second send', () => {
  test('the first claim wins and the second gets nothing', async () => {
    const key: SendRef = { platform: 'meta', event: 'Schedule', ref: 'booking-first' };
    expect(await claimSend(db.q, key)).toBe(1);
    expect(await claimSend(db.q, key)).toBeNull();
    expect(await sendLine(key)).toEqual({ state: 'pending', attempts: 1, status: null, detail: null, ms: null });

    // The same booking on the other platform, and another event for it, are sends of their own.
    expect(await claimSend(db.q, { ...key, platform: 'ga4' })).toBe(1);
    expect(await claimSend(db.q, { ...key, event: 'Lead' })).toBe(1);
  });

  test('of several requests arriving together, exactly one may send', async () => {
    const key: SendRef = { platform: 'ga4', event: 'purchase', ref: 'BB-261222-RACE01' };
    const claims = await Promise.all(Array.from({ length: 6 }, () => claimSend(db.q, key)));
    expect(claims.filter((c) => c !== null)).toEqual([1]);
  });

  test('a send that failed can be claimed again, as try number 2', async () => {
    const key: SendRef = { platform: 'ga4', event: 'generate_lead', ref: 'booking-failed' };
    expect(await claimSend(db.q, key)).toBe(1);
    expect(await finishSend(db.q, key, { state: 'failed', status: 503, detail: 'rejected', ms: 812.4 })).toBe(true);
    expect(await sendLine(key)).toEqual({ state: 'failed', attempts: 1, status: 503, detail: 'rejected', ms: 812 });

    expect(await claimSend(db.q, key)).toBe(2);
    // The claim wipes the old failure: while it is being sent again, the row says so and nothing else.
    expect(await sendLine(key)).toEqual({ state: 'pending', attempts: 2, status: null, detail: null, ms: null });
    // And it is a claim like any other: nobody else may send meanwhile.
    expect(await claimSend(db.q, key)).toBeNull();

    expect(await finishSend(db.q, key, { state: 'ok', status: 204, ms: 95 })).toBe(true);
    expect(await sendLine(key)).toEqual({ state: 'ok', attempts: 2, status: 204, detail: null, ms: 95 });
  });

  test('a claim left "pending" can be taken over after ten minutes, not before, where the platform drops a repeat', async () => {
    // Meta keeps one copy of two events with the same id, so a second send cannot count twice.
    const key: SendRef & { dedupeSafe: true } = { platform: 'meta', event: 'Purchase', ref: 'BB-261222-STALE1', dedupeSafe: true };
    expect(await claimSend(db.q, key)).toBe(1);

    await ageSend(key, '9 minutes');
    expect(await claimSend(db.q, key)).toBeNull();

    // The server that made the claim died before it could say how the send went.
    await ageSend(key, '11 minutes');
    expect(await claimSend(db.q, key)).toBe(2);
    expect(await sendLine(key)).toEqual({ state: 'pending', attempts: 2, status: null, detail: null, ms: null });
    // Taking it over starts the ten minutes again.
    expect(await minutesSince(key)).toBe(0);
    expect(await claimSend(db.q, key)).toBeNull();
  });

  test('a claim left "pending" is never taken over where a repeat would count twice: it is written down as no answer', async () => {
    // Google Analytics cannot tell a second copy of a refund, or of a lead, from a second one.
    for (const event of ['refund', 'generate_lead']) {
      const key: SendRef = { platform: 'ga4', event, ref: `stale-${event}` };
      expect(await claimSend(db.q, key)).toBe(1);

      // Still within the ten minutes: somebody is sending it. Nothing is touched.
      await ageSend(key, '9 minutes');
      expect(await claimSend(db.q, key)).toBeNull();
      expect(await sendLine(key)).toEqual({ state: 'pending', attempts: 1, status: null, detail: null, ms: null });

      // The server that made the claim died. Its send may have reached Google
      // before it did, so nobody may send this again.
      await ageSend(key, '11 minutes');
      expect(await claimSend(db.q, key), event).toBeNull();
      expect(NO_ANSWER).toBe('no_answer');
      expect(await sendLine(key), event).toEqual({ state: 'unknown', attempts: 1, status: null, detail: 'no_answer', ms: null });
      // The line keeps the time of the try that was made, not of the one that was refused.
      expect(await minutesSince(key)).toBe(11);

      // Final from then on, like any send that timed out. Said outright or left unsaid, "not safe" is the same.
      expect(await claimSend(db.q, key)).toBeNull();
      expect(await claimSend(db.q, { ...key, dedupeSafe: false })).toBeNull();
      await ageSend(key, '30 days');
      expect(await claimSend(db.q, key)).toBeNull();
      expect(await sendLine(key)).toMatchObject({ state: 'unknown', attempts: 1, detail: 'no_answer' });
    }

    // If the first server turns up after all: its "failed" changes nothing (that would invite a second send) ...
    const late: SendRef = { platform: 'ga4', event: 'refund', ref: 'stale-refund' };
    expect(await finishSend(db.q, late, { state: 'failed', detail: 'network' })).toBe(false);
    expect(await sendLine(late)).toMatchObject({ state: 'unknown', detail: 'no_answer' });
    expect(await claimSend(db.q, late)).toBeNull();
    // ... and its "ok" is the truth.
    expect(await finishSend(db.q, late, { state: 'ok', status: 204, ms: 700_000 })).toBe(true);
    expect(await sendLine(late)).toEqual({ state: 'ok', attempts: 1, status: 204, detail: null, ms: 700_000 });
    expect(await claimSend(db.q, late)).toBeNull();
  });

  test('of several requests meeting a stale claim together, one takes it over where that is safe, and none where it is not', async () => {
    const together = <T>(run: () => Promise<T>) => Promise.all(Array.from({ length: 6 }, run));

    const refund: SendRef = { platform: 'ga4', event: 'refund', ref: 'pi_race:5000' };
    expect(await claimSend(db.q, refund)).toBe(1);
    await ageSend(refund, '11 minutes');
    expect(await together(() => claimSend(db.q, refund))).toEqual([null, null, null, null, null, null]);
    expect(await sendLine(refund)).toEqual({ state: 'unknown', attempts: 1, status: null, detail: 'no_answer', ms: null });

    const purchase: SendRef & { dedupeSafe: true } = { platform: 'meta', event: 'Purchase', ref: 'BB-261222-RACE02', dedupeSafe: true };
    expect(await claimSend(db.q, purchase)).toBe(1);
    await ageSend(purchase, '11 minutes');
    expect((await together(() => claimSend(db.q, purchase))).filter((c) => c !== null)).toEqual([2]);
    expect(await sendLine(purchase)).toMatchObject({ state: 'pending', attempts: 2, detail: null });

    // One request that may repeat the send and others that may not, for the
    // same line (it does not happen: a send is always claimed the same way).
    // Whoever comes first, at most one of them sends.
    for (const safeFirst of [true, false]) {
      const mixed: SendRef = { platform: 'meta', event: 'Schedule', ref: `booking-race-${safeFirst}` };
      expect(await claimSend(db.q, mixed)).toBe(1);
      await ageSend(mixed, '11 minutes');
      const claims = await Promise.all([safeFirst, !safeFirst, false, true].map((dedupeSafe) => claimSend(db.q, { ...mixed, dedupeSafe })));
      expect(claims.filter((c) => c !== null), String(safeFirst)).toEqual([2]);
      expect(await sendLine(mixed), String(safeFirst)).toMatchObject({ state: 'pending', attempts: 2 });
    }
  });

  test('a send that worked, was skipped or timed out is never claimed again', async () => {
    for (const state of ['ok', 'skipped', 'unknown'] as const) {
      const key: SendRef = { platform: 'ga4', event: 'generate_lead', ref: `booking-final-${state}` };
      expect(await claimSend(db.q, key)).toBe(1);
      await finishSend(db.q, key, { state, detail: state === 'unknown' ? 'timeout' : undefined });

      expect(await claimSend(db.q, key), state).toBeNull();
      // However long ago it was.
      await ageSend(key, '30 days');
      expect(await claimSend(db.q, key), `${state}, a month later`).toBeNull();
      expect((await sendLine(key))?.state).toBe(state);
      expect((await sendLine(key))?.attempts).toBe(1);
    }
  });

  test('a timed-out send may go again only where the platform drops a repeat by itself', async () => {
    const key: SendRef = { platform: 'meta', event: 'Schedule', ref: 'booking-timeout' };
    expect(await claimSend(db.q, { ...key, dedupeSafe: true })).toBe(1);
    await finishSend(db.q, key, { state: 'unknown', detail: 'timeout', ms: 10_000 });

    expect(await claimSend(db.q, key)).toBeNull();
    expect(await claimSend(db.q, { ...key, dedupeSafe: false })).toBeNull();
    expect(await claimSend(db.q, { ...key, dedupeSafe: true })).toBe(2);

    // "Safe to repeat" never reopens a send that worked or was skipped on purpose.
    await finishSend(db.q, key, { state: 'ok', status: 200 });
    expect(await claimSend(db.q, { ...key, dedupeSafe: true })).toBeNull();
    const skipped: SendRef = { platform: 'meta', event: 'Schedule', ref: 'booking-skipped' };
    await insertSkip(db.q, skipped, 'opted_out');
    expect(await claimSend(db.q, { ...skipped, dedupeSafe: true })).toBeNull();
  });

  test('a late "failed" cannot undo an "ok", and a late "ok" is believed', async () => {
    // An order: Google drops a repeat of one by its order number, so its claim may be taken over.
    const key: SendRef & { dedupeSafe: true } = { platform: 'ga4', event: 'purchase', ref: 'BB-261222-LATE01', dedupeSafe: true };
    // Server A claims and hangs. Server B takes the claim over and sends.
    expect(await claimSend(db.q, key)).toBe(1);
    await ageSend(key, '11 minutes');
    expect(await claimSend(db.q, key)).toBe(2);
    expect(await finishSend(db.q, key, { state: 'ok', status: 204 })).toBe(true);
    // A wakes up and reports its own failure. The row must still say it went out.
    expect(await finishSend(db.q, key, { state: 'failed', detail: 'network' })).toBe(false);
    expect(await sendLine(key)).toMatchObject({ state: 'ok', status: 204, detail: null });
    expect(await claimSend(db.q, key)).toBeNull();

    // The other way round: A's failure is written first, then B's success.
    const other: SendRef = { ...key, ref: 'BB-261222-LATE02' };
    await claimSend(db.q, other);
    await finishSend(db.q, other, { state: 'failed', detail: 'network' });
    expect(await finishSend(db.q, other, { state: 'ok', status: 204 })).toBe(true);
    expect(await sendLine(other)).toMatchObject({ state: 'ok', status: 204 });
    expect(await claimSend(db.q, other)).toBeNull();

    // Finishing a send nobody claimed writes nothing.
    expect(await finishSend(db.q, { ...key, ref: 'never-claimed' }, { state: 'ok' })).toBe(false);
    expect(await sendLine({ ...key, ref: 'never-claimed' })).toBeUndefined();
  });

  test('a skip is written once and never replaces a real send', async () => {
    const key: SendRef = { platform: 'meta', event: 'Schedule', ref: 'booking-optout' };
    expect(await insertSkip(db.q, key, 'opted_out')).toBe(true);
    expect(await insertSkip(db.q, key, 'internal')).toBe(false);
    expect(await sendLine(key)).toEqual({ state: 'skipped', attempts: 1, status: null, detail: 'opted_out', ms: null });
    expect(await claimSend(db.q, key)).toBeNull();

    const sent: SendRef = { platform: 'meta', event: 'Schedule', ref: 'booking-sent' };
    await claimSend(db.q, sent);
    await finishSend(db.q, sent, { state: 'ok', status: 200, ms: 120 });
    expect(await insertSkip(db.q, sent, 'bot')).toBe(false);
    expect(await sendLine(sent)).toMatchObject({ state: 'ok', detail: null });
  });
});

// ── The whole send, start to finish (lib/send-steps.ts) ─────────────────────

/** A stand-in for lib/ga-server.ts or lib/meta-server.ts: answers what it is told to, and counts its calls. */
function sender(...answers: SendResult[]) {
  const made = { calls: 0 };
  const send = async (): Promise<SendResult> => answers[Math.min(made.calls++, answers.length - 1)];
  return { send, made };
}

const ACCEPTED: SendResult = { ok: true, status: 204 };

/** Collects what would have gone to the server log, so expected failures do not clutter the test output. */
async function quietly<T>(run: () => Promise<T>): Promise<{ result: T; logged: string[] }> {
  const logged: string[] = [];
  const real = console.error;
  console.error = (...parts: unknown[]) => void logged.push(parts.map(String).join(' '));
  try {
    return { result: await run(), logged };
  } finally {
    console.error = real;
  }
}

/** A database that is down, and one that never answers. */
const down: Q = async () => {
  throw new Error('fetch failed');
};
const stuck: Q = () => new Promise(() => {});

test.describe('sending one conversion once, start to finish', () => {
  test('the first request sends; a reload, a retry or a second server sends nothing', async () => {
    const key: SendKey = { platform: 'meta', event: 'Schedule', ref: 'booking-once' };
    const { send, made } = sender(ACCEPTED);

    expect(await sendOnceWith(db.q, key, send)).toEqual({ state: 'ok' });
    expect(await sendOnceWith(db.q, key, send)).toEqual({ state: 'duplicate' });
    expect(await sendOnceWith(db.q, { ...key, dedupeSafe: true }, send)).toEqual({ state: 'duplicate' });
    expect(made.calls).toBe(1);

    const line = await sendLine(key);
    expect(line).toMatchObject({ state: 'ok', attempts: 1, status: 204, detail: null });
    expect(line?.ms).toBeGreaterThanOrEqual(0);
  });

  test('six requests for the same order at the same moment make one send', async () => {
    const key: SendKey = { platform: 'ga4', event: 'purchase', ref: 'BB-261222-SIX001' };
    const { send, made } = sender(ACCEPTED);
    const outcomes = await Promise.all(Array.from({ length: 6 }, () => sendOnceWith(db.q, key, send)));
    expect(made.calls).toBe(1);
    expect(outcomes.map((o) => o.state).sort()).toEqual(['duplicate', 'duplicate', 'duplicate', 'duplicate', 'duplicate', 'ok']);
  });

  test('a send the platform refused can be made again later', async () => {
    const key: SendKey = { platform: 'meta', event: 'Purchase', ref: 'BB-261222-RETRY1' };
    const { send, made } = sender({ ok: false, status: 400, detail: 'OAuthException_190' }, ACCEPTED);

    const { result, logged } = await quietly(() => sendOnceWith(db.q, key, send));
    expect(result).toEqual({ state: 'failed', detail: 'OAuthException_190' });
    expect(logged).toEqual([]);
    expect(await sendLine(key)).toMatchObject({ state: 'failed', attempts: 1, status: 400, detail: 'OAuthException_190' });

    // The nightly check, or the webhook's retry.
    expect(await sendOnceWith(db.q, key, send)).toEqual({ state: 'ok' });
    expect(await sendLine(key)).toMatchObject({ state: 'ok', attempts: 2, status: 204, detail: null });
    expect(await sendOnceWith(db.q, key, send)).toEqual({ state: 'duplicate' });
    expect(made.calls).toBe(2);
  });

  test('a send that timed out is not repeated, unless the platform drops repeats by itself', async () => {
    const timedOut: SendResult = { ok: false, timeout: true, detail: 'timeout' };

    // Google has no way to tell a second copy of a booking from a second booking.
    const lead: SendKey = { platform: 'ga4', event: 'generate_lead', ref: 'booking-slow' };
    const google = sender(timedOut, ACCEPTED);
    expect(await sendOnceWith(db.q, lead, google.send)).toEqual({ state: 'unknown', detail: 'timeout' });
    expect(await sendOnceWith(db.q, lead, google.send)).toEqual({ state: 'duplicate' });
    expect(google.made.calls).toBe(1);
    expect(await sendLine(lead)).toMatchObject({ state: 'unknown', attempts: 1, detail: 'timeout' });

    // Meta keeps one copy of two events with the same id.
    const schedule: SendKey = { platform: 'meta', event: 'Schedule', ref: 'booking-slow', dedupeSafe: true };
    const meta = sender(timedOut, ACCEPTED);
    expect(await sendOnceWith(db.q, schedule, meta.send)).toEqual({ state: 'unknown', detail: 'timeout' });
    expect(await sendOnceWith(db.q, schedule, meta.send)).toEqual({ state: 'ok' });
    expect(await sendOnceWith(db.q, schedule, meta.send)).toEqual({ state: 'duplicate' });
    expect(meta.made.calls).toBe(2);
    expect(await sendLine(schedule)).toMatchObject({ state: 'ok', attempts: 2 });
  });

  test('a send whose server died is finished by the next request only where the platform drops a repeat', async () => {
    // The first request claimed the send and was never heard from again.
    const lead: SendKey = { platform: 'ga4', event: 'generate_lead', ref: 'booking-died' };
    const schedule: SendKey = { platform: 'meta', event: 'Schedule', ref: 'booking-died', dedupeSafe: true };
    const refund: SendKey = { platform: 'ga4', event: 'refund', ref: 'pi_died:12900', onClaimError: 'skip' };
    for (const key of [lead, schedule, refund]) {
      expect(await claimSend(db.q, key)).toBe(1);
      await ageSend(key, '25 minutes');
    }

    // Google may already have the lead and the refund: nothing is sent, now or later.
    for (const key of [lead, refund]) {
      const google = sender(ACCEPTED);
      expect(await sendOnceWith(db.q, key, google.send), key.event).toEqual({ state: 'duplicate' });
      expect(await sendOnceWith(db.q, key, google.send), key.event).toEqual({ state: 'duplicate' });
      expect(google.made.calls, key.event).toBe(0);
      expect(await sendLine(key), key.event).toEqual({ state: 'unknown', attempts: 1, status: null, detail: 'no_answer', ms: null });
    }

    // Meta keeps one copy of two events with the same id, so its send is made again.
    const meta = sender(ACCEPTED);
    expect(await sendOnceWith(db.q, schedule, meta.send)).toEqual({ state: 'ok' });
    expect(meta.made.calls).toBe(1);
    expect(await sendLine(schedule)).toMatchObject({ state: 'ok', attempts: 2, status: 204 });
  });

  test('a sender that chose not to send is recorded as skipped, and that is final', async () => {
    for (const detail of ['no_secret', 'too_old']) {
      const key: SendKey = { platform: 'ga4', event: 'purchase', ref: `BB-skipped-${detail}`, dedupeSafe: true };
      const { send, made } = sender({ ok: false, detail });
      expect(await sendOnceWith(db.q, key, send)).toEqual({ state: 'skipped', detail });
      expect(await sendOnceWith(db.q, key, send)).toEqual({ state: 'duplicate' });
      expect(made.calls).toBe(1);
      expect(await sendLine(key)).toMatchObject({ state: 'skipped', attempts: 1, status: null, detail });
    }
  });

  test('a sender that throws counts as a failed send, not a crash', async () => {
    const key: SendKey = { platform: 'meta', event: 'Lead', ref: 'signup-77' };
    const { result, logged } = await quietly(() =>
      sendOnceWith(db.q, key, async () => {
        throw new TypeError('secret-token-EAAB in the message');
      })
    );
    expect(result).toEqual({ state: 'failed', detail: 'error' });
    expect(await sendLine(key)).toMatchObject({ state: 'failed', detail: 'error' });
    // The log says what kind of failure it was, and nothing of what the error carried.
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('meta Lead signup-77');
    expect(logged[0]).not.toContain('EAAB');
  });

  test("only one short word of a sender's reason reaches the log of sends", async () => {
    const key: SendKey = { platform: 'meta', event: 'Schedule', ref: 'booking-wordy' };
    const { send } = sender({ ok: false, status: 400, detail: 'Malformed access token EAABsbCS1iHgBAK for pat@example.com' });
    expect(await sendOnceWith(db.q, key, send)).toEqual({ state: 'failed', detail: 'other' });
    expect(await sendLine(key)).toMatchObject({ state: 'failed', status: 400, detail: 'other' });
  });

  test('with the database down, the conversion is still sent, unless a second copy would do harm', async () => {
    const key: SendKey = { platform: 'ga4', event: 'generate_lead', ref: 'booking-db-down' };

    const anyway = sender(ACCEPTED);
    const sent = await quietly(() => sendOnceWith(down, key, anyway.send));
    expect(sent.result).toEqual({ state: 'ok' });
    expect(anyway.made.calls).toBe(1);
    expect(sent.logged.join('\n')).toContain('could not claim ga4 generate_lead booking-db-down');

    // A showroom sale reported to Meta cannot be taken back: no log, no send.
    const never = sender(ACCEPTED);
    const held = await quietly(() => sendOnceWith(down, { ...key, onClaimError: 'skip' }, never.send));
    expect(held.result).toEqual({ state: 'failed', detail: 'ledger_unavailable' });
    expect(never.made.calls).toBe(0);

    // Nothing was written anywhere.
    expect(await sendLine(key)).toBeUndefined();
  });

  test('a database that never answers does not hold the send back', async () => {
    const key: SendKey = { platform: 'meta', event: 'Schedule', ref: 'booking-db-stuck' };
    const { send, made } = sender(ACCEPTED);
    const started = Date.now();
    const { result, logged } = await quietly(() => sendOnceWith(stuck, key, send, { ledgerMs: 40 }));
    expect(result).toEqual({ state: 'ok' });
    expect(made.calls).toBe(1);
    // Waited once for the claim and once for the note, then moved on.
    expect(Date.now() - started).toBeLessThan(2000);
    expect(logged).toHaveLength(2);

    const held = await quietly(() => sendOnceWith(stuck, { ...key, onClaimError: 'skip' }, send, { ledgerMs: 40 }));
    expect(held.result).toEqual({ state: 'failed', detail: 'ledger_unavailable' });
    expect(made.calls).toBe(1);
  });

  // ── A database that answers late ──────────────────────────────────────────
  // Neither down nor silent: the claim takes longer than its wait and reaches
  // the database all the same. Both ways that can happen are run: the
  // statement is held up before it runs (a database waking up), or it runs at
  // once and its answer is slow to come back. Only the claim is late. Every
  // other statement is answered as usual.

  const CLAIM = 'insert into tracking_sends as s';
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  type Late = 'held up' | 'answered late';
  const LATE: Late[] = ['held up', 'answered late'];
  function lateClaim(mode: Late, ms: number): Q {
    return async <T>(strings: TemplateStringsArray, ...values: unknown[]) => {
      if (!strings.join('?').includes(CLAIM)) return db.q<T>(strings, ...values);
      if (mode === 'held up') await sleep(ms);
      const rows = await db.q<T>(strings, ...values);
      if (mode === 'answered late') await sleep(ms);
      return rows;
    };
  }

  test('the claim statement is the one these tests hold up', async () => {
    // If the claim is ever reworded, the tests below must not quietly stop testing a late claim.
    const seen: string[] = [];
    const watching: Q = <T>(strings: TemplateStringsArray, ...values: unknown[]) => {
      seen.push(strings.join('?'));
      return db.q<T>(strings, ...values);
    };
    await claimSend(watching, { platform: 'ga4', event: 'refund', ref: 'pi_reworded:1' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain(CLAIM);
  });

  test('a claim that lands after its wait, for a send that must never go twice: nothing is sent, and the line is handed back for the next try', async () => {
    for (const mode of LATE) {
      // A refund: Google cannot tell a repeat from a second refund, so without the log it is not sent.
      const key: SendKey = { platform: 'ga4', event: 'refund', ref: `pi_late_${mode.replace(' ', '_')}:5000`, onClaimError: 'skip' };
      const { send, made } = sender(ACCEPTED);

      // The wait is one second, the claim takes 1.2. It lands inside the second wait.
      const first = await quietly(() => sendOnceWith(lateClaim(mode, 1200), key, send, { ledgerMs: 1000 }));
      expect(first.result, mode).toEqual({ state: 'failed', detail: 'ledger_unavailable' });
      expect(made.calls, mode).toBe(0);
      expect(first.logged.join('\n'), mode).toContain(`could not claim ga4 refund ${key.ref}`);
      // By the time the caller has its answer, the line no longer says "being
      // sent". Left like that with nobody sending, it would be written off
      // ten minutes later as "no answer", and the refund never sent at all.
      expect(await sendLine(key), mode).toEqual({ state: 'failed', attempts: 1, status: null, detail: 'ledger_unavailable', ms: null });

      // Stripe's repeat of the notice, or the nightly check: sent, once.
      await ageSend(key, '11 minutes');
      expect(await sendOnceWith(db.q, key, send), mode).toEqual({ state: 'ok' });
      expect(await sendOnceWith(db.q, key, send), mode).toEqual({ state: 'duplicate' });
      expect(made.calls, mode).toBe(1);
      expect(await sendLine(key), mode).toMatchObject({ state: 'ok', attempts: 2, status: 204, detail: null });
    }
  });

  test('a claim later still is handed back when it lands, and nobody is kept waiting for it', async () => {
    for (const mode of LATE) {
      const key: SendKey = { platform: 'meta', event: 'store_purchase', ref: `late-sale-${mode.replace(' ', '-')}`, onClaimError: 'skip' };
      const { send, made } = sender(ACCEPTED);

      // The claim takes a second and a half. The caller waits 60 ms for it, and 60 more.
      const started = Date.now();
      const first = await quietly(() => sendOnceWith(lateClaim(mode, 1500), key, send, { ledgerMs: 60 }));
      expect(first.result, mode).toEqual({ state: 'failed', detail: 'ledger_unavailable' });
      expect(Date.now() - started, mode).toBeLessThan(1200);
      expect(made.calls, mode).toBe(0);
      expect((await sendLine(key))?.state, mode).not.toBe('failed');

      // The server is still running when the claim lands: the line is handed back then.
      await expect.poll(async () => (await sendLine(key))?.state, { message: mode }).toBe('failed');
      expect(await sendLine(key), mode).toEqual({ state: 'failed', attempts: 1, status: null, detail: 'ledger_unavailable', ms: null });
      expect(await sendOnceWith(db.q, key, send), mode).toEqual({ state: 'ok' });
      expect(made.calls, mode).toBe(1);
    }
  });

  test('a late claim that did not win the line leaves it alone: it is another request\'s, which may be sending right now', async () => {
    for (const mode of LATE) {
      const key: SendKey = { platform: 'ga4', event: 'refund', ref: `pi_held_${mode.replace(' ', '_')}:5000`, onClaimError: 'skip' };
      // Another delivery of the same notice has the line and is sending.
      expect(await claimSend(db.q, key)).toBe(1);

      const { send, made } = sender(ACCEPTED);
      const late = await quietly(() => sendOnceWith(lateClaim(mode, 300), key, send, { ledgerMs: 200 }));
      expect(late.result, mode).toEqual({ state: 'failed', detail: 'ledger_unavailable' });
      expect(made.calls, mode).toBe(0);
      // Handing this line back would let a third request send while the first still is.
      await sleep(250);
      expect(await sendLine(key), mode).toEqual({ state: 'pending', attempts: 1, status: null, detail: null, ms: null });
      expect(await claimSend(db.q, key), mode).toBeNull();

      // The one that holds it finishes as usual.
      expect(await finishSend(db.q, key, { state: 'ok', status: 204 })).toBe(true);
      expect(await sendLine(key), mode).toMatchObject({ state: 'ok', attempts: 1 });
    }
  });

  test('a claim that lands after its wait, for a send that goes anyway: how it went is written down once the claim is there', async () => {
    for (const mode of LATE) {
      // A booking's lead. Nobody ever claims it again, so a line left "being
      // sent" would show on the health page as "no answer" for ninety days,
      // for a lead Google took.
      const key: SendKey = { platform: 'ga4', event: 'generate_lead', ref: `booking-late-${mode.replace(' ', '-')}` };
      const { send, made } = sender(ACCEPTED);

      // The wait is one second, the claim takes 1.2: it lands after the send
      // is over, and inside the wait for the note.
      const sent = await quietly(() => sendOnceWith(lateClaim(mode, 1200), key, send, { ledgerMs: 1000 }));
      expect(sent.result, mode).toEqual({ state: 'ok' });
      expect(made.calls, mode).toBe(1);
      // Written down before the caller has its answer, and nothing but the late claim was complained about.
      expect(await sendLine(key), mode).toMatchObject({ state: 'ok', attempts: 1, status: 204, detail: null });
      expect(sent.logged, mode).toHaveLength(1);
      expect(sent.logged[0], mode).toContain(`could not claim ga4 generate_lead ${key.ref}`);
      expect(await sendOnceWith(db.q, key, send), mode).toEqual({ state: 'duplicate' });
      expect(made.calls, mode).toBe(1);

      // A claim later than both waits (60 ms each, the claim takes 500), and a
      // send Google refused: the caller is not kept waiting, and the line is
      // finished when the claim lands. It says "failed", so it may be tried again.
      const refusedKey: SendKey = { ...key, ref: `${key.ref}-refused` };
      const refused = sender({ ok: false, status: 503, detail: 'rejected' });
      const failed = await quietly(() => sendOnceWith(lateClaim(mode, 500), refusedKey, refused.send, { ledgerMs: 60 }));
      expect(failed.result, mode).toEqual({ state: 'failed', detail: 'rejected' });
      await expect.poll(async () => (await sendLine(refusedKey))?.state, { message: mode }).toBe('failed');
      expect(await sendLine(refusedKey), mode).toMatchObject({ state: 'failed', attempts: 1, status: 503, detail: 'rejected' });
      // The time on the line is the send's own (none to speak of here), not the wait for the claim after it.
      expect((await sendLine(refusedKey))?.ms, mode).toBeLessThan(300);
      expect(await sendOnceWith(db.q, refusedKey, send), mode).toEqual({ state: 'ok' });
      expect(await sendLine(refusedKey), mode).toMatchObject({ state: 'ok', attempts: 2 });
    }
  });

  /** A claim that makes its line at once and never says so: its answer got lost on the way back. */
  const neverSays: Q = async <T>(strings: TemplateStringsArray, ...values: unknown[]) => {
    const rows = await db.q<T>(strings, ...values);
    return strings.join('?').includes(CLAIM) ? new Promise<T[]>(() => {}) : rows;
  };

  test('a send the platform took is on record before the caller has its answer, even when the claim answers far too late or never', async () => {
    // The request may be over by the time the claim answers, and the server
    // with it. So a line that is there already is finished right after the
    // send, or it would stay "being sent" and read as "no answer" ten minutes
    // later, for an order the platform has.
    const claims: Array<[string, Q]> = [['far too late', lateClaim('answered late', 1500)], ['never', neverSays]];
    for (const [when, claim] of claims) {
      for (const key of [
        { platform: 'ga4', event: 'purchase', ref: `BB-late-${when}`, dedupeSafe: true },
        { platform: 'ga4', event: 'generate_lead', ref: `booking-late-${when}` },
      ] satisfies SendKey[]) {
        const what = `${key.event}, ${when}`;
        const { send, made } = sender(ACCEPTED);
        const started = Date.now();
        const sent = await quietly(() => sendOnceWith(claim, key, send, { ledgerMs: 250 }));
        expect(sent.result, what).toEqual({ state: 'ok' });
        expect(await sendLine(key), what).toMatchObject({ state: 'ok', attempts: 1, status: 204, detail: null });
        // Nobody waited for the claim's answer, and only the late claim was complained about.
        expect(Date.now() - started, what).toBeLessThan(1400);
        expect(sent.logged, what).toHaveLength(1);
        // Ten minutes on it is still "sent", and nothing sends it again.
        await ageSend(key, '11 minutes');
        expect(await sendOnceWith(db.q, key, send), what).toEqual({ state: 'duplicate' });
        expect(await sendLine(key), what).toMatchObject({ state: 'ok', attempts: 1 });
        expect(made.calls, what).toBe(1);
      }
    }
  });

  test('a claim that made its line and never says so leaves an unsent conversion "being sent": it is written off, not sent on a guess', async () => {
    // The limit lib/send-steps.ts owns up to. The line may as well be another
    // request's, which could be sending at this moment, so it is not touched.
    const refund: SendKey = { platform: 'ga4', event: 'refund', ref: 'pi_never_says:5000', onClaimError: 'skip' };
    const lead: SendKey = { platform: 'ga4', event: 'generate_lead', ref: 'booking-never-says-refused' };
    const google = sender({ ok: false, status: 503, detail: 'rejected' });
    const held = await quietly(() => sendOnceWith(neverSays, refund, google.send, { ledgerMs: 60 }));
    expect(held.result).toEqual({ state: 'failed', detail: 'ledger_unavailable' });
    expect(google.made.calls).toBe(0);
    const refused = await quietly(() => sendOnceWith(neverSays, lead, google.send, { ledgerMs: 60 }));
    expect(refused.result).toEqual({ state: 'failed', detail: 'rejected' });
    expect(google.made.calls).toBe(1);

    for (const key of [refund, lead]) {
      expect(await sendLine(key), key.event).toEqual({ state: 'pending', attempts: 1, status: null, detail: null, ms: null });
      await ageSend(key, '11 minutes');
      expect(await sendOnceWith(db.q, key, google.send), key.event).toEqual({ state: 'duplicate' });
      expect(await sendLine(key), key.event).toMatchObject({ state: 'unknown', attempts: 1, detail: 'no_answer' });
    }
    expect(google.made.calls).toBe(1);
  });

  test('a send that went anyway writes nothing but "taken" onto a line its late claim did not win', async () => {
    // Another request holds the line and is sending. This one's claim is late,
    // so it sends too (a rare second copy is better than a lost booking), and
    // then learns the line is not its own.
    const key: SendKey = { platform: 'meta', event: 'Schedule', ref: 'booking-late-not-mine', dedupeSafe: true };
    expect(await claimSend(db.q, key)).toBe(1);
    const refused = sender({ ok: false, status: 400, detail: 'OAuthException_190' });
    const failed = await quietly(() => sendOnceWith(lateClaim('held up', 300), key, refused.send, { ledgerMs: 60 }));
    expect(failed.result).toEqual({ state: 'failed', detail: 'OAuthException_190' });
    expect(refused.made.calls).toBe(1);
    // Its failure is not written onto the other request's line: that would
    // hand the line to a third request while the first is still sending.
    await sleep(450);
    expect(await sendLine(key)).toEqual({ state: 'pending', attempts: 1, status: null, detail: null, ms: null });
    expect(await claimSend(db.q, key)).toBeNull();

    // Had the platform taken its copy, that is the truth whoever sent it, and it ends every further try.
    const other: SendKey = { ...key, ref: 'booking-late-not-mine-taken' };
    expect(await claimSend(db.q, other)).toBe(1);
    const taken = sender(ACCEPTED);
    expect((await quietly(() => sendOnceWith(lateClaim('held up', 300), other, taken.send, { ledgerMs: 60 }))).result).toEqual({ state: 'ok' });
    await expect.poll(async () => (await sendLine(other))?.state).toBe('ok');
    expect(await claimSend(db.q, other)).toBeNull();
  });

  /** A claim that fails outright: the database refuses it before it runs, or the connection breaks after it ran. */
  type Broken = 'before it ran' | 'after it ran';
  function brokenClaim(when: Broken): Q {
    return async <T>(strings: TemplateStringsArray, ...values: unknown[]) => {
      if (!strings.join('?').includes(CLAIM)) return db.q<T>(strings, ...values);
      if (when === 'after it ran') await db.q<T>(strings, ...values);
      throw new Error('connection reset');
    };
  }

  test('a send whose own claim failed never writes "failed" or "no answer" onto the line of a request that is still sending', async () => {
    const wentWrong: Array<[string, SendResult]> = [
      ['refused', { ok: false, status: 500, detail: 'rejected' }],
      ['timed out', { ok: false, timeout: true, detail: 'timeout' }],
    ];
    for (const when of ['before it ran', 'after it ran'] as const) {
      for (const [how, answer] of wentWrong) {
        const what = `claim broke ${when}, send ${how}`;
        const key: SendKey = { platform: 'meta', event: 'Schedule', ref: `booking-broken-${what}`, dedupeSafe: true };

        // One request has the line and is in the middle of its send.
        let platformAnswers: (result: SendResult) => void = () => {};
        const holder = sendOnceWith(db.q, key, () => new Promise<SendResult>((resolve) => (platformAnswers = resolve)));
        await expect.poll(async () => (await sendLine(key))?.state, { message: what }).toBe('pending');

        // A second one cannot claim it, sends anyway, and its send goes wrong.
        const second = sender(answer);
        const { result } = await quietly(() => sendOnceWith(brokenClaim(when), key, second.send, { ledgerMs: 1000 }));
        expect(result.state, what).toBe(how === 'refused' ? 'failed' : 'unknown');
        expect(second.made.calls, what).toBe(1);
        // The line still says what is true of it: it is being sent. Handed
        // back, it would have let a third request send while the first still is.
        expect(await sendLine(key), what).toEqual({ state: 'pending', attempts: 1, status: null, detail: null, ms: null });
        const third = sender(ACCEPTED);
        expect(await sendOnceWith(db.q, key, third.send), what).toEqual({ state: 'duplicate' });
        expect(third.made.calls, what).toBe(0);

        // The request that holds the line finishes it as usual.
        platformAnswers(ACCEPTED);
        expect(await holder, what).toEqual({ state: 'ok' });
        expect(await sendLine(key), what).toMatchObject({ state: 'ok', attempts: 1, status: 204 });
      }
    }
  });

  test('a send whose own claim failed still writes down that the platform took it, and one that was refused waits its ten minutes', async () => {
    // Taken: true whoever holds the line, and it stops every further try.
    const taken: SendKey = { platform: 'ga4', event: 'generate_lead', ref: 'booking-broken-taken' };
    expect((await quietly(() => sendOnceWith(brokenClaim('after it ran'), taken, sender(ACCEPTED).send))).result).toEqual({ state: 'ok' });
    expect(await sendLine(taken)).toMatchObject({ state: 'ok', attempts: 1, status: 204 });

    // Refused, and the claim had made a line before it broke. Nobody can tell
    // whose line it is, so it is left "being sent". Where the platform drops a
    // repeat by itself, the next try after ten minutes takes it over.
    const order: SendKey = { platform: 'meta', event: 'Purchase', ref: 'BB-broken-refused', dedupeSafe: true };
    const refused = sender({ ok: false, status: 503, detail: 'rejected' });
    expect((await quietly(() => sendOnceWith(brokenClaim('after it ran'), order, refused.send))).result).toEqual({ state: 'failed', detail: 'rejected' });
    expect(await sendLine(order)).toMatchObject({ state: 'pending', attempts: 1 });
    const again = sender(ACCEPTED);
    expect(await sendOnceWith(db.q, order, again.send)).toEqual({ state: 'duplicate' });
    await ageSend(order, '11 minutes');
    expect(await sendOnceWith(db.q, order, again.send)).toEqual({ state: 'ok' });
    expect(again.made.calls).toBe(1);
    expect(await sendLine(order)).toMatchObject({ state: 'ok', attempts: 2 });
  });

  test('a skip is recorded with its reason, and never throws', async () => {
    const key: SendKey = { platform: 'meta', event: 'Schedule', ref: 'booking-skip-steps' };
    await recordSkipWith(db.q, key, 'opted_out');
    await recordSkipWith(db.q, key, 'internal');
    expect(await sendLine(key)).toEqual({ state: 'skipped', attempts: 1, status: null, detail: 'opted_out', ms: null });
    // After a recorded skip nothing is sent for that conversion.
    const { send, made } = sender(ACCEPTED);
    expect(await sendOnceWith(db.q, key, send)).toEqual({ state: 'duplicate' });
    expect(made.calls).toBe(0);

    // A reason that is not one plain word is not stored as written.
    const wordy = { ...key, ref: 'booking-skip-wordy' };
    await recordSkipWith(db.q, wordy, 'visitor pat@example.com opted out');
    expect((await sendLine(wordy))?.detail).toBe('other');

    const failed = await quietly(() => recordSkipWith(down, key, 'bot'));
    expect(failed.logged).toHaveLength(1);
    await quietly(() => recordSkipWith(stuck, key, 'bot', { ledgerMs: 40 }));
  });
});

// ── Where a conversion came from ────────────────────────────────────────────

const TOUCHES: Touch[] = [
  { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'sale', gclid: 'Cj0-first_click', landing: '/sale-booking', at: '2026-06-01T15:00:00.000Z' },
  { fbclid: 'IwAR-Mixed_Case', referrer: 'https://l.instagram.com/', landing: '/', at: '2026-06-05T15:00:00.000Z' },
];

function contextRow(over: Partial<TrackingContextInput>): TrackingContextInput {
  return {
    kind: 'booking',
    ref: '1',
    event_id: null,
    opted_out: false,
    internal: false,
    ga_client_id: '1234567890.1733400000',
    ga_session_id: '1766000000',
    fbp: 'fb.1.1766000000000.1116446470',
    fbc: 'fb.1.1766000000001.IwAR-Mixed_Case',
    click_ids: { gclid: 'Cj0-first_click', fbclid: 'IwAR-Mixed_Case' },
    channel_group: 'Paid Social',
    channel: 'Instagram ad',
    utm_source: 'instagram',
    utm_medium: 'paid',
    utm_campaign: 'sale',
    utm_content: 'video-1',
    utm_term: null,
    utm_id: '120212345',
    campaign_id: '120212345',
    adset_id: '120298765',
    ad_id: '120255555',
    referrer: 'https://l.instagram.com/',
    landing: '/sale-booking',
    touches: TOUCHES,
    page: '/sale-booking',
    device: 'phone',
    region: 'US-IL',
    value_cents: 15000,
    ...over,
  };
}

/**
 * The database as a request sees it when another request is saving the same
 * event id at that very moment: it looks, finds the id free, and by the time it
 * writes, the other row is there. Two requests cannot be made to overlap inside
 * this test's Postgres (it has one connection), so the look of the first
 * statement is made to find nothing. The write then meets the real row and the
 * real refusal. Every later statement runs exactly as written.
 */
function lookedTooEarly(q: Q): { q: Q; statements: () => number } {
  let statements = 0;
  const early: Q = <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]) => {
    statements += 1;
    if (statements > 1) return q<T>(strings, ...values);
    const seen = 'from tracking_context taken';
    const text = strings.map((part) => part.replace(seen, 'from (select * from tracking_context where false) taken'));
    // If the statement is ever reworded, this must fail, not quietly stop testing the race.
    if (text.join('') === strings.join('')) throw new Error(`lookedTooEarly: the statement no longer reads "${seen}"`);
    return q<T>(Object.assign(text, { raw: text }) as unknown as TemplateStringsArray, ...values);
  };
  return { q: early, statements: () => statements };
}

test.describe('where a conversion came from', () => {
  test('is saved once, and read back as it was written', async () => {
    const row = contextRow({ ref: '4101', event_id: 'booking-0b0c7d0e-1111-4222-8333-444455556666' });
    expect(await insertContext(db.q, row)).toBe(true);

    const saved = await selectContext(db.q, 'booking', '4101');
    expect(saved?.created_at).toBeInstanceOf(Date);
    expect({ ...saved, created_at: undefined }).toEqual({ ...row, created_at: undefined });

    // A retried request must not overwrite what the first one saved.
    const again = contextRow({ ref: '4101', event_id: row.event_id, channel: 'Something else', touches: [] });
    expect(await insertContext(db.q, again)).toBe(false);
    expect((await selectContext(db.q, 'booking', '4101'))?.channel).toBe('Instagram ad');
    expect((await selectContext(db.q, 'booking', '4101'))?.touches).toEqual(TOUCHES);
    expect(await db.q`select 1 from tracking_context where ref = '4101'`).toHaveLength(1);
  });

  test('keeps a booking, an order and a signup with the same number apart', async () => {
    expect(await insertContext(db.q, contextRow({ kind: 'booking', ref: '77' }))).toBe(true);
    expect(await insertContext(db.q, contextRow({ kind: 'signup', ref: '77', channel: 'Email' }))).toBe(true);
    expect(await insertContext(db.q, contextRow({ kind: 'checkout', ref: '77', value_cents: null }))).toBe(true);
    expect((await selectContext(db.q, 'signup', '77'))?.channel).toBe('Email');
    expect((await selectContext(db.q, 'checkout', '77'))?.value_cents).toBeNull();
    expect(await selectContext(db.q, 'checkout', 'no-such-order')).toBeNull();
  });

  test('is still saved when its event id is already taken, without the id', async () => {
    const eventId = 'booking-aaaaaaaa-1111-4222-8333-444455556666';
    expect(await insertContext(db.q, contextRow({ ref: '5001', event_id: eventId }))).toBe(true);
    // One form, sent twice, that led to two bookings.
    expect(await insertContext(db.q, contextRow({ ref: '5002', event_id: eventId }))).toBe(true);
    expect((await selectContext(db.q, 'booking', '5001'))?.event_id).toBe(eventId);
    expect((await selectContext(db.q, 'booking', '5002'))?.event_id).toBeNull();
    expect((await selectContext(db.q, 'booking', '5002'))?.channel).toBe('Instagram ad');
  });

  test('is still saved when another conversion takes its event id at the same moment', async () => {
    const eventId = 'booking-bbbbbbbb-1111-4222-8333-444455556666';
    expect(await insertContext(db.q, contextRow({ ref: '5101', event_id: eventId }))).toBe(true);

    // The second request looked while the first was still writing, and found
    // the id free. The database then refuses its row: no two rows may share an id.
    const early = lookedTooEarly(db.q);
    expect(await insertContext(early.q, contextRow({ ref: '5102', event_id: eventId, channel: 'Google ad' }))).toBe(true);
    // Refused once, saved on the second go.
    expect(early.statements()).toBe(2);

    expect((await selectContext(db.q, 'booking', '5101'))?.event_id).toBe(eventId);
    const second = await selectContext(db.q, 'booking', '5102');
    expect(second).toMatchObject({ event_id: null, channel: 'Google ad', touches: TOUCHES, value_cents: 15000 });
    expect(await db.q`select 1 from tracking_context where event_id = ${eventId}`).toHaveLength(1);

    // The same conversion, sent again in the same way, is still saved only once.
    const again = lookedTooEarly(db.q);
    expect(await insertContext(again.q, contextRow({ ref: '5102', event_id: eventId, channel: 'Something else' }))).toBe(false);
    expect((await selectContext(db.q, 'booking', '5102'))?.channel).toBe('Google ad');
  });

  test('tries again only for a taken event id, and only once', async () => {
    const eventId = 'booking-cccccccc-1111-4222-8333-444455556666';
    const taken = () => Object.assign(new Error('duplicate key value violates unique constraint "tracking_context_event_idx"'), { code: '23505' });

    // What the database says when it refuses a second row with the same id.
    const refusal = await db.q`insert into tracking_context (kind, ref, event_id) values ('booking', '5201', ${eventId}), ('booking', '5202', ${eventId})`.catch((err) => err);
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as { code?: string }).code).toBe(taken().code);

    // Refused both times (it cannot happen, the second go carries no id): the error is passed on, not tried for ever.
    let goes = 0;
    const always: Q = async () => {
      goes += 1;
      throw taken();
    };
    await expect(insertContext(always, contextRow({ ref: '5203', event_id: eventId }))).rejects.toMatchObject({ code: '23505' });
    expect(goes).toBe(2);

    // A row that carries no event id has nothing to give up, so it is not tried again.
    goes = 0;
    await expect(insertContext(always, contextRow({ ref: '5204', event_id: null }))).rejects.toMatchObject({ code: '23505' });
    expect(goes).toBe(1);

    // Any other failure is passed on at once: the database is down, or the table is missing.
    for (const failure of [new Error('fetch failed'), Object.assign(new Error('relation "tracking_context" does not exist'), { code: '42P01' })]) {
      goes = 0;
      const failing: Q = async () => {
        goes += 1;
        throw failure;
      };
      await expect(insertContext(failing, contextRow({ ref: '5205', event_id: eventId }))).rejects.toBe(failure);
      expect(goes).toBe(1);
    }
    expect(await db.q`select 1 from tracking_context where ref in ('5201', '5202', '5203', '5204', '5205')`).toEqual([]);
  });

  test('takes text that looks like SQL or JSON as plain text', async () => {
    const odd = `x'); drop table tracking_context; -- {"a":1}`;
    const touches: Touch[] = [{ utm_campaign: odd, landing: '/"quoted"', at: '2026-06-01T15:00:00.000Z' }];
    expect(await insertContext(db.q, contextRow({ ref: '6001', utm_campaign: odd, channel: odd, touches, click_ids: { gclid: odd } }))).toBe(true);
    const saved = await selectContext(db.q, 'booking', '6001');
    expect(saved).toMatchObject({ utm_campaign: odd, channel: odd, touches, click_ids: { gclid: odd } });
  });
});

// ── Nightly clean-up ────────────────────────────────────────────────────────

/** Move a saved origin's creation into the past. */
async function ageContext(ref: string, days: number): Promise<void> {
  await db.q`update tracking_context set created_at = now() - (${days}::int * interval '1 day') where ref = ${ref}`;
}

test.describe('the nightly clean-up', () => {
  test('takes every id out of saved origins past 100 days, and nothing else', async () => {
    expect(RETENTION.contextIdsDays).toBe(100);

    // An arrival carrying every click id the site knows, next to what must stay.
    const everyId: Touch = { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'sale', landing: '/sale-booking', at: '2026-06-01T15:00:00.000Z' };
    for (const key of CLICK_ID_KEYS) everyId[key] = `id-of-${key}`;
    const plainVisit: Touch = { referrer: 'https://www.google.com/', landing: '/', at: '2026-06-03T15:00:00.000Z' };
    const ownEmail: Touch = { utm_source: 'busby', utm_medium: 'email', landing: '/appointment', at: '2026-06-04T15:00:00.000Z', owned: true, fbclid: 'IwAR-later' };
    const touches = [everyId, plainVisit, ownEmail];
    const clickIds = Object.fromEntries(CLICK_ID_KEYS.map((k) => [k, `id-of-${k}`]));

    await insertContext(db.q, contextRow({ ref: 'old', touches, click_ids: clickIds }));
    await insertContext(db.q, contextRow({ ref: 'new', touches, click_ids: clickIds }));
    await insertContext(db.q, contextRow({ ref: 'old-touches-only', touches, click_ids: {}, ga_client_id: null, ga_session_id: null, fbp: null, fbc: null }));
    await insertContext(db.q, contextRow({ ref: 'old-fbp-only', touches: [plainVisit], click_ids: {}, ga_client_id: null, ga_session_id: null, fbc: null }));
    await insertContext(db.q, contextRow({ ref: 'old-clean', touches: [plainVisit], click_ids: {}, ga_client_id: null, ga_session_id: null, fbp: null, fbc: null }));
    await insertContext(db.q, contextRow({ ref: 'ancient', touches, click_ids: clickIds }));
    await ageContext('old', 101);
    await ageContext('new', 99);
    await ageContext('old-touches-only', 150);
    await ageContext('old-fbp-only', 364);
    await ageContext('old-clean', 200);
    // Past the look-back: a row this old was cleaned on an earlier night, so it is not read again.
    await ageContext('ancient', RETENTION.contextIdsDays + CONTEXT_SWEEP_DAYS + 5);

    const untouched = await selectContext(db.q, 'booking', 'new');
    const ancient = await selectContext(db.q, 'booking', 'ancient');
    const cleanBefore = await selectContext(db.q, 'booking', 'old-clean');

    // Three rows held something. The already-clean one is not rewritten.
    expect(await blankOldContextIds(db.q)).toBe(3);

    const old = await selectContext(db.q, 'booking', 'old');
    expect(old).toMatchObject({ ga_client_id: null, ga_session_id: null, fbp: null, fbc: null, click_ids: {} });
    // The arrivals keep their order and everything a report needs. Only the click ids are gone.
    // In their place each arrival names the kinds it had, in the order of the one list, and no value.
    expect(old?.touches).toEqual([
      { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'sale', landing: '/sale-booking', at: '2026-06-01T15:00:00.000Z', click_kinds: CLICK_ID_KEYS.join(' ') },
      plainVisit,
      { utm_source: 'busby', utm_medium: 'email', landing: '/appointment', at: '2026-06-04T15:00:00.000Z', owned: true, click_kinds: 'fbclid' },
    ]);
    expect(old?.touches).toEqual(touches.map(withoutClickIds));
    for (const key of CLICK_ID_KEYS) expect(JSON.stringify(old), key).not.toContain(`id-of-${key}`);
    // What the reports add up by is still there.
    expect(old).toMatchObject({ channel_group: 'Paid Social', channel: 'Instagram ad', utm_campaign: 'sale', campaign_id: '120212345', landing: '/sale-booking', device: 'phone', region: 'US-IL', value_cents: 15000 });

    expect((await selectContext(db.q, 'booking', 'old-touches-only'))?.touches).toEqual(old?.touches);
    expect((await selectContext(db.q, 'booking', 'old-fbp-only'))?.fbp).toBeNull();
    expect(await selectContext(db.q, 'booking', 'old-clean')).toEqual(cleanBefore);
    // A row under 100 days old keeps everything.
    expect(await selectContext(db.q, 'booking', 'new')).toEqual(untouched);
    expect(untouched?.click_ids).toEqual(clickIds);
    expect(untouched?.touches).toEqual(touches);
    expect(await selectContext(db.q, 'booking', 'ancient')).toEqual(ancient);

    // Done is done: the next night finds nothing to change.
    expect(await blankOldContextIds(db.q)).toBe(0);
    // A wider look-back, as after a long outage, reaches the row the nightly one leaves alone.
    expect(await blankOldContextIds(db.q, { sweepDays: 1000 })).toBe(1);
    expect((await selectContext(db.q, 'booking', 'ancient'))?.click_ids).toEqual({});
  });

  test('copes with an arrivals list that is not a list', async () => {
    await insertContext(db.q, contextRow({ ref: 'odd-touches', click_ids: {}, ga_client_id: null, ga_session_id: null, fbp: null, fbc: null, touches: [] }));
    await insertContext(db.q, contextRow({ ref: 'odd-items', click_ids: {}, ga_client_id: null, ga_session_id: null, fbp: null, fbc: null, touches: [] }));
    // Never written by the site. Put in by hand to see the statement does not fail on it.
    await db.exec(`update tracking_context set touches = '{"gclid":"x"}'::jsonb where ref = 'odd-touches'`);
    await db.exec(`update tracking_context set touches = '["gclid", 7, null, {"gclid":"x","landing":"/"}]'::jsonb where ref = 'odd-items'`);
    await ageContext('odd-touches', 120);
    await ageContext('odd-items', 120);

    expect(await blankOldContextIds(db.q)).toBe(2);
    expect((await selectContext(db.q, 'booking', 'odd-touches'))?.touches).toEqual([]);
    expect((await selectContext(db.q, 'booking', 'odd-items'))?.touches).toEqual(['gclid', 7, null, { landing: '/', click_kinds: 'gclid' }]);
    expect(await blankOldContextIds(db.q)).toBe(0);

    // A click id that is not a text, or an empty one, is no click id: it goes
    // and leaves no name. A note of kinds that is not a text is not read.
    await insertContext(db.q, contextRow({ ref: 'odd-ids', click_ids: {}, ga_client_id: null, ga_session_id: null, fbp: null, fbc: null, touches: [] }));
    await db.exec(`update tracking_context set touches = '[{"gclid":7,"fbclid":"","msclkid":null,"ttclid":"real","click_kinds":["gclid"],"landing":"/a"},{"gclid":{"x":1},"landing":"/b"}]'::jsonb where ref = 'odd-ids'`);
    await ageContext('odd-ids', 120);
    expect(await blankOldContextIds(db.q)).toBe(1);
    expect((await selectContext(db.q, 'booking', 'odd-ids'))?.touches).toEqual([{ landing: '/a', click_kinds: 'ttclid' }, { landing: '/b' }]);
    expect(await blankOldContextIds(db.q)).toBe(0);
  });

  test('an ad is still an ad once its click id is cleaned out: same name, same bucket, same credit', async () => {
    // Every kind of arrival the site can save, each with every kind of click id
    // (and with two at once), with and without a note of kinds from before.
    const shapes: Touch[] = [
      {},
      { referrer: 'https://l.instagram.com/' },
      { referrer: 'https://www.google.com/' },
      { referrer: 'https://www.paypal.com/checkoutnow' },
      { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'sale' },
      { utm_source: 'facebook', utm_medium: 'social' },
      { utm_source: 'newsletter', utm_medium: 'email' },
      { utm_source: 'busby', utm_medium: 'email', owned: true },
      { utm_medium: 'display' },
      { gad_source: '1', gad_campaignid: '2201' },
      { click_kinds: 'ttclid' },
      { click_kinds: 'gclid srsltid', utm_source: 'partner', utm_medium: 'referral' },
      // A Meta ad's own ids, on a link with no tags.
      { campaign_id: '120212345', ad_id: '120255555' },
    ];
    const ids: Array<Partial<Touch>> = [{}, ...CLICK_ID_KEYS.map((key) => ({ [key]: `Id-Of_${key}` })), { gclid: 'G-1', fbclid: 'F-1' }, { srsltid: 'S-1', msclkid: 'M-1', dclid: 'D-1' }];
    const arrivals: Touch[] = [];
    for (const shape of shapes) {
      for (const id of ids) arrivals.push({ ...shape, ...id, landing: `/p${arrivals.length % 7}`, at: new Date(Date.UTC(2026, 4, 1) + arrivals.length * 3_600_000).toISOString() });
    }
    expect(arrivals.length).toBeGreaterThan(150);
    // Twenty to a row, as the site saves them.
    const lists: Touch[][] = [];
    for (let i = 0; i < arrivals.length; i += 20) lists.push(arrivals.slice(i, i + 20));
    for (const [n, list] of lists.entries()) {
      // What the site saves has been through its own cleaning first.
      expect(list.map(sanitizeTouch)).toEqual(list);
      await insertContext(db.q, contextRow({ ref: `kept-${n}`, touches: list, click_ids: {} }));
      await ageContext(`kept-${n}`, 101);
    }
    expect(await blankOldContextIds(db.q)).toBe(lists.length);

    for (const [n, list] of lists.entries()) {
      const cleaned = (await selectContext(db.q, 'booking', `kept-${n}`))!.touches;
      // The database leaves exactly what the browser and the server leave for an opted-out visitor.
      expect(cleaned).toEqual(list.map(withoutClickIds));
      expect(JSON.stringify(cleaned)).not.toMatch(/Id-Of_|[GFSMD]-1/);
      list.forEach((before, i) => {
        const after = cleaned[i];
        const what = JSON.stringify(before);
        for (const key of CLICK_ID_KEYS) expect(after, what).not.toHaveProperty(key);
        expect(channelLabel(after), what).toBe(channelLabel(before));
        expect(channelGroup(after), what).toBe(channelGroup(before));
        expect(isDirect(after), what).toBe(isDirect(before));
        expect(standsBack(after), what).toBe(standsBack(before));
      });
      // And the credit for the booking is shared between the same arrivals as before.
      for (const model of ['first', 'last', 'linear'] as const) expect(creditPath(cleaned, model), `${n} ${model}`).toEqual(creditPath(list, model));
    }
    // An ad that came with a click id and nothing else is the case this is for.
    const all = (await Promise.all(lists.map((_, n) => selectContext(db.q, 'booking', `kept-${n}`)))).flatMap((saved) => saved!.touches);
    const onlyKind = (kind: string) => all.find((t) => t.click_kinds === kind && Object.keys(t).sort().join() === 'at,click_kinds,landing')!;
    const tiktok = onlyKind('ttclid');
    expect([channelLabel(tiktok), channelGroup(tiktok), isDirect(tiktok)]).toEqual(['TikTok ad', 'Paid Social', false]);
    // Meta adds its click id to every link, so alone it proves no ad. It still says a link brought the visitor.
    const bare = onlyKind('fbclid');
    expect([channelLabel(bare), channelGroup(bare), isDirect(bare)]).toEqual(['Facebook or Instagram (untagged link)', 'Organic Social', false]);
    // Beside the ad's own ids it does prove the ad, and what is left of it still does.
    const metaAd = all.find((t) => t.click_kinds === 'fbclid' && t.campaign_id)!;
    expect([channelLabel(metaAd), channelGroup(metaAd), isDirect(metaAd)]).toEqual(['Facebook or Instagram ad', 'Paid Social', false]);
    expect(await blankOldContextIds(db.q)).toBe(0);
  });

  test('clears the log of sends past 90 days and keeps the rest', async () => {
    expect(RETENTION.sendsDays).toBe(90);
    const old: SendRef = { platform: 'ga4', event: 'purchase', ref: 'BB-old' };
    const oldSkip: SendRef = { platform: 'meta', event: 'Purchase', ref: 'BB-old' };
    const recent: SendRef = { platform: 'ga4', event: 'purchase', ref: 'BB-recent' };
    await claimSend(db.q, old);
    await finishSend(db.q, old, { state: 'ok', status: 204 });
    await insertSkip(db.q, oldSkip, 'opted_out');
    await claimSend(db.q, recent);
    await finishSend(db.q, recent, { state: 'ok', status: 204 });
    await ageSend(old, '91 days');
    await ageSend(oldSkip, '91 days');
    await ageSend(recent, '89 days');
    const others = (await db.q`select 1 from tracking_sends`).length - 2;

    expect(await deleteOldSends(db.q)).toBe(2);
    expect(await sendLine(old)).toBeUndefined();
    expect(await sendLine(oldSkip)).toBeUndefined();
    expect(await sendLine(recent)).toMatchObject({ state: 'ok' });
    expect(await db.q`select 1 from tracking_sends`).toHaveLength(others);
    expect(await deleteOldSends(db.q)).toBe(0);
  });

  test('drops the counters of finished rate-limit windows only', async () => {
    await db.q`
      insert into rate_limits (bucket, count, expires_at) values
        ('reserve:203.0.113.9:1', 3, now() - interval '1 minute'),
        ('track:203.0.113.9:1', 40, now() - interval '3 days'),
        ('reserve:203.0.113.9:2', 1, now() + interval '9 minutes')
    `;
    expect(await deleteExpiredRateLimits(db.q)).toBe(2);
    expect(await db.q`select bucket, count from rate_limits`).toEqual([{ bucket: 'reserve:203.0.113.9:2', count: 1 }]);
    expect(await deleteExpiredRateLimits(db.q)).toBe(0);
  });

  test('takes the old "[gclid: ...]" tag out of booking notes past 100 days', async () => {
    expect(RETENTION.notesClickIdDays).toBe(100);
    const book = async (name: string, notes: string | null, days: number) => {
      const [row] = await db.q<{ id: string }>`
        insert into reservations (name, email, notes, location, created_at)
        values (${name}, 'pat@example.com', ${notes}, 'elmhurst', now() - (${days}::int * interval '1 day'))
        returning id
      `;
      return row.id;
    };
    const notesOf = async (id: string) =>
      (await db.q<{ notes: string | null }>`select notes from reservations where id = ${id}`)[0].notes;

    // The shapes app/api/reserve wrote: the visitor's notes, the tag, then where they came from.
    const full = await book('Full', 'Side sleeper, firm please.\n\n[gclid: Cj0KCQiA-abc_123.x]\n\n[came from: Google ad (campaign "sale")]', 101);
    const tagOnly = await book('Tag only', '[gclid: EAIaIQobChMI]', 400);
    const tagLast = await book('Tag last', 'Call first\n\n[gclid: abc]', 150);
    const twice = await book('Twice', '[gclid: one] and [gclid: two]\n\n[came from: Google ad]', 150);
    const recent = await book('Recent', 'Firm please.\n\n[gclid: Cj0recent]', 99);
    const noTag = await book('No tag', 'Bringing my partner. [came from: Yelp]', 300);
    const empty = await book('Empty', null, 300);

    expect(await scrubNotesClickIds(db.q)).toBe(4);
    expect(await notesOf(full)).toBe('Side sleeper, firm please.\n\n[came from: Google ad (campaign "sale")]');
    expect(await notesOf(tagOnly)).toBeNull();
    expect(await notesOf(tagLast)).toBe('Call first');
    expect(await notesOf(twice)).toBe('and\n\n[came from: Google ad]');
    // Under 100 days old, or nothing to remove: left exactly as it was.
    expect(await notesOf(recent)).toBe('Firm please.\n\n[gclid: Cj0recent]');
    expect(await notesOf(noTag)).toBe('Bringing my partner. [came from: Yelp]');
    expect(await notesOf(empty)).toBeNull();

    expect(await scrubNotesClickIds(db.q)).toBe(0);
  });
});
