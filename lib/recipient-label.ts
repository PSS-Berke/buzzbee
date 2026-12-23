// The name staff may write next to an address on the booking alert list
// ("Front desk"), as the "Notification recipients" admin page saves it.
//
// No database and no server in this file, so the page, its form and the tests
// can all use it.

/** A label is a few words. Longer than this was not typed into our form. */
export const RECIPIENT_LABEL_MAX = 100;

/**
 * The label to save, on one line and never longer than the limit, or null when
 * nothing was written. The form stops at the limit by itself; a request that
 * did not come from the form is cut here. Counted in whole characters, so a
 * picture character at the very end is kept or dropped, never cut in half.
 */
export function recipientLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const line = value.replace(/\s+/g, ' ').trim();
  return Array.from(line).slice(0, RECIPIENT_LABEL_MAX).join('').trim() || null;
}
