import { useSyncExternalStore } from 'react';
import { parseCompareParam } from '@/lib/compare';

/**
 * A comparison that began on Shop by Feel, carried to Compare in this page's
 * memory and nowhere else. The booking form on /appointment reads it from here
 * too, to tick the same beds; it never writes it.
 *
 * The beds Shop by Feel matches follow from what the visitor said about their
 * body ("Stomach Sleeper", "My back bothers me"), and some lists can only come
 * from one set of picks. In the address (/compare?m=...) that list would reach
 * Google and Meta as the page's address the moment Compare opened. So it never
 * goes in an address: Shop by Feel leaves the list here and opens plain
 * /compare, and Compare shows it from here, also after the visitor adds or
 * removes a bed. It is not written to the browser's storage either, so a reload
 * or a new tab starts Compare from its usual pair.
 *
 * A comparison built on Compare itself, or opened from a link someone sent,
 * still lives in the address, which is what lets it be shared.
 */
let held: string[] | null = null;
const watchers = new Set<() => void>();

function set(next: string[] | null) {
  held = next;
  for (const tell of watchers) tell();
}

function subscribe(tell: () => void) {
  watchers.add(tell);
  return () => {
    watchers.delete(tell);
  };
}

/** Keep this list for Compare to show. Only beds that can be compared are kept, as with a list from the address. */
export function holdComparison(slugs: string[]): void {
  const known = parseCompareParam(slugs.join(','));
  set(known.length ? known : null);
}

/** Forget the list, so Compare goes back to working from its address. */
export function dropComparison(): void {
  if (held) set(null);
}

/** The list being held, or null when there is none. Always null while the server draws the page. */
export function useHeldComparison(): string[] | null {
  return useSyncExternalStore(
    subscribe,
    () => held,
    () => null
  );
}
