// The build-your-own comparison is addressed by URL: /compare?m=dream,studio-hybrid.
// Anything that puts a selection in that address builds the link with
// compareHref, so the format lives in one place.
//
// Shop by Feel does not put its selection there. The beds it matches follow
// from what the visitor said about their body, and a page's address is sent to
// Google and Meta. So it leaves the list in page memory for Compare
// (app/compare/heldComparison.ts) and opens plain /compare.

import { getProductsByLine, type Product } from '@/data/products';

export const MAX_COMPARE = 4;

/** Every mattress that can be compared, Artisan first then Studio, each by price. */
export const comparableProducts: Product[] = [...getProductsByLine('artisan'), ...getProductsByLine('studio')];

const COMPARABLE = new Set(comparableProducts.map((p) => p.slug));

/** Parse `?m=` into known, de-duplicated slugs, capped at MAX_COMPARE. */
export function parseCompareParam(value: string | null | undefined): string[] {
  if (!value) return [];
  const out: string[] = [];
  for (const slug of value.split(',')) {
    const s = slug.trim();
    if (COMPARABLE.has(s) && !out.includes(s)) out.push(s);
    if (out.length === MAX_COMPARE) break;
  }
  return out;
}

export function compareHref(slugs: string[]): string {
  return slugs.length ? `/compare?m=${slugs.join(',')}` : '/compare';
}
