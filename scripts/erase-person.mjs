// Removes the tracking the site keeps about one person, for when someone asks
// us to delete their data. Finds their bookings, email signups and web orders by
// email address, shows what it found, asks before deleting, then removes:
//   - where each of those came from (ad click ids, Google and Meta browser ids)
//   - what was recorded about their showroom visits (showed, bought, amount)
//   - the lines about them in the log of what was sent to Google and Meta
//
// It does NOT delete the bookings, signups or orders themselves, and it cannot
// reach what Stripe holds. It says so at the end.
//
// Each of the person's bookings is left marked "do not report": if staff later
// record a showroom sale for it, nothing is sent to Google or Meta.
//
// See what it would do, changing nothing:
//   node --env-file=.env.local scripts/erase-person.mjs someone@example.com --dry-run
// Do it:
//   node --env-file=.env.local scripts/erase-person.mjs someone@example.com
//
// Safe to run twice: the second run finds nothing left to remove.

import { createInterface } from 'node:readline/promises';
import { neon } from '@neondatabase/serverless';
import { eraseTracking, findPerson } from '../lib/erase-person-queries.mjs';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const email = args.find((a) => !a.startsWith('--'));

if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error('Usage: node --env-file=.env.local scripts/erase-person.mjs <email> [--dry-run]');
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Did you pass --env-file=.env.local?');
  process.exit(1);
}

const sql = neon(process.env.DATABASE_URL);

const found = await findPerson(sql, email);
const { reservations, subscribes, orders, contexts, outcomes, sends } = found;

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
console.log(`  ${plural(sends.length, 'line')} in the log of sends to Google and Meta`);

if (reservations.length + subscribes.length + orders.length === 0) {
  console.log('\nNothing is held under that address. Check the spelling.');
  process.exit(0);
}

if (contexts.length + outcomes.length + sends.length + found.unmarked.length === 0) {
  console.log('\nNothing left to remove: this tracking was erased before.');
  process.exit(0);
}

if (dryRun) {
  console.log('\nDry run: nothing was deleted.');
  process.exit(0);
}

const prompt = createInterface({ input: process.stdin, output: process.stdout });
const answer = (await prompt.question('\nDelete this tracking now? This cannot be undone. y/N ')).trim().toLowerCase();
prompt.close();
if (answer !== 'y' && answer !== 'yes') {
  console.log('Nothing was deleted.');
  process.exit(0);
}

const gone = await eraseTracking(sql, found);
console.log(`\n→ ${plural(gone.contexts, 'saved origin')} deleted`);
console.log(`→ ${plural(gone.outcomes, 'showroom outcome')} deleted`);
console.log(`→ ${plural(gone.sends, 'line')} deleted from the log of sends`);
if (gone.markers) {
  console.log(
    `→ ${plural(gone.markers, 'booking')} marked "do not report", so a later showroom sale is never sent to Google or Meta`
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
