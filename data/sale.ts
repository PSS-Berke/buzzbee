// Site-wide mattress sale. Turning `active` off puts every bed back at its
// regular price everywhere at once: listings, product pages, cart and Stripe
// checkout all read the price from data/products.ts, which applies this.
//
// Studio Go is never on sale: it is always $599 and never shown slashed.
//
// The booking pages, confirmation page and booking emails also read `active`
// and say nothing about the sale while it is off. Their sale wording names
// December 31, 2026, so update it before turning a new sale on.

export interface Sale {
  active: boolean;
  /** Whole-number percent taken off the regular price. */
  percentOff: number;
  /** Short label for badges and the announcement pill. */
  label: string;
}

export const sale: Sale = {
  active: false,
  percentOff: 30,
  label: '30% off',
};

/**
 * $300 off a showroom bed for guests 65 and older (/senior-booking, its
 * confirmation page and its emails). It runs with or without a sale, and has
 * no end date.
 */
export const seniorDiscount: { active: boolean } = { active: true };

/**
 * 10% off showroom beds on Wednesdays and Saturdays (/sale-booking). It comes
 * off the sale price during a sale and off the regular price otherwise, and
 * has no end date.
 */
export const midweekExtra: { active: boolean } = { active: true };

/** Sale price for a regular price, rounded to the nearest whole dollar. */
export function applySaleDiscount(regular: number): number {
  return Math.round(regular * (1 - sale.percentOff / 100));
}
