import { createHash } from 'node:crypto';

// Order numbers, and a customer's contact details hashed the way Google and Meta
// each ask for them. Pure functions, so tests can check the exact output.

export interface OrderContact {
  email?: string | null;
  phone?: string | null;
  name?: string | null;
  address?: {
    line1?: string | null;
    city?: string | null;
    state?: string | null;
    postal_code?: string | null;
    country?: string | null;
  } | null;
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// No 0/O, 1/I/L: the number gets read out over the phone.
const ORDER_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/** e.g. "BB-261222-7KQ2MX". Short and readable, as Google Ads asks of order ids. */
export function newOrderNumber(now: Date, randomByte: () => number): string {
  const day = now.toISOString().slice(2, 10).replace(/-/g, '');
  let tail = '';
  while (tail.length < 6) {
    // Bytes past the last full multiple would favour the first letters.
    const b = randomByte();
    if (b < 248) tail += ORDER_ALPHABET[b % ORDER_ALPHABET.length];
  }
  return `BB-${day}-${tail}`;
}

function splitName(name: string | null | undefined): { first?: string; last?: string } {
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

/** Digits with the US country code, or undefined when it isn't a full number. */
function phoneDigits(phone: string | null | undefined): string | undefined {
  const digits = (phone ?? '').replace(/\D/g, '');
  if (digits.length === 10) return `1${digits}`;
  return digits.length >= 11 && digits.length <= 15 ? digits : undefined;
}

/** Hashed contact details in Meta's format (Conversions API customer information). */
export function metaContact(c: OrderContact): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const put = (key: string, value: string | undefined) => {
    if (value) out[key] = [sha256(value)];
  };
  const { first, last } = splitName(c.name);
  const lettersOnly = (v: string | null | undefined) => v?.toLowerCase().replace(/[^\p{L}]/gu, '');
  put('em', c.email?.trim().toLowerCase());
  put('ph', phoneDigits(c.phone));
  put('fn', first);
  put('ln', last);
  put('ct', lettersOnly(c.address?.city));
  put('st', lettersOnly(c.address?.state));
  put('zp', c.address?.postal_code?.toLowerCase().replace(/[\s-].*$/, ''));
  put('country', c.address?.country?.toLowerCase());
  return out;
}

/** Hashed contact details in Google's format (enhanced conversions `user_data`). */
export function googleContact(c: OrderContact): Record<string, unknown> | undefined {
  let email = c.email?.trim().toLowerCase();
  const gmail = email && /^([^@]+)@(gmail\.com|googlemail\.com)$/.exec(email);
  if (gmail) email = `${gmail[1].replace(/\./g, '')}@${gmail[2]}`;
  const phone = phoneDigits(c.phone);
  const { first, last } = splitName(c.name);
  const a = c.address;
  // Google only matches an address that has all four of these.
  const address =
    first && last && a?.postal_code && a.country
      ? {
          sha256_first_name: sha256(first),
          sha256_last_name: sha256(last),
          ...(a.line1 ? { sha256_street: sha256(a.line1.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').trim()) } : {}),
          ...(a.city ? { city: a.city.toLowerCase().trim() } : {}),
          ...(a.state ? { region: a.state.toLowerCase().trim() } : {}),
          postal_code: a.postal_code.trim(),
          country: a.country,
        }
      : undefined;
  // A phone number alone is not enough for Google to match on.
  if (!email && !address) return undefined;
  return {
    ...(email ? { sha256_email_address: sha256(email) } : {}),
    ...(phone ? { sha256_phone_number: sha256(`+${phone}`) } : {}),
    ...(address ? { address } : {}),
  };
}
