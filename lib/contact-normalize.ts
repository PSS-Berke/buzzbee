// A customer's email, phone and name tidied the way Google and Meta ask before
// they are hashed. Both match on the hash alone, so one stray space or capital
// letter means no match.
//
// Pure functions with no hashing in them: lib/order-events.ts does the hashing,
// and tests can check these on their own.

/** Trimmed and lower case. Undefined when there is nothing left. */
export function normEmail(email: string | null | undefined): string | undefined {
  return email?.trim().toLowerCase() || undefined;
}

/**
 * The email in Google's form. Gmail ignores dots before the @ (a.chen and achen
 * are one inbox) and a plus sign with whatever follows it (achen+busby is achen's
 * inbox too). Google hashes a Gmail address without either, so a customer who
 * typed "a.chen+busby@gmail.com" is matched to the Google account achen@gmail.com.
 * Any other address is left alone: elsewhere a dot or a plus can be part of the name.
 *
 * One rule for both ways a contact reaches Google, the tag on the page and the
 * files uploaded later: Google matches an uploaded sale to what the tag sent,
 * so the two hashes have to be the same thing.
 *
 * An address with nothing before the plus, or nothing but dots, would be left
 * with no name at all. It is kept as typed.
 */
export function normGmail(email: string | null | undefined): string | undefined {
  const e = normEmail(email);
  const gmail = e && /^([^@]+)@(gmail\.com|googlemail\.com)$/.exec(e);
  if (!gmail) return e;
  const name = gmail[1].split('+')[0].replace(/\./g, '');
  return name ? `${name}@${gmail[2]}` : e;
}

/** Digits with the US country code, or undefined when it isn't a full number. */
export function phoneDigits(phone: string | null | undefined): string | undefined {
  const digits = (phone ?? '').replace(/\D/g, '');
  if (digits.length === 10) return `1${digits}`;
  return digits.length >= 11 && digits.length <= 15 ? digits : undefined;
}

/** First and last name in lower-case letters only. A single word is a first name. */
export function splitName(name: string | null | undefined): { first?: string; last?: string } {
  const parts = (name ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\s]/gu, '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return {
    first: parts[0],
    last: parts.length > 1 ? parts[parts.length - 1] : undefined,
  };
}
