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
// (app/api/reserve/route.ts). Both tidy it before they check it
// (`tidyEmail`), and from there on use only the tidied address: it is the one
// that is saved, written to and counted.
//
// Pure functions that load nothing, so tests can check them on their own.

/**
 * A character that cannot be seen: any space, and the marks that only tell a
 * device how to lay out the text around them (a zero-width space, the mark for
 * "this runs left to right"). `Cf` is Unicode's own name for those marks.
 */
const UNSEEN = /[\s\p{Cf}]/u;

/** What a phone puts where an apostrophe was typed. Real addresses have the straight one. */
const CURLY_APOSTROPHE = /[\u2018\u2019]/g;

/**
 * The address without what its owner cannot see or did not choose: unseen
 * characters at either end, which come along when an address is copied from a
 * message or a contact card, and a phone's curly apostrophe. In lower case.
 *
 * Without this a customer whose address looks right on the screen is told it
 * is not valid, with nothing to correct. Only the two ends are cleared. An
 * unseen mark inside an address is left in and refused by the check below, like
 * every other way of writing one inbox under a new spelling.
 */
export function tidyEmail(raw: string): string {
  // Walked in from each end. One pattern for "every mark at the end" starts
  // over at each mark of a long row, so a single request holding a million of
  // them would keep the server busy for many minutes.
  let start = 0;
  let end = raw.length;
  while (start < end && UNSEEN.test(raw[start])) start++;
  while (end > start && UNSEEN.test(raw[end - 1])) end--;
  return raw.slice(start, end).replace(CURLY_APOSTROPHE, "'").toLowerCase();
}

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
