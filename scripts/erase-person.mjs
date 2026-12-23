// Removes the tracking the site keeps about one person, for when someone asks
// us to delete their data. Finds their bookings, email signups and web orders by
// email address, shows what it found, asks before deleting, then removes:
//   - where each of those came from (ad click ids, Google and Meta browser ids)
//   - what was recorded about their showroom visits (showed, bought, amount)
//   - the lines about them in the log of what was sent to Google and Meta,
//     the ones for refunds on their orders included
//   - the Google click id that bookings made before this release carry in
//     their notes (the rest of the notes stays)
//
// It does NOT delete the bookings, signups or orders themselves, and it cannot
// reach what Stripe holds. It says so at the end.
//
// Each of the person's bookings is left marked "do not report": if staff later
// record a showroom sale for it, nothing is sent to Google or Meta. So is each
// of their web orders: no refund on it is sent to Google from now on. Without
// that, the nightly order check would find a refund's line gone from the log
// and report the refund a second time. It also means a refund made later on
// such an order does not come off the revenue Google shows.
//
// See what it would do, changing nothing:
//   node --env-file=.env.local scripts/erase-person.mjs someone@example.com --dry-run
// Do it:
//   node --env-file=.env.local scripts/erase-person.mjs someone@example.com
//
// Safe to run twice: the second run finds nothing left to remove.

import { createInterface } from 'node:readline';
import { neon } from '@neondatabase/serverless';
import { eraseTracking, findPerson } from '../lib/erase-person-queries.mjs';

const USAGE = 'Usage: node --env-file=.env.local scripts/erase-person.mjs <email> [--dry-run]';

const args = process.argv.slice(2);
const flags = args.filter((a) => a.startsWith('-'));
const addresses = args.filter((a) => !a.startsWith('-'));
const dryRun = flags.includes('--dry-run');

// A flag this script does not know stops it here. Ignoring one would turn a
// mistyped "--dryrun" into the real thing.
const unknown = flags.filter((f) => f !== '--dry-run');
if (unknown.length) {
  console.error(`Not understood: ${unknown.join(' ')}`);
  console.error(USAGE);
  process.exit(1);
}
if (addresses.length !== 1 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addresses[0])) {
  console.error(USAGE);
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Did you pass --env-file=.env.local?');
  process.exit(1);
}

const sql = neon(process.env.DATABASE_URL);

const found = await findPerson(sql, addresses[0]);
const { reservations, subscribes, orders, contexts, outcomes, sends, noteRefs } = found;

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

console.log(`\nRecords for ${found.email}:`);
console.log(`  ${plural(reservations.length, 'booking')}`);
for (const r of reservations) {
  console.log(`    #${r.id}  booked ${r.booked_on}  visit ${r.visit_on ?? 'no date'}  (${r.source})`);
}
console.log(`  ${plural(subscribes.length, 'email signup')}`);
for (const s of subscribes) console.log(`    #${s.id}  ${s.signed_up_on}  (${s.source})`);
console.log(`  ${plural(orders.length, 'web order')}`);
for (const o of orders) console.log(`    ${o.order_number}  paid ${o.paid_on}`);

console.log('\nTracking kept next to them, which this script removes:');
console.log(`  ${plural(contexts.length, 'saved origin')} (ad click ids, Google and Meta browser ids)`);
console.log(`  ${plural(outcomes.length, 'showroom outcome')} (showed, bought, amount)`);
// Refunds are counted out by name. Their lines are found another way than the
// rest (by the order's payment, not by a number of their own), and whoever
// runs this should see that a refunded order's lines are among those to go.
const refundLines = sends.filter((s) => s.event === 'refund').length;
console.log(
  `  ${plural(sends.length, 'line')} in the log of sends to Google and Meta` +
    (refundLines ? ` (${plural(refundLines, 'of them for a refund', 'of them for refunds')})` : '')
);
console.log(`  ${plural(noteRefs.length, 'Google click id')} written in booking notes (the rest of the notes stays)`);
// Said before the question, not only after: the markers are a change too.
if (reservations.length) {
  console.log('\nEach booking is also left marked "do not report", so a later showroom sale is never sent to Google or Meta.');
}
if (orders.length) {
  console.log(
    `${reservations.length ? '' : '\n'}Each web order is also left marked "do not report", so no refund on it is sent to Google from now on.`
  );
}

if (reservations.length + subscribes.length + orders.length === 0) {
  console.log('\nNothing is held under that address. Check the spelling.');
  process.exit(0);
}

const unmarked = found.unmarked.length + found.unmarkedOrders.length;
if (contexts.length + outcomes.length + sends.length + noteRefs.length + unmarked === 0) {
  console.log('\nNothing left to remove: this tracking was erased before.');
  process.exit(0);
}

if (dryRun) {
  console.log('\nDry run: nothing was deleted.');
  process.exit(0);
}

/**
 * Ask one question and wait for a line. If the input ends with no line typed
 * (run from another program, or the window closed), the answer is empty, which
 * below means "no".
 */
function ask(question) {
  return new Promise((resolve) => {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    let answered = false;
    prompt.on('close', () => {
      // Finish the unanswered question's line, so what is printed next starts on its own.
      if (!answered) console.log('');
      resolve('');
    });
    prompt.question(question, (line) => {
      answered = true;
      resolve(line);
      prompt.close();
    });
  });
}

const answer = (await ask('\nDelete this tracking now? This cannot be undone. y/N ')).trim().toLowerCase();
if (answer !== 'y' && answer !== 'yes') {
  console.log('Nothing was deleted.');
  process.exit(0);
}

const gone = await eraseTracking(sql, found);
console.log(`\n→ ${plural(gone.contexts, 'saved origin')} deleted`);
console.log(`→ ${plural(gone.outcomes, 'showroom outcome')} deleted`);
console.log(`→ ${plural(gone.sends, 'line')} deleted from the log of sends`);
console.log(`→ ${plural(gone.notes, 'Google click id')} removed from booking notes`);
if (gone.markers) {
  console.log(
    `→ ${plural(gone.markers, 'booking')} marked "do not report", so a later showroom sale is never sent to Google or Meta`
  );
}
if (gone.orderMarkers) {
  console.log(
    `→ ${plural(gone.orderMarkers, 'web order')} marked "do not report", so no refund on ${gone.orderMarkers === 1 ? 'it' : 'them'} is sent to Google from now on`
  );
}

console.log('\nLeft in place, on purpose:');
console.log(
  `  ${plural(reservations.length, 'booking')}, ${plural(subscribes.length, 'email signup')} and ${plural(orders.length, 'web order')}. ` +
    'They are the business records. Delete them by hand if the person asked for that too.'
);
console.log('\nStill to do by hand:');
if (orders.length) {
  console.log('  Stripe keeps its own copy of each order, with the tracking details saved at checkout:');
  for (const o of orders) console.log(`    ${o.order_number}  ${o.stripe_payment_intent_id ?? o.stripe_session_id}`);
  console.log('  Remove or redact them in the Stripe dashboard.');
} else {
  console.log('  Stripe: search the dashboard for this address. A checkout that was started and never paid is kept there too.');
}
console.log('  What was already sent to Google and Meta is not recalled by this script.');
