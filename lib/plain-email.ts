// Is this one email address, and nothing around it?
//
// lib/submissions.ts `isValidEmail` asks only for something@something.something.
// That also lets through an address with other text around it, which is a normal
// way to write one: "Ann<ann@example.com>", "(hi)ann@example.com",
// "ann@example.com.". A mail program can find the same inbox inside all of them.
// Our limits per inbox cannot. They see past dots and plus tags
// (lib/submissions.ts `canonicalizeEmail`) and nothing else, so each of those
// spellings was a new inbox to them. A stranger who changed the text in front
// each time was never stopped, and every one of those emails was handed over to
// be sent.
//
// So an address a visitor gives us, and that the site then writes to, has to
// pass this check first: a signup (lib/lead-shapes.ts) and a booking
// (app/api/reserve/route.ts).
//
// A pure function that loads nothing, so tests can check it on its own.

/**
 * The rule every browser holds an email box to (the HTML standard's "valid
 * email address"), with at least one dot asked for after the @. Our forms turn
 * the browser's own check off to show their own messages, so it is made here.
 *
 * It lists what an address may hold, not what it may not, so a spelling nobody
 * thought of is refused too. Letters are a to z: the double-width ones of other
 * alphabets are yet another way to write the same inbox. Plus tags, dashes,
 * apostrophes and dots before the @ are all fine.
 */
const PLAIN_EMAIL =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/**
 * Email's own way to write other alphabets in plain letters opens with this:
 * "=?utf-8?q?ann?=" says "ann". The rule above lets each of those signs
 * through, no real address holds the two together, and some mail programs
 * unpack them.
 */
const ENCODED_TEXT = '=?';

/** True for one email address with nothing around it: no name, brackets, quotes, spaces or final dot. */
export function isPlainEmail(email: string): boolean {
  return PLAIN_EMAIL.test(email) && !email.includes(ENCODED_TEXT);
}
