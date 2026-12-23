import { BOOKING_EVENT_ID_RE, HASH_RE, STORAGE, type BookingHandoff, type UserMatch } from './tracking-config';

/**
 * The note a booking form leaves for the confirmation page.
 *
 * The form writes the note to sessionStorage the moment a booking is saved, then
 * opens the confirmation page. That page takes the note (which also removes it)
 * and counts the booking only if the note is there, is for the same booking as
 * the address, and is less than 30 minutes old. So a shared link, a reload or
 * the back button never counts a booking that this browser did not just make.
 *
 * sessionStorage belongs to one tab and is gone when the tab closes, so the
 * hashed contact details in the note never outlive the visit that made them.
 */

const MAX_AGE_MS = 30 * 60 * 1000;

/** Leave the note. If storage is blocked nothing is left, and the confirmation page counts nothing. */
export function writeBookingHandoff(h: BookingHandoff): void {
  try {
    sessionStorage.setItem(STORAGE.booked, JSON.stringify(h));
  } catch {
    /* storage blocked: a missed count is better than a wrong one */
  }
}

const MATCH_KEYS = ['em', 'ph', 'fn', 'ln', 'gem', 'gph'] as const;

/** Keep only real hashes. Anything else in the note is not passed on to Google or Meta. */
function cleanMatch(raw: unknown): UserMatch | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const src = raw as Record<string, unknown>;
  const out: UserMatch = {};
  for (const k of MATCH_KEYS) {
    const v = src[k];
    if (typeof v === 'string' && HASH_RE.test(v)) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Read the note for booking `eid`, check it, and remove it so it can be used
 * once. Undefined when there is none, it is for another booking, it is too old,
 * or storage is blocked.
 */
export function takeBookingHandoff(eid: string): BookingHandoff | undefined {
  try {
    if (typeof eid !== 'string' || !BOOKING_EVENT_ID_RE.test(eid)) return undefined;
    const raw = sessionStorage.getItem(STORAGE.booked);
    if (!raw) return undefined;
    const note: unknown = JSON.parse(raw);
    if (!note || typeof note !== 'object') return undefined;
    const src = note as Record<string, unknown>;
    // A note for another booking is left alone: its own confirmation page may still come.
    if (src.eid !== eid) return undefined;
    const at = src.at;
    const age = typeof at === 'number' ? Date.now() - at : Number.NaN;
    // Used or too old, either way it is finished with.
    sessionStorage.removeItem(STORAGE.booked);
    if (typeof at !== 'number' || !(age < MAX_AGE_MS)) return undefined;
    const match = cleanMatch(src.match);
    return {
      eid,
      leadSent: src.leadSent === true,
      mode: src.mode === 'virtual' ? 'virtual' : 'in-person',
      ...(typeof src.offer === 'string' && src.offer ? { offer: src.offer.slice(0, 64) } : {}),
      duplicate: src.duplicate === true,
      ...(match ? { match } : {}),
      at,
    };
  } catch {
    return undefined;
  }
}
