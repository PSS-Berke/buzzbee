// The facts shoppers and AI assistants ask about most, worked out from the
// product list and the sale switch, so the FAQ (data/faqs.ts) and the summary
// for AI assistants (app/llms.txt/route.ts) can never quote an old price.

import { getProductsByLine, isStudioGo, studioGoProduct, type Product } from '@/data/products';
import { sale } from '@/data/sale';

const adultBeds: Product[] = [...getProductsByLine('artisan'), ...getProductsByLine('studio')];

// Nobody has confirmed how firm Insatiable is (see its note in data/products.ts),
// so nothing here states a feel for it. Take it out of this list once Tag has.
const FEEL_NOT_CONFIRMED = ['insatiable'];

const FEEL_WORDS: Record<string, string> = {
  XPlush: 'extra plush',
  Plush: 'plush',
  Medium: 'medium',
  'Medium Firm': 'medium-firm',
  Firm: 'firm',
};

export function usd(amount: number): string {
  return `$${amount.toLocaleString('en-US')}`;
}

/** "Busby Doze" is "Doze" once the reader knows whose bed it is. */
export function shortBedName(product: Pick<Product, 'name'>): string {
  return product.name.replace(/^Busby /, '');
}

function listOf(items: readonly string[]): string {
  return items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** Today's price of the queen, with any sale already taken off. */
export function queenPrice(product: Product): number {
  return product.sizes.find((size) => size.name === 'Queen')?.price ?? product.price;
}

/** "medium-firm", or undefined for a bed whose feel is not confirmed. */
export function feelOf(product: Product): string | undefined {
  if (FEEL_NOT_CONFIRMED.includes(product.slug)) return undefined;
  return FEEL_WORDS[product.selectedFirmness] ?? product.selectedFirmness.toLowerCase();
}

export function saleNote(): string {
  return sale.active ? `Those prices include ${sale.percentOff}% off every mattress except Studio Go.` : '';
}

/** What a queen costs, cheapest to dearest. */
export function priceAnswer(): string {
  const beds = adultBeds.filter((bed) => !isStudioGo(bed)).sort((a, b) => queenPrice(a) - queenPrice(b));
  const lowest = beds[0];
  const highest = beds[beds.length - 1];
  return [
    `Our lowest price is Studio Go, an all-foam queen for ${usd(studioGoProduct.price)}, sold online only.`,
    `Queens in the rest of the range run from ${usd(queenPrice(lowest))} (${shortBedName(lowest)}) to ${usd(queenPrice(highest))} (${shortBedName(highest)}).`,
    saleNote(),
    'Prices are the same online and in the showroom, and delivery is free.',
  ]
    .filter(Boolean)
    .join(' ');
}

/** Which bed has which feel, softest first. */
export function firmnessAnswer(): string {
  const lines = Object.values(FEEL_WORDS)
    .map((feel) => ({ feel, beds: adultBeds.filter((bed) => feelOf(bed) === feel).map(shortBedName) }))
    .filter(({ beds }) => beds.length > 0)
    .map(({ feel, beds }) => `${listOf(beds)} ${beds.length > 1 ? 'are' : 'is'} ${feel}`);
  return `From softest to firmest: ${lines.join('; ')}. The surest way to tell is to lie on them, so book a free fitting at our Elmhurst showroom if you can.`;
}

export { adultBeds };
